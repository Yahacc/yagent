import { randomUUID } from "node:crypto"
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { AssistantMessage, Model } from "@earendil-works/pi-ai"
import Fastify from "fastify"
import { MAX_INPUT_LENGTH } from "../shared.ts"
import type { ChatEvent, ReplyFileResponse, Turn } from "../shared.ts"
import { createPiAgentSession } from "./pi-runtime.ts"

const app = Fastify({
  logger: true,
  bodyLimit: 64 * 1024,
  ajv: { customOptions: { coerceTypes: false } },
})
const dataDir = resolve("data")
const sessionFile = resolve(dataDir, "chat.json")
const modelId = process.env.YAGENT_MODEL || "gpt-4.1-mini"
const apiKey = process.env.YAGENT_API_KEY
const model: Model<"openai-completions"> = {
  id: modelId,
  name: modelId,
  provider: "openai",
  api: "openai-completions",
  baseUrl: process.env.YAGENT_BASE_URL || "https://api.openai.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_768,
  maxTokens: 2048,
}

async function save(turns: Turn[]) {
  await mkdir(dataDir, { recursive: true })
  const temp = resolve(dataDir, randomUUID() + ".tmp")
  try {
    await writeFile(temp, JSON.stringify(turns), { flag: "wx", flush: true })
    await rename(temp, sessionFile)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

const saved = await readFile(sessionFile, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return "[]"
  throw error
})
let turns = JSON.parse(saved) as Turn[]
if (turns.some((turn) => turn.status === "running")) {
  turns = turns.map((turn) => turn.status === "running" ? { ...turn, status: "interrupted" } : turn)
  await save(turns)
}

/** 已完成的纯文本回复在下次请求中还原为 PI 消息。历史消息无需计费统计。 */
const pastAssistant = (reply: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: reply }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  stopReason: "stop",
  timestamp: 0,
  usage: {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
})

/** 当前运行的 ID。首次落盘前占位，终态落盘后释放。 */
let activeId: string | undefined
/** 本轮取消函数。终态裁决后立即清除。 */
let cancelActive: (() => void) | undefined

app.addHook("onRequest", async (request, reply) => {
  const host = request.headers.host
  const origin = request.headers.origin
  if (!host || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) || (origin && origin !== "http://" + host)) {
    return reply.code(403).send({ error: "仅允许本机同源访问。" })
  }
})

app.get("/api/chat", async (_request, reply) => reply.header("Cache-Control", "no-store").send(turns))
app.post<{ Params: { id: string }; Body: unknown }>("/api/chat/:id/file", async (request, reply) => {
  const { id } = request.params
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return reply.code(400).send({ error: "回复 ID 格式无效。" })
  }
  if (request.body !== undefined) return reply.code(400).send({ error: "写入请求不接受请求体。" })

  const turn = turns.find((item) => item.id === id)
  if (!turn) return reply.code(404).send({ error: "找不到这条回复。" })
  if (turn.status !== "completed" || turn.reply === undefined) {
    return reply.code(409).send({ error: "只有已完成并保存的回复可以写入文件。" })
  }

  const fileDirectory = resolve(dataDir, "replies")
  const filePath = resolve(fileDirectory, id + ".txt")
  const response: ReplyFileResponse = { path: "data/replies/" + id + ".txt" }
  const content = Buffer.from(turn.reply, "utf8")
  const checkTarget = async (): Promise<"missing" | "matching" | "conflict"> => {
    try {
      const info = await lstat(filePath)
      if (!info.isFile()) return "conflict"
      return (await readFile(filePath)).equals(content) ? "matching" : "conflict"
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"
      throw error
    }
  }

  try {
    await mkdir(fileDirectory, { recursive: true })
    const directoryInfo = await lstat(fileDirectory)
    if (!directoryInfo.isDirectory()) {
      return reply.code(503).send({ error: "回复文件目录不可用，未写入文件。" })
    }
    const existing = await checkTarget()
    if (existing === "matching") return reply.code(200).send(response)
    if (existing === "conflict") return reply.code(409).send({ error: "目标文件已存在且内容不同，未覆盖原文件。" })

    const tempPath = resolve(fileDirectory, "." + id + "." + randomUUID() + ".tmp")
    try {
      await writeFile(tempPath, content, { flag: "wx", flush: true })
      try {
        // 硬链接原子发布完整正文，目标已存在时由文件系统拒绝覆盖。
        await link(tempPath, filePath)
        return reply.code(201).send(response)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        if (await checkTarget() === "matching") return reply.code(200).send(response)
        return reply.code(409).send({ error: "目标文件已存在且内容不同，未覆盖原文件。" })
      }
    } finally {
      await rm(tempPath, { force: true }).catch((error: unknown) => {
        request.log.warn({ err: error, runId: id }, "清理临时回复文件失败")
      })
    }
  } catch (error) {
    request.log.error({ err: error, runId: id }, "写入回复文件失败")
    return reply.code(503).send({ error: "文件写入状态未确认，可对同一回复重试。" })
  }
})
app.post<{ Params: { id: string } }>("/api/chat/:id/cancel", async (request, reply) => {
  if (request.params.id !== activeId || !cancelActive) {
    return reply.code(409).send({ error: "本轮已结束或正在保存结果。" })
  }
  cancelActive()
  return reply.code(202).send()
})

