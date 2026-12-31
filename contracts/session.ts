/** 会话标识：服务端生成的稳定标识，客户端只用它读取会话。 */
export type SessionId = string;

/** 模型非秘密引用：可以进入快照与日志，不含任何凭据。 */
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
  /** 系统提示词；空字符串表示未配置。 */
  systemPrompt: string;
  /** 会话工作区绝对路径，PI 宿主与后续工具在此工作。 */
  workspaceDir: string;
  /** PI 宿主私有配置目录。 */
  agentDir: string;
  /** PI 宿主 transcript 目录。 */
  transcriptDir: string;
  /** 模型可见工具引用；第一版为空。 */
  toolRefs: string[];
}

/** PI 宿主引用：指向该会话的宿主 transcript 实例，由 pi-adaptor 产生。 */
export interface HostRef {
  /** 宿主适配器标识与版本，用于恢复时校验。 */
  adapter: string;
  /** 宿主 transcript 会话标识。 */
  transcriptSessionId: string;
  /** 宿主 transcript 目录。 */
  transcriptDir: string;
}

/** 已确认检查点：产品认可的恢复位置，未确认的宿主候选检查点不能进入此处。 */
export interface CheckpointRef {
  /** 对应的宿主 transcript 会话标识。 */
  transcriptSessionId: string;
  /** 已确认的 transcript 条目数。 */
  entryCount: number;
  /** 产品确认时间，ISO 8601。 */
  confirmedAt: string;
}

/** 会话公开视图：只含可对用户展示的事实，不含凭据与内部路径之外的运行对象。 */
export interface SessionView {
  /** 会话标识。 */
  sessionId: SessionId;
  /** 会话归属的本地可信主体。 */
  principalRef: string;
  /** 会话状态；创建成功即可打开，第一版只有 `open`。 */
  status: "open";
  /** 创建时间，ISO 8601。 */
  createdAt: string;
  /** 锁定的运行环境快照。 */
  snapshot: RuntimeSnapshot;
  /** 快照内容摘要，用于核对快照未被替换。 */
  snapshotDigest: string;
  /** PI 宿主引用。 */
  host: HostRef;
  /** 初始已确认检查点。 */
  checkpoint: CheckpointRef;
}

/** 创建会话请求：`requestKey` 为客户端稳定请求标识，用于提交确认丢失后的回读。 */
export interface CreateSessionRequest {
  /** 稳定请求标识；同一标识重复提交返回同一会话。 */
  requestKey: string;
  /** 会话标题，可选，第一版仅记录长度约束。 */
  title?: string;
}

/** 创建会话结果：`created` 为 false 表示按 `requestKey` 回读到已提交会话。 */
export interface CreateSessionResult {
  /** 本次请求是否新建了会话。 */
  created: boolean;
  /** 会话公开视图。 */
  session: SessionView;
}
