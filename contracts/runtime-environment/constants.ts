/** 单条任务正文上限，按 UTF-16 代码单元计算。 */
export const MAX_INPUT_LENGTH = 8000

/** 本地最小 MVP 的固定运行环境快照。 */
export interface ContextSnapshot {
  /** 平台提示正文。 */
  systemPrompt: string
  /** 当前模型配置版本。 */
  modelConfigRef: string
  /** 当前允许的工具。 */
  tool: "create_markdown"
}
