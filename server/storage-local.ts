import { createHash, randomUUID } from "node:crypto"
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ArtifactRef, RunResult, RunView, SessionView, ContextSnapshot } from "../contracts/index.ts"

/** 可识别的业务拒绝；其他异常仅在服务端记录。 */
export class Rejection extends Error {
  /** 对应的 HTTP 状态码。 */
  readonly status: number
  /** 对外稳定错误码。 */
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** 会话固定的最小运行环境，不写入凭据。 */
/** 本地会话记录中不对客户端公开的字段。 */
export interface StoredSession extends SessionView {
  /** 新运行恢复的 PI 叶节点；null 表示空上下文。 */ checkpoint: string | null
  /** 会话创建时装配的固定配置。 */ snapshot: ContextSnapshot
}

/** 工具成功后仍未交付的本地文件。 */
export interface Candidate {
  /** 经校验的候选元数据。 */ ref: ArtifactRef
  /** 持久化字节的 SHA-256 摘要。 */ digest: string
}

/** 供写工具记录重放的状态及结果。 */
interface CallRecord {
  /** 规范化参数摘要，不保存正文。 */ fingerprint: string
  /** 尚未确认或已确认的派发结果。 */ state: "dispatched" | "succeeded" | "rejected" | "unknown"
  /** succeeded 时的候选元数据 JSON，其他状态为 null。 */ candidate: string | null
}

export const digest = (content: string | Buffer) => createHash("sha256").update(content).digest("hex")
export const now = () => new Date().toISOString()

export async function openLocalStorage(root: string) {
  const fileRoot = resolve(root, "artifacts")
  await mkdir(fileRoot, { recursive: true })
  if (!(await lstat(root)).isDirectory() || !(await lstat(fileRoot)).isDirectory()) {
    throw new Error("本地运行目录必须是真实目录。")
  }
  // 独立锁文件的 SQLite 事务跨平台持有，进程退出或崩溃时由系统释放。
  const lock = new DatabaseSync(resolve(root, "writer.sqlite"))
  let storage: DatabaseSync | undefined
  try {
    lock.exec("BEGIN EXCLUSIVE")
    const db = new DatabaseSync(resolve(root, "product.sqlite"))
    storage = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, createdAt TEXT NOT NULL, checkpoint TEXT, snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), requestId TEXT NOT NULL,
        input TEXT NOT NULL, startedAt TEXT NOT NULL, result TEXT NOT NULL, UNIQUE(sessionId, requestId));
      CREATE TABLE IF NOT EXISTS calls (runId TEXT NOT NULL REFERENCES runs(id), callId TEXT NOT NULL, sessionId TEXT NOT NULL,
        name TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, candidate TEXT, PRIMARY KEY(runId, callId));
      CREATE UNIQUE INDEX IF NOT EXISTS file_scope ON calls(sessionId, name) WHERE state IN ('dispatched', 'unknown', 'succeeded');
    `)
    const transaction = <T,>(operation: () => T): T => {
      db.exec("BEGIN IMMEDIATE")
      try {
        const result = operation()
        db.exec("COMMIT")
        return result
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    }
    transaction(() => {
      db.exec("UPDATE calls SET state = 'unknown' WHERE state = 'dispatched'")
      db.prepare("UPDATE runs SET result = ? WHERE json_extract(result, '$.status') = 'running'")
        .run(JSON.stringify({ status: "interrupted", endedAt: now() } satisfies RunResult))
    })

    function toRun(row: Record<string, unknown>): RunView {
      return { id: String(row.id), sessionId: String(row.sessionId), requestId: String(row.requestId),
        input: String(row.input), startedAt: String(row.startedAt), result: JSON.parse(String(row.result)) as RunResult }
    }
    function getSession(id: string): StoredSession {
      const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id)
      if (!row) throw new Rejection(404, "NOT_FOUND", "找不到会话。")
      return { id, createdAt: String(row.createdAt), checkpoint: row.checkpoint === null ? null : String(row.checkpoint),
        snapshot: JSON.parse(String(row.snapshot)) as ContextSnapshot }
    }
    function getRuns(id: string) {
      return db.prepare("SELECT * FROM runs WHERE sessionId = ? ORDER BY rowid").all(id).map(toRun)
    }
    function getCandidates(runId: string) {
      return db.prepare("SELECT candidate FROM calls WHERE runId = ? AND state = 'succeeded' ORDER BY rowid").all(runId)
        .map((row) => JSON.parse(String(row.candidate)) as Candidate)
    }
    async function readCandidate(candidate: Candidate) {
      const path = resolve(fileRoot, candidate.ref.id + ".md")
      if (!(await lstat(fileRoot)).isDirectory() || !(await lstat(path)).isFile()) throw new Error("产物位置无效。")
      const bytes = await readFile(path)
      if (bytes.length !== candidate.ref.sizeBytes || digest(bytes) !== candidate.digest) throw new Error("产物内容与记录不符。")
      return bytes
    }
    return {
      getSession, getRuns, getCandidates, readCandidate,
      close() { try { db.close() } finally { lock.close() } },
      createSession(snapshot: ContextSnapshot): SessionView {
        const session = { id: randomUUID(), createdAt: now() }
        db.prepare("INSERT INTO sessions VALUES (?, ?, NULL, ?)").run(session.id, session.createdAt, JSON.stringify(snapshot))
        return session
      },
      getRequest(sessionId: string, requestId: string, input: string) {
        const row = db.prepare("SELECT * FROM runs WHERE sessionId = ? AND requestId = ?").get(sessionId, requestId)
        if (!row) return
        if (row.input !== input) throw new Rejection(409, "REQUEST_CONFLICT", "请求标识已用于不同任务。")
        return toRun(row)
      },
      accept(sessionId: string, requestId: string, input: string): RunView {
        const run: RunView = { id: randomUUID(), sessionId, requestId, input, startedAt: now(), result: { status: "running" } }
        db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)")
          .run(run.id, sessionId, requestId, input, run.startedAt, JSON.stringify(run.result))
        return run
      },
      commit(run: RunView, result: RunResult, checkpoint?: string): RunView {
        transaction(() => {
          const update = db.prepare("UPDATE runs SET result = ? WHERE id = ? AND json_extract(result, '$.status') = 'running'")
            .run(JSON.stringify(result), run.id)
          if (update.changes !== 1) throw new Error("运行终态已存在或运行记录丢失。")
          if (result.status === "completed") {
            if (!checkpoint) throw new Error("成功运行缺少 PI 检查点。")
            db.prepare("UPDATE sessions SET checkpoint = ? WHERE id = ?").run(checkpoint, run.sessionId)
          }
        })
        return { ...run, result }
      },
      claimCall(run: RunView, callId: string, key: string, fingerprint: string) {
        return transaction(() => {
          const call = db.prepare("SELECT fingerprint, state, candidate FROM calls WHERE runId = ? AND callId = ?")
            .get(run.id, callId) as CallRecord | undefined
          if (call) {
            if (call.fingerprint !== fingerprint) throw new Rejection(409, "TOOL_CALL_CONFLICT", "调用标识已用于不同内容。")
            return call
          }
          if (db.prepare("SELECT 1 FROM calls WHERE sessionId = ? AND name = ? AND state IN ('dispatched', 'unknown', 'succeeded')")
            .get(run.sessionId, key)) throw new Rejection(409, "TOOL_WRITE_BLOCKED", "文件名已使用或上次写入尚未确认，请勿覆盖。")
          db.prepare("INSERT INTO calls VALUES (?, ?, ?, ?, ?, 'dispatched', NULL)").run(run.id, callId, run.sessionId, key, fingerprint)
        })
      },
      rejectCall(run: RunView, callId: string, code: string) {
        return db.prepare("INSERT INTO calls VALUES (?, ?, ?, '', ?, 'rejected', NULL) ON CONFLICT(runId, callId) DO NOTHING")
          .run(run.id, callId, run.sessionId, code).changes === 1
      },
      settleCall(runId: string, callId: string, state: "succeeded" | "unknown", candidate?: Candidate) {
        const update = db.prepare("UPDATE calls SET state = ?, candidate = ? WHERE runId = ? AND callId = ? AND state = 'dispatched'")
          .run(state, candidate ? JSON.stringify(candidate) : null, runId, callId)
        if (update.changes !== 1) throw new Error("工具派发记录丢失或已结算。")
      },
      hasUncertainCall(runId: string) {
        return Boolean(db.prepare("SELECT 1 FROM calls WHERE runId = ? AND state IN ('dispatched', 'unknown')").get(runId))
      },
      async writeCandidate(name: string, content: string): Promise<Candidate> {
        const id = randomUUID()
        const bytes = Buffer.from(content, "utf8")
        const temp = resolve(fileRoot, id + ".tmp")
        if (!(await lstat(fileRoot)).isDirectory()) throw new Error("产物目录不可用。")
        await writeFile(temp, bytes, { flag: "wx", flush: true, mode: 0o600 })
        try {
          // 以硬链接原子发布完整文件，不允许覆盖目标。
          await link(temp, resolve(fileRoot, id + ".md"))
        } finally {
          await rm(temp)
        }
        return { ref: { id, kind: "markdown", name, mediaType: "text/markdown", sizeBytes: bytes.length }, digest: digest(bytes) }
      },
    }
  } catch (error) {
    try { storage?.close() } finally { lock.close() }
    throw error
  }
}

/** Harness 使用的本地产品与产物存储。 */
export type LocalStorage = Awaited<ReturnType<typeof openLocalStorage>>
