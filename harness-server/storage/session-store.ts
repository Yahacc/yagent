import { lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { DatabaseSync, type SQLOutputValue } from "node:sqlite"
import type {
  ConversationMessage,
  RunSummary,
  SessionDetail,
  SessionSummary,
} from "../../contracts/index.ts"
import { ProductFailure } from "../product-error.ts"
import type { SessionStore } from "../modules/session/create-session.ts"
import type { TextRunStore } from "../modules/session/start-text-run.ts"

const sessionSchema = `
  CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals(principal_id),
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    model_id TEXT NOT NULL,
    api_url TEXT NOT NULL,
    workspace TEXT NOT NULL UNIQUE,
    host_session_ref TEXT NOT NULL UNIQUE,
    checkpoint_ref TEXT NOT NULL UNIQUE,
    can_read INTEGER NOT NULL CHECK (can_read IN (0, 1))
  ) STRICT;
`

const runSchema = `
  CREATE TABLE runs (
    sequence INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id),
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    user_message_id TEXT NOT NULL UNIQUE,
    assistant_message_id TEXT NOT NULL UNIQUE,
    error_code TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    CHECK (
      (status = 'running' AND error_code IS NULL AND finished_at IS NULL)
      OR
      (status = 'completed' AND error_code IS NULL AND finished_at IS NOT NULL)
      OR
      (status = 'failed' AND error_code IS NOT NULL AND finished_at IS NOT NULL)
    )
  ) STRICT;

  CREATE UNIQUE INDEX active_run_by_session
  ON runs(session_id) WHERE status = 'running';

  CREATE TABLE messages (
    sequence INTEGER PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL REFERENCES sessions(session_id),
    run_id TEXT NOT NULL REFERENCES runs(run_id),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (run_id, role)
  ) STRICT;

  CREATE INDEX messages_by_session ON messages(session_id, sequence);
  CREATE INDEX runs_by_session ON runs(session_id, sequence);
`

const RUN_CHECKPOINT_PREFIX = "run:"

const readableSessions = `
  SELECT s.session_id, s.title, s.created_at, s.model_id
  FROM sessions AS s
  JOIN principals AS p ON p.principal_id = s.principal_id
  WHERE s.principal_id = ? AND p.can_read = 1 AND s.can_read = 1
`

const readableSessionRecord = `
  SELECT s.session_id, s.principal_id, s.title, s.created_at, s.model_id,
         s.api_url, s.workspace, s.host_session_ref, s.checkpoint_ref
  FROM sessions AS s
  JOIN principals AS p ON p.principal_id = s.principal_id
  WHERE s.principal_id = ? AND p.can_read = 1 AND s.can_read = 1
`

function projectSession(row: Record<string, SQLOutputValue>): SessionSummary {
  return {
    sessionId: row.session_id as string,
    title: row.title as string,
    createdAt: row.created_at as string,
    environment: { modelId: row.model_id as string },
  }
}

function projectMessage(row: Record<string, SQLOutputValue>): ConversationMessage {
  return {
    messageId: row.message_id as string,
    role: row.role as ConversationMessage["role"],
    text: row.content as string,
    createdAt: row.created_at as string,
    runId: row.run_id as string,
  }
}

function projectRun(row: Record<string, SQLOutputValue>): RunSummary {
  const status = row.status as RunSummary["status"]
  return {
    runId: row.run_id as string,
    userMessageId: row.user_message_id as string,
    assistantMessageId: row.assistant_message_id as string,
    status,
    startedAt: row.started_at as string,
    finishedAt: row.finished_at === null ? undefined : row.finished_at as string,
    errorCode: row.error_code === null ? undefined : row.error_code as string,
    error: status === "failed" ? "Agent 运行失败。" : undefined,
  }
}

function readAssistantMessageId(database: DatabaseSync, runId: string): string {
  const row = database.prepare(
    "SELECT assistant_message_id AS message_id FROM runs WHERE run_id = ?",
  ).get(runId)
  if (!row || typeof row.message_id !== "string") throw new Error("运行缺少消息标识。")
  return row.message_id
}

function transaction<T>(database: DatabaseSync, run: () => T): T {
  database.exec("BEGIN IMMEDIATE")
  try {
    const result = run()
    database.exec("COMMIT")
    return result
  } catch (cause) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK")
      } catch (rollbackError) {
        throw new AggregateError([cause, rollbackError], "SQLite 写事务回滚失败。")
      }
    }
    throw cause
  }
}

