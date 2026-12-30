import Fastify, { type FastifyInstance } from "fastify"
import type { ModelConfigRef, RunTextAgent } from "../contracts/index.ts"
import { createInitialSession } from "../pi-adaptor/initial-session.ts"
import { createPiTextAgent } from "../pi-adaptor/text-run.ts"
import { registerLocalHttp } from "./http/local-http.ts"
import { createSessionApplication } from "./modules/session/create-session.ts"
import { openSessionStore } from "./storage/session-store.ts"

/** 首个会话入口所需的本机部署值。 */
export interface ServerOptions {
  /** SQLite 和独立会话工作区所在数据目录。 */
  dataDir: string
  /** Basic 登录成功后由服务端使用的本地主体。 */
  principalId: string
  /** 本机认证密码，只在认证边界内使用。 */
  password: string
  /** 部署提供的默认模型接入配置。 */
  defaultModel: ModelConfigRef
  /** 当前唯一一份部署系统提示词，允许为空。 */
  systemPrompt: string
  /** 测试或嵌入时可替换的真实文本运行边界。 */
  runTextAgent?: RunTextAgent
  /** Vite 构建输出路径，配置时托管 Web 页面。 */
  webDir?: string
}

function validateOptions(options: ServerOptions): void {
  if (!options.principalId.trim() || /[:\x00-\x1f\x7f]/u.test(options.principalId) ||
      Buffer.byteLength(options.principalId, "utf8") > 256) {
    throw new Error("YAGENT_PRINCIPAL_ID 须为不含冒号或控制字符的非空主体标识，最长 256 字节。")
  }
  if (!options.password.trim() || /[\x00-\x1f\x7f]/u.test(options.password) ||
      Buffer.byteLength(options.password, "utf8") > 1024) {
    throw new Error("YAGENT_LOCAL_PASSWORD 须为不含控制字符的非空密码，最长 1024 字节。")
  }

  const { modelId, apiKey, apiUrl } = options.defaultModel
  if (!modelId.trim() || !apiKey.trim()) {
    throw new Error("默认模型须配置模型标识和 API Key。")
  }
  const url = URL.parse(apiUrl)
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("YAGENT_API_URL 须为不含凭据、查询参数或片段的 HTTP(S) 地址。")
  }
}

export function buildServer(options: ServerOptions): FastifyInstance {
  validateOptions(options)
  const storage = openSessionStore(options.dataDir, options.principalId)

  try {
    const app = Fastify({
      bodyLimit: 16 * 1024,
      requestTimeout: 10_000,
      logger: { redact: ["req.headers.authorization"] },
    })
    const sessions = createSessionApplication(
      storage.store,
      createInitialSession,
      options.defaultModel,
      options.systemPrompt,
      options.runTextAgent ?? createPiTextAgent(options.defaultModel),
    )
    registerLocalHttp(app, {
      principalId: options.principalId,
      password: options.password,
      sessions,
      webDir: options.webDir,
    })
    app.addHook("onClose", async () => {
      await sessions.waitForRuns()
      storage.close()
    })
    return app
  } catch (cause) {
    storage.close()
    throw cause
  }
}
