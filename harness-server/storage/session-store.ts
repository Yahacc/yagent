import { lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { DatabaseSync, type SQLOutputValue } from "node:sqlite"
import type { SessionSummary } from "../../contracts/index.ts"
import { ProductFailure } from "../product-error.ts"
import type { SessionStore } from "../modules/session/create-session.ts"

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

const readableSessions = `
  SELECT s.session_id, s.title, s.created_at, s.model_id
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
    } else if (version !== 2) {
      throw new Error("不支持的产品数据库版本。")
    }
    if (version !== 2) {
      database.exec(`
        CREATE INDEX sessions_by_principal ON sessions(principal_id, created_at, session_id);
        PRAGMA user_version = 2;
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

    const store: SessionStore = {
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
      findSession(principalId, sessionId) {
        return useStore(() => {
          const row = database.prepare(readableSessions + " AND s.session_id = ?").get(principalId, sessionId)
          return row ? projectSession(row) : undefined
        })
      },
      listSessions(principalId) {
        return useStore(() => database.prepare(readableSessions + " ORDER BY s.created_at, s.session_id")
          .all(principalId).map(projectSession))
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
