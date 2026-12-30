import { resolve } from "node:path"
import { buildServer } from "./server.ts"

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || !value.trim()) throw new Error("缺少部署配置 " + name)
  return value
}

const [major, minor] = process.versions.node.split(".").map(Number)
if (major < 22 || (major === 22 && minor < 19)) {
  throw new Error("请使用 Node.js 22.19.0 或更新版本。")
}

const port = Number(process.env.PORT || "3000")
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT 须为有效的 TCP 端口。")

const app = buildServer({
  dataDir: resolve(process.env.YAGENT_DATA_DIR || "data"),
  principalId: required("YAGENT_PRINCIPAL_ID"),
  password: required("YAGENT_LOCAL_PASSWORD"),
  defaultModel: {
    modelId: required("YAGENT_MODEL"),
    apiUrl: required("YAGENT_API_URL"),
    apiKey: required("YAGENT_API_KEY"),
  },
  systemPrompt: process.env.YAGENT_SYSTEM_PROMPT ?? "",
  webDir: resolve("dist"),
})

try {
  await app.listen({ host: "127.0.0.1", port })
} catch (error) {
  await app.close()
  throw error
}

async function shutdown(): Promise<void> {
  try {
    await app.close()
  } catch (error) {
    app.log.error({ err: error }, "本机服务关闭失败")
    process.exitCode = 1
  }
}

process.once("SIGINT", () => void shutdown())
process.once("SIGTERM", () => void shutdown())
