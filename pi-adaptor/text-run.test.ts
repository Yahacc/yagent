import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createPiTextAgent } from "./text-run.ts"

test("真实 PI SDK 使用当前提示词和历史执行 OpenAI 兼容文本流", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "yagent-pi-"))
  const requests: Array<Record<string, unknown>> = []
  const authorizations: Array<string | undefined> = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      authorizations.push(request.headers.authorization)
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      })
      const frames = [
        {
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-chat",
          choices: [{ index: 0, delta: { role: "assistant", content: " 你" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-chat",
          choices: [{ index: 0, delta: { content: "好 " }, finish_reason: null }],
        },
        {
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-chat",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        },
      ]
      for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`)
      response.end("data: [DONE]\n\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
    await rm(workspace, { recursive: true, force: true })
  })

  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const deltas: string[] = []
  const result = await createPiTextAgent({
    modelId: "fixture-chat",
    apiKey: "fixture-key",
    apiUrl: `http://127.0.0.1:${address.port}/v1`,
  })({
    sessionId: "00000000-0000-4000-8000-000000000001",
    workspace,
    systemPrompt: "Be concise.",
    prompt: "第二次提问",
    messages: [
      {
        messageId: "00000000-0000-4000-8000-000000000002",
        runId: "00000000-0000-4000-8000-000000000003",
        role: "user",
        text: "第一次提问",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        messageId: "00000000-0000-4000-8000-000000000004",
        runId: "00000000-0000-4000-8000-000000000003",
        role: "assistant",
        text: "第一次回复",
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    ],
  }, (delta) => deltas.push(delta))

  assert.equal(result.text, " 你好 ")
  assert.deepEqual(deltas, [" 你", "好 "])
  assert.equal(requests.length, 1)
  assert.deepEqual(authorizations, ["Bearer fixture-key"])
  const messages = requests[0]?.messages as Array<Record<string, unknown>>
  assert.equal(messages[0]?.role, "system")
  assert.match(String(messages[0]?.content), /^Be concise\./)
  assert.match(String(messages[0]?.content), /<cwd>/)
  assert.deepEqual(messages.slice(1, 3), [
    { role: "user", content: "第一次提问" },
    { role: "assistant", content: "第一次回复" },
  ])
  assert.deepEqual(messages[3], {
    role: "user",
    content: [{ type: "text", text: "第二次提问" }],
  })
})

test("PI 回复因长度限制停止时不返回成功结果", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "yagent-pi-length-"))
  const server = createServer((request, response) => {
    request.resume()
    request.on("end", () => {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      })
      const frames = [
        {
          id: "chatcmpl-length",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-chat",
          choices: [{ index: 0, delta: { role: "assistant", content: "未完" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-length",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture-chat",
          choices: [{ index: 0, delta: {}, finish_reason: "length" }],
        },
      ]
      for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`)
      response.end("data: [DONE]\n\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
    await rm(workspace, { recursive: true, force: true })
  })

  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const agent = createPiTextAgent({
    modelId: "fixture-chat",
    apiKey: "fixture-key",
    apiUrl: `http://127.0.0.1:${address.port}/v1`,
  })

  await assert.rejects(agent({
    sessionId: "00000000-0000-4000-8000-000000000010",
    workspace,
    systemPrompt: "Be concise.",
    prompt: "生成一段会被截断的长文本",
    messages: [],
  }, () => {}))
})

test("PI 本轮没有助手结果时不复用历史文本", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "yagent-pi-empty-"))
  let requests = 0
  const server = createServer((request, response) => {
    request.resume()
    request.on("end", () => {
      requests++
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      })
      response.end("data: [DONE]\n\n")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
    await rm(workspace, { recursive: true, force: true })
  })

  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const agent = createPiTextAgent({
    modelId: "fixture-chat",
    apiKey: "fixture-key",
    apiUrl: `http://127.0.0.1:${address.port}/v1`,
  })

  await assert.rejects(agent({
    sessionId: "00000000-0000-4000-8000-000000000020",
    workspace,
    systemPrompt: "Be concise.",
    prompt: "本轮没有回答",
    messages: [{
      messageId: "00000000-0000-4000-8000-000000000021",
      runId: "00000000-0000-4000-8000-000000000022",
      role: "assistant",
      text: "不应复用的历史回复",
      createdAt: "2026-01-01T00:00:00.000Z",
    }],
  }, () => {}))
  assert.equal(requests, 1)
})
