import type {
  ProductError,
  SessionListResult,
  SessionSummary,
} from "../../contracts/index.ts"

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
): Promise<SessionSummary> {
  return requestJson<SessionSummary>(
    "/api/sessions/" + encodeURIComponent(sessionId),
    {
      headers: { Accept: "application/json" },
      signal,
    },
  )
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
