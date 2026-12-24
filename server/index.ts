import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { Model } from "@earendil-works/pi-ai"
import Fastify from "fastify"
import { MAX_INPUT_LENGTH } from "../contracts/index.ts"
import type { StreamPart } from "../contracts/index.ts"
import { createHarness } from "./harness.ts"
import { createPiAgentSession } from "./pi-runtime.ts"
import { digest, openLocalStorage, Rejection } from "./storage-local.ts"

const app = Fastify({ logger: true, bodyLimit: 64 * 1024, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } })
const root = resolve("data", "harness")
const modelId = process.env.YAGENT_MODEL || "gpt-4.1-mini"
const apiKey = process.env.YAGENT_API_KEY
const model: Model<"openai-completions"> = {
  id: modelId, name: modelId, provider: "openai", api: "openai-completions",
  baseUrl: process.env.YAGENT_BASE_URL || "https://api.openai.com/v1",
  reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_768, maxTokens: 2048,
}
const store = await openLocalStorage(root)
const log = (error: unknown) => app.log.error({ err: error }, "Harness 执行异常")
const harness = createHarness(store, digest(JSON.stringify(model)), apiKey ? async (session, run, write, signal, text) => {
  const runtime = await createPiAgentSession(model, apiKey, session.snapshot, root, session.id, session.checkpoint, write)
  return runtime.run(run.input, signal, text)
} : undefined, log)
app.addHook("onClose", () => store.close())

app.addHook("onRequest", async (request, reply) => {
  const { host, origin, "sec-fetch-site": fetchSite } = request.headers
  if (!host || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
    || (origin && origin !== "http://" + host) || fetchSite === "cross-site") {
    return reply.code(403).send({ code: "FORBIDDEN", message: "仅允许本机同源访问。" })
  }
})
app.addHook("onSend", async (_request, reply) => { reply.header("Cache-Control", "no-store") })
app.setErrorHandler((error, request, reply) => {
  if (error instanceof Rejection) return reply.code(error.status).send({ code: error.code, message: error.message })
  if (error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" && error.statusCode < 500) {
    return reply.code(error.statusCode).send({ code: "INVALID_INPUT", message: "请求内容无效。" })
  }
  request.log.error({ err: error }, "处理请求失败")
  return reply.code(503).send({ code: "STORAGE_UNAVAILABLE", message: "本地记录暂不可用。" })
})

const uuid = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" } as const
const object = (properties: Record<string, object>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false })
app.post("/api/sessions", { schema: { body: object({}) } }, (_request, reply) => reply.code(201).send(harness.createSession()))
app.get<{ Params: { sessionId: string } }>("/api/sessions/:sessionId", { schema: { params: object({ sessionId: uuid }) } },
  (request) => harness.getSession(request.params.sessionId))
app.post<{ Params: { sessionId: string; runId: string } }>("/api/sessions/:sessionId/runs/:runId/cancel", {
  schema: { params: object({ sessionId: uuid, runId: uuid }) },
}, (request, reply) => {
  if (request.body !== undefined) throw new Rejection(400, "INVALID_INPUT", "停止请求不接受请求体。")
  harness.stop(request.params.sessionId, request.params.runId)
  return reply.code(202).send()
})
app.get<{ Params: { sessionId: string; artifactId: string } }>("/api/sessions/:sessionId/artifacts/:artifactId", {
  schema: { params: object({ sessionId: uuid, artifactId: uuid }) },
}, async (request, reply) => {
  const { ref, bytes } = await harness.readArtifact(request.params.sessionId, request.params.artifactId)
  return reply.header("Content-Disposition", `attachment; filename="${ref.name}"`).header("X-Content-Type-Options", "nosniff")
    .type("text/markdown; charset=utf-8").send(bytes)
})
app.post<{ Params: { sessionId: string }; Body: { requestId: string; input: string } }>("/api/sessions/:sessionId/runs", {
  schema: { params: object({ sessionId: uuid }), body: object({ requestId: uuid, input: { type: "string" } }) },
}, async (request, reply) => {
  const input = request.body.input.trim()
  if (!input || input.length > MAX_INPUT_LENGTH) throw new Rejection(400, "INVALID_INPUT", "请输入 1 至 8000 个字符。")
  const accepted = harness.accept(request.params.sessionId, request.body.requestId, input)
  if (accepted.existing) return reply.send(accepted.existing)

  reply.hijack()
  const raw = reply.raw
  const onClose = () => { if (!raw.writableFinished) accepted.disconnect() }
  raw.once("close", onClose)
  if (raw.destroyed) onClose()
  let textId: string | undefined
  let textIndex = 0
  const send = (part: StreamPart | "[DONE]") => {
    if (!raw.destroyed) raw.write("data: " + (typeof part === "string" ? part : JSON.stringify(part)) + "\n\n")
  }
  const closeText = () => { if (textId) { send({ type: "text-end", id: textId }); textId = undefined } }
  try {
    raw.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "x-vercel-ai-ui-message-stream": "v1" })
    send({ type: "start", messageId: accepted.run.id })
    send({ type: "data-yagent-run-started", data: { run: accepted.run } })
    const run = await accepted.execute((delta, newMessage) => {
      if (newMessage) closeText()
      if (!textId) { textId = String(++textIndex); send({ type: "text-start", id: textId }) }
      send({ type: "text-delta", id: textId, delta })
    }, send)
    closeText()
    send({ type: "data-yagent-run-ended", data: { run } })
    send({ type: "finish" })
  } catch (error) {
    log(error)
    closeText()
    send({ type: "error", errorText: "运行结果未确认，请刷新会话查看。" })
  } finally {
    send("[DONE]")
    raw.removeListener("close", onClose)
    if (!raw.destroyed) raw.end()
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
