import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test, { type TestContext } from "node:test"
import type { FastifyInstance } from "fastify"
import type {
  ProductError,
  RunSummary,
  SessionDetail,
  SessionRunContext,
  SessionSummary,
} from "../contracts/index.ts"
import { buildServer, type ServerOptions } from "./server.ts"

const deployment = {
  principalId: "run-owner",
  password: "run-password",
  systemPrompt: "Answer concisely.",
  defaultModel: {
    modelId: "fixture-model",
    apiUrl: "http://127.0.0.1:65534/v1",
    apiKey: "fixture-key",
  },
} satisfies Omit<ServerOptions, "dataDir">

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "yagent-run-"))
  const apps: FastifyInstance[] = []
  t.after(async () => {
    try {
      for (const app of apps) await app.close()
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  return {
    dataDir,
    databasePath: join(dataDir, "private", "product.sqlite"),
    start(overrides: Partial<Omit<ServerOptions, "dataDir">> = {}) {
      const app = buildServer({ ...deployment, ...overrides, dataDir })
      apps.push(app)
      return app
    },
  }
}

function auth(principal = deployment.principalId): Record<string, string> {
  const credentials = Buffer.from(`${principal}:${deployment.password}`).toString("base64")
  return {
    host: "localhost",
    authorization: `Basic ${credentials}`,
  }
}

async function createSession(app: FastifyInstance): Promise<SessionSummary> {
  const response = await app.inject({
    method: "POST",
    url: "/api/sessions",
    headers: auth(),
    payload: {},
  })
  assert.equal(response.statusCode, 201)
  return response.json<SessionSummary>()
}

function startRun(
  app: FastifyInstance,
  sessionId: string,
  text: string,
) {
  return app.inject({
    method: "POST",
    url: `/api/sessions/${sessionId}/runs`,
    headers: {
      ...auth(),
      "content-type": "application/json",
    },
    payload: { text },
  })
}

function parseFrames(body: string): unknown[] {
  return body
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, ""))
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data) as unknown)
}

async function openSession(app: FastifyInstance, sessionId: string): Promise<SessionDetail> {
  const response = await app.inject({
    method: "GET",
    url: `/api/sessions/${sessionId}`,
    headers: auth(),
  })
  assert.equal(response.statusCode, 200)
  return response.json<SessionDetail>()
}

async function getRun(app: FastifyInstance, sessionId: string, runId: string): Promise<RunSummary> {
  const response = await app.inject({
    method: "GET",
    url: `/api/sessions/${sessionId}/runs/${runId}`,
    headers: auth(),
  })
  assert.equal(response.statusCode, 200)
  return response.json<RunSummary>()
}

function readCheckpointRef(databasePath: string, sessionId: string): string {
  const database = new DatabaseSync(databasePath)
  try {
    const saved = database.prepare(
      "SELECT checkpoint_ref FROM sessions WHERE session_id = ?",
    ).get(sessionId)
    assert.equal(typeof saved?.checkpoint_ref, "string")
    return saved!.checkpoint_ref as string
  } finally {
    database.close()
  }
}

test("一次文本运行流式显示，并仅从已提交记录恢复消息和结果", async (t) => {
  const { start: startServer, databasePath } = await fixture(t)
  const app = startServer({
    async runTextAgent(_context, onTextDelta) {
      onTextDelta("你")
      onTextDelta("好")
      return {
        text: "你好",
      }
    },
  })
  const session = await createSession(app)

  const response = await startRun(app, session.sessionId, "请回答")
  assert.equal(response.statusCode, 200)
  assert.match(response.headers["content-type"] ?? "", /^text\/event-stream/)
  assert.equal(response.headers["x-vercel-ai-ui-message-stream"], "v1")
  assert.match(response.body, /data: \[DONE\]\n\n$/)

  const frames = parseFrames(response.body) as Array<Record<string, unknown>>
  assert.deepEqual(frames.map((frame) => frame.type), [
    "start",
    "text-start",
    "text-delta",
    "text-delta",
    "text-end",
    "message-metadata",
    "finish",
  ])
  const start = frames[0] as {
    messageId: string
    messageMetadata: {
      sessionId: string
      runId: string
      userMessageId: string
    }
  }
  assert.equal(start.messageMetadata.sessionId, session.sessionId)
  assert.match(start.messageMetadata.runId, UUID_PATTERN)
  assert.match(start.messageMetadata.userMessageId, UUID_PATTERN)
  assert.deepEqual(
    frames.filter((frame) => frame.type === "text-delta").map((frame) => frame.delta),
    ["你", "好"],
  )

  const detail = await openSession(app, session.sessionId)
  assert.deepEqual(detail.messages.map((message) => ({
    role: message.role,
    text: message.text,
  })), [
    { role: "user", text: "请回答" },
    { role: "assistant", text: "你好" },
  ])
  assert.equal(detail.runs.length, 1)
  assert.equal(detail.runs[0]?.status, "completed")
  assert.equal(detail.runs[0]?.finishedAt === undefined, false)
  assert.equal(detail.runs[0]?.runId, start.messageMetadata.runId)
  const metadata = frames.at(-2) as {
    messageMetadata?: {
      outcome?: RunSummary
    }
  }
  assert.deepEqual(metadata.messageMetadata?.outcome, detail.runs[0])
  assert.deepEqual(frames.at(-1), { type: "finish", finishReason: "stop" })

  const run = await getRun(app, session.sessionId, detail.runs[0]!.runId)
  assert.deepEqual(run, detail.runs[0])

  assert.equal(
    readCheckpointRef(databasePath, session.sessionId),
    `run:${detail.runs[0]?.runId}`,
  )
})

