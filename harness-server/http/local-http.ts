import { createHash, timingSafeEqual } from "node:crypto"
import { readFile, realpath, stat } from "node:fs/promises"
import { extname, isAbsolute, relative, resolve, sep } from "node:path"
import { Readable } from "node:stream"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
} from "ai"
import type { FastifyInstance, FastifyReply } from "fastify"
import Type from "typebox"
import { Check } from "typebox/value"
import type {
  ConversationMessageMetadata,
  ProductError,
  SessionApplicationPort,
} from "../../contracts/index.ts"
import {
  ProductFailure,
  type ProductErrorCode,
} from "../product-error.ts"

const BASIC_CHALLENGE = 'Basic realm="yagent-local"'
const API_REQUESTS_PER_MINUTE = 120
const RATE_LIMIT_WINDOW_MS = 60_000
const UUID_V4_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$"
const VITE_ASSET_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]*\\.(?:js|css)$"

/** 可直接发送给客户端的 HTTP 错误状态和正文。 */
interface MappedHttpFailure extends ProductError {
  /** 失败对应的 HTTP 状态。 */
  statusCode: number
}

/** 当前适配器可公开映射的产品错误状态。 */
const PRODUCT_HTTP_STATUS: Readonly<Record<ProductErrorCode, number>> = {
  "authorization-denied": 403,
  "session-not-found": 404,
  "environment-unavailable": 409,
  "storage-unavailable": 503,
  "host-unavailable": 503,
  "invalid-input": 400,
  "run-not-found": 404,
  "run-active": 409,
  "run-not-active": 409,
  "agent-failed": 502,
}

const FASTIFY_ERROR_CODES: Readonly<Partial<Record<number, string>>> = {
  400: "invalid-input",
  401: "unauthenticated",
  403: "authorization-denied",
  404: "not-found",
  413: "payload-too-large",
  415: "unsupported-media-type",
  429: "rate-limited",
  504: "deadline-exceeded",
}

/** 默认会话使用部署配置，创建正文须为空对象。 */
const createSessionBodySchema = Type.Object({}, { additionalProperties: false })

/** 会话详情路径只接受 UUID v4。 */
const sessionRouteParamsSchema = Type.Object(
  {
    sessionId: Type.String({ pattern: UUID_V4_PATTERN }),
  },
  { additionalProperties: false },
)

/** 文本运行提交只接受非空、有界的用户正文。 */
const startRunBodySchema = Type.Object(
  {
    text: Type.String({ minLength: 1, maxLength: 16_000 }),
  },
  { additionalProperties: false },
)

/** 运行查询同时校验路径中的会话和运行标识。 */
const runRouteParamsSchema = Type.Object(
  {
    sessionId: Type.String({ pattern: UUID_V4_PATTERN }),
    runId: Type.String({ pattern: UUID_V4_PATTERN }),
  },
  { additionalProperties: false },
)

/** 静态资源路径只接受 Vite 生成的 JavaScript 或 CSS 文件名。 */
const assetRouteParamsSchema = Type.Object(
  {
    name: Type.String({ pattern: VITE_ASSET_NAME_PATTERN }),
  },
  { additionalProperties: false },
)

/** 对固定长度摘要做常量时间比较，避免凭据长度直接进入分支时序。 */
function constantTimeTextEqual(
  actual: string,
  expectedDigest: Buffer,
): boolean {
  const actualDigest = createHash("sha256").update(actual, "utf8").digest()
  return timingSafeEqual(actualDigest, expectedDigest)
}

/** 解析标准 Basic 凭据，并保留密码中除首个分隔冒号外的全部字符。 */
function parseBasicCredentials(
  authorization: string | undefined,
): { username: string; password: string } | undefined {
  if (authorization === undefined) return undefined

  const match = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})$/i.exec(authorization)
  if (match === null) return undefined

  const encoded = match[1]
  if (encoded === undefined) return undefined

  const decodedBytes = Buffer.from(encoded, "base64")
  const canonicalInput = encoded.replace(/=+$/u, "")
  const canonicalOutput = decodedBytes.toString("base64").replace(/=+$/u, "")
  if (canonicalInput !== canonicalOutput) return undefined

  const decoded = decodedBytes.toString("utf8")
  if (!Buffer.from(decoded, "utf8").equals(decodedBytes)) return undefined

  const separatorIndex = decoded.indexOf(":")
  if (separatorIndex < 0) return undefined

  return {
    username: decoded.slice(0, separatorIndex),
    password: decoded.slice(separatorIndex + 1),
  }
}

/** 判断 Host 是否仅指向本机，允许调用方显式携带任意有效 TCP 端口。 */
function isLocalHost(host: string | undefined): boolean {
  if (host === undefined) return false

  const match = /^(?:localhost|127\.0\.0\.1)(?::([0-9]{1,5}))?$/i.exec(host)
  if (match === null) return false

  const port = match[1]
  return port === undefined || Number(port) <= 65_535
}