app.post<{ Body: { input: string } }>("/api/chat", {
  schema: {
    body: {
      type: "object",
      required: ["input"],
      properties: { input: { type: "string", maxLength: MAX_INPUT_LENGTH } },
    },
  },
  attachValidation: true,
}, async (request, reply) => {
  const input = request.validationError ? undefined : request.body.input.trim()
  if (!input || input.length > MAX_INPUT_LENGTH) {
    return reply.code(400).send({ error: "请输入 1 至 8000 个字符。" })
  }
  if (activeId) return reply.code(409).send({ error: "当前有一轮回复正在生成。" })
  if (!apiKey) return reply.code(503).send({ error: "请先在服务端配置 YAGENT_API_KEY。" })

  const previous = turns
  const turn: Turn = { id: randomUUID(), input, status: "running" }
  activeId = turn.id
  let streaming = false
  let disconnect: (() => void) | undefined
  let closeSession: (() => Promise<void>) | undefined
  try {
    const { session, close, assertHealthy } = await createPiAgentSession(
      model,
      apiKey,
      { systemPrompt: "你是 yagent。按用户使用的语言回答。无法确认的事实请明确说明。" },
      previous
        .filter((item) => item.status === "completed" && item.reply !== undefined)
        .slice(-8)
        .flatMap((item) => [
          { role: "user" as const, content: item.input, timestamp: 0 },
          pastAssistant(item.reply!),
        ]),
    )
    closeSession = close
    const pending = [...previous, turn]
    await save(pending)
    turns = pending

    let cancelled = false
    const abort = () => {
      cancelled = true
      void session.abort().catch((error: unknown) => {
        request.log.error({ err: error, runId: turn.id }, "停止 PI 会话失败")
      })
    }
    disconnect = () => {
      if (!reply.raw.writableFinished) abort()
    }
    const publish = (event: ChatEvent) => {
      if (!reply.raw.destroyed) reply.raw.write("data: " + JSON.stringify(event) + "\n\n")
    }

    cancelActive = abort
    reply.hijack()
    reply.raw.on("close", disconnect)
    streaming = true
    if (!reply.raw.destroyed) {
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      })
    }
    publish({ type: "start", turn })

    let final: Turn
    let last: AssistantMessage | undefined
    const unsubscribe = session.subscribe((event) => {
      // SDK 预检期间可能尚未创建活动运行，启动时补发已收到的取消。
      // 事件回调不等待 abort Promise，避免在运行启动事件内等待 idle。
      if (event.type === "agent_start" && cancelled) abort()
      if (!cancelled && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        publish({ type: "delta", text: event.assistantMessageEvent.delta })
      }
      if (event.type === "message_end" && event.message.role === "assistant") last = event.message
    })
    try {
      if (reply.raw.destroyed) cancelled = true
      if (!cancelled) await session.prompt(input, { source: "rpc", expandPromptTemplates: false })
      assertHealthy()
      const text = last?.role === "assistant" && last.stopReason === "stop"
        ? last.content.map((part) => part.type === "text" ? part.text : "").join("")
        : ""
      if (!text.trim() && last?.role === "assistant" && last.errorMessage) {
        request.log.warn({ runId: turn.id, reason: last.errorMessage }, "模型运行未完成")
      }
      final = text.trim()
        ? { ...turn, status: "completed", reply: text }
        : { ...turn, status: "failed", error: "模型未正常返回完整回复。" }
    } catch (error) {
      request.log.error({ err: error, runId: turn.id }, "模型运行失败")
      final = { ...turn, status: "failed", error: "模型请求失败。" }
    } finally {
      unsubscribe()
      // 取消与模型结束由同一次状态提交裁决。
      cancelActive = undefined
    }
    if (cancelled) final = { ...turn, status: "cancelled" }
    if (final.status === "failed") request.log.warn({ runId: turn.id }, final.error)
    try {
      await save([...previous, final])
    } catch (error) {
      request.log.error({ err: error, runId: turn.id }, "保存会话终态失败")
      final = { ...turn, status: "failed", error: "保存回复失败，未保留本轮回复。" }
    }
    turns = [...previous, final]
    publish({ type: "end", turn: final })
  } catch (error) {
    request.log.error({ err: error, runId: turn.id }, "对话运行失败")
    if (!streaming) return reply.code(500).send({ error: "启动对话失败。" })
  } finally {
    cancelActive = undefined
    if (disconnect) reply.raw.removeListener("close", disconnect)
    if (streaming && !reply.raw.destroyed) reply.raw.end()
    try {
      await closeSession?.()
    } catch (error) {
      request.log.error({ err: error, runId: turn.id }, "释放 PI 会话失败")
    } finally {
      activeId = undefined
    }
  }
})

if (process.argv.includes("--serve")) {
  const page = await readFile("dist/index.html")
  app.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(page))
  app.get<{ Params: { file: string } }>("/assets/:file", async (request, reply) => {
    const { file } = request.params
    if (!/^[-\w]+\.(js|css)$/.test(file)) return reply.code(404).send()
    const asset = await readFile(resolve("dist/assets", file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return
      throw error
    })
    if (!asset) return reply.code(404).send()
    return reply.type(file.endsWith(".css") ? "text/css" : "text/javascript").send(asset)
  })
}

await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT || 3000) })


