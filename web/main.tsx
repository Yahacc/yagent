import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime } from "@assistant-ui/react"
import type { ThreadMessageLike } from "@assistant-ui/react"
import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { MAX_INPUT_LENGTH } from "../contracts/index.ts"
import type { ProductError, RunView, SessionView, StreamPart } from "../contracts/index.ts"
import "./style.css"

const sessionKey = "yagent.harness.session"
const sessionUrl = (sessionId: string) => "/api/sessions/" + sessionId
const convertMessage = (message: ThreadMessageLike) => message

async function request(path: string, options?: RequestInit) {
  const response = await fetch(path, options)
  if (!response.ok) {
    const body: Partial<ProductError> = await response.json()
    throw new Error(body.message || "请求失败，请重试。")
  }
  return response
}

const jsonPost = (body: object): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

/** 读取 AI SDK SSE，正文增量与产品终态分别处理。 */
async function* readParts(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let end = /\r?\n\r?\n/.exec(buffer)
      while (end) {
        const data = buffer.slice(0, end.index).split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, "")).join("\n")
        buffer = buffer.slice(end.index + end[0].length)
        if (data === "[DONE]") return
        if (data) yield JSON.parse(data) as StreamPart
        end = /\r?\n\r?\n/.exec(buffer)
      }
    }
  } finally { await reader.cancel() }
}

/** 未确认是否被服务端接受的原始提交。 */
interface Pending {
  /** 同一任务重试时保留的 UUID。 */ requestId: string
  /** 不能随输入框编辑改变的正文。 */ input: string
}

const pendingKey = (sessionId: string) => "yagent.harness.pending." + sessionId