test("同一会话已有活动运行时拒绝新的提交", async (t) => {
  const { start } = await fixture(t)
  let release!: () => void
  let entered!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve
  })
  const app = start({
    async runTextAgent(_context, onTextDelta) {
      entered()
      await releasePromise
      onTextDelta("完成")
      return {
        text: "完成",
      }
    },
  })
  const session = await createSession(app)
  const first = startRun(app, session.sessionId, "第一条")
  await enteredPromise

  const rejected = await startRun(app, session.sessionId, "第二条")
  assert.equal(rejected.statusCode, 409)
  assert.deepEqual(rejected.json<ProductError>(), { code: "run-active" })

  release()
  assert.equal((await first).statusCode, 200)
})

test("订阅断开后原运行继续，并可查询已提交结果", async (t) => {
  const { start } = await fixture(t)
  let release!: () => void
  let firstDelta!: () => void
  const deltaSent = new Promise<void>((resolve) => {
    firstDelta = resolve
  })
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve
  })
  const app = start({
    async runTextAgent(_context, onTextDelta) {
      onTextDelta("已经")
      firstDelta()
      await releasePromise
      onTextDelta("完成")
      return {
        text: "已经完成",
      }
    },
  })
  const session = await createSession(app)
  await app.listen({ host: "127.0.0.1", port: 0 })
  const address = app.server.address()
  assert.ok(address && typeof address !== "string")

  const response = await fetch(
    `http://127.0.0.1:${address.port}/api/sessions/${session.sessionId}/runs`,
    {
      method: "POST",
      headers: {
        ...auth(),
        origin: `http://127.0.0.1:${address.port}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "断开测试" }),
    },
  )
  assert.equal(response.status, 200)
  const reader = response.body?.getReader()
  assert.ok(reader)
  await deltaSent
  await reader.read()
  await reader.cancel()
  release()

  let detail = await openSession(app, session.sessionId)
  for (let attempt = 0; detail.runs[0]?.status === "running" && attempt < 50; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    detail = await openSession(app, session.sessionId)
  }
  assert.equal(detail.runs[0]?.status, "completed")
  assert.deepEqual(detail.messages.map((message) => message.text), [
    "断开测试",
    "已经完成",
  ])
})

test("服务关闭会等待已受理的后台运行结算", async (t) => {
  const { start } = await fixture(t)
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve
  })
  const releasePromise = new Promise<void>((resolve) => {
    release = resolve
  })
  const app = start({
    async runTextAgent() {
      entered()
      await releasePromise
      return { text: "关闭前完成" }
    },
  })
  const session = await createSession(app)
  const responsePromise = startRun(app, session.sessionId, "等待关闭")
  await enteredPromise

  let closed = false
  const closePromise = app.close().then(() => {
    closed = true
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(closed, false)

  release()
  assert.equal((await responsePromise).statusCode, 200)
  await closePromise
  assert.equal(closed, true)
})

test("重新打开会话后可基于已提交对话继续运行", async (t) => {
  const { start, dataDir: _dataDir } = await fixture(t)
  const seenContexts: SessionRunContext[] = []
  let app = start({
    async runTextAgent(context) {
      seenContexts.push(context)
      return {
        text: context.messages.length === 0 ? "第一次回复" : "第二次回复",
      }
    },
  })
  const session = await createSession(app)
  assert.equal((await startRun(app, session.sessionId, "第一次提问")).statusCode, 200)
  await app.close()

  app = start({
    async runTextAgent(context) {
      seenContexts.push(context)
      return {
        text: "第二次回复",
      }
    },
  })
  const reopened = await openSession(app, session.sessionId)
  assert.equal(reopened.messages.length, 2)
  assert.equal((await startRun(app, session.sessionId, "第二次提问")).statusCode, 200)
  assert.deepEqual(seenContexts[1]?.messages.map((message) => ({
    role: message.role,
    text: message.text,
  })), [
    { role: "user", text: "第一次提问" },
    { role: "assistant", text: "第一次回复" },
  ])

  const detail = await openSession(app, session.sessionId)
  assert.deepEqual(detail.messages.map((message) => message.text), [
    "第一次提问",
    "第一次回复",
    "第二次提问",
    "第二次回复",
  ])
})

test("旧 leaf 检查点在重启时迁移为最近确认运行并可继续对话", async (t) => {
  const { start, databasePath } = await fixture(t)
  let app = start({
    async runTextAgent() {
      return { text: "第一次回复" }
    },
  })
  const session = await createSession(app)
  assert.equal((await startRun(app, session.sessionId, "第一次提问")).statusCode, 200)
  await app.close()

  const database = new DatabaseSync(databasePath)
  try {
    database.prepare(`
      UPDATE sessions SET checkpoint_ref = ? WHERE session_id = ?
    `).run("leaf:unrecoverable", session.sessionId)
    database.exec("PRAGMA user_version = 3")
  } finally {
    database.close()
  }

  const contexts: SessionRunContext[] = []
  app = start({
    async runTextAgent(context) {
      contexts.push(context)
      return { text: "第二次回复" }
    },
  })
  const continued = await startRun(app, session.sessionId, "第二次提问")
  assert.equal(continued.statusCode, 200)
  assert.deepEqual(contexts[0]?.messages.map((message) => message.text), [
    "第一次提问",
    "第一次回复",
  ])

  const migrated = new DatabaseSync(databasePath)
  try {
    assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 4)
    const saved = migrated.prepare(
      "SELECT checkpoint_ref FROM sessions WHERE session_id = ?",
    ).get(session.sessionId)
    const latest = migrated.prepare(`
      SELECT run_id FROM runs
      WHERE session_id = ? AND status = 'completed'
      ORDER BY sequence DESC LIMIT 1
    `).get(session.sessionId)
    assert.equal(saved?.checkpoint_ref, `run:${latest?.run_id}`)
  } finally {
    migrated.close()
  }
})

test("模型失败会结算为失败，且失败输入不进入下一轮上下文", async (t) => {
  const { start } = await fixture(t)
  const contexts: SessionRunContext[] = []
  const app = start({
    async runTextAgent(context, onTextDelta) {
      contexts.push(context)
      if (contexts.length === 1) throw new Error("模型调用失败")
      onTextDelta("成功")
      return {
        text: "成功",
      }
    },
  })
  const session = await createSession(app)

  const failed = await startRun(app, session.sessionId, "失败提问")
  assert.equal(failed.statusCode, 200)
  const failedFrames = parseFrames(failed.body) as Array<Record<string, unknown>>
  assert.deepEqual(failedFrames.map((frame) => frame.type), ["start", "message-metadata", "finish"])
  assert.equal(failedFrames.at(-1)?.finishReason, "error")
  const failedMetadata = failedFrames.at(-2) as {
    messageMetadata?: {
      outcome?: RunSummary
    }
  }

  const afterFailure = await openSession(app, session.sessionId)
  assert.deepEqual(failedMetadata.messageMetadata?.outcome, afterFailure.runs[0])
  assert.deepEqual(afterFailure.messages.map((message) => message.text), ["失败提问"])
  assert.equal(afterFailure.runs[0]?.status, "failed")
  assert.equal(afterFailure.runs[0]?.errorCode, "agent-failed")

  assert.equal((await startRun(app, session.sessionId, "第二次提问")).statusCode, 200)
  assert.deepEqual(contexts[1]?.messages, [])

  const detail = await openSession(app, session.sessionId)
  assert.deepEqual(detail.messages.map((message) => message.text), [
    "失败提问",
    "第二次提问",
    "成功",
  ])
  assert.deepEqual(detail.runs.map((run) => run.status), ["failed", "completed"])
})

test("失败运行保留旧检查点且不进入后续上下文", async (t) => {
  const { start, databasePath } = await fixture(t)
  const contexts: SessionRunContext[] = []
  const app = start({
    async runTextAgent(context) {
      contexts.push(context)
      if (contexts.length === 2) throw new Error("第二次运行失败")
      return {
        text: contexts.length === 1 ? "第一次回复" : "失败后的回复",
      }
    },
  })
  const session = await createSession(app)

  assert.equal((await startRun(app, session.sessionId, "第一次提问")).statusCode, 200)
  const first = await openSession(app, session.sessionId)
  const firstRunId = first.runs[0]!.runId
  assert.equal(
    readCheckpointRef(databasePath, session.sessionId),
    `run:${firstRunId}`,
  )

  assert.equal((await startRun(app, session.sessionId, "失败提问")).statusCode, 200)
  assert.equal(
    readCheckpointRef(databasePath, session.sessionId),
    `run:${firstRunId}`,
  )

  assert.equal((await startRun(app, session.sessionId, "失败后继续")).statusCode, 200)
  assert.deepEqual(contexts[2]?.messages.map((message) => message.text), [
    "第一次提问",
    "第一次回复",
  ])
})
