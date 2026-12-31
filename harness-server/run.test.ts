import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { RunView } from "../contracts/run.ts";
import type { CreateSessionResult } from "../contracts/session.ts";
import { startService, type RunningService } from "./service.ts";

const MODEL_ID = process.env.YAGENT_MODEL ?? "";
const API_URL = process.env.YAGENT_API_URL ?? "";
const skip = !MODEL_ID || !API_URL;

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "yagent-run-"));
}

async function startRealService(dataDir: string): Promise<RunningService> {
  return startService({
    dataDir,
    principalRef: "local",
    modelRef: { id: MODEL_ID, api: "openai-completions", baseUrl: API_URL },
    systemPrompt: "你是测试助手，回答简短。",
    port: 0,
  });
}

async function createSession(baseUrl: string, requestKey: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestKey }),
  });
  const body = (await response.json()) as CreateSessionResult;
  assert.equal(response.status, 201);
  return body.session.sessionId;
}

/**
 * 逐个交付 UI Message Stream v1 片段。
 *
 * `[DONE]` 是协议终止帧而不是片段，遇到即结束，不交给回调。
 */
async function readUiParts(
  response: Response,
  onPart: (part: Record<string, unknown>) => void | Promise<void>,
): Promise<void> {
  assert.equal(response.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  const reader = response.body?.getReader();
  assert.ok(reader);
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const line = frame.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") return;
      await onPart(JSON.parse(payload) as Record<string, unknown>);
    }
  }
}

/** 收集全部片段，供只关心最终序列的用例使用。 */
async function readUiStream(response: Response): Promise<Array<Record<string, unknown>>> {
  const parts: Array<Record<string, unknown>> = [];
  await readUiParts(response, (part) => {
    parts.push(part);
  });
  return parts;
}

async function openRun(baseUrl: string, runId: string): Promise<RunView> {
  const response = await fetch(`${baseUrl}/api/runs/${runId}`);
  assert.equal(response.status, 200);
  return (await response.json()) as RunView;
}

test("真实模型运行以 UI Message Stream v1 增量呈现并提交成功终态", { skip }, async () => {
  const dataDir = tempDir();
  const service = await startRealService(dataDir);
  try {
    const sessionId = await createSession(service.url, "s-1");
    const response = await fetch(`${service.url}/api/sessions/${sessionId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey: "r-1", text: "只回复两个字：收到" }),
    });
    assert.equal(response.status, 200);
    const parts = await readUiStream(response);
    const start = parts.find((part) => part.type === "start");
    assert.ok(start);
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => String(part.delta))
      .join("");
    assert.ok(text.trim().length > 0);
    assert.equal(parts.at(-1)?.type, "finish");

    const runId = String(start.messageId);
    const run = await openRun(service.url, runId);
    // 运行明细只含已提交事实，新增字段必须有真实消费者。
    assert.deepEqual(Object.keys(run).sort(), ["checkpoint", "messages", "runId", "status"]);
    assert.deepEqual(Object.keys(run.messages[0]).sort(), ["messageId", "role", "text"]);
    assert.equal(run.status, "succeeded");
    assert.equal(run.messages.length, 2);
    assert.deepEqual(
      run.messages.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.equal(run.messages[0].text, "只回复两个字：收到");
    assert.equal(run.messages[1].text, text);
    // 流中声明的是助手消息标识，必须与已提交的助手消息一致。
    assert.equal(run.messages[1].messageId, runId);
    assert.match(run.checkpoint?.checkpointId ?? "", /^[0-9a-f]{16}$/);

    const raw = JSON.stringify(run);
    assert.equal(raw.includes(dataDir), false);
    assert.equal(raw.includes("transcript"), false);
    assert.equal(raw.includes("workspaceDir"), false);

    const replayed = await fetch(`${service.url}/api/sessions/${sessionId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey: "r-1", text: "只回复两个字：收到" }),
    });
    assert.equal(replayed.status, 200);
    assert.equal((await replayed.json() as RunView).runId, run.runId);

    const conflicting = await fetch(`${service.url}/api/sessions/${sessionId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey: "r-1", text: "换了正文" }),
    });
    assert.equal(conflicting.status, 409);
    assert.equal(((await conflicting.json()) as { error: string }).error, "RUN_REQUEST_CONFLICT");
  } finally {
    await service.close();
  }
});

test("运行环境复核失败时受理前拒绝且不创建运行", { skip }, async () => {
  const dataDir = tempDir();
  const service = await startRealService(dataDir);
  try {
    const sessionId = await createSession(service.url, "s-2");
    await service.close();

    // 直接替换库中快照内容，制造与摘要不一致的锁定环境。
    const db = new DatabaseSync(path.join(dataDir, "yagent.db"));
    db.prepare("UPDATE sessions SET snapshot_json = ? WHERE id = ?").run(
      JSON.stringify({ version: 1, principalRef: "local", modelRef: { id: "tampered", api: "x", baseUrl: "http://127.0.0.1:1/v1" }, systemPrompt: "", workspaceDir: "x", agentDir: "y", transcriptDir: "z" }),
      sessionId,
    );
    db.close();

    const restarted = await startRealService(dataDir);
    try {
      const response = await fetch(`${restarted.url}/api/sessions/${sessionId}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestKey: "r-2", text: "你好" }),
      });
      assert.equal(response.status, 409);
      assert.equal(((await response.json()) as { error: string }).error, "RUN_ENV_UNAVAILABLE");
    } finally {
      await restarted.close();
    }
  } finally {
    await service.close().catch(() => {});
  }
});

