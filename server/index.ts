import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { Agent } from "@earendil-works/pi-agent-core"
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions"
import type { AssistantMessage, Model } from "@earendil-works/pi-ai"
import Fastify from "fastify"
import { MAX_INPUT_LENGTH } from "../shared.ts"
import type { ChatEvent, Turn } from "../shared.ts"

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
  try {
    const agent = new Agent({
      initialState: {
        model,
        systemPrompt: "你是 yagent。按用户使用的语言回答。无法确认的事实请明确说明。",
        messages: previous.filter((item) => item.status === "completed").slice(-8)
          .flatMap((item) => [
            { role: "user" as const, content: item.input, timestamp: 0 },
            pastAssistant(item.reply!),
          ]),
      },
      streamFn: (_model, context, options) => streamSimple(model, context, { ...options, apiKey }),
    })
    const pending = [...previous, turn]
    await save(pending)
    turns = pending

    let cancelled = false
    const abort = () => {
      cancelled = true
      agent.abort()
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
    const unsubscribe = agent.subscribe((event) => {
      if (!cancelled && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        publish({ type: "delta", text: event.assistantMessageEvent.delta })
      }
    })
    try {
      await agent.prompt(input)
      const last = agent.state.messages.at(-1)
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
    activeId = undefined
    if (disconnect) reply.raw.removeListener("close", disconnect)
    if (streaming && !reply.raw.destroyed) reply.raw.end()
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


