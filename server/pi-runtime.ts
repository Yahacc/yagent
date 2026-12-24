import { lstat, mkdir, open } from "node:fs/promises"
import { resolve } from "node:path"
import { InMemoryCredentialStore, type AssistantMessage, type Model } from "@earendil-works/pi-ai"
import { createAgentSession, DefaultResourceLoader, defineTool, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import type { ContextSnapshot } from "../contracts/index.ts"

/** 将 PI 的参数交回 Harness 校验与写入，适配器不直接暴露宿主文件工具。 */
export type WriteMarkdown = (callId: string, args: unknown, signal: AbortSignal | undefined) => Promise<string>

export async function createPiAgentSession(
  model: Model<"openai-completions">,
  apiKey: string,
  snapshot: ContextSnapshot,
  root: string,
  sessionId: string,
  checkpoint: string | null,
  writeMarkdown: WriteMarkdown,
) {
  const cwd = resolve(root, "pi")
  const agentDir = resolve(cwd, "agent")
  await mkdir(cwd, { recursive: true })
  if (!(await lstat(cwd)).isDirectory()) throw new Error("PI 工作目录不可用。")
  const transcript = resolve(cwd, sessionId + ".jsonl")
  const existing = await lstat(transcript).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (existing ? !existing.isFile() : checkpoint !== null) throw new Error("PI 会话文件不可用。")
  const sessionManager = SessionManager.open(transcript, cwd, cwd)
  if (checkpoint) sessionManager.branch(checkpoint)
  else sessionManager.resetLeaf()

  const credentials = new InMemoryCredentialStore()
  await credentials.modify(model.provider, () => Promise.resolve({ type: "api_key", key: apiKey }))
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, credentials, refreshOnCreate: false })
  modelRuntime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, models: [model] })
  const settingsManager = SettingsManager.inMemory({
    cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { enabled: false },
  })
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true, systemPrompt: snapshot.systemPrompt,
    systemPromptOverride: () => snapshot.systemPrompt, appendSystemPrompt: [],
  })
  await resourceLoader.reload()

  const tool = defineTool({
    name: snapshot.tool,
    label: "新建 Markdown",
    description: "将用户要求保存的内容写入新的 Markdown 文件。不接受路径，不覆盖已有文件。",
    parameters: Type.Object({
      name: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,62}\\.md$" }),
      content: Type.String({ minLength: 1, maxLength: 16000 }),
    }, { additionalProperties: false }),
    async execute(callId, args, signal) {
      return { content: [{ type: "text", text: await writeMarkdown(callId, args, signal) }], details: undefined }
    },
  })
  const { session } = await createAgentSession({
    cwd, agentDir, model, modelRuntime, resourceLoader, settingsManager, sessionManager,
    // PI 将 tools 解释为全部模型可见工具的允许列表，包含 SDK 自定义工具。
    tools: [tool.name], customTools: [tool],
  })
  if (!session.getActiveToolNames().includes(tool.name)) {
    session.dispose()
    throw new Error("已装配的文件工具未在 PI 激活。")
  }
  return {
    async run(input: string, signal: AbortSignal, onText: (delta: string, newMessage: boolean) => void) {
      let last: AssistantMessage | undefined
      let firstDelta = true
      let abortFailed = false
      let stopping: Promise<void> | undefined
      const abort = () => {
        stopping = session.abort().catch(() => { abortFailed = true })
      }
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "agent_start" && signal.aborted) abort()
        if (event.type === "message_start") firstDelta = true
        if (!signal.aborted && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
          onText(event.assistantMessageEvent.delta, firstDelta)
          firstDelta = false
        }
        if (event.type === "message_end" && event.message.role === "assistant") last = event.message
      })
      signal.addEventListener("abort", abort)
      try {
        if (!signal.aborted) await session.prompt(input, { source: "rpc", expandPromptTemplates: false })
        await stopping
        if (abortFailed) return { status: "interrupted" as const }
        if (signal.aborted) return { status: "cancelled" as const }
        const reply = last?.stopReason === "stop" ? last.content.map((part) => part.type === "text" ? part.text : "").join("") : ""
        const leaf = sessionManager.getLeafId()
        if (!reply.trim() || !leaf) throw new Error("模型没有正常返回完整回复。", { cause: last?.errorMessage })
        // 产品只能推进到已写入且可重新打开的 PI 检查点。
        const handle = await open(transcript, "r+")
        try { await handle.sync() } finally { await handle.close() }
        if (!SessionManager.open(transcript, cwd, cwd).getEntry(leaf)) throw new Error("PI 检查点未持久化。")
        return { status: "completed" as const, reply, checkpoint: leaf }
      } finally {
        signal.removeEventListener("abort", abort)
        unsubscribe()
        session.dispose()
      }
    },
  }
}
