/** Session 及其依赖可向 HTTP 公开的稳定错误。 */
export type ProductErrorCode =
  | "authorization-denied"
  | "session-not-found"
  | "environment-unavailable"
  | "storage-unavailable"
  | "host-unavailable"
  | "invalid-input"
  | "run-not-found"
  | "run-active"
  | "run-not-active"
  | "agent-failed"

export class ProductFailure extends Error {
  /** HTTP 边界用于选择响应状态的产品错误码。 */
  readonly code: ProductErrorCode
  /** 可公开的细分原因，缺省时不输出。 */
  readonly reason?: string

  constructor(code: ProductErrorCode, options?: { reason?: string; cause?: unknown }) {
    super(code, { cause: options?.cause })
    this.code = code
    this.reason = options?.reason
  }
}
