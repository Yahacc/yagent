import type {
  ProductError,
  RunSummary,
  SessionDetail,
  SessionListResult,
  SessionSummary,
} from "../../contracts/index.ts"

export interface RunStreamStart {
  type: "start"
  runId: string
  userMessageId: string
  assistantMessageId: string
}

export interface RunStreamTextDelta {
  type: "text-delta"
  delta: string
}

export interface RunStreamFinish {
  type: "finish"
  outcome: RunSummary
}

export type RunStreamEvent =
  | RunStreamStart
  | RunStreamTextDelta
  | RunStreamFinish

async function readError(response: Response): Promise<ProductError> {
  try {
    const body = (await response.json()) as Partial<ProductError>
    if (typeof body.code === "string") {
      return {
        code: body.code,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      }
    }
  } catch {
    // Basic 认证挑战等响应可能没有 JSON 正文，按状态码生成稳定错误。
  }

  if (response.status === 401) return { code: "unauthenticated" }
  if (response.status === 404) return { code: "session-not-found" }
  return { code: "request-failed" }
}

async function requestJson<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    ...init,
    cache: "no-store",
    credentials: "same-origin",
  })

  if (!response.ok) {
    throw await readError(response)
  }

  return (await response.json()) as T
}

export function listSessions(signal?: AbortSignal): Promise<SessionListResult> {
  return requestJson<SessionListResult>("/api/sessions", {
    headers: { Accept: "application/json" },
    signal,
  })
}

export function createSession(signal?: AbortSignal): Promise<SessionSummary> {
  return requestJson<SessionSummary>("/api/sessions", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: "{}",
    signal,
  })
}

export function openSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionDetail> {
  return requestJson<SessionDetail>(
    "/api/sessions/" + encodeURIComponent(sessionId),
    {
      headers: { Accept: "application/json" },
      signal,
    },
  )
}

export function getRun(
  sessionId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<RunSummary> {
  return requestJson<RunSummary>(
    "/api/sessions/" +
      encodeURIComponent(sessionId) +
      "/runs/" +
      encodeURIComponent(runId),
    {
      headers: { Accept: "application/json" },
      signal,
    },
  )
}

function streamFailure(): ProductError {
  return { code: "request-failed" }
}

function isRunSummary(value: unknown): value is RunSummary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  const run = value as Partial<RunSummary>
  return (
    typeof run.runId === "string" &&
    typeof run.userMessageId === "string" &&
    typeof run.assistantMessageId === "string" &&
    (run.status === "running" ||
      run.status === "completed" ||
      run.status === "failed") &&
    typeof run.startedAt === "string" &&
    (run.finishedAt === undefined || typeof run.finishedAt === "string") &&
    (run.errorCode === undefined || typeof run.errorCode === "string") &&
    (run.error === undefined || typeof run.error === "string")
  )
}

