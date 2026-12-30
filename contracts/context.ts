/** 服务端部署的模型接入配置。 */
export interface ModelConfigRef {
  /** 提供方使用的模型标识。 */
  modelId: string
  /** 模型服务访问密钥。 */
  apiKey: string
  /** 模型服务 API 地址。 */
  apiUrl: string
}

/** 创建时固定到会话的最小运行环境。 */
export interface RuntimeEnvironmentSnapshot {
  /** 会话使用的模型标识。 */
  modelId: string
  /** 模型服务 API 地址。 */
  apiUrl: string
  /** PI 会话使用的本机工作目录。 */
  workspace: string
}
