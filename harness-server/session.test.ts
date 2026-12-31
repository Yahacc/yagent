import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { CreateSessionResult, SessionView } from "../contracts/session.ts";
import { createHttpApp } from "./http/app.ts";
import { buildSnapshot } from "./modules/agent-runtime/build-snapshot.ts";
import { createAgentRuntime, type AgentRuntime } from "./modules/agent-runtime/runtime.ts";
import { createSessionCreator, readSession } from "./modules/session/create-session.ts";
import { startService, type RunningService } from "./service.ts";
import { openStorage } from "./storage/database.ts";
import { SessionStore } from "./storage/session-store.ts";
import { acquireWriterLease, WriterLeaseError } from "./storage/writer-lease.ts";

const MODEL = { id: "test-model", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1" };

/** 会话测试不涉及运行，占位依赖在调用时明确失败。 */
const unusedRuns = {
  accept(): never {
    throw new Error("运行入口未在此测试中使用");
  },
  execute(): Promise<never> {
    return Promise.reject(new Error("运行入口未在此测试中使用"));
  },
  get(): null {
    return null;
  },
};

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "yagent-test-"));
}

function testService(dataDir: string): Promise<RunningService> {
  return startService({ dataDir, principalRef: "local", modelRef: MODEL, systemPrompt: "", port: 0 });
}

async function post(baseUrl: string, requestKey: unknown) {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestKey }),
  });
  return { status: response.status, body: (await response.json()) as CreateSessionResult };
}

async function open(baseUrl: string, sessionId: string) {
  const response = await fetch(`${baseUrl}/api/sessions/${sessionId}`);
  return { status: response.status, body: (await response.json()) as SessionView };
}

test("创建后立即打开的是同一完整会话", async () => {
  const dataDir = tempDir();
  const service = await testService(dataDir);
  try {
    const created = await post(service.url, "req-1");
    assert.equal(created.status, 201);
    assert.equal(created.body.created, true);
    const view = created.body.session;

    const response = await fetch(`${service.url}/api/sessions/${view.sessionId}`);
    const raw = await response.text();
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(raw), view);
    // 公开视图只含当前验收需要的事实，新增字段必须有真实消费者。
    assert.deepEqual(Object.keys(view).sort(), [
      "checkpoint",
      "host",
      "principalRef",
      "sessionId",
      "snapshot",
    ]);
    assert.deepEqual(Object.keys(view.snapshot).sort(), ["digest", "modelRef"]);
    assert.equal(view.snapshot.digest.length, 64);
    assert.equal(view.host.transcriptSessionId, view.checkpoint.transcriptSessionId);
    assert.equal(view.snapshot.modelRef.id, MODEL.id);
    // 公开视图不得暴露数据目录或会话工作区等物理路径。
    assert.equal(raw.includes(dataDir), false);
    assert.equal(raw.includes("workspaceDir"), false);

    const replayed = await post(service.url, "req-1");
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.created, false);
    assert.equal(replayed.body.session.sessionId, view.sessionId);
  } finally {
    await service.close();
  }
});

test("请求校验失败返回 400 而不是内部错误", async () => {
  const dataDir = tempDir();
  const service = await testService(dataDir);
  try {
    const cases: unknown[] = [123, null, "", "   ", "x".repeat(201), { requestKey: 42 }];
    for (const requestKey of cases) {
      const response = await post(service.url, requestKey);
      assert.equal(response.status, 400, `requestKey=${JSON.stringify(requestKey)}`);
    }
  } finally {
    await service.close();
  }
});

test("快照装配、宿主初始化、提交失败都不留下可见会话", async () => {
  const dataDir = tempDir();
  const storage = openStorage(dataDir);
  const store = new SessionStore(storage.db);
  const healthyRuntime = createAgentRuntime({
    principalRef: "local",
    modelRef: MODEL,
    systemPrompt: "",
    dataDir,
  });

  const failingRuntime: AgentRuntime = {
    async prepare() {
      throw new Error("snapshot failed");
    },
    keep() {},
    discard() {},
    startRun() {
      return Promise.reject(new Error("snapshot failed"));
    },
    recheck() {},
  };

  let failCommit = true;
  const cases: Array<{ name: string; create: ReturnType<typeof createSessionCreator> }> = [
    {
      name: "快照装配失败",
      create: createSessionCreator({ store, runtime: failingRuntime }),
    },
    {
      name: "宿主初始化失败",
      create: createSessionCreator({
        store,
        runtime: {
          async prepare(sessionId: string) {
            buildSnapshot({ principalRef: "local", modelRef: MODEL, systemPrompt: "", dataDir }, sessionId);
            throw new Error("host failed");
          },
          keep() {},
          discard() {},
        },
      }),
    },
    {
      name: "提交失败",
      create: createSessionCreator({
        store: {
          findByRequestKey: (key) => store.findByRequestKey(key),
          get: (id) => store.get(id),
          insertIfAbsent(record) {
            if (failCommit) {
              failCommit = false;
              throw new Error("commit failed");
            }
            return store.insertIfAbsent(record);
          },
        },
        runtime: healthyRuntime,
      }),
    },
  ];

  try {
    for (const item of cases) {
      const app = createHttpApp({
        create: (request) => item.create(request),
        open: (id) => readSession(store, id),
        runs: unusedRuns,
      });
      await app.listen({ port: 0, host: "127.0.0.1" });
      const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
      try {
        const failed = await post(url, `req-${item.name}`);
        assert.ok(failed.status >= 500, `${item.name} 应失败`);
      } finally {
        await app.close();
      }
      // 内部核对：失败路径不留下孤儿会话目录。
      const sessionsDir = path.join(dataDir, "sessions");
      assert.deepEqual(existsSync(sessionsDir) ? readdirSync(sessionsDir) : [], [], `${item.name} 留下会话目录`);
    }

    // 任一点失败都没有提交事实：同一请求标识在健康依赖下仍会新建会话。
    const healthyCreate = createSessionCreator({ store, runtime: healthyRuntime });
    for (const item of cases) {
      const retried = await healthyCreate({ requestKey: `req-${item.name}` });
      assert.equal(retried.created, true, `${item.name} 失败后不得留下已提交事实`);
    }
  } finally {
    storage.close();
  }
});

