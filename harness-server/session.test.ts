import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test, { type TestContext } from "node:test"
import type { FastifyInstance } from "fastify"
import type {
  ProductError,
  SessionDetail,
  SessionListResult,
  SessionSummary,
} from "../contracts/index.ts"
import { buildServer, type ServerOptions } from "./server.ts"

const deployment = {
  principalId: "owner-a",
  password: "test-password",
  systemPrompt: "",
  defaultModel: {
    modelId: "fixture-model-v1",
    apiUrl: "http://127.0.0.1:65534/v1",
    apiKey: "fixture-api-key-v1",
  },
} satisfies Omit<ServerOptions, "dataDir">

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HOST_SESSION_REFERENCE_PATTERN =
  /^host:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHECKPOINT_REFERENCE_PATTERN =
  /^root:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "yagent-session-"))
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
    workspaces: () => readdir(join(dataDir, "workspaces")),
    start(overrides: Partial<Omit<ServerOptions, "dataDir">> = {}) {
      const app = buildServer({ ...deployment, ...overrides, dataDir })
      apps.push(app)
      return app
    },
  }
}

function auth(principal = deployment.principalId): Record<string, string> {
  const credentials = Buffer.from(principal + ":" + deployment.password).toString("base64")
  return { host: "localhost", authorization: "Basic " + credentials }
}

function create(app: FastifyInstance, payload: object = {}, headers = auth()) {
  return app.inject({ method: "POST", url: "/api/sessions", headers, payload })
}

function open(app: FastifyInstance, id: string, headers = auth()) {
  return app.inject({ method: "GET", url: "/api/sessions/" + id, headers })
}

function assertSessionSummary(session: SessionSummary, modelId: string): void {
  assert.match(session.sessionId, UUID_PATTERN)
  assert.match(session.createdAt, UTC_TIMESTAMP_PATTERN)
  assert.deepEqual(session, {
    sessionId: session.sessionId,
    title: "新会话",
    createdAt: session.createdAt,
    environment: { modelId },
  })
}

async function createSession(
  app: FastifyInstance,
  modelId = deployment.defaultModel.modelId,
): Promise<SessionSummary> {
  const response = await create(app)
  assert.equal(response.statusCode, 201)
  const session = response.json<SessionSummary>()
  assertSessionSummary(session, modelId)
  assert.equal(response.headers.location, "/api/sessions/" + session.sessionId)
  const opened = await open(app, session.sessionId)
  assert.equal(opened.statusCode, 200)
  const detail = opened.json<SessionDetail>()
  assert.deepEqual(
    {
      sessionId: detail.sessionId,
      title: detail.title,
      createdAt: detail.createdAt,
      environment: detail.environment,
      messages: detail.messages,
      runs: detail.runs,
    },
    { ...session, messages: [], runs: [] },
  )
  return session
}

async function list(app: FastifyInstance, headers = auth()): Promise<readonly SessionSummary[]> {
  const response = await app.inject({ method: "GET", url: "/api/sessions", headers })
  assert.equal(response.statusCode, 200)
  return response.json<SessionListResult>().sessions
}

function tableColumns(database: DatabaseSync, table: "principals" | "sessions"): string[] {
  return database.prepare("PRAGMA table_info(" + table + ")").all().map((row) => String(row.name))
}

