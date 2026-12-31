import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { CreateSessionResult, SessionView } from "../contracts/session.ts";
import { createHttpApp } from "./http/app.ts";
import { buildSnapshot } from "./modules/agent-runtime/build-snapshot.ts";
import { createSession, readSession } from "./modules/session/create-session.ts";
import { startService, type RunningService } from "./service.ts";
import { openStorage } from "./storage/database.ts";
import { SessionStore } from "./storage/session-store.ts";
import { startHost } from "../pi-adaptor/host.ts";

const MODEL = { id: "test-model", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1" };

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "yagent-test-"));
}

function testService(dataDir: string): Promise<RunningService> {
  return startService({ dataDir, principalRef: "local", modelRef: MODEL, systemPrompt: "", port: 0 });
}

async function post(baseUrl: string, requestKey: string) {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestKey }),
  });
  return { status: response.status, body: (await response.json()) as CreateSessionResult };
}

async function get(baseUrl: string, sessionId: string) {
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

    const opened = await get(service.url, view.sessionId);
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.body, view);
    assert.equal(opened.body.snapshot.principalRef, "local");
    assert.equal(opened.body.host.transcriptSessionId, opened.body.checkpoint.transcriptSessionId);
    assert.equal(opened.body.checkpoint.entryCount, 0);
    assert.ok(existsSync(opened.body.snapshot.workspaceDir));

    const replayed = await post(service.url, "req-1");
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.created, false);
    assert.equal(replayed.body.session.sessionId, view.sessionId);
  } finally {
    await service.close();
  }
});

test("快照装配、宿主初始化、提交失败都不留下可见会话", async () => {
  const cases: Array<{ name: string; deps: (store: SessionStore) => Parameters<typeof createSession>[0] }> = [
    {
      name: "快照装配失败",
      deps: (store) => ({
        store,
        runtime: {
          build() {
            throw new Error("snapshot failed");
          },
        },
        host: { start: startHost },
      }),
    },
    {
      name: "宿主初始化失败",
      deps: (store) => ({
        store,
        runtime: { build: (id: string) => buildSnapshot({ principalRef: "local", modelRef: MODEL, systemPrompt: "", dataDir: tempDir() }, id) },
        host: {
          async start() {
            throw new Error("host failed");
          },
        },
      }),
    },
    {
      name: "提交失败",
      deps: (store) => ({
        store: {
          findByRequestKey: () => null,
          insertIfAbsent() {
            throw new Error("commit failed");
          },
        },
        runtime: { build: (id: string) => buildSnapshot({ principalRef: "local", modelRef: MODEL, systemPrompt: "", dataDir: tempDir() }, id) },
        host: { start: startHost },
      }),
    },
  ];

  for (const item of cases) {
    const dataDir = tempDir();
    const storage = openStorage(dataDir);
    const store = new SessionStore(storage.db);
    const app = createHttpApp({
      create: (request) => createSession(item.deps(store), request),
      read: (id) => readSession(store, id),
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    try {
      const failed = await post(url, `req-${item.name}`);
      assert.ok(failed.status >= 500, `${item.name} 应失败`);
      assert.equal(store.count(), 0, `${item.name} 不得留下会话事实`);
      const missing = await get(url, "any-id");
      assert.equal(missing.status, 404, `${item.name} 后不应存在可见会话`);
    } finally {
      await app.close();
      store.close();
    }
  }
});

test("提交已生效但响应丢失时按原请求回读同一会话", async () => {
  const dataDir = tempDir();
  const storage = openStorage(dataDir);
  const store = new SessionStore(storage.db);
  let loseResponse = true;
  const app = createHttpApp({
    create: (request) =>
      createSession(
        {
          store,
          runtime: {
            build: (id: string) =>
              buildSnapshot({ principalRef: "local", modelRef: MODEL, systemPrompt: "", dataDir }, id),
          },
          host: { start: startHost },
          afterCommit: () => {
            if (loseResponse) {
              loseResponse = false;
              throw new Error("response lost");
            }
          },
        },
        request,
      ),
    read: (id) => readSession(store, id),
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  try {
    const lost = await post(url, "req-lost");
    assert.equal(lost.status, 500);
    assert.equal(store.count(), 1);

    const replayed = await post(url, "req-lost");
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.created, false);
    assert.equal(store.count(), 1);

    const opened = await get(url, replayed.body.session.sessionId);
    assert.equal(opened.status, 200);
    assert.equal(
      opened.body.host.transcriptSessionId,
      replayed.body.session.checkpoint.transcriptSessionId,
    );
  } finally {
    await app.close();
    store.close();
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
    assert.equal((await get(service.url, created.body.session.sessionId)).status, 200);
  } finally {
    await service.close();
  }
});

test("旧库拒绝写入，本服务库重启后可重开且不重复", async () => {
  const legacyDir = tempDir();
  const foreign = new DatabaseSync(path.join(legacyDir, "yagent.db"));
  foreign.exec("CREATE TABLE foreign_table (id INTEGER PRIMARY KEY)");
  foreign.close();
  writeFileSync(path.join(legacyDir, "foreign.marker"), "legacy", "utf8");
  await assert.rejects(testService(legacyDir), /拒绝|不匹配|无法识别/);

  const dataDir = tempDir();
  const first = await testService(dataDir);
  const created = await post(first.url, "req-restart");
  await first.close();

  const second = await testService(dataDir);
  try {
    const reopened = await get(second.url, created.body.session.sessionId);
    assert.equal(reopened.status, 200);
    assert.equal(reopened.body.checkpoint.transcriptSessionId, created.body.session.checkpoint.transcriptSessionId);
    assert.equal(reopened.body.snapshotDigest, created.body.session.snapshotDigest);

    const replayed = await post(second.url, "req-restart");
    assert.equal(replayed.body.created, false);
    assert.equal(replayed.body.session.sessionId, created.body.session.sessionId);
    assert.equal(second.store.count(), 1);
  } finally {
    await second.close();
  }
});