/** 判断请求正文是否声明为规范中的 application/json。 */
function isJsonContentType(value: string | string[] | undefined): boolean {
  if (typeof value !== "string") return false
  return value.split(";", 1)[0]?.trim().toLowerCase() === "application/json"
}

/** 显式发送统一、不可缓存的 JSON 失败响应。 */
function sendFailure(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  reason?: string,
): FastifyReply {
  if (statusCode === 401) {
    reply.header("WWW-Authenticate", BASIC_CHALLENGE)
  }

  const body: ProductError = { code, reason }
  return reply.code(statusCode).send(body)
}

/** 将已分类的产品失败或框架错误收窄为可公开 HTTP 状态。 */
function mapThrownFailure(error: unknown): MappedHttpFailure {
  if (error instanceof ProductFailure) {
    return { statusCode: PRODUCT_HTTP_STATUS[error.code], code: error.code, reason: error.reason }
  }

  if (typeof error === "object" && error !== null && "statusCode" in error &&
    typeof error.statusCode === "number") {
    const statusCode = error.statusCode === 408 ? 504 : error.statusCode
    const code = FASTIFY_ERROR_CODES[statusCode]
    if (code) return { statusCode, code }
  }

  return { statusCode: 500, code: "internal-error" }
}

/** 判断候选路径是否严格位于根目录之下，不把根目录本身当文件。 */
function isStrictlyWithin(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate)
  return (
    pathFromRoot.length > 0 &&
    pathFromRoot !== ".." &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromRoot)
  )
}

/** 判定缺失或非目录路径为公开 404，其他读取故障继续进入诊断。 */
function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === "ENOENT" || code === "ENOTDIR"
}

/** 路由只传固定页面或已校验的资源名，真实路径检查阻止符号链接越界。 */
async function readStaticFile(webDir: string, filePath: string): Promise<Buffer | undefined> {
  try {
    const [realRoot, realCandidate] = await Promise.all([
      realpath(webDir),
      realpath(resolve(webDir, filePath)),
    ])
    if (!isStrictlyWithin(realRoot, realCandidate)) return undefined

    const fileStat = await stat(realCandidate)
    if (!fileStat.isFile()) return undefined

    return await readFile(realCandidate)
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }
}

/**
 * 注册本地单主体 HTTP 适配。
 *
 * 组合根负责监听地址、日志、正文容量和请求期限。本函数只建立认证、来源边界、
 * 接口限流、严格输入校验、错误投影和必要的静态文件入口。
 */