test("完整 v1 数据库迁移后保留旧会话和非秘密运行环境", async (t) => {
  const { dataDir, start } = await fixture(t)
  const privateDir = join(dataDir, "private")
  const workspaceRoot = join(dataDir, "workspaces")
  const sessionId = randomUUID()
  const workspace = join(workspaceRoot, sessionId)
  await Promise.all([
    mkdir(privateDir, { recursive: true }),
    mkdir(workspace, { recursive: true }),
  ])

  const database = new DatabaseSync(join(privateDir, "product.sqlite"))
  try {
    database.exec(`
      CREATE TABLE principals (
        principal_id TEXT PRIMARY KEY,
        can_create INTEGER NOT NULL CHECK (can_create IN (0, 1)),
        can_read INTEGER NOT NULL CHECK (can_read IN (0, 1))
      ) STRICT;
      CREATE TABLE model_config_versions (
        config_id TEXT NOT NULL,
        version TEXT NOT NULL,
        config_json TEXT NOT NULL CHECK (json_valid(config_json)),
        status TEXT NOT NULL CHECK (status IN ('available', 'unavailable')),
        PRIMARY KEY (config_id, version)
      ) STRICT;
      CREATE TABLE system_prompt_versions (
        prompt_id TEXT NOT NULL,
        version TEXT NOT NULL,
        content_ref TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        content BLOB NOT NULL,
        PRIMARY KEY (prompt_id, version)
      ) STRICT;
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY,
        write_domain_ref TEXT NOT NULL UNIQUE,
        root_path TEXT NOT NULL UNIQUE,
        device TEXT NOT NULL,
        inode TEXT NOT NULL,
        UNIQUE (workspace_id, write_domain_ref),
        UNIQUE (device, inode)
      ) STRICT;
      CREATE TABLE environment_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL UNIQUE,
        principal_id TEXT NOT NULL REFERENCES principals(principal_id),
        workspace_id TEXT NOT NULL,
        write_domain_ref TEXT NOT NULL,
        model_config_id TEXT NOT NULL,
        model_version TEXT NOT NULL,
        prompt_id TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
        UNIQUE (snapshot_id, session_id, principal_id, workspace_id),
        FOREIGN KEY (workspace_id, write_domain_ref) REFERENCES workspaces(workspace_id, write_domain_ref),
        FOREIGN KEY (model_config_id, model_version) REFERENCES model_config_versions(config_id, version),
        FOREIGN KEY (prompt_id, prompt_version) REFERENCES system_prompt_versions(prompt_id, version)
      ) STRICT;
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL REFERENCES principals(principal_id),
        snapshot_id TEXT NOT NULL UNIQUE,
        host_session_ref TEXT NOT NULL UNIQUE,
        checkpoint_ref TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(workspace_id),
        created_at TEXT NOT NULL,
        latch_state TEXT NOT NULL DEFAULT 'released',
        grant_revision INTEGER NOT NULL CHECK (grant_revision > 0),
        UNIQUE (session_id, principal_id),
        FOREIGN KEY (snapshot_id, session_id, principal_id, workspace_id)
          REFERENCES environment_snapshots(snapshot_id, session_id, principal_id, workspace_id)
      ) STRICT;
      CREATE TABLE session_grants (
        session_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        grant_revision INTEGER NOT NULL CHECK (grant_revision > 0),
        can_read INTEGER NOT NULL CHECK (can_read IN (0, 1)),
        creation_authorization TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, grant_revision),
        FOREIGN KEY (session_id, principal_id) REFERENCES sessions(session_id, principal_id)
      ) STRICT;
      CREATE INDEX sessions_by_principal ON sessions(principal_id, created_at, session_id);
      PRAGMA user_version = 1;
    `)

    database.prepare("INSERT INTO principals VALUES (?, 1, 1)").run(deployment.principalId)
    database.prepare("INSERT INTO model_config_versions VALUES (?, ?, ?, ?)").run(
      "legacy-model",
      "1",
      JSON.stringify({ modelId: "legacy-model-id", baseUrl: "http://127.0.0.1:65534/v1" }),
      "available",
    )
    database.prepare("INSERT INTO system_prompt_versions VALUES (?, ?, ?, ?, ?)").run(
      "legacy-prompt",
      "1",
      "prompt-content",
      "legacy-digest",
      Buffer.from("旧系统提示词"),
    )
    database.prepare("INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)").run(
      sessionId,
      sessionId,
      workspace,
      "1",
      "2",
    )
    database.prepare("INSERT INTO environment_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "legacy-snapshot",
      sessionId,
      deployment.principalId,
      sessionId,
      sessionId,
      "legacy-model",
      "1",
      "legacy-prompt",
      "1",
      "{}",
    )
    database.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      sessionId,
      deployment.principalId,
      "legacy-snapshot",
      "host:" + sessionId,
      "root:" + sessionId,
      sessionId,
      "2025-01-02T03:04:05.000Z",
      "released",
      1,
    )
    database.prepare("INSERT INTO session_grants VALUES (?, ?, ?, ?, ?, ?)").run(
      sessionId,
      deployment.principalId,
      1,
      1,
      "legacy-creation-authorization",
      Date.now() + 10_000,
    )
  } finally {
    database.close()
  }

  const app = start()
  const opened = await open(app, sessionId)
  assert.equal(opened.statusCode, 200)
  assert.deepEqual(opened.json<SessionDetail>(), {
    sessionId,
    title: "新会话",
    createdAt: "2025-01-02T03:04:05.000Z",
    environment: { modelId: "legacy-model-id" },
    messages: [],
    runs: [],
  })

  const migrated = new DatabaseSync(join(privateDir, "product.sqlite"))
  try {
    assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 4)
    assert.deepEqual(
      migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => String(row.name)),
      ["messages", "principals", "runs", "sessions"],
    )
    assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), [])
    assert.deepEqual(
      { ...migrated.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) },
      {
        session_id: sessionId,
        principal_id: deployment.principalId,
        title: "新会话",
        created_at: "2025-01-02T03:04:05.000Z",
        model_id: "legacy-model-id",
        api_url: "http://127.0.0.1:65534/v1",
        workspace,
        host_session_ref: "host:" + sessionId,
        checkpoint_ref: "root:" + sessionId,
        can_read: 1,
      },
    )
  } finally {
    migrated.close()
  }
})

