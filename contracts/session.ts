/** 当前主体获准查看的会话摘要。 */
export interface SessionSummary {
  /** 服务端分配的会话标识。 */
  sessionId: string
  /** 会话列表和详情中的显示标题。 */
  title: string
  /** 会话创建时刻，使用 UTC RFC 3339。 */
  createdAt: string
  /** 浏览器可见的模型标识。 */
  environment: {
    /** 会话使用的模型标识。 */
    modelId: string
  }
}

/** 会话列表响应。 */
export interface SessionListResult {
  /** 按创建时刻和会话标识稳定排序的可见会话。 */
  sessions: readonly SessionSummary[]
}

/** HTTP 调用的默认会话用例。 */
export interface SessionApplicationPort {
  /** 为可信主体创建并原子提交默认会话。 */
  createSession(principalId: string): SessionSummary
  /** 列出当前主体有权读取的会话。 */
  listSessions(principalId: string): readonly SessionSummary[]
  /** 打开当前主体有权读取的会话。 */
  openSession(principalId: string, sessionId: string): SessionSummary
}
