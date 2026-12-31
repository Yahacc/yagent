import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 当前产品库结构版本；结构变化必须伴随显式迁移判断，不能静默覆盖。 */
export const SCHEMA_VERSION = 3;

/** 旧库或未知结构的数据库：拒绝写入，交由人决定兼容、迁移或改用新目录。 */
export class LegacyDataError extends Error {
  /** 稳定的错误编码，供 HTTP 层映射为可识别的拒绝原因。 */
  readonly code = "LEGACY_DATA";

  constructor(message: string) {
    super(message);
    this.name = "LegacyDataError";
  }
}

/** 打开的数据目录：调用方负责在关闭服务时释放。 */
export interface Storage {
  /** 同步 SQLite 连接；写入必须在显式事务内完成。 */
  readonly db: DatabaseSync;
  /** 关闭连接，释放文件句柄。 */
  close(): void;
}

/**
 * 打开数据目录中的产品库。
 *
 * 既有目录若存在无法识别版本的产品库，直接拒绝，不做自动迁移、不覆盖旧文件；
 * 只有结构版本一致时才继续写入。
 */
export function openStorage(dataDir: string): Storage {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "yagent.db");

  assertNoLegacyProductData(dataDir);
  if (existsSync(file)) {
    assertOwnedSchema(file);
  }

  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  initializeSchema(db);

  return { db, close: () => db.close() };
}

/** 建表与写入结构版本在同一事务中完成，避免半初始化库被下次启动判成未知结构。 */
function initializeSchema(db: DatabaseSync): void {
  db.exec("BEGIN");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        request_key TEXT NOT NULL UNIQUE,
        principal_ref TEXT NOT NULL,
        created_at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        snapshot_digest TEXT NOT NULL,
        host_json TEXT NOT NULL,
        checkpoint_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        request_key TEXT NOT NULL,
        text_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
        created_at TEXT NOT NULL,
        finished_at TEXT,
        error_code TEXT CHECK (error_code IS NULL OR error_code IN ('RUN_FAILED', 'RUN_IN_PROGRESS', 'RUN_REQUEST_CONFLICT')),
        checkpoint_id TEXT,
        checkpoint_confirmed_at TEXT,
        UNIQUE (session_id, request_key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run
        ON runs (session_id) WHERE status = 'running';
      CREATE TABLE IF NOT EXISTS run_messages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('version', ?)").run(
      String(SCHEMA_VERSION),
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 识别既有部署数据。
 *
 * 旧版部署把产品库放在 `private/product.sqlite`、工作区放在 `workspaces/`；
 * 出现这些标记即拒绝写入，不做自动迁移、不覆盖旧目录。
 */
function assertNoLegacyProductData(dataDir: string): void {
  const legacyMarkers = [path.join(dataDir, "private", "product.sqlite"), path.join(dataDir, "workspaces")];
  const found = legacyMarkers.find((marker) => existsSync(marker));
  if (found) {
    throw new LegacyDataError(
      `数据目录中存在旧版部署数据（${path.relative(dataDir, found)}），拒绝写入；请确认兼容、迁移或改用新目录`,
    );
  }
}

/** 只读探测既有文件的结构版本，探测不写入任何内容。 */
function assertOwnedSchema(file: string): void {
  const probe = new DatabaseSync(file, { readOnly: true });
  try {
    const row = probe.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get() as
      | { value?: string }
      | undefined;
    if (row?.value !== String(SCHEMA_VERSION)) {
      throw new LegacyDataError(`数据目录中的产品库结构版本不匹配：${row?.value ?? "未知"}`);
    }
  } catch (error) {
    if (error instanceof LegacyDataError) throw error;
    throw new LegacyDataError("数据目录中的产品库无法识别，拒绝写入；请确认兼容、迁移或改用新目录");
  } finally {
    probe.close();
  }
}
