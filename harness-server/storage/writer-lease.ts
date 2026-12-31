import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/** 写互斥失败：同一数据目录已被仍有效的写进程持有，或持有状态无法判定。 */
export class WriterLeaseError extends Error {
  /** 稳定的错误编码，供启动流程输出明确原因。 */
  readonly code = "WRITER_LEASE";

  constructor(message: string) {
    super(message);
    this.name = "WriterLeaseError";
  }
}

/** 租约文件内容：记录持有者实例与进程，供下次启动判断旧写入者是否仍有效。 */
interface LeaseRecord {
  /** 进程实例标识，用于确认租约归属与安全释放。 */
  instanceId: string;
  /** 持有进程的操作系统进程号。 */
  pid: number;
  /** 取得租约的时间，ISO 8601。 */
  startedAt: string;
}

/** 已取得的写互斥租约；不释放则其他进程无法写入同一数据目录。 */
export interface WriterLease {
  /** 删除租约文件；仅当租约仍属于本进程时生效。 */
  release(): void;
}

const LEASE_FILE = "writer.lock";

/**
 * 取得数据目录的本地写互斥。
 *
 * 只有确认旧持有进程已失效时才接管；租约不可读、进程仍存活或状态无法判定时一律拒绝，
 * 避免两个写入者同时持有事务边界。
 */
export function acquireWriterLease(dataDir: string, instanceId: string = randomUUID()): WriterLease {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LEASE_FILE);
  const record: LeaseRecord = { instanceId, pid: process.pid, startedAt: new Date().toISOString() };

  if (!createExclusive(file, record)) {
    const existing = readRecord(file);
    if (!existing) {
      // 内容不完整或不可解析时无法判定旧持有者状态，一律拒绝，不做接管。
      throw new WriterLeaseError("写互斥租约无法判定，拒绝进入可写状态");
    }
    if (isProcessAlive(existing.pid)) {
      throw new WriterLeaseError(
        `数据目录已被进程 ${existing.pid} 持有写互斥，本进程不能进入可写状态`,
      );
    }
    takeOver(file, record);
  }

  return {
    release() {
      const current = readRecord(file);
      if (current?.instanceId !== instanceId) return;
      try {
        unlinkSync(file);
      } catch {
        // 已被清理时视为已释放。
      }
    },
  };
}

/** 接管已失效的旧租约：留档旧内容后重新独占创建；失败时拒绝启动。 */
function takeOver(file: string, record: LeaseRecord): void {
  try {
    unlinkSync(`${file}.stale`);
  } catch {
    // 无旧留档时继续。
  }
  try {
    renameSync(file, `${file}.stale`);
  } catch {
    // 旧租约已被其他进程处理；下面的独占创建会给出最终判断。
  }
  if (!createExclusive(file, record)) {
    throw new WriterLeaseError("写互斥被其他进程同时取得，本进程不能进入可写状态");
  }
}

/** 以独占方式写入租约文件；已存在时返回 false，不覆盖既有内容。 */
function createExclusive(file: string, record: LeaseRecord): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify(record), "utf8");
  } finally {
    closeSync(fd);
  }
  return true;
}

/** 读取租约；内容不完整或不可解析时返回 null，由调用方按无法判定处理。 */
function readRecord(file: string): LeaseRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as LeaseRecord;
    return typeof parsed?.pid === "number" && typeof parsed?.instanceId === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/** 判断进程是否仍存活；无权限查询时按存活处理，避免误接管。 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