test("响应在提交后丢失时，按原请求回读同一会话", async () => {
  const dataDir = tempDir();
  const storage = openStorage(dataDir);
  const store = new SessionStore(storage.db);
  const runtime = createAgentRuntime({
    principalRef: "local",
    modelRef: MODEL,
    systemPrompt: "",
    dataDir,
  });
  const create = createSessionCreator({ store, runtime });
  const app = createHttpApp({ create, open: (id) => readSession(store, id), runs: unusedRuns });
  let loseNextResponse = true;
  app.addHook("onSend", async (request, reply, payload) => {
    if (loseNextResponse && request.method === "POST" && request.url === "/api/sessions") {
      loseNextResponse = false;
      // 业务提交已完成；在响应离开前断开连接，模拟客户端确认丢失。
      reply.raw.socket?.destroy();
    }
    return payload;
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    await assert.rejects(post(url, "req-lost"));

    const replayed = await post(url, "req-lost");
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.created, false);
    const opened = await open(url, replayed.body.session.sessionId);
    assert.equal(opened.status, 200);
    assert.equal(opened.body.checkpoint.transcriptSessionId, replayed.body.session.host.transcriptSessionId);

    const again = await post(url, "req-lost");
    assert.equal(again.body.session.sessionId, replayed.body.session.sessionId);
  } finally {
    await app.close();
    storage.close();
  }
});

test("并发同请求标识只产生一个会话和一个宿主", async () => {
  const dataDir = tempDir();
  const service = await testService(dataDir);
  try {
    const results = await Promise.all([
      post(service.url, "req-concurrent"),
      post(service.url, "req-concurrent"),
    ]);
    const ids = new Set(results.map((item) => item.body.session.sessionId));
    assert.equal(ids.size, 1);
    assert.equal(results.filter((item) => item.body.created).length, 1);
    assert.equal((await open(service.url, [...ids][0])).status, 200);
  } finally {
    await service.close();
  }
});

test("第二个写入者不能进入可写状态，首个进程继续可用", async () => {
  const dataDir = tempDir();
  const service = await testService(dataDir);
  try {
    const main = fileURLToPath(new URL("./main.ts", import.meta.url));
    const second = spawnSync(process.execPath, [main], {
      encoding: "utf8",
      timeout: 20_000,
      env: {
        ...process.env,
        PORT: "0",
        YAGENT_DATA_DIR: dataDir,
        YAGENT_MODEL: "test-model",
        YAGENT_API_URL: "http://127.0.0.1:1/v1",
      },
    });
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /写互斥/);

    const created = await post(service.url, "req-after-second");
    assert.equal(created.status, 201);
    assert.equal((await open(service.url, created.body.session.sessionId)).status, 200);
  } finally {
    await service.close();
  }
});

test("写互斥租约不可判定时拒绝接管", async () => {
  const dataDir = tempDir();
  const file = path.join(dataDir, "writer.lock");

  writeFileSync(file, '{"instanceId":"x","pid":', "utf8");
  assert.throws(() => acquireWriterLease(dataDir), WriterLeaseError);

  writeFileSync(
    file,
    JSON.stringify({ instanceId: "other", pid: process.pid, startedAt: new Date().toISOString() }),
    "utf8",
  );
  assert.throws(() => acquireWriterLease(dataDir), WriterLeaseError);

  // 确认旧进程已失效后允许接管，并能在释放后再次取得。
  writeFileSync(
    file,
    JSON.stringify({ instanceId: "dead", pid: 4_000_000, startedAt: new Date().toISOString() }),
    "utf8",
  );
  const lease = acquireWriterLease(dataDir);
  lease.release();
  const again = acquireWriterLease(dataDir);
  again.release();
});

test("旧部署数据拒绝写入，本服务库重启后可重开且不重复", async () => {
  const legacyDir = tempDir();
  mkdirSync(path.join(legacyDir, "private"), { recursive: true });
  const legacy = new DatabaseSync(path.join(legacyDir, "private", "product.sqlite"));
  legacy.exec("CREATE TABLE product_sessions (id TEXT PRIMARY KEY)");
  legacy.close();
  await assert.rejects(testService(legacyDir), /旧版部署数据|拒绝/);

  const foreignDir = tempDir();
  const foreign = new DatabaseSync(path.join(foreignDir, "yagent.db"));
  foreign.exec("CREATE TABLE foreign_table (id INTEGER PRIMARY KEY)");
  foreign.close();
  await assert.rejects(testService(foreignDir), /无法识别|不匹配/);

  const dataDir = tempDir();
  const first = await testService(dataDir);
  const created = await post(first.url, "req-restart");
  await first.close();

  const second = await testService(dataDir);
  try {
    const reopened = await open(second.url, created.body.session.sessionId);
    assert.equal(reopened.status, 200);
    assert.equal(
      reopened.body.checkpoint.transcriptSessionId,
      created.body.session.checkpoint.transcriptSessionId,
    );
    assert.equal(reopened.body.snapshot.digest, created.body.session.snapshot.digest);

    const replayed = await post(second.url, "req-restart");
    assert.equal(replayed.body.created, false);
    assert.equal(replayed.body.session.sessionId, created.body.session.sessionId);
  } finally {
    await second.close();
  }
});