function readSnapshot<T>(database: DatabaseSync, run: () => T): T {
  database.exec("BEGIN DEFERRED")
  let outcome: { ok: true; value: T } | { ok: false; error: unknown }
  try {
    outcome = { ok: true, value: run() }
  } catch (error) {
    outcome = { ok: false, error }
  }
  try {
    database.exec("ROLLBACK")
  } catch (rollbackError) {
    if (!outcome.ok) {
      throw new AggregateError([outcome.error, rollbackError], "SQLite 读事务回滚失败。")
    }
    throw rollbackError
  }
  if (!outcome.ok) throw outcome.error
  return outcome.value
}

function storageOperation<T>(run: () => T): T {
  try {
    return run()
  } catch (cause) {
    if (cause instanceof ProductFailure) throw cause
    throw new ProductFailure("storage-unavailable", { cause })
  }
}

function initialize(database: DatabaseSync, principal: string): void {
  database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000; PRAGMA synchronous = FULL;")
  if (database.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
    throw new Error("产品数据库无法启用 WAL。")
  }
  transaction(database, () => {
    const version = database.prepare("PRAGMA user_version").get()?.user_version
    if (version === 0) {
      database.exec(`
        CREATE TABLE principals (
          principal_id TEXT PRIMARY KEY,
          can_create INTEGER NOT NULL CHECK (can_create IN (0, 1)),
          can_read INTEGER NOT NULL CHECK (can_read IN (0, 1))
        ) STRICT;
        ${sessionSchema}
      `)
    } else if (version === 1) {
      // 保留原会话的可见性、模型、工作区和检查点。提示词统一使用部署配置。
      database.exec(`
        ALTER TABLE sessions RENAME TO previous_sessions;
        ${sessionSchema}
        INSERT INTO sessions (
          session_id, principal_id, title, created_at, model_id, api_url, workspace,
          host_session_ref, checkpoint_ref, can_read
        )
        SELECT s.session_id, s.principal_id, '新会话', s.created_at,
               m.config_json ->> '$.modelId', m.config_json ->> '$.baseUrl', w.root_path,
               s.host_session_ref, s.checkpoint_ref, COALESCE(g.can_read, 0)
        FROM previous_sessions AS s
        LEFT JOIN environment_snapshots AS e ON e.snapshot_id = s.snapshot_id
          AND e.session_id = s.session_id AND e.principal_id = s.principal_id AND e.workspace_id = s.workspace_id
        LEFT JOIN model_config_versions AS m ON m.config_id = e.model_config_id AND m.version = e.model_version
        LEFT JOIN workspaces AS w ON w.workspace_id = s.workspace_id
        LEFT JOIN session_grants AS g ON g.session_id = s.session_id
          AND g.principal_id = s.principal_id AND g.grant_revision = s.grant_revision;
        DROP TABLE session_grants;
        DROP TABLE previous_sessions;
        DROP TABLE environment_snapshots;
        DROP TABLE workspaces;
        DROP TABLE model_config_versions;
        DROP TABLE system_prompt_versions;
      `)
    } else if (version !== 2 && version !== 3 && version !== 4) {
      throw new Error("不支持的产品数据库版本。")
    }

    if (version === 0) {
      database.exec(`
        CREATE INDEX sessions_by_principal ON sessions(principal_id, created_at, session_id);
      `)
    }
    if (version < 3) {
      database.exec(runSchema + "PRAGMA user_version = 3;")
    }
    if (version < 4) {
      database.exec(`
        UPDATE sessions
        SET checkpoint_ref = COALESCE(
          'run:' || (
            SELECT r.run_id
            FROM runs AS r
            WHERE r.session_id = sessions.session_id AND r.status = 'completed'
            ORDER BY r.sequence DESC
            LIMIT 1
          ),
          'root:' || session_id
        );
        PRAGMA user_version = 4;
      `)
    }
    database.prepare(`
      INSERT INTO principals (principal_id, can_create, can_read) VALUES (?, 1, 1)
      ON CONFLICT(principal_id) DO NOTHING
    `).run(principal)
  })
}

