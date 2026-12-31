import type { DatabaseSync } from "node:sqlite";
import type { HostRef, RuntimeSnapshot, SessionView } from "../../contracts/session.ts";

/** 库中的会话行：会话归属、快照、宿主引用与已确认检查点的唯一权威来源。 */
interface SessionRow {
  /** 会话标识，主键。 */
  id: string;
  /** 客户端稳定请求标识，唯一，用于提交结果不确定时的幂等回读。 */
  request_key: string;
  /** 会话归属的本地可信主体。 */
  principal_ref: string;
  /** 创建时间，ISO 8601。 */
  created_at: string;
  /** 内部运行环境快照 JSON，含物理路径，不直接对外返回。 */
  snapshot_json: string;
  /** 快照内容摘要，用于读取时核对未被替换。 */
  snapshot_digest: string;
  /** 内部宿主引用 JSON，含 transcript 目录。 */
  host_json: string;
  /** 已确认检查点 JSON。 */
  checkpoint_json: string;
}

/** 一条已提交会话：公开视图与仅供服务端使用的内部事实。 */
export interface StoredSession {
  /** 可返回给用户的公开视图。 */
  view: SessionView;
  /** 内部快照，含物理路径；不得进入 HTTP 响应。 */
  snapshot: RuntimeSnapshot;
  /** 内部宿主引用，含 transcript 目录。 */
  host: HostRef;
  /** 稳定请求标识，仅用于回读与去重。 */
  requestKey: string;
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
   * 返回 false 表示 `requestKey` 已存在（并发的同请求已先提交），调用方应改为回读。
   * 单条语句写入：要么四项事实同时可见，要么都不可见。
   */
  insertIfAbsent(record: StoredSession): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO sessions
           (id, request_key, principal_ref, created_at, snapshot_json, snapshot_digest, host_json, checkpoint_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.view.sessionId,
        record.requestKey,
        record.view.principalRef,
        record.view.createdAt,
        JSON.stringify(record.snapshot),
        record.view.snapshot.digest,
        JSON.stringify(record.host),
        JSON.stringify(record.view.checkpoint),
      );
    return result.changes === 1;
  }

  /** 按会话标识读取已提交事实；不存在时返回 null。 */
  get(sessionId: string): StoredSession | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
      | SessionRow
      | undefined;
    return row ? toStored(row) : null;
  }

  /** 按客户端稳定请求标识回读；用于提交结果不确定时的幂等回读。 */
  findByRequestKey(requestKey: string): StoredSession | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE request_key = ?").get(requestKey) as
      | SessionRow
      | undefined;
    return row ? toStored(row) : null;
  }

  /** 关闭连接，释放文件句柄。 */
  close(): void {
    this.db.close();
  }
}

/** 由库行还原公开视图与内部事实。 */
function toStored(row: SessionRow): StoredSession {
  const snapshot = JSON.parse(row.snapshot_json) as RuntimeSnapshot;
  const host = JSON.parse(row.host_json) as HostRef;
  return {
    view: {
      sessionId: row.id,
      principalRef: row.principal_ref,
      status: "open",
      createdAt: row.created_at,
      snapshot: {
        version: snapshot.version,
        modelRef: snapshot.modelRef,
        systemPrompt: snapshot.systemPrompt,
        digest: row.snapshot_digest,
      },
      host: {
        adapter: host.adapter,
        transcriptSessionId: host.transcriptSessionId,
      },
      checkpoint: JSON.parse(row.checkpoint_json),
    },
    snapshot,
    host,
    requestKey: row.request_key,
  };
}