test("认证后按权限创建无秘密摘要，并从已提交记录打开", async (t) => {
  const { start, databasePath, workspaces } = await fixture(t)
  const app = start()

  const unauthenticated = await create(app, {}, { ...auth(), authorization: "" })
  assert.equal(unauthenticated.statusCode, 401)
  assert.equal(unauthenticated.headers["www-authenticate"], 'Basic realm="yagent-local"')
  assert.equal(unauthenticated.json<ProductError>().code, "unauthenticated")
  const crossOrigin = await create(app, {}, { ...auth(), origin: "http://other.invalid" })
  assert.equal(crossOrigin.statusCode, 403)
  assert.equal(crossOrigin.json<ProductError>().code, "authorization-denied")

  for (const payload of [{ principalId: "owner-b" }, { contextSelections: {} }, []]) {
    const invalid = await create(app, payload)
    assert.equal(invalid.statusCode, 400)
    assert.equal(invalid.json<ProductError>().code, "invalid-input")
  }
  assert.deepEqual(await list(app), [])

  const session = await createSession(app)
  assert.deepEqual(await list(app), [session])

  const database = new DatabaseSync(databasePath)
  try {
    database.prepare("UPDATE principals SET can_create = 0 WHERE principal_id = ?").run(deployment.principalId)
    const denied = await create(app)
    assert.equal(denied.statusCode, 403)
    assert.equal(denied.json<ProductError>().code, "authorization-denied")
    assert.deepEqual(await workspaces(), [session.sessionId])
    assert.deepEqual(await list(app), [session])
  } finally {
    database.close()
  }
})

test("sessions 插入失败时整体回滚，移除故障后可原子提交", async (t) => {
  const { start, databasePath, dataDir, workspaces } = await fixture(t)
  const app = start()
  const database = new DatabaseSync(databasePath)
  try {
    assert.deepEqual(
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => String(row.name)),
      ["messages", "principals", "runs", "sessions"],
    )
    assert.deepEqual(tableColumns(database, "principals"), [
      "principal_id",
      "can_create",
      "can_read",
    ])
    assert.deepEqual(tableColumns(database, "sessions"), [
      "session_id",
      "principal_id",
      "title",
      "created_at",
      "model_id",
      "api_url",
      "workspace",
      "host_session_ref",
      "checkpoint_ref",
      "can_read",
    ])
    const principal = database
      .prepare("SELECT * FROM principals WHERE principal_id = ?")
      .get(deployment.principalId)
    assert.ok(principal)
    assert.deepEqual(
      { ...principal },
      {
        principal_id: deployment.principalId,
        can_create: 1,
        can_read: 1,
      },
    )

    database.exec(`
      CREATE TRIGGER fail_session_creation BEFORE INSERT ON sessions
      BEGIN SELECT RAISE(ABORT, 'injected'); END;
    `)
    const failed = await create(app)
    assert.equal(failed.statusCode, 503)
    assert.equal(failed.json<ProductError>().code, "storage-unavailable")
    assert.deepEqual(await list(app), [])
    assert.equal(database.prepare("SELECT count(*) AS count FROM sessions").get()?.count, 0)
    assert.deepEqual(await workspaces(), [])

    database.exec("DROP TRIGGER fail_session_creation")
    const session = await createSession(app)
    const saved = database.prepare("SELECT * FROM sessions WHERE session_id = ?").get(session.sessionId)
    assert.ok(saved)
    assert.equal(saved.session_id, session.sessionId)
    assert.equal(saved.principal_id, deployment.principalId)
    assert.equal(saved.title, "新会话")
    assert.equal(saved.created_at, session.createdAt)
    assert.equal(saved.model_id, session.environment.modelId)
    assert.equal(saved.api_url, deployment.defaultModel.apiUrl)
    assert.equal(saved.workspace, join(dataDir, "workspaces", session.sessionId))
    assert.match(String(saved.host_session_ref), HOST_SESSION_REFERENCE_PATTERN)
    assert.match(String(saved.checkpoint_ref), CHECKPOINT_REFERENCE_PATTERN)
    assert.equal(saved.can_read, 1)
    assert.deepEqual(await workspaces(), [session.sessionId])
  } finally {
    database.close()
  }
})

