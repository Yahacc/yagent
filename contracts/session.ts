/** 会话标识：服务端生成的稳定标识，客户端只用它读取会话。 */
export type SessionId = string;

/** 模型非秘密引用：可进入快照与日志，不含任何凭据。 */
export interface ModelRef {
  /** 模型标识，例如 `group/worker`。 */
  id: string;
  /** pi-ai 的协议标识，例如 `openai-completions`。 */
  api: string;
  /** 模型服务地址，不含凭据。 */
  baseUrl: string;
}

/** 运行环境快照：会话创建时锁定，活动会话中不静默替换。 */
export interface RuntimeSnapshot {
  /** 快照结构版本；不兼容的旧快照必须拒绝使用。 */
  version: 1;
  /** 会话归属的本地可信主体，由服务端确定，不采信客户端输入。 */
  principalRef: string;
  /** 锁定的模型引用。 */
  modelRef: ModelRef;
  /** 锁定的系统提示词；空字符串表示未配置。 */
  systemPrompt: string;
  /** 会话工作区绝对路径；仅服务端内部使用，不进入公开视图。 */
  workspaceDir: string;
  /** PI 宿主私有配置目录；仅服务端内部使用。 */
  agentDir: string;
  /** PI 宿主 transcript 目录；仅服务端内部使用。 */
  transcriptDir: string;
}

/** PI 宿主引用：指向该会话的宿主 transcript 实例，由 pi-adaptor 产生。 */
export interface HostRef {
  /** 宿主适配器标识与版本，用于恢复时校验。 */
  adapter: string;
  /** 宿主 transcript 会话标识。 */
  transcriptSessionId: string;
  /** 宿主 transcript 目录；仅服务端内部使用。 */
  transcriptDir: string;
}

/** 已确认检查点：产品认可的恢复位置，未确认的宿主候选状态不能进入此处。 */
export interface CheckpointRef {
  /** 对应的宿主 transcript 会话标识。 */
  transcriptSessionId: string;
  /** 产品确认时间，ISO 8601。 */
  confirmedAt: string;
}

/** 公开的运行环境摘要：说明锁定内容与摘要，不暴露物理路径。 */
export interface PublicSnapshot {
  /** 快照结构版本。 */
  version: 1;
  /** 锁定的模型引用。 */
  modelRef: ModelRef;
  /** 锁定的系统提示词。 */
  systemPrompt: string;
  /** 快照内容摘要，用于核对快照未被替换。 */
  digest: string;
}

/** 会话公开视图：可直接返回给用户，不含凭据与文件系统路径。 */
export interface SessionView {
  /** 会话标识。 */
  sessionId: SessionId;
  /** 会话归属的本地可信主体。 */
  principalRef: string;
  /** 会话状态；创建成功即可打开，第一版只有 `open`。 */
  status: "open";
  /** 创建时间，ISO 8601。 */
  createdAt: string;
  /** 锁定的运行环境摘要。 */
  snapshot: PublicSnapshot;
  /** PI 宿主引用摘要。 */
  host: {
    /** 宿主适配器标识与版本。 */
    adapter: string;
    /** 宿主 transcript 会话标识。 */
    transcriptSessionId: string;
  };
  /** 初始已确认检查点。 */
  checkpoint: CheckpointRef;
}

/** 创建会话请求：`requestKey` 为客户端稳定请求标识，用于提交确认丢失后的回读。 */
export interface CreateSessionRequest {
  /** 稳定请求标识，1–200 个字符；同一标识重复提交返回同一会话。 */
  requestKey: string;
}

/** 创建会话结果：`created` 为 false 表示按 `requestKey` 回读到已提交会话。 */
export interface CreateSessionResult {
  /** 本次请求是否新建了会话。 */
  created: boolean;
  /** 会话公开视图。 */
  session: SessionView;
}
