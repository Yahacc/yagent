import { randomUUID } from "node:crypto"
import type {
  ConversationMessage,
  ModelConfigRef,
  RunChunk,
  RunSummary,
  RunTextAgent,
} from "../../../contracts/index.ts"
import { ProductFailure } from "../../product-error.ts"

interface StoredRunContext {
  sessionId: string
  workspace: string
  messages: readonly ConversationMessage[]
}

interface NewRunRecord {
  principalId: string
  sessionId: string
  runId: string
  userMessageId: string
  assistantMessageId: string
  text: string
  startedAt: string
  expectedModelId: string
  expectedApiUrl: string
}

interface AcceptedRun {
  run: RunSummary
  context: StoredRunContext
}

interface CompleteRunRecord {
  principalId: string
  sessionId: string
  runId: string
  assistantText: string
  finishedAt: string
}

interface FailedRunRecord {
  principalId: string
  sessionId: string
  runId: string
  errorCode: string
  finishedAt: string
}

/** 文本运行用例读取和原子提交产品事实所需的最小存储边界。 */
export interface TextRunStore {
  /** 在同一事务中读取已确认上下文并保存新运行。 */
  acceptRun(record: NewRunRecord): AcceptedRun
  /** 原子提交助手正文、完成结果和已确认检查点。 */
  completeRun(record: CompleteRunRecord): RunSummary
  /** 原子提交模型失败并释放会话活动门闩。 */
  failRun(record: FailedRunRecord): RunSummary
  /** 查询获准读取的单个运行。 */
  findRun(principalId: string, sessionId: string, runId: string): RunSummary | undefined
}

export interface TextRunStream {
  chunks: AsyncIterable<RunChunk>
  settlement: Promise<void>
}

class ChunkBroker {
  readonly #chunks: RunChunk[] = []
  #closed = false
  #wake?: () => void

  push(chunk: RunChunk): void {
    if (this.#closed) return
    this.#chunks.push(chunk)
    this.#wake?.()
  }

  close(): void {
    this.#closed = true
    this.#wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RunChunk> {
    let index = 0
    while (true) {
      const chunk = this.#chunks[index]
      if (chunk !== undefined) {
        index += 1
        yield chunk
        continue
      }
      if (this.#closed) return
      await new Promise<void>((resolve) => {
        this.#wake = resolve
      })
      this.#wake = undefined
    }
  }
}

function publicFailureCode(error: unknown): string {
  return error instanceof ProductFailure ? error.code : "agent-failed"
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 受理一次运行后让 PI 调用独立于 HTTP 订阅继续执行。 */
export function startTextRun(
  store: TextRunStore,
  runTextAgent: RunTextAgent,
  defaultModel: ModelConfigRef,
  systemPrompt: string,
  principalId: string,
  sessionId: string,
  text: string,
): TextRunStream {
  if (!text.trim()) throw new ProductFailure("invalid-input")

  const runId = randomUUID()
  const userMessageId = randomUUID()
  const assistantMessageId = randomUUID()
  const startedAt = new Date().toISOString()
  const accepted = store.acceptRun({
    principalId,
    sessionId,
    runId,
    userMessageId,
    assistantMessageId,
    text,
    startedAt,
    expectedModelId: defaultModel.modelId,
    expectedApiUrl: defaultModel.apiUrl,
  })
  const stored = accepted.context

  const broker = new ChunkBroker()
  const textPartId = assistantMessageId + ":text"
  let accumulated = ""
  let textStarted = false

  function appendDelta(delta: string): void {
    if (!delta) return
    if (!textStarted) {
      textStarted = true
      broker.push({ type: "text-start", partId: textPartId })
    }
    accumulated += delta
    broker.push({ type: "text-delta", partId: textPartId, delta })
  }

  broker.push({
    type: "run-started",
    sessionId,
    runId: accepted.run.runId,
    userMessageId: accepted.run.userMessageId,
    assistantMessageId: accepted.run.assistantMessageId,
  })

  const settlement = Promise.resolve().then(async () => {
    try {
      const result = await runTextAgent(
        {
          sessionId: stored.sessionId,
          workspace: stored.workspace,
          systemPrompt,
          prompt: text,
          messages: stored.messages,
        },
        appendDelta,
      )
      if (!result.text.trim()) throw new Error("PI 返回了空文本。")
      if (!result.text.startsWith(accumulated)) {
        throw new Error("PI 最终文本与已发布增量不一致。")
      }
      appendDelta(result.text.slice(accumulated.length))

      let completed: RunSummary
      try {
        completed = store.completeRun({
          principalId,
          sessionId,
          runId,
          assistantText: result.text,
          finishedAt: new Date().toISOString(),
        })
      } catch (completionError) {
        const confirmed = store.findRun(principalId, sessionId, runId)
        if (confirmed?.status !== "completed") throw completionError
        completed = confirmed
      }

      if (textStarted) broker.push({ type: "text-end", partId: textPartId })
      broker.push({ type: "run-ended", outcome: completed })
    } catch (error) {
      const errorCode = publicFailureCode(error)
      let outcome: RunSummary | undefined
      let lookupError: unknown
      for (let attempt = 0; attempt < 3 && !outcome; attempt++) {
        try {
          const saved = store.failRun({
            principalId,
            sessionId,
            runId,
            errorCode,
            finishedAt: new Date().toISOString(),
          })
          if (saved.status !== "running") outcome = saved
        } catch {
          // 结算写入出错时，用已提交记录核实终态。
        }
        if (!outcome) {
          try {
            const existing = store.findRun(principalId, sessionId, runId)
            if (existing && existing.status !== "running") outcome = existing
          } catch (cause) {
            lookupError = cause
            // 查询也可能因同一存储故障失败。
          }
        }
        if (!outcome && attempt < 2) await wait(10)
      }

      if (textStarted) broker.push({ type: "text-end", partId: textPartId })
      if (outcome) {
        broker.push({ type: "run-ended", outcome })
      } else {
        broker.push({ type: "storage-unavailable" })
        if (lookupError !== undefined) throw lookupError
      }
    } finally {
      broker.close()
    }
  })

  return {
    chunks: broker,
    settlement,
  }
}
