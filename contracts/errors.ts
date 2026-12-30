/** JSON HTTP 错误响应中的公开产品错误。 */
export interface ProductError {
  /** 客户端用于展示和分支判断的稳定产品错误码。 */
  code: string
  /** 权威功能允许公开的细分原因。 */
  reason?: string
}

