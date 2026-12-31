import type { DatabaseSync } from "node:sqlite";
import type { SessionView } from "../../contracts/session.ts";

/** 产品库中的会话行：会话归属、快照、宿主引用与已确认检查点的唯一权威来源。 */
interface SessionRow {
  id: string;
  request_key: string;
  principal_ref: string;
  created_at: string;
  snapshot_json: string;
  snapshot_digest: string;
  host_json: string;
  checkpoint_json: string;
}

/** 会话事实的持久化入口；写入以单条语句完成，保证四项事实原子可见。 */
export class SessionStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 尝试写入会话事实。
   *
   * 返回 false 表示 `request_key` 已存在（并发的同请求已先提交），调用方应改为回读。
   */
  insertIfAbsent(session: SessionView, requestKey: string): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions
           (id, request_key, principal_ref, created_at, snapshot_json, snapshot_digest, host_json, checkpoint_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.sessionId,
        requestKey,
        session.principalRef,
        session.createdAt,
        JSON.stringify(session.snapshot),
        session.snapshotDigest,
        JSON.stringify(session.host),
        JSON.stringify(session.checkpoint),
      );
    return result.changes === 1;
  }

  /** 按会话标识读取已提交事实；不存在时返回 null。 */
  get(sessionId: string): SessionView | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
      | SessionRow
      | undefined;
    return row ? toView(row) : null;
  }

  /** 按客户端稳定请求标识回读；用于提交结果不确定时的幂等回读。 */
  findByRequestKey(requestKey: string): SessionView | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE request_key = ?").get(requestKey) as
      | SessionRow
      | undefined;
    return row ? toView(row) : null;
  }

  /** 会话行数；仅用于核对原子性与去重结果。 */
  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    return row.n;
  }

  /** 释放底层语句缓存与连接由调用方负责。 */
  close(): void {
    this.db.close();
  }
}

function toView(row: SessionRow): SessionView {
  return {
    sessionId: row.id,
    principalRef: row.principal_ref,
    status: "open",
    createdAt: row.created_at,
    snapshot: JSON.parse(row.snapshot_json),
    snapshotDigest: row.snapshot_digest,
    host: JSON.parse(row.host_json),
    checkpoint: JSON.parse(row.checkpoint_json),
  };
}
