import type { RunView } from "../product-session/types.ts"

/** AI SDK UI Message Stream v1 中 yagent 使用的消息片段。 */
export type StreamPart =
  | { /** 消息开始。 */ type: "start"; /** 与 runId 相同。 */ messageId: string }
  | { /** 文本段边界。 */ type: "text-start" | "text-end"; /** 流内文本段 ID。 */ id: string }
  | { /** 临时文本增量。 */ type: "text-delta"; /** 所属文本段 ID。 */ id: string; /** 新正文。 */ delta: string }
  | { /** 正常结束传输，不表示运行成功。 */ type: "finish" }
  | { /** 流中错误。 */ type: "error"; /** 可展示的错误说明。 */ errorText: string }
  | {
    /** 产品状态事件。 */ type: "data-yagent-run-started" | "data-yagent-run-ended"
    /** 产品运行视图。 */ data: { /** 已持久化的视图。 */ run: RunView }
  }
  | {
    /** 工具记录变化，不公开参数或回执。 */ type: "data-yagent-tool"
    /** 已提交的调用进度。 */ data: {
      /** 所属运行。 */ runId: string
      /** PI 调用 ID。 */ callId: string
      /** 工具注册名。 */ name: string
      /** 本次记录后的状态。 */ state: "dispatched" | "succeeded" | "failed" | "rejected" | "unknown"
    }
  }