test("提交和回滚同时失败后隔离连接，重启后无未提交会话", async (t) => {
  const { start, workspaces } = await fixture(t)
  const app = start()
  const exec = DatabaseSync.prototype.exec
  const failures = new Set(["COMMIT", "ROLLBACK"])
  // 其他 SQLite 操作仍使用真实连接，保留会话写入后的活动事务。
  DatabaseSync.prototype.exec = function (sql) {
    if (failures.delete(sql)) throw new Error("injected " + sql + " failure")
    exec.call(this, sql)
  }
  try {
    const failed = await create(app)
    assert.equal(failed.statusCode, 503)
    assert.equal(failed.json<ProductError>().code, "storage-unavailable")
    assert.equal(failures.size, 0)
    const [unconfirmedWorkspace] = await workspaces()
    assert.ok(unconfirmedWorkspace)
    for (const response of [
      await app.inject({ method: "GET", url: "/api/sessions", headers: auth() }),
      await open(app, unconfirmedWorkspace),
      await create(app),
    ]) {
      assert.equal(response.statusCode, 503)
      assert.equal(response.json<ProductError>().code, "storage-unavailable")
    }
  } finally {
    DatabaseSync.prototype.exec = exec
  }

  await app.close()
  const restarted = start()
  assert.deepEqual(await list(restarted), [])
  await createSession(restarted)
})

test("重启后保留旧模型，新会话使用当前默认模型，其他主体无法读取", async (t) => {
  const { start } = await fixture(t)
  let app = start()
  const original = await createSession(app, deployment.defaultModel.modelId)
  await app.close()

  const replacementModel = {
    modelId: "fixture-model-v2",
    apiUrl: "http://127.0.0.1:65535/v1",
    apiKey: "fixture-api-key-v2",
  }
  app = start({
    defaultModel: replacementModel,
  })
  const opened = await open(app, original.sessionId)
  assert.equal(opened.statusCode, 200)
  const detail = opened.json<SessionDetail>()
  assert.deepEqual(
    {
      sessionId: detail.sessionId,
      title: detail.title,
      createdAt: detail.createdAt,
      environment: detail.environment,
      messages: detail.messages,
      runs: detail.runs,
    },
    { ...original, messages: [], runs: [] },
  )
  const rotated = await createSession(app, replacementModel.modelId)
  assert.equal(original.environment.modelId, deployment.defaultModel.modelId)
  assert.equal(rotated.environment.modelId, replacementModel.modelId)
  assert.deepEqual(await list(app), [original, rotated])
  await app.close()

  app = start({ principalId: "owner-b" })
  const headers = auth("owner-b")
  assert.deepEqual(await list(app, headers), [])
  const hidden = await open(app, original.sessionId, headers)
  const missing = await open(app, randomUUID(), headers)
  assert.equal(hidden.statusCode, 404)
  assert.equal(missing.statusCode, 404)
  assert.deepEqual(hidden.json<ProductError>(), missing.json<ProductError>())
})