function parseStreamEvent(
  data: string,
  state: {
    sessionId: string
    started: boolean
    runId?: string
    userMessageId?: string
    assistantMessageId?: string
    textPartId?: string
    textEnded: boolean
    metadata?: RunSummary
    finished: boolean
  },
): RunStreamEvent | undefined {
  let value: {
    type?: unknown
    messageId?: unknown
    id?: unknown
    messageMetadata?: {
      sessionId?: unknown
      runId?: unknown
      userMessageId?: unknown
      outcome?: unknown
    }
    delta?: unknown
    finishReason?: unknown
  }
  try {
    value = JSON.parse(data) as typeof value
  } catch {
    throw streamFailure()
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw streamFailure()
  }

  if (state.finished) throw streamFailure()

  if (value.type === "start" && typeof value.messageId === "string") {
    const metadata = value.messageMetadata
    if (
      state.started ||
      metadata?.sessionId !== state.sessionId ||
      typeof metadata?.runId !== "string" ||
      typeof metadata.userMessageId !== "string"
    ) {
      throw streamFailure()
    }
    state.started = true
    state.runId = metadata.runId
    state.userMessageId = metadata.userMessageId
    state.assistantMessageId = value.messageId
    return {
      type: "start",
      runId: metadata.runId,
      userMessageId: metadata.userMessageId,
      assistantMessageId: value.messageId,
    }
  }

  if (value.type === "text-start" && typeof value.id === "string") {
    if (
      !state.started ||
      state.metadata !== undefined ||
      state.textPartId !== undefined ||
      state.textEnded
    ) {
      throw streamFailure()
    }
    state.textPartId = value.id
    return undefined
  }

  if (
    value.type === "text-delta" &&
    typeof value.id === "string" &&
    typeof value.delta === "string"
  ) {
    if (
      !state.started ||
      state.metadata !== undefined ||
      state.textPartId !== value.id ||
      state.textEnded
    ) {
      throw streamFailure()
    }
    return { type: "text-delta", delta: value.delta }
  }

  if (value.type === "text-end" && typeof value.id === "string") {
    if (
      !state.started ||
      state.metadata !== undefined ||
      state.textPartId !== value.id ||
      state.textEnded
    ) {
      throw streamFailure()
    }
    state.textEnded = true
    return undefined
  }

  if (value.type === "message-metadata") {
    const outcome = value.messageMetadata?.outcome
    if (
      !state.started ||
      state.metadata !== undefined ||
      !isRunSummary(outcome) ||
      outcome.status === "running" ||
      (outcome.status === "completed" &&
        (state.textPartId === undefined || !state.textEnded)) ||
      (state.textPartId !== undefined && !state.textEnded) ||
      outcome.runId !== state.runId ||
      outcome.userMessageId !== state.userMessageId ||
      outcome.assistantMessageId !== state.assistantMessageId
    ) {
      throw streamFailure()
    }
    state.metadata = outcome
    return undefined
  }

  if (
    value.type === "finish" &&
    (value.finishReason === "stop" || value.finishReason === "error")
  ) {
    if (!state.started || state.metadata === undefined) throw streamFailure()
    if (
      (state.metadata.status === "completed" && value.finishReason !== "stop") ||
      (state.metadata.status === "failed" && value.finishReason !== "error")
    ) {
      throw streamFailure()
    }
    state.finished = true
    return { type: "finish", outcome: state.metadata }
  }

  throw streamFailure()
}

export async function startRun(
  sessionId: string,
  text: string,
  signal: AbortSignal,
  onEvent: (event: RunStreamEvent) => void,
): Promise<void> {
  const response = await fetch(
    "/api/sessions/" + encodeURIComponent(sessionId) + "/runs",
    {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal,
    },
  )

  if (!response.ok) throw await readError(response)
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim()
  if (
    contentType !== "text/event-stream" ||
    response.headers.get("x-vercel-ai-ui-message-stream") !== "v1" ||
    response.body === null
  ) {
    throw streamFailure()
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const streamState = {
    sessionId,
    started: false,
    textEnded: false,
    metadata: undefined as RunSummary | undefined,
    finished: false,
    doneSeen: false,
  }

  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break

      buffer += decoder.decode(chunk.value, { stream: true })
      buffer = buffer.replace(/\r\n/g, "\n")

      let boundary = buffer.indexOf("\n\n")
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(line.startsWith("data: ") ? 6 : 5))
          .join("\n")

        if (data === "[DONE]") {
          if (!streamState.finished || streamState.doneSeen) throw streamFailure()
          streamState.doneSeen = true
          boundary = buffer.indexOf("\n\n")
          continue
        }
        if (streamState.doneSeen && data) throw streamFailure()
        if (data) {
          const event = parseStreamEvent(data, streamState)
          if (event !== undefined) {
            onEvent(event)
          }
        }
        boundary = buffer.indexOf("\n\n")
      }
    }
    buffer += decoder.decode()
    if (buffer.trim() !== "") throw streamFailure()
  } finally {
    reader.releaseLock()
  }

  if (!streamState.finished || !streamState.doneSeen) throw streamFailure()
}

export function isProductError(value: unknown): value is ProductError {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "code" in value &&
    typeof value.code === "string"
  )
}
