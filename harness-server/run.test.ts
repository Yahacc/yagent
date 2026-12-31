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

/** 解析 UI Message Stream v1 的 SSE 片段。 */
async function readUiStream(response: Response): Promise<Array<Record<string, unknown>>> {
  assert.equal(response.headers.get("x-vercel-ai-ui-message-stream"), "v1");
  const reader = response.body?.getReader();
  assert.ok(reader);
  const decoder = new TextDecoder();
  let buffer = "";
  const parts: Array<Record<string, unknown>> = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const line = frame.trim();
      if (!line.startsWith("data:")) continue;
      parts.push(JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
    }
  }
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

    const run = await openRun(service.url, String(start.messageId));
    assert.equal(run.status, "succeeded");
    assert.equal(run.messages.length, 1);
    assert.equal(run.messages[0].text, text);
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
    const reader = response.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    let buffer = "";
    let runId = "";
    let observedRunning: RunView | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const line = frame.trim();
        if (!line.startsWith("data:")) continue;
        const part = JSON.parse(line.slice(5).trim()) as { type: string; messageId?: string };
        if (part.type === "start" && part.messageId) {
          runId = part.messageId;
          observedRunning = await openRun(service.url, runId);
        }
      }
    }

    assert.ok(observedRunning);
    assert.equal(observedRunning.status, "running");
    assert.deepEqual(observedRunning.messages, []);
    assert.equal(observedRunning.checkpoint, undefined);

    const settled = await openRun(service.url, runId);
    assert.equal(settled.status, "succeeded");
    assert.equal(settled.messages.length, 1);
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

    // 首个运行受理后即可观察门闩；轮询运行明细直到出现 running。
    let runId = "";
    const reader = first.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    let buffer = "";
    while (!runId) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const line = frame.trim();
        if (!line.startsWith("data:")) continue;
        const part = JSON.parse(line.slice(5).trim()) as { type: string; messageId?: string };
        if (part.type === "start" && part.messageId) runId = part.messageId;
      }
    }
    assert.ok(runId);

    const second = await fetch(`${service.url}/api/sessions/${sessionId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestKey: "r-4b", text: "第二条" }),
    });
    assert.equal(second.status, 409);
    const conflict = (await second.json()) as { error: string; message: string };
    assert.equal(conflict.error, "RUN_IN_PROGRESS");
    assert.match(conflict.message, /r-4b|活动运行/);

    while (!(await reader.read()).done) {
      // 等待首个运行结束，确保门闩释放。
    }
    const settled = await openRun(service.url, runId);
    assert.equal(settled.status, "succeeded");
  } finally {
    await service.close();
  }
});
