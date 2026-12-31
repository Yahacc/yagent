import { randomUUID } from "node:crypto";
import type {
  CreateSessionRequest,
  CreateSessionResult,
  RuntimeSnapshot,
  SessionView,
} from "../../../contracts/session.ts";
import type { BuiltSnapshot } from "../agent-runtime/build-snapshot.ts";
import type { StartedHost } from "../../../pi-adaptor/host.ts";
import type { SessionStore } from "../../storage/session-store.ts";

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

/** 创建会话所需的依赖；测试通过替换其中一项注入受控失败点。 */
export interface CreateSessionDeps {
  /** 会话事实的唯一权威存储。 */
  store: Pick<SessionStore, "insertIfAbsent" | "findByRequestKey">;
  /** 运行环境装配；纯函数，不产生持久事实。 */
  runtime: { build(sessionId: string): BuiltSnapshot };
  /** PI 宿主启动；失败时必须自行清理已分配资源。 */
  host: { start(snapshot: RuntimeSnapshot): Promise<StartedHost> };
  /** 提交后回调；仅用于模拟提交已生效但响应丢失的受控场景。 */
  afterCommit?: () => void;
}

const REQUEST_KEY_MAX = 200;

/**
 * 创建会话或按稳定请求标识回读已提交会话。
 *
 * 顺序固定为：装配快照 → 启动宿主 → 单语句提交 → 释放宿主。
 * 提交前任一步失败都不会留下可见会话；提交成功后响应丢失时，同标识请求回读同一事实。
 */
export async function createSession(
  deps: CreateSessionDeps,
  request: CreateSessionRequest,
): Promise<CreateSessionResult> {
  const requestKey = request.requestKey?.trim() ?? "";
  if (!requestKey || requestKey.length > REQUEST_KEY_MAX) {
    throw new InvalidRequestError(`requestKey 必填且不超过 ${REQUEST_KEY_MAX} 个字符`);
  }

  const existing = deps.store.findByRequestKey(requestKey);
  if (existing) return { created: false, session: existing };

  const sessionId = randomUUID();
  const built = deps.runtime.build(sessionId);

  let started: StartedHost;
  try {
    started = await deps.host.start(built.snapshot);
  } catch (error) {
    // 宿主启动失败时目录可能已建立，但没有产品事实，用户看不到任何会话。
    throw error;
  }

  const view: SessionView = {
    sessionId,
    principalRef: built.snapshot.principalRef,
    status: "open",
    createdAt: new Date().toISOString(),
    snapshot: built.snapshot,
    snapshotDigest: built.digest,
    host: started.ref,
    checkpoint: started.checkpoint,
  };

  try {
    const inserted = deps.store.insertIfAbsent(view, requestKey);
    if (!inserted) {
      // 并发提交同标识时以先提交者为准，本次准备的宿主直接释放。
      const winner = deps.store.findByRequestKey(requestKey);
      if (!winner) throw new Error("同标识会话提交失败且无法回读");
      return { created: false, session: winner };
    }
  } finally {
    started.dispose();
  }

  // 宿主在提交后即释放；后续运行从已确认检查点重建。
  deps.afterCommit?.();
  return { created: true, session: view };
}

/** 读取已提交会话；不存在时明确失败，不凭空创建。 */
export function readSession(store: Pick<SessionStore, "get">, sessionId: string): SessionView {
  const session = store.get(sessionId);
  if (!session) throw new SessionNotFoundError(`会话 ${sessionId} 不存在`);
  return session;
}
