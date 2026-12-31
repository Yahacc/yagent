/** 运行状态：只允许从 `running` 进入一个终态。 */
export type RunStatus = "running" | "succeeded" | "failed";

/** 消息角色：用户输入与助手回复都作为产品消息提交。 */
export type RunMessageRole = "user" | "assistant";

/** 公开检查点事实：只给稳定公开标识与确认时间，不含宿主内部引用。 */
export interface PublicCheckpoint {
  /** 由宿主会话与确认时间派生的稳定公开标识。 */
  checkpointId: string;
  /** 确认时间，ISO 8601。 */
  confirmedAt: string;
}

/** 一次运行中已提交的产品消息；运行结算前不可见。 */
export interface RunMessage {
  /** 消息标识；助手消息与流中 `start` 的消息标识一致。 */
  messageId: string;
  /** 消息角色。 */
  role: RunMessageRole;
  /** 消息正文。 */
  text: string;
  /** 提交时间，ISO 8601。 */
  createdAt: string;
}

/** 运行公开明细：不含 PI SDK 对象、transcript、内部路径与失败细化信息。 */
export interface RunView {
  /** 运行标识，公开稳定寻址。 */
  runId: string;
  /** 所属会话标识。 */
  sessionId: string;
  /** 运行状态。 */
  status: RunStatus;
  /** 受理时间，ISO 8601。 */
  createdAt: string;
  /** 结算时间，ISO 8601；运行中时缺省。 */
  finishedAt?: string;
  /** 随成功事务确认的检查点事实。 */
  checkpoint?: PublicCheckpoint;
  /** 已提交消息；运行结算前为空数组。 */
  messages: RunMessage[];
}

/** 提交运行请求。 */
export interface CreateRunRequest {
  /** 稳定请求标识，1–200 个字符。 */
  requestKey: string;
  /** 用户文本输入，1–8000 个字符。 */
  text: string;
}

