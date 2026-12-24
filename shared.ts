/** 单条提问字符上限，按 UTF-16 代码单元计算。 */
export const MAX_INPUT_LENGTH = 8000

/** 单轮运行的记录，通过开始与结束事件投影给页面。 */
export interface Turn {
  /** 唯一运行标识，服务端生成的 UUID。 */
  id: string
  /** 提交提问并去除首尾空白后的文字。 */
  input: string
  /** 执行状态。interrupted 表示服务重启时本轮尚未保存终态。 */
  status: "running" | "completed" | "cancelled" | "failed" | "interrupted"
  /** 成功完成的助手完整回复。 */
  reply?: string
  /** 运行失败时面向用户展示的原因。 */
  error?: string
}

/** 已确认写入的回复文件。 */
export interface ReplyFileResponse {
  /** 相对于服务端工作目录的文件路径。 */
  path: string
}

/** 每个 SSE 帧中的 JSON 内容。 */
export type ChatEvent =
  | { /** 此帧的事件类型。 */ type: "start" | "end"; /** 服务端保存的当前轮记录。 */ turn: Turn }
  | { /** 此帧的事件类型。 */ type: "delta"; /** 当前助手回复的新文本增量。 */ text: string }
