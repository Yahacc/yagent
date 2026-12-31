import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { ModelRef, RuntimeSnapshot } from "../../../contracts/session.ts";

/** 运行环境装配所需的部署配置；全部为非秘密值。 */
export interface RuntimeConfig {
  /** 服务端确立的本地可信主体。 */
  principalRef: string;
  /** 部署提供的模型引用。 */
  modelRef: ModelRef;
  /** 部署提供的系统提示词；未配置时为空字符串。 */
  systemPrompt: string;
  /** 数据目录，用于派生会话工作区与宿主私有目录。 */
  dataDir: string;
}

/** 装配结果：快照与其内容摘要。 */
export interface BuiltSnapshot {
  /** 锁定的运行环境快照。 */
  snapshot: RuntimeSnapshot;
  /** 快照内容摘要，用于核对未被替换。 */
  digest: string;
}

/** 运行环境配置不完整：缺少模型标识或地址时拒绝创建会话。 */
export class RuntimeConfigError extends Error {
  /** 稳定的错误编码，供启动与 HTTP 层映射。 */
  readonly code = "RUNTIME_CONFIG";

  constructor(message: string) {
    super(message);
    this.name = "RuntimeConfigError";
  }
}

/**
 * 为新建会话装配最小不可变运行环境。
 *
 * 只登记当前场景需要的模型引用、提示词与宿主目录；工具与资源留到对应议题接入，
 * 不提前写入空占位。凭据不进入快照。
 */
export function buildSnapshot(config: RuntimeConfig, sessionId: string): BuiltSnapshot {
  if (!config.modelRef.id || !config.modelRef.baseUrl) {
    throw new RuntimeConfigError("缺少默认模型标识或模型服务地址，无法装配运行环境");
  }

  const sessionRoot = path.join(config.dataDir, "sessions", sessionId);
  const snapshot: RuntimeSnapshot = {
    version: 1,
    principalRef: config.principalRef,
    modelRef: { id: config.modelRef.id, api: config.modelRef.api, baseUrl: config.modelRef.baseUrl },
    systemPrompt: config.systemPrompt,
    workspaceDir: path.join(sessionRoot, "workspace"),
    agentDir: path.join(sessionRoot, "host", "agent"),
    transcriptDir: path.join(sessionRoot, "host", "transcripts"),
    toolRefs: [],
  };

  mkdirSync(snapshot.workspaceDir, { recursive: true });
  mkdirSync(snapshot.agentDir, { recursive: true });
  mkdirSync(snapshot.transcriptDir, { recursive: true });

  return { snapshot, digest: digestOf(snapshot) };
}

/** 计算快照摘要；固定字段顺序，保证同一快照得到同一摘要。 */
export function digestOf(snapshot: RuntimeSnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}
