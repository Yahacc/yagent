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

/** 写互斥失败：同一数据目录已被仍有效的写进程持有，本进程不得进入可写状态。 */
export class WriterLeaseError extends Error {
  /** 稳定的错误编码，供启动流程输出明确原因。 */
  readonly code = "WRITER_LEASE";

  constructor(message: string) {
    super(message);
    this.name = "WriterLeaseError";
  }
}

/** 租约文件内容：记录持有者实例与进程，供重启时判断旧写进程是否仍有效。 */
interface LeaseRecord {
  /** 进程实例标识，用于确认租约归属。 */
  instanceId: string;
  /** 持有进程的操作系统进程号。 */
  pid: number;
  /** 取得租约的时间，ISO 8601。 */
  startedAt: string;
  /** 最近一次心跳时间，ISO 8601。 */
  heartbeatAt: string;
}

/** 已取得的写互斥租约；不释放则其他进程无法写入同一数据目录。 */
export interface WriterLease {
  /** 本进程实例标识。 */
  readonly instanceId: string;
  /** 是否接管了已失效的旧写入者留下的租约。 */
  readonly tookOver: boolean;
  /** 停止心跳并删除租约文件。 */
  release(): void;
}

const LEASE_FILE = "writer.lock";
const HEARTBEAT_MS = 5_000;

/**
 * 取得数据目录的本地写互斥。
 *
 * 只能确认旧持有进程已失效时才接管；进程仍存活或状态无法判定时一律拒绝，
 * 避免两个写入者同时持有事务边界。
 */
export function acquireWriterLease(dataDir: string, instanceId: string = randomUUID()): WriterLease {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LEASE_FILE);
  const record: LeaseRecord = {
    instanceId,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  };

  let tookOver = false;
  if (!createExclusive(file, record)) {
    const existing = readRecord(file);
    if (existing && isProcessAlive(existing.pid)) {
      throw new WriterLeaseError(
        `数据目录已被进程 ${existing.pid} 持有写互斥，本进程不能进入可写状态`,
      );
    }
    // 旧持有者的进程已失效或租约不可读：留档后接管，接管事实由调用方记录。
    try {
      renameSync(file, `${file}.stale-${Date.now()}`);
    } catch {
      // 租约已被其他进程接管时，下面的独占创建会再次失败并拒绝。
    }
    tookOver = true;
    if (!createExclusive(file, record)) {
      throw new WriterLeaseError("写互斥被其他进程同时取得，本进程不能进入可写状态");
    }
  }

  const heartbeat = setInterval(() => {
    record.heartbeatAt = new Date().toISOString();
    try {
      writeFileSync(file, JSON.stringify(record), "utf8");
    } catch {
      // 心跳失败不改变本进程已持有的写入权；进程退出时由下次启动判定。
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    instanceId,
    tookOver,
    release() {
      clearInterval(heartbeat);
      const current = readRecord(file);
      if (current?.instanceId === instanceId) {
        try {
          unlinkSync(file);
        } catch {
          // 已被清理时视为已释放。
        }
      }
    },
  };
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

/** 读取租约；内容不完整或不可解析时返回 null，交由接管判断。 */
function readRecord(file: string): LeaseRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as LeaseRecord;
    return typeof parsed?.pid === "number" ? parsed : null;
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
