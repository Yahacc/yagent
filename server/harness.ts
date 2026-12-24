import type { RunResult, RunView, SessionView, StreamPart, ContextSnapshot } from "../contracts/index.ts"
import type { WriteMarkdown } from "./pi-runtime.ts"
import { digest, now, Rejection } from "./storage-local.ts"
import type { LocalStorage, StoredSession } from "./storage-local.ts"

/** 启动 PI 运行的适配器端口；没有模型凭据时不接受新运行。 */
type RunAgent = (session: StoredSession, run: RunView, write: WriteMarkdown, signal: AbortSignal,
  text: (delta: string, newMessage: boolean) => void) => Promise<
    { /** 宿主正常结束。 */ status: "completed"; /** 完整回复。 */ reply: string; /** 已持久化的 PI 叶节点。 */ checkpoint: string }
    | { /** 宿主未完成。 */ status: "cancelled" | "interrupted" }
  >

/** 一次进程内执行的停止门闩。 */
interface Active {
  /** 正在执行的产品运行。 */ run: RunView
  /** 用于拒绝停止后新的工具派发，并通知 PI。 */ stop: AbortController
  /** 已作终态裁决，不再接受停止。 */ settling: boolean
}

const platformPrompt = "你是 yagent。用用户的语言回答。仅在用户明确要求保存或新建文件时使用 create_markdown，将完整正文作为工具参数传入。文件名用 ASCII 字母、数字、下划线或连字符，以 .md 结尾。未经工具确认不得声称已写入。"
const filenamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}\.md$/
const sessionView = ({ id, createdAt }: StoredSession): SessionView => ({ id, createdAt })

export function createHarness(store: LocalStorage, modelConfigRef: string, runAgent: RunAgent | undefined, log: (error: unknown) => void) {
  const active = new Map<string, Active>()
  // 终态无法确认时保留门闩，直到进程重启重新读取权威存储。
  const blocked = new Set<string>()
  const snapshot: ContextSnapshot = { systemPrompt: platformPrompt, modelConfigRef, tool: "create_markdown" }
  return {
    createSession: () => store.createSession(snapshot),
    getSession(id: string) { return { session: sessionView(store.getSession(id)), runs: store.getRuns(id) } },
    stop(id: string, runId: string) {
      store.getSession(id)
      const current = active.get(id)
      if (!current || current.run.id !== runId || current.settling) throw new Rejection(409, "RUN_NOT_ACTIVE", "本轮不再接受停止。")
      current.stop.abort()
    },
    async readArtifact(id: string, artifactId: string) {
      store.getSession(id)
      for (const run of store.getRuns(id)) {
        if (run.result.status !== "completed" || !run.result.delivery.artifacts.some(({ id }) => id === artifactId)) continue
        const candidate = store.getCandidates(run.id).find(({ ref }) => ref.id === artifactId)
        if (!candidate) throw new Error("已提交产物没有对应内容记录。")
        return { ref: candidate.ref, bytes: await store.readCandidate(candidate) }
      }
      throw new Rejection(404, "NOT_FOUND", "找不到该产物。")
    },
    accept(id: string, requestId: string, input: string) {
      const session = store.getSession(id)
      const existing = store.getRequest(id, requestId, input)
      if (existing) return { existing }
      if (blocked.has(id)) throw new Rejection(503, "STORAGE_UNAVAILABLE", "上次运行状态未确认，暂不能开始新任务。")
      if (active.has(id)) throw new Rejection(409, "RUN_ACTIVE", "会话已有一个运行中的任务。")
      if (!runAgent) throw new Rejection(503, "RUNTIME_UNAVAILABLE", "请先在服务端配置 YAGENT_API_KEY。")
      if (session.snapshot.modelConfigRef !== modelConfigRef || session.snapshot.tool !== snapshot.tool) {
        throw new Rejection(409, "RESOURCE_CHANGED", "本会话所用的模型或工具配置已变化，请新建会话。")
      }
      // 单写进程内不在检查、持久接受、设置门闩之间让出事件循环。
      const run = store.accept(id, requestId, input)
      const current: Active = { run, stop: new AbortController(), settling: false }
      active.set(id, current)
      return {
        run,
        disconnect() { if (!current.settling) current.stop.abort() },
        async execute(text: (delta: string, newMessage: boolean) => void, toolUpdated: (part: StreamPart) => void) {
          const { signal } = current.stop
          let result: RunResult
          let checkpoint: string | undefined
          const write: WriteMarkdown = async (callId, args, toolSignal) => {
            const update = (state: "dispatched" | "succeeded" | "rejected" | "unknown") =>
              toolUpdated({ type: "data-yagent-tool", data: { runId: run.id, callId, name: session.snapshot.tool, state } })
            const fields = args && typeof args === "object" ? Object.entries(args) : []
            const name = fields.find(([key]) => key === "name")?.[1] as unknown
            const content = fields.find(([key]) => key === "content")?.[1] as unknown
            let phase: "validating" | "writing" = "validating"
            try {
              if (signal.aborted || toolSignal?.aborted || current.settling) throw new Rejection(409, "RUN_NOT_ACTIVE", "运行已停止。")
              if (fields.length !== 2 || typeof name !== "string" || !filenamePattern.test(name) || typeof content !== "string"
                || !content.trim() || content.length > 16000) throw new Rejection(400, "INVALID_INPUT", "文件名或内容无效。")
              const existingCall = store.claimCall(run, callId, name.toLowerCase(), digest(JSON.stringify([name, content])))
              if (existingCall) {
                if (existingCall.state === "succeeded") return `已新建 ${name}，运行完成后可下载。`
                throw new Rejection(409, "TOOL_EFFECT_UNKNOWN", "原调用结果未确认，不重复写入。")
              }
              phase = "writing"
              update("dispatched")
              const candidate = await store.writeCandidate(name, content)
              store.settleCall(run.id, callId, "succeeded", candidate)
              update("succeeded")
              return `已新建 ${name}，运行完成后可下载。`
            } catch (error) {
              if (error instanceof Rejection) {
                if (store.rejectCall(run, callId, error.code)) update("rejected")
                throw new Error(error.message)
              }
              log(error)
              if (phase === "writing") {
                try { store.settleCall(run.id, callId, "unknown"); update("unknown") }
                catch (outcomeError) { log(outcomeError) }
              }
              throw new Error("无法确认文件写入结果，不能重复写入。")
            }
          }
          try {
            try {
              const settled = await runAgent(session, run, write, signal, text)
              if (settled.status === "interrupted") {
                blocked.add(id)
                result = { status: "interrupted", endedAt: now() }
              } else if (signal.aborted || settled.status !== "completed") {
                result = { status: "cancelled", endedAt: now() }
              } else if (store.hasUncertainCall(run.id)) {
                result = { status: "failed", endedAt: now(), error: { code: "TOOL_EFFECT_UNKNOWN", message: "无法确认文件写入结果。" } }
              } else {
                const candidates = store.getCandidates(run.id)
                for (const candidate of candidates) await store.readCandidate(candidate)
                checkpoint = settled.checkpoint
                result = signal.aborted ? { status: "cancelled", endedAt: now() }
                  : { status: "completed", reply: settled.reply, delivery: { artifacts: candidates.map(({ ref }) => ref) }, endedAt: now() }
              }
            } catch (error) {
              log(error)
              result = { status: "failed", endedAt: now(), error: { code: "RUN_FAILED", message: "任务未正常完成。" } }
            }
            current.settling = true
            try { return store.commit(run, result, checkpoint) }
            catch (error) { blocked.add(id); throw error }
          } finally {
            active.delete(id)
          }
        },
      }
    },
  }
}
