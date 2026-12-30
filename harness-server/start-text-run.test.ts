import assert from "node:assert/strict"
import test from "node:test"
import type {
  RunChunk,
  RunSummary,
} from "../contracts/index.ts"
import {
  startTextRun,
  type TextRunStore,
} from "./modules/session/start-text-run.ts"
import { ProductFailure } from "./product-error.ts"

test("终态确认查询失败时仍按已经提交的成功结果结束流", async () => {
  let current: RunSummary | undefined
  const store: TextRunStore = {
    acceptRun(record) {
      current = {
        runId: record.runId,
        userMessageId: record.userMessageId,
        assistantMessageId: record.assistantMessageId,
        status: "running",
        startedAt: record.startedAt,
      }
      return {
        run: current,
        context: {
          sessionId: "session-1",
          workspace: "C:\\workspace",
          messages: [],
        },
      }
    },
    completeRun(record) {
      current = {
        ...current!,
        status: "completed",
        finishedAt: record.finishedAt,
      }
      throw new Error("终态事务已提交，但响应失败。")
    },
    failRun() {
      return current!
    },
    findRun() {
      throw new Error("终态确认暂时不可用。")
    },
  }

  const chunks: RunChunk[] = []
  const run = startTextRun(
    store,
    async () => ({
      text: "已经提交",
    }),
    {
      modelId: "fixture-model",
      apiUrl: "http://127.0.0.1:65534/v1",
      apiKey: "fixture-key",
    },
    "Be concise.",
    "principal-1",
    "session-1",
    "请回答",
  )
  for await (const chunk of run.chunks) {
    chunks.push(chunk)
  }
  await run.settlement

  assert.equal(current?.status, "completed")
  assert.deepEqual(chunks.map((chunk) => chunk.type), [
    "run-started",
    "text-start",
    "text-delta",
    "text-end",
    "run-ended",
  ])
  const terminal = chunks.at(-1)
  assert.equal(terminal?.type, "run-ended")
  if (terminal?.type === "run-ended") assert.equal(terminal.outcome.status, "completed")
})

test("成功终态事务明确失败时只发布失败结算", async () => {
  let current: RunSummary | undefined
  const store: TextRunStore = {
    acceptRun(record) {
      current = {
        runId: record.runId,
        userMessageId: record.userMessageId,
        assistantMessageId: record.assistantMessageId,
        status: "running",
        startedAt: record.startedAt,
      }
      return {
        run: current,
        context: {
          sessionId: "session-1",
          workspace: "C:\\workspace",
          messages: [],
        },
      }
    },
    completeRun() {
      throw new Error("终态事务明确回滚。")
    },
    failRun(record) {
      current = {
        ...current!,
        status: "failed",
        errorCode: record.errorCode,
        error: "Agent 运行失败。",
        finishedAt: record.finishedAt,
      }
      return current
    },
    findRun() {
      return current
    },
  }

  const chunks: RunChunk[] = []
  const run = startTextRun(
    store,
    async () => ({ text: "不可提交的回复" }),
    {
      modelId: "fixture-model",
      apiUrl: "http://127.0.0.1:65534/v1",
      apiKey: "fixture-key",
    },
    "",
    "principal-1",
    "session-1",
    "请回答",
  )
  for await (const chunk of run.chunks) {
    chunks.push(chunk)
  }
  await run.settlement

  assert.equal(current?.status, "failed")
  const terminal = chunks.at(-1)
  assert.equal(terminal?.type, "run-ended")
  if (terminal?.type === "run-ended") assert.deepEqual(terminal.outcome, current)
})

test("失败结算无法确认时关闭订阅并保留未完成记录", async () => {
  let current: RunSummary | undefined
  const store: TextRunStore = {
    acceptRun(record) {
      current = {
        runId: record.runId,
        userMessageId: record.userMessageId,
        assistantMessageId: record.assistantMessageId,
        status: "running",
        startedAt: record.startedAt,
      }
      return {
        run: current,
        context: {
          sessionId: "session-1",
          workspace: "C:\\workspace",
          messages: [],
        },
      }
    },
    completeRun() {
      throw new ProductFailure("storage-unavailable")
    },
    failRun() {
      throw new ProductFailure("storage-unavailable")
    },
    findRun() {
      return current
    },
  }

  const run = startTextRun(
    store,
    async () => ({ text: "无法提交的回复" }),
    {
      modelId: "fixture-model",
      apiUrl: "http://127.0.0.1:65534/v1",
      apiKey: "fixture-key",
    },
    "",
    "principal-1",
    "session-1",
    "请回答",
  )
  const iterator = run.chunks[Symbol.asyncIterator]()
  const chunks: RunChunk[] = []
  for (let index = 0; index < 5; index++) {
    const next = await iterator.next()
    assert.equal(next.done, false)
    chunks.push(next.value)
  }
  assert.deepEqual(chunks.map((chunk) => chunk.type), [
    "run-started",
    "text-start",
    "text-delta",
    "text-end",
    "storage-unavailable",
  ])
  await run.settlement
  assert.deepEqual(await iterator.next(), { done: true, value: undefined })
  assert.equal(current?.status, "running")
})

test("运行错误不会吞掉授权查询失败", async () => {
  const store: TextRunStore = {
    acceptRun(record) {
      return {
        run: {
          runId: record.runId,
          userMessageId: record.userMessageId,
          assistantMessageId: record.assistantMessageId,
          status: "running",
          startedAt: record.startedAt,
        },
        context: {
          sessionId: "session-1",
          workspace: "C:\\workspace",
          messages: [],
        },
      }
    },
    completeRun() {
      throw new Error("不可完成")
    },
    failRun() {
      throw new ProductFailure("storage-unavailable")
    },
    findRun() {
      throw new ProductFailure("session-not-found")
    },
  }

  const run = startTextRun(
    store,
    async () => ({ text: "不可提交" }),
    {
      modelId: "fixture-model",
      apiUrl: "http://127.0.0.1:65534/v1",
      apiKey: "fixture-key",
    },
    "",
    "principal-1",
    "session-1",
    "请回答",
  )

  await assert.rejects(run.settlement, {
    code: "session-not-found",
  })
})
