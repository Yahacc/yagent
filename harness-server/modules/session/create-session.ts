import { randomUUID } from "node:crypto";
import type {
  CreateSessionRequest,
  CreateSessionResult,
  SessionView,
} from "../../../contracts/session.ts";
import { digestOf } from "../agent-runtime/build-snapshot.ts";
import type { AgentRuntime, PreparedRun } from "../agent-runtime/runtime.ts";
import type { SessionStore, StoredSession } from "../../storage/session-store.ts";

/** 请求不合法：缺少稳定请求标识或字段超限。 */
export class InvalidRequestError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 400。 */
  readonly code = "INVALID_REQUEST";

  constructor(message: string) {
    super(message);
    this.name = "InvalidRequestError";
  }
}

/** 会话不存在：读取未提交或已清理的会话标识。 */
export class SessionNotFoundError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 404。 */
  readonly code = "NOT_FOUND";

  constructor(message: string) {
    super(message);
    this.name = "SessionNotFoundError";
  }
}

/** 快照与摘要不一致：库中被静默替换，拒绝把它当作同一运行环境。 */
export class SnapshotMismatchError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 500。 */
  readonly code = "SNAPSHOT_MISMATCH";

  constructor(message: string) {
    super(message);
    this.name = "SnapshotMismatchError";
  }
}

/** 创建会话所需的依赖。 */
export interface CreateSessionDeps {
  /** 会话事实的唯一权威存储。 */
  store: Pick<SessionStore, "insertIfAbsent" | "findByRequestKey" | "get">;
  /** 运行环境所有者：装配快照并驱动 PI 宿主。 */
  runtime: AgentRuntime;
}

const REQUEST_KEY_MAX = 200;

/**
 * 创建会话入口。
 *
 * 同一进程内按 `requestKey` 串行：并发同标识请求只会启动一个宿主，后到者等待首个结果，
 * 不产生第二个宿主或检查点。
 */
export function createSessionCreator(
  deps: CreateSessionDeps,
): (request: unknown) => Promise<CreateSessionResult> {
  const inflight = new Map<string, Promise<CreateSessionResult>>();

  return async function create(request: unknown): Promise<CreateSessionResult> {
    const requestKey = parseRequestKey(request);
    const running = inflight.get(requestKey);
    if (running) {
      const result = await running;
      // 同标识并发请求不重复建会话，回报同一会话并标明本次未新建。
      return { created: false, session: result.session };
    }
    const task = commitOrRead(deps, requestKey).finally(() => inflight.delete(requestKey));
    inflight.set(requestKey, task);
    return task;
  };
}

/** 读取已提交会话并核对快照摘要；不存在或摘要不符都明确失败。 */
export function readSession(store: Pick<SessionStore, "get">, sessionId: string): SessionView {
  const stored = store.get(sessionId);
  if (!stored) throw new SessionNotFoundError(`会话 ${sessionId} 不存在`);
  if (digestOf(stored.snapshot) !== stored.view.snapshot.digest) {
    throw new SnapshotMismatchError(`会话 ${sessionId} 的运行环境快照与摘要不一致`);
  }
  return stored.view;
}

/**
 * 执行一次创建，或在提交结果不确定时按请求标识回读。
 *
 * 顺序固定为：装配并启动运行环境 → 单语句提交 → 释放宿主。
 * 提交前失败删除本次会话目录；提交结果不确定时先回读产品事实再决定是否失败。
 */
async function commitOrRead(
  deps: CreateSessionDeps,
  requestKey: string,
): Promise<CreateSessionResult> {
  const existing = deps.store.findByRequestKey(requestKey);
  if (existing) return { created: false, session: existing.view };

  const prepared = await deps.runtime.prepare(randomUUID());
  const record: StoredSession = {
    view: publicViewOf(prepared),
    snapshot: prepared.snapshot,
    host: prepared.host.ref,
    requestKey,
  };

  let inserted: boolean;
  try {
    inserted = deps.store.insertIfAbsent(record);
  } catch (error) {
    const settled = deps.store.findByRequestKey(requestKey);
    if (settled?.view.sessionId === prepared.sessionId) {
      // 提交已生效、结果未确认：保留目录与 transcript，只释放宿主。
      deps.runtime.keep(prepared);
      return { created: true, session: settled.view };
    }
    deps.runtime.discard(prepared);
    if (settled) return { created: false, session: settled.view };
    throw error;
  }

  if (!inserted) {
    const winner = deps.store.findByRequestKey(requestKey);
    deps.runtime.discard(prepared);
    if (!winner) throw new Error("同标识会话提交失败且无法回读");
    return { created: false, session: winner.view };
  }

  // 宿主只在本次创建中使用；后续运行从已确认检查点重建。
  deps.runtime.keep(prepared);
  return { created: true, session: record.view };
}

/** 生成不暴露物理路径的公开视图。 */
function publicViewOf(prepared: PreparedRun): SessionView {
  return {
    sessionId: prepared.sessionId,
    principalRef: prepared.snapshot.principalRef,
    status: "open",
    createdAt: new Date().toISOString(),
    snapshot: {
      version: 1,
      modelRef: prepared.snapshot.modelRef,
      systemPrompt: prepared.snapshot.systemPrompt,
      digest: prepared.digest,
    },
    host: {
      adapter: prepared.host.ref.adapter,
      transcriptSessionId: prepared.host.ref.transcriptSessionId,
    },
    checkpoint: prepared.host.checkpoint,
  };
}

/** 校验请求形状：必须是对象且 `requestKey` 为 1–200 个字符的字符串。 */
function parseRequestKey(request: unknown): string {
  if (request === null || typeof request !== "object") {
    throw new InvalidRequestError("请求体必须是包含 requestKey 的对象");
  }
  const raw = (request as Partial<CreateSessionRequest>).requestKey;
  if (typeof raw !== "string") {
    throw new InvalidRequestError("requestKey 必须是字符串");
  }
  const requestKey = raw.trim();
  if (!requestKey || requestKey.length > REQUEST_KEY_MAX) {
    throw new InvalidRequestError(`requestKey 必填且不超过 ${REQUEST_KEY_MAX} 个字符`);
  }
  return requestKey;
}
