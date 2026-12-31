import type { DatabaseSync } from "node:sqlite";
import type { CheckpointRef } from "../../contracts/session.ts";
import type { RunMessage, RunStatus, RunView } from "../../contracts/run.ts";

/** 库中的运行行：运行状态、终态时间与随成功事务确认的检查点事实。 */
interface RunRow {
  /** 运行标识，主键。 */
  id: string;
  /** 所属会话标识。 */
  session_id: string;
  /** 会话内稳定请求标识，用于同请求回读。 */
  request_key: string;
  /** 运行状态：running / succeeded / failed。 */
  status: RunStatus;
  /** 受理时间，ISO 8601。 */
  created_at: string;
  /** 结算时间，ISO 8601；运行中为空。 */
  finished_at: string | null;
  /** 失败编码；仅失败终态。 */
  error_code: string | null;
  /** 公开检查点标识；随成功事务写入。 */
  checkpoint_id: string | null;
  /** 检查点确认时间，ISO 8601。 */
  checkpoint_confirmed_at: string | null;
}

/** 受理结果：受理成功、同请求回读或活动门闩拒绝。 */
export type AcceptRunResult =
  | { accepted: true }
  | { accepted: false; reason: "same-request"; existing: RunView }
  | { accepted: false; reason: "busy"; activeRunId: string };

/** 运行与消息的持久化入口。 */
export class RunStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 原子受理运行。
   *
   * 会话活动门闩由 `one_active_run` 唯一索引兜底：同一会话已有活动运行时插入失败，
   * 调用方必须拒绝新运行而不是排队。
   */
  accept(input: { runId: string; sessionId: string; requestKey: string; createdAt: string }): AcceptRunResult {
    const sameRequest = this.db
      .prepare("SELECT * FROM runs WHERE session_id = ? AND request_key = ?")
      .get(input.sessionId, input.requestKey) as RunRow | undefined;
    if (sameRequest) {
      return { accepted: false, reason: "same-request", existing: this.viewOf(sameRequest) };
    }

    try {
      this.db
        .prepare(
          `INSERT INTO runs (id, session_id, request_key, status, created_at)
           VALUES (?, ?, ?, 'running', ?)`,
        )
        .run(input.runId, input.sessionId, input.requestKey, input.createdAt);
      return { accepted: true };
    } catch {
      const active = this.db
        .prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'running'")
        .get(input.sessionId) as { id: string } | undefined;
      if (active) return { accepted: false, reason: "busy", activeRunId: active.id };
      throw new Error("运行受理失败且未找到冲突原因");
    }
  }

  /**
   * 提交成功终态。
   *
   * 一次事务同时写入产品消息、成功终态、公开检查点事实并推进会话检查点，
   * 提交前任何一项都不可见。
   */
  succeed(input: {
    runId: string;
    sessionId: string;
    message: RunMessage;
    checkpoint: CheckpointRef;
    checkpointId: string;
    finishedAt: string;
  }): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          "INSERT INTO run_messages (id, run_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          input.message.messageId,
          input.runId,
          input.message.role,
          input.message.text,
          input.message.createdAt,
        );
      this.db
        .prepare(
          `UPDATE runs
              SET status = 'succeeded', finished_at = ?, checkpoint_id = ?, checkpoint_confirmed_at = ?
            WHERE id = ? AND status = 'running'`,
        )
        .run(input.finishedAt, input.checkpointId, input.checkpoint.confirmedAt, input.runId);
      this.db
        .prepare("UPDATE sessions SET checkpoint_json = ? WHERE id = ?")
        .run(JSON.stringify(input.checkpoint), input.sessionId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 提交失败终态；会话保留最近一次已确认检查点。 */
  fail(runId: string, errorCode: string, finishedAt: string): void {
    this.db
      .prepare(
        `UPDATE runs SET status = 'failed', error_code = ?, finished_at = ?
          WHERE id = ? AND status = 'running'`,
      )
      .run(errorCode, finishedAt, runId);
  }

  /** 读取运行公开明细；不存在时返回 null。 */
  get(runId: string): RunView | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(runId) as RunRow | undefined;
    return row ? this.viewOf(row) : null;
  }

  /** 由库行还原公开明细，并只读取已提交消息。 */
  private viewOf(row: RunRow): RunView {
    const messages = this.db
      .prepare("SELECT * FROM run_messages WHERE run_id = ? ORDER BY created_at")
      .all(row.id) as Array<{ id: string; role: "assistant"; text: string; created_at: string }>;
    return {
      runId: row.id,
      sessionId: row.session_id,
      status: row.status,
      createdAt: row.created_at,
      ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
      ...(row.error_code ? { errorCode: row.error_code } : {}),
      ...(row.checkpoint_id && row.checkpoint_confirmed_at
        ? { checkpoint: { checkpointId: row.checkpoint_id, confirmedAt: row.checkpoint_confirmed_at } }
        : {}),
      messages: messages.map((message) => ({
        messageId: message.id,
        role: message.role,
        text: message.text,
        createdAt: message.created_at,
      })),
    };
  }
}