function App() {
  const [sessionId, setSessionId] = useState(() => localStorage.getItem(sessionKey) || "")
  const [runs, setRuns] = useState<RunView[]>([])
  const [draft, setDraft] = useState("")
  const [streamText, setStreamText] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [loading, setLoading] = useState(false)
  const [ready, setReady] = useState(false)
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState("")
  const [pending, setPending] = useState<Pending | undefined>()
  const lock = useRef(false)
  const latest = runs.at(-1)
  const running = latest?.result.status === "running"
  const busy = submitting || running

  useEffect(() => {
    if (!sessionId || submitting) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function readSession() {
      try {
        const response = await request(sessionUrl(sessionId), { signal: controller.signal })
        const view: { session: SessionView; runs: RunView[] } = await response.json()
        if (controller.signal.aborted || lock.current) return
        setRuns(view.runs)
        const saved = localStorage.getItem(pendingKey(sessionId))
        const attempt = saved ? JSON.parse(saved) as Pending : undefined
        const accepted = attempt && view.runs.some((run) => run.requestId === attempt.requestId)
        if (accepted) {
          localStorage.removeItem(pendingKey(sessionId))
          setDraft((value) => value.trim() === attempt.input ? "" : value)
        }
        setPending(accepted ? undefined : attempt)
        if (attempt && !accepted) setDraft(attempt.input)
        setReady(true)
        if (view.runs.at(-1)?.result.status === "running") timer = setTimeout(readSession, 1000)
        else setStopping(false)
      } catch (error) {
        if (!controller.signal.aborted) setNotice(error instanceof Error ? error.message : "无法确认会话状态。")
      }
    }
    void readSession()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId, reload, submitting])

  async function newSession() {
    if (busy || lock.current) return
    lock.current = true
    setLoading(true)
    setNotice("")
    try {
      const response = await request("/api/sessions", jsonPost({}))
      const session: SessionView = await response.json()
      localStorage.setItem(sessionKey, session.id)
      setRuns([])
      setPending(undefined)
      setDraft("")
      setReady(false)
      setSessionId(session.id)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "创建会话失败。")
    } finally { lock.current = false; setLoading(false) }
  }

  function updateRun(run: RunView) {
    setRuns((history) => history.some((item) => item.id === run.id)
      ? history.map((item) => item.id === run.id ? run : item) : [...history, run])
  }

  async function send() {
    const input = pending?.input ?? draft.trim()
    if (!ready || !input || input.length > MAX_INPUT_LENGTH || busy || lock.current) return
    const attempt = pending ?? { requestId: crypto.randomUUID(), input }
    lock.current = true
    setSubmitting(true)
    setNotice("")
    const clearPending = () => { localStorage.removeItem(pendingKey(sessionId)); setPending(undefined) }
    const markAccepted = (run: RunView) => {
      updateRun(run)
      clearPending()
      setDraft("")
    }
    try {
      localStorage.setItem(pendingKey(sessionId), JSON.stringify(attempt))
      setPending(attempt)
      const response = await fetch(sessionUrl(sessionId) + "/runs", jsonPost(attempt))
      if (!response.ok) {
        const error: Partial<ProductError> = await response.json()
        if (error.code && error.code !== "STORAGE_UNAVAILABLE") clearPending()
        throw new Error(error.message || "任务未能启动。")
      }
      if (response.headers.get("content-type")?.startsWith("application/json")) {
        markAccepted(await response.json() as RunView)
        return
      }
      if (response.headers.get("x-vercel-ai-ui-message-stream") !== "v1" || !response.body) throw new Error("未收到有效的任务流。")
      let ended = false
      for await (const part of readParts(response.body)) {
        if (part.type === "text-start") setStreamText("")
        if (part.type === "text-delta") setStreamText((text) => text + part.delta)
        if (part.type === "data-yagent-run-started") markAccepted(part.data.run)
        if (part.type === "data-yagent-run-ended") { markAccepted(part.data.run); ended = true }
        if (part.type === "error") throw new Error(part.errorText)
      }
      if (!ended) throw new Error("未收到运行终态，正在重新读取会话。")
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "请求结果未确认，请刷新记录。")
    } finally {
      setStreamText("")
      lock.current = false
      setSubmitting(false)
    }
  }

  async function stop() {
    if (!latest || !running || stopping) return
    setStopping(true)
    try { await request(sessionUrl(sessionId) + `/runs/${latest.id}/cancel`, { method: "POST" }) }
    catch (error) {
      setStopping(false)
      setNotice(error instanceof Error ? error.message : "停止请求失败。")
    } finally { setReload((value) => value + 1) }
  }

  const messages = runs.flatMap((run): ThreadMessageLike[] => {
    const result = run.result
    const text = result.status === "completed" ? result.reply : result.status === "failed" ? result.error.message
      : result.status === "cancelled" ? "任务已停止。" : result.status === "interrupted" ? "任务已中断。" : streamText || "正在运行…"
    return [{ id: run.id, role: "user", content: run.input }, { id: run.id + "-reply", role: "assistant", content: text }]
  })
  const runtime = useExternalStoreRuntime({ messages, convertMessage, isRunning: busy, onNew: send, onCancel: stop })

  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="chat">
      <header><h1>yagent</h1><button type="button" onClick={() => void newSession()} disabled={busy || loading}>新建会话</button></header>
      <ThreadPrimitive.Viewport className="history" aria-label="对话记录">
        {!runs.length && <p className="empty">{ready ? "试试：把下面的内容写入 notes.md。" : sessionId ? "正在读取会话…" : "新建会话后开始。"}</p>}
        <ThreadPrimitive.Messages>{({ message }) => {
          const run = message.role === "assistant" ? runs.find(({ id }) => id + "-reply" === message.id) : undefined
          return <MessagePrimitive.Root className={"message " + message.role}>
            <MessagePrimitive.Parts />
            {run?.result.status === "completed" && run.result.delivery.artifacts.length > 0 && <div className="reply-file">
              {run.result.delivery.artifacts.map((artifact) => <a key={artifact.id} download={artifact.name}
                href={sessionUrl(sessionId) + "/artifacts/" + artifact.id}>{artifact.name}</a>)}
            </div>}
          </MessagePrimitive.Root>
        }}</ThreadPrimitive.Messages>
      </ThreadPrimitive.Viewport>
      <form className="composer" onSubmit={(event) => { event.preventDefault(); void send() }}>
        {notice && <div className="error" role="alert">{notice}{" "}<button type="button" onClick={() => {
          setNotice(""); setReload((value) => value + 1)
        }}>刷新会话</button></div>}
        <label htmlFor="prompt" className="visually-hidden">任务</label>
        <textarea id="prompt" rows={3} maxLength={MAX_INPUT_LENGTH} readOnly={submitting || !!pending}
          disabled={!ready} placeholder="输入任务" value={draft} onChange={(event) => setDraft(event.target.value)} />
        {busy ? <button type="button" disabled={!running || stopping} onClick={() => void stop()}>{stopping ? "正在停止…" : "停止任务"}</button>
          : <button type="submit" disabled={!ready || loading || !draft.trim()}>{pending ? "重试原任务" : "发送"}</button>}
      </form>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>
}

createRoot(document.getElementById("root")!).render(<App />)
