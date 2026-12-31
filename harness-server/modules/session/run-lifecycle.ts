import { createHash, randomUUID } from "node:crypto";
import type { CreateRunRequest, RunView } from "../../../contracts/run.ts";
import type { RuntimeSnapshot } from "../../../contracts/session.ts";
import { assertModelRef, digestOf } from "../agent-runtime/build-snapshot.ts";
import type { AgentRuntime } from "../agent-runtime/runtime.ts";
import type { RunStore } from "../../storage/run-store.ts";
import type { SessionStore } from "../../storage/session-store.ts";
import { SessionNotFoundError } from "./create-session.ts";

/** 请求不合法：缺少稳定标识、文本为空或超出长度上限。 */
export class InvalidRunRequestError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 400。 */
  readonly code = "INVALID_RUN_REQUEST";

  constructor(message: string) {
    super(message);
    this.name = "InvalidRunRequestError";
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

/** 锁定环境不可用：快照被替换或模型配置失效，受理前拒绝。 */
export class RunEnvUnavailableError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为 409。 */
  readonly code = "RUN_ENV_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "RunEnvUnavailableError";
  }
}

/** 运行受理结果：新建运行，或同请求回读到既有运行。 */
export type AcceptedRun =
  | { existing: RunView }
  | { runId: string; snapshot: RuntimeSnapshot; text: string };

/** 已受理、待执行的运行输入。 */
export interface RunExecution {
  /** 运行标识。 */
  runId: string;
  /** 所属会话标识。 */
  sessionId: string;
  /** 锁定的运行环境快照。 */
  snapshot: RuntimeSnapshot;
  /** 用户文本输入。 */
  text: string;
}

/** 运行用例依赖。 */
export interface RunDeps {
  /** 会话事实读取。 */
  sessions: Pick<SessionStore, "get">;
  /** 运行与消息存储。 */
  runs: RunStore;
  /** 运行环境所有者。 */
  runtime: AgentRuntime;
}

const REQUEST_KEY_MAX = 200;
const TEXT_MAX = 8_000;

/**
 * 受理一次运行。
 *
 * 顺序固定为：校验请求 → 打开会话并复核锁定环境 → 原子受理（去重与活动门闩）。
 * 复核失败或门闩拒绝时不创建运行，也不启动宿主。
 */
export function acceptRun(
  deps: Pick<RunDeps, "sessions" | "runs">,
  sessionId: string,
  request: unknown,
): AcceptedRun {
  const parsed = parseRunRequest(request);
  const session = deps.sessions.get(sessionId);
  if (!session) throw new SessionNotFoundError(`会话 ${sessionId} 不存在`);
  if (digestOf(session.snapshot) !== session.view.snapshot.digest) {
    throw new RunEnvUnavailableError("锁定运行环境快照与摘要不一致，拒绝启动运行");
  }
  assertModelRef(session.snapshot.modelRef);

  const runId = randomUUID();
  const accepted = deps.runs.accept({
    runId,
    sessionId,
    requestKey: parsed.requestKey,
    createdAt: new Date().toISOString(),
  });
  if (accepted.accepted) return { runId, snapshot: session.snapshot, text: parsed.text };
  if (accepted.reason === "same-request") return { existing: accepted.existing };
  throw new RunInProgressError(accepted.activeRunId);
}

/**
 * 执行已受理运行并结算。
 *
 * 成功时在一次事务中提交消息、成功终态与已确认检查点；失败时只提交失败终态，
 * 会话保留最近一次已确认检查点。
 */
export async function executeRun(
  deps: Pick<RunDeps, "runs" | "runtime">,
  input: RunExecution,
  onDelta: (delta: string) => void,
): Promise<RunView> {
  try {
    const result = await deps.runtime.startRun(input.snapshot, input.text, onDelta);
    const confirmedAt = result.checkpoint.confirmedAt;
    deps.runs.succeed({
      runId: input.runId,
      sessionId: input.sessionId,
      message: {
        messageId: randomUUID(),
        role: "assistant",
        text: result.text,
        createdAt: new Date().toISOString(),
      },
      checkpoint: result.checkpoint,
      checkpointId: checkpointIdOf(result.checkpoint.transcriptSessionId, confirmedAt),
      finishedAt: new Date().toISOString(),
    });
  } catch (error) {
    deps.runs.fail(input.runId, errorCodeOf(error), new Date().toISOString());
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
  const { requestKey, text } = request as Partial<CreateRunRequest>;
  if (typeof requestKey !== "string" || typeof text !== "string") {
    throw new InvalidRunRequestError("requestKey 与 text 必须是字符串");
  }
  const trimmedKey = requestKey.trim();
  if (!trimmedKey || trimmedKey.length > REQUEST_KEY_MAX) {
    throw new InvalidRunRequestError(`requestKey 必填且不超过 ${REQUEST_KEY_MAX} 个字符`);
  }
  if (!text.trim() || text.length > TEXT_MAX) {
    throw new InvalidRunRequestError(`text 必填且不超过 ${TEXT_MAX} 个字符`);
  }
  return { requestKey: trimmedKey, text };
}

/** 由宿主会话与确认时间派生稳定公开检查点标识。 */
function checkpointIdOf(transcriptSessionId: string, confirmedAt: string): string {
  return createHash("sha256").update(`${transcriptSessionId}:${confirmedAt}`).digest("hex").slice(0, 16);
}

/** 把执行期错误折算成稳定失败编码。 */
function errorCodeOf(error: unknown): string {
  const code = (error as { code?: string }).code;
  return typeof code === "string" ? code : "RUN_FAILED";
}
