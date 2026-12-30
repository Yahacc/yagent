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

/** 产品记录中的一条对话消息。 */
export interface ConversationMessage {
  /** 服务端分配的消息标识。 */
  messageId: string
  /** 消息作者。 */
  role: "user" | "assistant"
  /** 已提交的文本正文。 */
  text: string
  /** 消息受理或提交时刻，使用 UTC RFC 3339。 */
  createdAt: string
  /** 产生该消息的运行。 */
  runId: string
}

/** 一次文本运行的已提交摘要。 */
export interface RunSummary {
  /** 服务端分配的运行标识。 */
  runId: string
  /** 受理时保存的用户消息。 */
  userMessageId: string
  /** 预分配的助手消息。 */
  assistantMessageId: string
  /** 当前运行状态。 */
  status: "running" | "completed" | "failed"
  /** 受理时刻，使用 UTC RFC 3339。 */
  startedAt: string
  /** 终态提交时刻，使用 UTC RFC 3339。 */
  finishedAt?: string
  /** 模型运行失败时的公开错误码。 */
  errorCode?: string
  /** 模型运行失败时可安全展示的说明。 */
  error?: string
}

/** 打开会话时按产品顺序返回的已提交记录。 */
export interface SessionDetail extends SessionSummary {
  /** 用户输入及成功提交的助手回复。 */
  messages: readonly ConversationMessage[]
  /** 已受理的运行。 */
  runs: readonly RunSummary[]
}

/** 启动新的文本运行时交给 PI 适配器的已确认对话。 */
export interface SessionRunContext {
  /** 当前会话标识。 */
  sessionId: string
  /** 会话绑定的工作目录。 */
  workspace: string
  /** 当前部署系统提示词。 */
  systemPrompt: string
  /** 本次新提交的用户正文。 */
  prompt: string
  /** 只包含已成功提交的对话轮次。 */
  messages: readonly ConversationMessage[]
}

/** 启动一次文本运行并向产品层报告增量。 */
export type RunTextAgent = (
  context: SessionRunContext,
  onTextDelta: (delta: string) => void,
) => Promise<{ text: string }>

/** UI Message Stream 中承载的会话与运行状态。 */
export interface ConversationMessageMetadata {
  /** 消息所属会话。 */
  sessionId?: string
  /** 消息所属运行。 */
  runId?: string
  /** 首个用户消息。 */
  userMessageId?: string
  /** 终态片段携带的已提交运行结果。 */
  outcome?: RunSummary
}

/** 一次文本运行从受理到结算的业务事件。 */
export type RunChunk =
  | {
    /** 用户消息和唯一助手消息已随运行受理提交。 */
    type: "run-started"
    sessionId: string
    runId: string
    userMessageId: string
    assistantMessageId: string
  }
  | {
    /** 助手文本段开始。 */
    type: "text-start"
    partId: string
  }
  | {
    /** 助手文本段新增内容。 */
    type: "text-delta"
    partId: string
    delta: string
  }
  | {
    /** 助手文本段结束。 */
    type: "text-end"
    partId: string
  }
  | {
    /** 运行终态已提交。 */
    type: "run-ended"
    outcome: RunSummary
  }
  | {
    /** 存储故障导致终态无法确认。 */
    type: "storage-unavailable"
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
  /** 打开当前主体有权读取的会话及已提交历史。 */
  openSession(principalId: string, sessionId: string): SessionDetail
  /** 查询当前主体有权读取的单个运行。 */
  getRun(principalId: string, sessionId: string, runId: string): RunSummary
  /** 受理运行并返回独立于 HTTP 订阅的业务事件。 */
  startRun(
    principalId: string,
    sessionId: string,
    text: string,
  ): AsyncIterable<RunChunk>
}
