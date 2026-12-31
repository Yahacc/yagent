import { rmSync } from "node:fs";
import type { RuntimeSnapshot } from "../../../contracts/session.ts";
import {
  runText,
  startSessionHost,
  type StartedHost,
  type TextRunResult,
} from "../../../pi-adaptor/host.ts";
import {
  buildSnapshot,
  sessionRootOf,
  type BuiltSnapshot,
  type RuntimeConfig,
} from "./build-snapshot.ts";

/** 已装配并启动的本次运行：快照、摘要与 PI 宿主。 */
export interface PreparedRun {
  /** 会话标识。 */
  sessionId: string;
  /** 锁定的运行环境快照。 */
  snapshot: RuntimeSnapshot;
  /** 快照内容摘要。 */
  digest: string;
  /** 已启动的 PI 宿主。 */
  host: StartedHost;
}

/**
 * 运行环境所有者：装配快照并驱动 pi-adaptor 初始化宿主。
 *
 * `session` 只经由本接口请求宿主，不直接依赖 PI 适配层。
 */
export interface AgentRuntime {
  /** 为会话装配快照并启动宿主；失败时自行清理已建立的目录。 */
  prepare(sessionId: string): Promise<PreparedRun>;
  /** 产品事实已提交：释放宿主，保留会话目录与 transcript。 */
  keep(prepared: PreparedRun): void;
  /** 产品事实未提交：释放宿主并删除本次准备的会话目录。 */
  discard(prepared: PreparedRun): void;
  /** 从已锁定快照驱动一次文本运行，并实时交付增量。 */
  startRun(
    snapshot: RuntimeSnapshot,
    text: string,
    onDelta: (delta: string) => void,
  ): Promise<TextRunResult>;
}

/** 由部署配置创建运行环境所有者。 */
export function createAgentRuntime(config: RuntimeConfig): AgentRuntime {
  return {
    async prepare(sessionId: string): Promise<PreparedRun> {
      const built: BuiltSnapshot = buildSnapshot(config, sessionId);
      try {
        const host = await startSessionHost(built.snapshot);
        return { sessionId, snapshot: built.snapshot, digest: built.digest, host };
      } catch (error) {
        // 宿主创建失败时目录可能已建立：清掉本次会话目录，避免残留孤儿工作区。
        rmSync(sessionRootOf(config.dataDir, sessionId), { recursive: true, force: true });
        throw error;
      }
    },
    keep(prepared: PreparedRun): void {
      prepared.host.dispose();
    },
    discard(prepared: PreparedRun): void {
      try {
        prepared.host.dispose();
      } finally {
        rmSync(sessionRootOf(config.dataDir, prepared.sessionId), { recursive: true, force: true });
      }
    },
    startRun(
      snapshot: RuntimeSnapshot,
      text: string,
      onDelta: (delta: string) => void,
    ): Promise<TextRunResult> {
      return runText(snapshot, text, onDelta);
    },
  };
}