export function registerLocalHttp(
  app: FastifyInstance,
  options: {
    principalId: string
    password: string
    sessions: SessionApplicationPort
    webDir?: string
  },
): void {
  const expectedUsernameDigest = createHash("sha256")
    .update(options.principalId, "utf8")
    .digest()
  const expectedPasswordDigest = createHash("sha256")
    .update(options.password, "utf8")
    .digest()
  const apiRequestTimes: number[] = []

  const credentialsMatch = (authorization: string | undefined): boolean => {
    const credentials = parseBasicCredentials(authorization)
    if (credentials === undefined) return false

    const usernameMatches = constantTimeTextEqual(
      credentials.username,
      expectedUsernameDigest,
    )
    const passwordMatches = constantTimeTextEqual(
      credentials.password,
      expectedPasswordDigest,
    )
    return usernameMatches && passwordMatches
  }

  const consumeApiRateLimit = (reply: FastifyReply): boolean => {
    const now = Date.now()
    const windowStart = now - RATE_LIMIT_WINDOW_MS
    while (
      apiRequestTimes.length > 0 &&
      (apiRequestTimes[0] ?? now) <= windowStart
    ) {
      apiRequestTimes.shift()
    }

    if (apiRequestTimes.length >= API_REQUESTS_PER_MINUTE) {
      const oldestRequest = apiRequestTimes[0] ?? now
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestRequest + RATE_LIMIT_WINDOW_MS - now) / 1_000))
      reply.header("X-RateLimit-Remaining", "0")
      reply.header("Retry-After", String(retryAfterSeconds))
      return false
    }

    apiRequestTimes.push(now)
    reply.header("X-RateLimit-Remaining", String(API_REQUESTS_PER_MINUTE - apiRequestTimes.length))
    return true
  }

  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store")
    reply.header("Vary", "Origin, Authorization")
    reply.header("X-Content-Type-Options", "nosniff")

    const host = request.headers.host
    if (!isLocalHost(host)) {
      return sendFailure(reply, 403, "authorization-denied")
    }

    const origin = request.headers.origin
    if (origin !== undefined && origin !== `http://${host}`) {
      return sendFailure(reply, 403, "authorization-denied")
    }

    if (!credentialsMatch(request.headers.authorization)) {
      return sendFailure(reply, 401, "unauthenticated")
    }

    const isApiRequest =
      request.url === "/api" || request.url.startsWith("/api/")
    if (isApiRequest) {
      reply.header("X-RateLimit-Limit", String(API_REQUESTS_PER_MINUTE))
      if (!consumeApiRateLimit(reply)) {
        return sendFailure(reply, 429, "rate-limited")
      }
    }
  })

  app.setErrorHandler((error, request, reply) => {
    const failure = mapThrownFailure(error)
    if (failure.statusCode >= 500) {
      request.log.error({ err: error }, "local HTTP request failed")
    }
    return sendFailure(
      reply,
      failure.statusCode,
      failure.code,
      failure.reason,
    )
  })

  app.setNotFoundHandler((_request, reply) => {
    return sendFailure(reply, 404, "not-found")
  })

  app.post("/api/sessions", (request, reply) => {
    if (!isJsonContentType(request.headers["content-type"])) {
      return sendFailure(reply, 415, "unsupported-media-type")
    }
    if (!Check(createSessionBodySchema, request.body)) {
      return sendFailure(reply, 400, "invalid-input")
    }

    const session = options.sessions.createSession(options.principalId)
    return reply
      .code(201)
      .header("Location", `/api/sessions/${session.sessionId}`)
      .send(session)
  })

  app.get("/api/sessions", () => {
    return { sessions: options.sessions.listSessions(options.principalId) }
  })

  app.get("/api/sessions/:sessionId", (request, reply) => {
    if (!Check(sessionRouteParamsSchema, request.params)) {
      return sendFailure(reply, 400, "invalid-input")
    }

    return options.sessions.openSession(options.principalId, request.params.sessionId)
  })

  app.post("/api/sessions/:sessionId/runs", (request, reply) => {
    if (!isJsonContentType(request.headers["content-type"])) {
      return sendFailure(reply, 415, "unsupported-media-type")
    }
    if (
      !Check(sessionRouteParamsSchema, request.params) ||
      !Check(startRunBodySchema, request.body)
    ) {
      return sendFailure(reply, 400, "invalid-input")
    }

    const chunks = options.sessions.startRun(
      options.principalId,
      request.params.sessionId,
      request.body.text,
    )
    const stream = createUIMessageStream<UIMessage<ConversationMessageMetadata>>({
      execute: async ({ writer }) => {
        for await (const chunk of chunks) {
          switch (chunk.type) {
            case "run-started":
              writer.write({
                type: "start",
                messageId: chunk.assistantMessageId,
                messageMetadata: {
                  sessionId: chunk.sessionId,
                  runId: chunk.runId,
                  userMessageId: chunk.userMessageId,
                },
              })
              break
            case "text-start":
              writer.write({ type: "text-start", id: chunk.partId })
              break
            case "text-delta":
              writer.write({
                type: "text-delta",
                id: chunk.partId,
                delta: chunk.delta,
              })
              break
            case "text-end":
              writer.write({ type: "text-end", id: chunk.partId })
              break
            case "run-ended":
              writer.write({
                type: "message-metadata",
                messageMetadata: { outcome: chunk.outcome },
              })
              writer.write({
                type: "finish",
                finishReason: chunk.outcome.status === "completed" ? "stop" : "error",
              })
              break
            case "storage-unavailable":
              writer.write({ type: "error", errorText: "storage-unavailable" })
              break
          }
        }
      },
    })
    const response = createUIMessageStreamResponse({
      status: 200,
      stream,
      headers: {
        "Cache-Control": "private, no-store",
      },
    })
    if (!response.body) throw new Error("UI Message Stream 缺少响应正文。")

    reply.code(200)
    response.headers.forEach((value, name) => {
      reply.header(name, value)
    })
    reply.header("Cache-Control", "private, no-store")
    return reply.send(
      Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
    )
  })

  app.get("/api/sessions/:sessionId/runs/:runId", (request, reply) => {
    if (!Check(runRouteParamsSchema, request.params)) {
      return sendFailure(reply, 400, "invalid-input")
    }
    const { sessionId, runId } = request.params
    return options.sessions.getRun(options.principalId, sessionId, runId)
  })

  if (options.webDir !== undefined) {
    const webDir = options.webDir

    app.get("/", async (_request, reply) => {
      const file = await readStaticFile(webDir, "index.html")
      if (file === undefined) {
        return sendFailure(reply, 404, "not-found")
      }
      return reply.type("text/html; charset=utf-8").send(file)
    })

    app.get("/assets/:name", async (request, reply) => {
      if (!Check(assetRouteParamsSchema, request.params)) {
        return sendFailure(reply, 404, "not-found")
      }

      const { name } = request.params
      const file = await readStaticFile(webDir, `assets/${name}`)
      if (file === undefined) {
        return sendFailure(reply, 404, "not-found")
      }
      const contentType = extname(name) === ".css" ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8"
      return reply.type(contentType).send(file)
    })
  }
}