test("运行结算前消息与检查点不可见，结算后同一次可见", { skip }, async () => {
  const dataDir = tempDir();
  const service = await startRealService(dataDir);
  try {
    const sessionId = await createSession(service.url, "s-3");
    const response = await fetch(`${service.url}/api/sessions/${sessionId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey: "r-3", text: "数到三，用顿号分隔" }),
    });
    let runId = "";
    let observedRunning: RunView | undefined;
    await readUiParts(response, async (part) => {
      // 收到消息开始即可观察结算前的运行状态，此时产品消息必须还不可见。
      if (part.type === "start" && typeof part.messageId === "string") {
        runId = part.messageId;
        observedRunning = await openRun(service.url, runId);
      }
    });

    assert.ok(observedRunning);
    assert.equal(observedRunning.status, "running");
    assert.deepEqual(observedRunning.messages, []);
    assert.equal(observedRunning.checkpoint, undefined);

    const settled = await openRun(service.url, runId);
    assert.equal(settled.status, "succeeded");
    assert.equal(settled.messages.length, 2);
    assert.ok(settled.checkpoint);
  } finally {
    await service.close();
  }
});

test("同一会话第二条运行被活动门闩拒绝", { skip }, async () => {
  const dataDir = tempDir();
  const service = await startRealService(dataDir);
  try {
    const sessionId = await createSession(service.url, "s-4");
    const first = await fetch(`${service.url}/api/sessions/${sessionId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey: "r-4a", text: "写一句十来个字的话" }),
    });

    // 收到消息开始即表示首个运行已受理、门闩已占；此时才提交第二条。
    let runId = "";
    let markStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const streamed = readUiParts(first, (part) => {
      if (part.type === "start" && typeof part.messageId === "string") {
        runId = part.messageId;
        markStarted();
      }
    });
    await started;

    const second = await fetch(`${service.url}/api/sessions/${sessionId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey: "r-4b", text: "第二条" }),
    });
    assert.equal(second.status, 409);
    const conflict = (await second.json()) as { error: string; message: string };
    assert.equal(conflict.error, "RUN_IN_PROGRESS");
    assert.match(conflict.message, /r-4b|活动运行/);

    // 等首个运行结算，确保门闩释放。
    await streamed;
    const settled = await openRun(service.url, runId);
    assert.equal(settled.status, "succeeded");
  } finally {
    await service.close();
  }
});
