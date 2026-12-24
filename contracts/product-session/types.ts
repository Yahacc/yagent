/** 对外错误，不包含宿主路径、凭据及内部堆栈。 */
export interface ProductError {
  /** 稳定错误码。 */
  code: string
  /** 可直接展示的说明。 */
  message: string
}

/** 会话公开视图。 */
export interface SessionView {
  /** 产品会话 UUID。 */
  id: string
  /** 创建时间，ISO 8601 UTC。 */
  createdAt: string
}

/** 已持久接受的运行状态，终态不可重写。 */
export type RunResult =
  | { /** 尚未提交终态。 */ status: "running" }
  | {
    /** 正文与产物索引已一起提交。 */ status: "completed"
    /** 完整的助手回复。 */ reply: string
    /** 已提交的可下载产物。 */ delivery: { /** 产物为空时仅交付文本。 */ artifacts: import("../delivery/types.ts").ArtifactRef[] }
    /** 终态时间，ISO 8601 UTC。 */ endedAt: string
  }
  | {
    /** 已确认失败，不交付候选产物。 */ status: "failed"
    /** 公开失败原因。 */ error: ProductError
    /** 终态时间，ISO 8601 UTC。 */ endedAt: string
  }
  | {
    /** 已停止，或因重启等原因中断。 */ status: "cancelled" | "interrupted"
    /** 终态时间，ISO 8601 UTC。 */ endedAt: string
  }

/** 一次任务执行的公开视图。 */
export interface RunView {
  /** 服务端分配的运行 UUID。 */
  id: string
  /** 所属产品会话 UUID。 */
  sessionId: string
  /** 客户端生成的去重 UUID，同会话内固定。 */
  requestId: string
  /** 去掉首尾空白的任务正文。 */
  input: string
  /** 接受时间，ISO 8601 UTC。 */
  startedAt: string
  /** 服务端已提交的运行状态。 */
  result: RunResult
}
