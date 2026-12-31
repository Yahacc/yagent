import type { DatabaseSync } from "node:sqlite";
import type { CheckpointRef } from "../../contracts/session.ts";
import type { RunMessage, RunMessageRole, RunStatus, RunView } from "../../contracts/run.ts";

/** 还原公开明细所需的运行列。 */
interface RunViewRow {
  /** 运行标识。 */
  id: string;
  /** 运行状态：running / succeeded / failed。 */
  status: RunStatus;
  /** 公开检查点标识；随成功事务写入，运行中为空。 */
  checkpoint_id: string | null;
}

/** 库中的消息行：结算后按写入顺序读出的产品消息。 */
interface RunMessageRow {
  /** 消息标识。 */
  id: string;
  /** 消息角色。 */
  role: RunMessageRole;
  /** 消息正文。 */
  text: string;
}

/** 受理输入：新建运行所需的稳定事实。 */
export interface AcceptRunInput {
  /** 运行标识。 */
  runId: string;
  /** 所属会话标识。 */
  sessionId: string;
  /** 会话内稳定请求标识。 */
  requestKey: string;
  /** 用户输入摘要，用于同标识冲突判定。 */
  textHash: string;
}

/** 受理结果：受理成功、同请求回读或门闩拒绝。 */
export type AcceptRunResult =
  /** 新建运行已占住会话门闩。 */
  | { accepted: true }
  /** 同一请求标识已受理：回读既有运行，不重复执行。 */
  | { accepted: false; reason: "same-request"; existing: RunView }
  /** 会话已有活动运行：拒绝并发提交并给出活动运行标识。 */
  | { accepted: false; reason: "busy"; activeRunId: string };

/** 成功提交输入：消息、检查点与终态必须同一次事务生效。 */
export interface SucceedRunInput {
  /** 运行标识。 */
  runId: string;
  /** 所属会话标识；用于推进会话检查点。 */
  sessionId: string;
  /** 本次提交的产品消息，按发生顺序排列。 */
  messages: RunMessage[];
  /** 内部检查点引用，随成功事务写入会话。 */
  checkpoint: CheckpointRef;
  /** 公开检查点标识。 */
  checkpointId: string;
}

/** 运行与消息的持久化入口。 */
export class RunStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** 按会话与请求标识读取既有运行；用于受理前的同请求回读。 */
  findByRequestKey(sessionId: string, requestKey: string): RunView | null {
    const row = this.db
      .prepare("SELECT id, status, checkpoint_id FROM runs WHERE session_id = ? AND request_key = ?")
      .get(sessionId, requestKey) as RunViewRow | undefined;
    return row ? this.viewOf(row) : null;
  }

  /** 读取既有运行的输入摘要，用于判断同标识换正文。 */
  textHashOf(sessionId: string, requestKey: string): string | null {
    const row = this.db
      .prepare("SELECT text_hash FROM runs WHERE session_id = ? AND request_key = ?")
      .get(sessionId, requestKey) as { text_hash: string } | undefined;
    return row?.text_hash ?? null;
  }

  /**
   * 原子受理运行。
   *
   * 会话活动门闩由 `one_active_run` 唯一索引兜底：同一会话已有活动运行时插入失败，
   * 调用方必须拒绝新运行而不是排队。
   */
  accept(input: AcceptRunInput): AcceptRunResult {
    const existing = this.findByRequestKey(input.sessionId, input.requestKey);
    if (existing) return { accepted: false, reason: "same-request", existing };

    try {
      this.db
        .prepare(
          `INSERT INTO runs (id, session_id, request_key, text_hash, status)
           VALUES (?, ?, ?, ?, 'running')`,
        )
        .run(input.runId, input.sessionId, input.requestKey, input.textHash);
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
   * 一次事务同时写入用户输入、助手回复、成功终态、公开检查点事实并推进会话检查点，
   * 提交前任何一项都不可见。
   */
  succeed(input: SucceedRunInput): void {
    this.db.exec("BEGIN");
    try {
      const insertMessage = this.db.prepare(
        "INSERT INTO run_messages (id, run_id, role, text) VALUES (?, ?, ?, ?)",
      );
      for (const message of input.messages) {
        insertMessage.run(message.messageId, input.runId, message.role, message.text);
      }
      this.db
        .prepare(
          "UPDATE runs SET status = 'succeeded', checkpoint_id = ? WHERE id = ? AND status = 'running'",
        )
        .run(input.checkpointId, input.runId);
      this.db
        .prepare("UPDATE sessions SET checkpoint_json = ? WHERE id = ?")
        .run(JSON.stringify(input.checkpoint), input.sessionId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** 提交失败终态；只释放会话门闩，失败细化在 05 议题实现。 */
  fail(runId: string): void {
    this.db
      .prepare("UPDATE runs SET status = 'failed' WHERE id = ? AND status = 'running'")
      .run(runId);
  }

  /** 读取运行公开明细；不存在时返回 null。 */
  get(runId: string): RunView | null {
    const row = this.db
      .prepare("SELECT id, status, checkpoint_id FROM runs WHERE id = ?")
      .get(runId) as RunViewRow | undefined;
    return row ? this.viewOf(row) : null;
  }

  /** 由库行还原公开明细；消息按写入顺序读取，只含已提交内容。 */
  private viewOf(row: RunViewRow): RunView {
    const messages = this.db
      .prepare("SELECT id, role, text FROM run_messages WHERE run_id = ? ORDER BY rowid")
      .all(row.id) as unknown as RunMessageRow[];
    return {
      runId: row.id,
      status: row.status,
      ...(row.checkpoint_id ? { checkpoint: { checkpointId: row.checkpoint_id } } : {}),
      messages: messages.map((message) => ({
        messageId: message.id,
        role: message.role,
        text: message.text,
      })),
    };
  }
}
