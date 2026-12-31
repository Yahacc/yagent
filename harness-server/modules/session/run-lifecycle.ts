import { createHash, randomUUID } from "node:crypto";
import type { CreateRunRequest, RunView } from "../../../contracts/run.ts";
import type { RuntimeSnapshot } from "../../../contracts/session.ts";
import type { AgentRuntime } from "../agent-runtime/runtime.ts";
import type { RunStore } from "../../storage/run-store.ts";
import type { SessionStore } from "../../storage/session-store.ts";
import { SessionNotFoundError } from "./create-session.ts";
import { normalizeRequestKey, REQUEST_KEY_MAX } from "./request-key.ts";

/** 请求不合法：缺少稳定标识、文本为空或超出长度上限。 */
export class InvalidRunRequestError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 400。 */
  readonly code = "INVALID_RUN_REQUEST";

  constructor(message: string) {
    super(message);
    this.name = "InvalidRunRequestError";
  }
}

/** 同请求标识换正文：拒绝按旧结果回应，避免静默吞掉新输入。 */
export class RunRequestConflictError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 409。 */
  readonly code = "RUN_REQUEST_CONFLICT";

  constructor(message: string) {
    super(message);
    this.name = "RunRequestConflictError";
  }
}

/** 会话已有活动运行：门闩拒绝新运行，并给出当前运行标识。 */
export class RunInProgressError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 409。 */
  readonly code = "RUN_IN_PROGRESS";
  /** 当前活动运行标识，便于调用方查询或等待。 */
  readonly activeRunId: string;

  constructor(activeRunId: string) {
    super(`会话已有活动运行 ${activeRunId}，拒绝并发提交`);
    this.name = "RunInProgressError";
    this.activeRunId = activeRunId;
  }
}

/** 已受理、待执行的运行。 */
export interface AcceptedRun {
  /** 运行标识；同时作为流中助手消息与已提交助手消息的标识。 */
  runId: string;
  /** 所属会话标识。 */
  sessionId: string;
  /** 锁定的运行环境快照。 */
  snapshot: RuntimeSnapshot;
  /** 用户文本输入，作为已提交用户消息正文。 */
  text: string;
}

/** 受理结果：新建运行，或同请求回读到既有运行。 */
export type AcceptOutcome = { existing: RunView } | { accepted: AcceptedRun };

/** 运行用例依赖。 */
export interface RunDeps {
  /** 会话事实读取。 */
  sessions: Pick<SessionStore, "get">;
  /** 运行与消息存储。 */
  runs: RunStore;
  /** 运行环境所有者。 */
  runtime: AgentRuntime;
}

const TEXT_MAX = 8_000;

/**
 * 受理一次运行。
 *
 * 顺序固定为：校验请求 → 同请求回读 → 复核锁定环境 → 原子受理（门闩）。
 * 回读先于复核：已提交的同一请求必须继续返回原结果，即使环境此后失效。
 */
export function acceptRun(
  deps: Pick<RunDeps, "sessions" | "runs" | "runtime">,
  sessionId: string,
  request: unknown,
): AcceptOutcome {
  const parsed = parseRunRequest(request);
  const session = deps.sessions.get(sessionId);
  if (!session) throw new SessionNotFoundError(`会话 ${sessionId} 不存在`);

  const textHash = hashOf(parsed.text);
  const existing = deps.runs.findByRequestKey(sessionId, parsed.requestKey);
  if (existing && deps.runs.textHashOf(sessionId, parsed.requestKey) === textHash) {
    return { existing };
  }
  if (existing) {
    throw new RunRequestConflictError(
      `请求标识 ${parsed.requestKey} 已用于不同正文的运行 ${existing.runId}`,
    );
  }

  deps.runtime.recheck(session.snapshot, session.view.snapshot.digest);

  const runId = randomUUID();
  const result = deps.runs.accept({
    runId,
    sessionId,
    requestKey: parsed.requestKey,
    textHash,
    createdAt: new Date().toISOString(),
  });
  if (result.accepted) {
    return { accepted: { runId, sessionId, snapshot: session.snapshot, text: parsed.text } };
  }
  if (result.reason === "same-request") return { existing: result.existing };
  throw new RunInProgressError(result.activeRunId);
}

/**
 * 执行已受理运行并结算。
 *
 * 成功时在一次事务中提交用户输入、助手回复、成功终态与已确认检查点；
 * 失败时只提交最小失败终态，会话保留最近一次已确认检查点。
 */
export async function executeRun(
  deps: Pick<RunDeps, "runs" | "runtime">,
  input: AcceptedRun,
  onDelta: (delta: string) => void,
): Promise<RunView> {
  try {
    const result = await deps.runtime.startRun(input.snapshot, input.text, onDelta);
    const confirmedAt = result.checkpoint.confirmedAt;
    const now = new Date().toISOString();
    deps.runs.succeed({
      runId: input.runId,
      sessionId: input.sessionId,
      messages: [
        { messageId: `${input.runId}-user`, role: "user", text: input.text, createdAt: now },
        { messageId: input.runId, role: "assistant", text: result.text, createdAt: now },
      ],
      checkpoint: result.checkpoint,
      checkpointId: checkpointIdOf(result.checkpoint.transcriptSessionId, confirmedAt),
      finishedAt: now,
    });
  } catch (error) {
    deps.runs.fail(input.runId, "RUN_FAILED", new Date().toISOString());
    throw error;
  }

  const view = deps.runs.get(input.runId);
  if (!view) throw new Error("运行结算后无法回读明细");
  return view;
}

/** 校验运行请求形状与长度；不合法一律在受理前拒绝。 */
function parseRunRequest(request: unknown): CreateRunRequest {
  if (request === null || typeof request !== "object") {
    throw new InvalidRunRequestError("请求体必须是包含 requestKey 与 text 的对象");
  }
  const { text } = request as Partial<CreateRunRequest>;
  const requestKey = normalizeRequestKey((request as Partial<CreateRunRequest>).requestKey);
  if (!requestKey) {
    throw new InvalidRunRequestError(`requestKey 必填且不超过 ${REQUEST_KEY_MAX} 个字符`);
  }
  if (typeof text !== "string") {
    throw new InvalidRunRequestError("text 必须是字符串");
  }
  if (!text.trim() || text.length > TEXT_MAX) {
    throw new InvalidRunRequestError(`text 必填且不超过 ${TEXT_MAX} 个字符`);
  }
  return { requestKey, text };
}

/** 计算输入摘要，用于同标识换正文的冲突判定。 */
function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 由宿主会话与确认时间派生稳定公开检查点标识。 */
function checkpointIdOf(transcriptSessionId: string, confirmedAt: string): string {
  return createHash("sha256").update(`${transcriptSessionId}:${confirmedAt}`).digest("hex").slice(0, 16);
}