export function openSessionStore(dataDir: string, principal: string) {
  return storageOperation(() => {
    const privateDir = resolve(dataDir, "private")
    const workspacesDir = resolve(dataDir, "workspaces")
    for (const directory of [privateDir, workspacesDir]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (!lstatSync(directory).isDirectory()) throw new Error("服务数据目录必须是真实目录。")
    }
    const workspaceRoot = realpathSync(workspacesDir)
    const databasePath = join(realpathSync(privateDir), "product.sqlite")
    const database = new DatabaseSync(databasePath)
    try {
      initialize(database, principal)
    } catch (cause) {
      database.close()
      throw cause
    }

    function useStore<T>(run: () => T): T {
      return storageOperation(() => {
        // 回滚失败后，活动事务中的记录仍不可作为公开查询结果。
        if (!database.isOpen || database.isTransaction) throw new Error("产品数据库当前不可用。")
        return run()
      })
    }

    function assertCanCreate(principalId: string): void {
      const allowed = database.prepare(`
        SELECT 1 FROM principals WHERE principal_id = ? AND can_create = 1 AND can_read = 1
      `).get(principalId)
      if (!allowed) throw new ProductFailure("authorization-denied")
    }

    // 标识由创建用例生成，工作目录只能位于服务的数据目录下。
    function workspacePath(sessionId: string): string {
      if (realpathSync(workspaceRoot) !== workspaceRoot) throw new Error("工作区根已变化。")
      return join(workspaceRoot, sessionId)
    }

    function findReadableSessionRecord(principalId: string, sessionId: string) {
      return database.prepare(readableSessionRecord + " AND s.session_id = ?")
        .get(principalId, sessionId)
    }

    function findSessionDetail(principalId: string, sessionId: string): SessionDetail | undefined {
      const row = findReadableSessionRecord(principalId, sessionId)
      if (!row) return undefined
      const messages = database.prepare(`
        SELECT m.message_id, m.role, m.content, m.created_at, m.run_id
        FROM messages AS m
        JOIN sessions AS s ON s.session_id = m.session_id
        JOIN principals AS p ON p.principal_id = s.principal_id
        WHERE s.session_id = ? AND s.principal_id = ? AND p.can_read = 1 AND s.can_read = 1
        ORDER BY m.sequence
      `).all(sessionId, principalId).map(projectMessage)
      const runs = database.prepare(`
        SELECT r.run_id, r.user_message_id, r.assistant_message_id, r.status,
               r.started_at, r.finished_at, r.error_code
        FROM runs AS r
        JOIN sessions AS s ON s.session_id = r.session_id
        JOIN principals AS p ON p.principal_id = s.principal_id
        WHERE s.session_id = ? AND s.principal_id = ? AND p.can_read = 1 AND s.can_read = 1
        ORDER BY r.sequence
      `).all(sessionId, principalId).map(projectRun)
      return { ...projectSession(row), messages, runs }
    }

    function findRun(principalId: string, sessionId: string, runId: string): RunSummary | undefined {
      const row = database.prepare(`
        SELECT r.run_id, r.user_message_id, r.assistant_message_id, r.status,
               r.started_at, r.finished_at, r.error_code
        FROM runs AS r
        JOIN sessions AS s ON s.session_id = r.session_id
        JOIN principals AS p ON p.principal_id = s.principal_id
        WHERE s.session_id = ? AND r.run_id = ? AND s.principal_id = ?
          AND p.can_read = 1 AND s.can_read = 1
      `).get(sessionId, runId, principalId)
      return row ? projectRun(row) : undefined
    }

    function findCheckpointMessages(
      sessionId: string,
      checkpointRef: string,
    ): ConversationMessage[] {
      if (checkpointRef === "root:" + sessionId) return []
      if (!checkpointRef.startsWith(RUN_CHECKPOINT_PREFIX)) {
        throw new ProductFailure("environment-unavailable", {
          reason: "checkpoint-unavailable",
        })
      }
      const checkpointRunId = checkpointRef.slice(RUN_CHECKPOINT_PREFIX.length)
      const checkpoint = database.prepare(`
        SELECT sequence, status
        FROM runs
        WHERE run_id = ? AND session_id = ?
      `).get(checkpointRunId, sessionId)
      if (!checkpoint || checkpoint.status !== "completed") {
        throw new ProductFailure("environment-unavailable", {
          reason: "checkpoint-unavailable",
        })
      }
      return database.prepare(`
        SELECT m.message_id, m.role, m.content, m.created_at, m.run_id
        FROM messages AS m
        JOIN runs AS r ON r.run_id = m.run_id
        WHERE m.session_id = ? AND r.status = 'completed' AND r.sequence <= ?
        ORDER BY m.sequence
      `).all(sessionId, checkpoint.sequence).map(projectMessage)
    }

    const store: SessionStore & TextRunStore = {
      prepareWorkspace(principalId, sessionId) {
        return useStore(() => {
          assertCanCreate(principalId)
          const path = workspacePath(sessionId)
          mkdirSync(path, { mode: 0o700 })
          return path
        })
      },
      discardWorkspace(sessionId) {
        useStore(() => {
          if (database.prepare("SELECT 1 FROM sessions WHERE session_id = ?").get(sessionId)) return
          const workspace = workspacePath(sessionId)
          if (lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) rmdirSync(workspace)
        })
      },
      commitSession({ sessionId, principalId, title, createdAt, environment, host }) {
        return useStore(() => {
          const { modelId, apiUrl, workspace } = environment
          const { hostSessionRef, checkpointRef } = host
          if (workspace !== workspacePath(sessionId) || !lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
            throw new ProductFailure("environment-unavailable", { reason: "workspace-unavailable" })
          }

          const summary: SessionSummary = { sessionId, title, createdAt, environment: { modelId } }
          try {
            transaction(database, () => {
              assertCanCreate(principalId)
              database.prepare(`
                INSERT INTO sessions (
                  session_id, principal_id, title, created_at, model_id, api_url, workspace,
                  host_session_ref, checkpoint_ref, can_read
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
              `).run(sessionId, principalId, title, createdAt, modelId, apiUrl, workspace, hostSessionRef, checkpointRef)
            })
          } catch (cause) {
            if (cause instanceof ProductFailure) throw cause
            // 提交结果未知时，使用独立连接核对本次创建的记录。
            try {
              const reader = new DatabaseSync(databasePath, { readOnly: true })
              try {
                const committed = reader.prepare(readableSessions + `
                  AND s.session_id = ? AND s.title = ? AND s.created_at = ? AND s.model_id = ?
                  AND s.api_url = ? AND s.workspace = ? AND s.host_session_ref = ? AND s.checkpoint_ref = ?
                `).get(principalId, sessionId, title, createdAt, modelId, apiUrl, workspace, hostSessionRef, checkpointRef)
                if (committed) return summary
              } finally {
                reader.close()
              }
            } catch (confirmationError) {
              throw new AggregateError([cause, confirmationError], "无法核对会话提交结果。")
            }
            throw cause
          }
          return summary
        })
      },
      listSessions(principalId) {
        return useStore(() => database.prepare(readableSessions + " ORDER BY s.created_at, s.session_id")
          .all(principalId).map(projectSession))
      },
      findSessionDetail(principalId, sessionId) {
        return useStore(() => readSnapshot(
          database,
          () => findSessionDetail(principalId, sessionId),
        ))
      },
      findRun(principalId, sessionId, runId) {
        return useStore(() => findRun(principalId, sessionId, runId))
      },
      acceptRun(record) {
        return useStore(() => {
          try {
            return transaction(database, () => {
              const readable = findReadableSessionRecord(record.principalId, record.sessionId)
              if (!readable) throw new ProductFailure("session-not-found")
              if (
                readable.model_id !== record.expectedModelId ||
                readable.api_url !== record.expectedApiUrl
              ) {
                throw new ProductFailure("environment-unavailable", {
                  reason: "model-config-changed",
                })
              }
              const messages = findCheckpointMessages(
                record.sessionId,
                readable.checkpoint_ref as string,
              )
              const active = database.prepare(
                "SELECT 1 FROM runs WHERE session_id = ? AND status = 'running'",
              ).get(record.sessionId)
              if (active) throw new ProductFailure("run-active")
              database.prepare(`
                INSERT INTO runs (
                  run_id, session_id, status, user_message_id, assistant_message_id, started_at
                ) VALUES (?, ?, 'running', ?, ?, ?)
              `).run(
                record.runId,
                record.sessionId,
                record.userMessageId,
                record.assistantMessageId,
                record.startedAt,
              )
              database.prepare(`
                INSERT INTO messages (
                  message_id, session_id, run_id, role, content, created_at
                ) VALUES (?, ?, ?, 'user', ?, ?)
              `).run(
                record.userMessageId,
                record.sessionId,
                record.runId,
                record.text,
                record.startedAt,
              )
              return {
                run: {
                  runId: record.runId,
                  userMessageId: record.userMessageId,
                  assistantMessageId: record.assistantMessageId,
                  status: "running" as const,
                  startedAt: record.startedAt,
                },
                context: {
                  sessionId: record.sessionId,
                  workspace: readable.workspace as string,
                  messages,
                },
              }
            })
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes("UNIQUE constraint failed: runs.session_id")
            ) {
              throw new ProductFailure("run-active")
            }
            throw error
          }
        })
      },
      completeRun(record) {
        return useStore(() => {
          return transaction(database, () => {
            const readable = findReadableSessionRecord(record.principalId, record.sessionId)
            if (!readable) throw new ProductFailure("session-not-found")
            const current = database.prepare(`
              SELECT status FROM runs WHERE run_id = ? AND session_id = ?
            `).get(record.runId, record.sessionId)
            if (!current) throw new ProductFailure("run-not-found")
            if (current.status === "completed") {
              return findRun(record.principalId, record.sessionId, record.runId)!
            }
            if (current.status !== "running") {
              throw new ProductFailure("run-not-active")
            }

            database.prepare(`
              UPDATE runs
              SET status = 'completed', finished_at = ?
              WHERE run_id = ? AND session_id = ? AND status = 'running'
            `).run(record.finishedAt, record.runId, record.sessionId)
            const assistantMessageId = readAssistantMessageId(database, record.runId)
            database.prepare(`
              INSERT INTO messages (
                message_id, session_id, run_id, role, content, created_at
              ) VALUES (?, ?, ?, 'assistant', ?, ?)
            `).run(
              assistantMessageId,
              record.sessionId,
              record.runId,
              record.assistantText,
              record.finishedAt,
            )
            database.prepare(`
              UPDATE sessions SET checkpoint_ref = ? WHERE session_id = ?
            `).run(RUN_CHECKPOINT_PREFIX + record.runId, record.sessionId)
            return findRun(record.principalId, record.sessionId, record.runId)!
          })
        })
      },
      failRun(record) {
        return useStore(() => {
          return transaction(database, () => {
            const readable = findReadableSessionRecord(record.principalId, record.sessionId)
            if (!readable) throw new ProductFailure("session-not-found")
            const result = database.prepare(`
              UPDATE runs
              SET status = 'failed', error_code = ?, finished_at = ?
              WHERE run_id = ? AND session_id = ? AND status = 'running'
            `).run(record.errorCode, record.finishedAt, record.runId, record.sessionId)
            if (result.changes === 0) {
              const existing = findRun(record.principalId, record.sessionId, record.runId)
              if (!existing) throw new ProductFailure("run-not-found")
              return existing
            }
            return findRun(record.principalId, record.sessionId, record.runId)!
          })
        })
      },
    }

    return {
      store,
      close() {
        if (database.isOpen) database.close()
      },
    }
  })
}
