import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime } from "@assistant-ui/react"
import type { ThreadMessageLike } from "@assistant-ui/react"
import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { MAX_INPUT_LENGTH } from "../shared.ts"
import type { ChatEvent, ReplyFileResponse, Turn } from "../shared.ts"
import "./style.css"

async function request(path: string, options?: RequestInit) {
  const response = await fetch(path, options)
  if (!response.ok) {
    const body: { error?: string } = await response.json()
    throw new Error(body.error || "对话服务请求失败。")
  }
  return response
}

/** 逐帧读取对话事件，网络结束时由调用方检查是否收到终态。 */
async function* readEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let end = buffer.indexOf("\n\n")
      while (end >= 0) {
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (frame.startsWith("data: ")) yield JSON.parse(frame.slice(6)) as ChatEvent
        end = buffer.indexOf("\n\n")
      }
    }
  } finally {
    await reader.cancel()
  }
}

const convertMessage = (message: ThreadMessageLike) => message

function ReplyFileButton({ turnId }: { /** 已保存完整回复所属的轮次 ID。 */ turnId: string }) {
  const [writing, setWriting] = useState(false)
  const [path, setPath] = useState("")
  const [error, setError] = useState("")
  const writeLock = useRef(false)

  async function writeFile() {
    if (writeLock.current) return
    writeLock.current = true
    setWriting(true)
    setPath("")
    setError("")
    try {
      const response = await request("/api/chat/" + turnId + "/file", { method: "POST" })
      const result = await response.json() as ReplyFileResponse
      setPath(result.path)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "文件写入未确认，请重试。")
    } finally {
      writeLock.current = false
      setWriting(false)
    }
  }

  return <div className="reply-file">
    <button type="button" disabled={writing} onClick={() => void writeFile()}>
      {writing ? "正在写入…" : "写入新文件"}
    </button>
    {path && <p role="status">已写入 <code>{path}</code></p>}
    {error && <p className="error" role="alert">{error}</p>}
  </div>
}

function App() {
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState("")
  const [streamText, setStreamText] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState("")
  const submitLock = useRef(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const latest = turns.at(-1)
  const running = latest?.status === "running"
  const busy = submitting || running

  useEffect(() => {
    if (submitting) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      try {
        const response = await request("/api/chat", { signal: controller.signal })
        const history = await response.json() as Turn[]
        if (controller.signal.aborted || submitLock.current) return
        setTurns(history)
        setLoaded(true)
        if (history.at(-1)?.status === "running") timer = setTimeout(refresh, 1000)
      } catch {
        if (!controller.signal.aborted) setError("会话读取失败，请重试。")
      }
    }
    void refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [reload, submitting])

  function updateTurn(turn: Turn) {
    setTurns((history) => history.some((item) => item.id === turn.id)
      ? history.map((item) => item.id === turn.id ? turn : item)
      : [...history, turn])
  }

  async function send() {
    const input = draft.trim()
    if (!input || input.length > MAX_INPUT_LENGTH || busy || submitLock.current) return
    submitLock.current = true
    setSubmitting(true)
    setError("")
    let ended = false
    try {
      const response = await request("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input }),
      })
      if (!response.body) throw new Error("未收到对话数据。")
      for await (const event of readEvents(response.body)) {
        if (event.type === "delta") {
          setStreamText((text) => text + event.text)
        } else {
          updateTurn(event.turn)
          if (event.type === "start") setDraft("")
          if (event.type === "end") ended = true
        }
      }
      if (!ended) throw new Error("连接已断开，正在重新读取本轮状态。")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "发送失败，请重试。")
    } finally {
      setStreamText("")
      submitLock.current = false
      setSubmitting(false)
      inputRef.current?.focus()
    }
  }

  async function stop() {
    if (!running || !latest || stopping) return
    setStopping(true)
    try {
      await request("/api/chat/" + latest.id + "/cancel", { method: "POST" })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "停止请求失败。")
    } finally {
      setStopping(false)
      setReload((value) => value + 1)
    }
  }

  const messages = turns.flatMap((turn): ThreadMessageLike[] => {
    const reply = turn.reply
      || (turn.status === "running" ? (streamText || "正在生成…") : "")
      || (turn.status === "cancelled" ? "已停止生成。" : "")
      || (turn.status === "interrupted" ? "服务重启，本轮回复已中断。" : "")
      || turn.error
    const user: ThreadMessageLike = { id: turn.id, role: "user", content: turn.input }
    return reply ? [user, {
      id: turn.id + "-reply",
      role: "assistant",
      content: reply,
      metadata: { custom: turn.status === "completed" && turn.reply ? { turnId: turn.id } : {} },
    }] : [user]
  })
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage,
    isRunning: busy,
    onNew: send,
    onCancel: stop,
  })

  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="chat">
      <header><h1>yagent</h1></header>
      <ThreadPrimitive.Viewport className="history" aria-label="对话记录">
        {loaded && turns.length === 0 && <p className="empty">想聊点什么？</p>}
        <ThreadPrimitive.Messages>{({ message }) => <MessagePrimitive.Root className={"message " + message.role}>
          <MessagePrimitive.Parts />
          {message.role === "assistant" && typeof message.metadata.custom.turnId === "string"
            && <ReplyFileButton turnId={message.metadata.custom.turnId} />}
        </MessagePrimitive.Root>}</ThreadPrimitive.Messages>
      </ThreadPrimitive.Viewport>
      <form className="composer" onSubmit={(event) => { event.preventDefault(); void send() }}>
        {error && <div className="error" role="alert">
          {error}{" "}
          <button type="button" onClick={() => { setError(""); setReload((value) => value + 1) }}>刷新记录</button>
        </div>}
        <label htmlFor="prompt" className="visually-hidden">提问</label>
        <textarea id="prompt" ref={inputRef} rows={3} maxLength={MAX_INPUT_LENGTH} readOnly={submitting}
          placeholder="输入你的问题" value={draft} onChange={(event) => setDraft(event.target.value)} />
        {busy
          ? <button type="button" disabled={!running || stopping} onClick={() => void stop()}>
            {stopping ? "正在停止…" : "停止生成"}
          </button>
          : <button type="submit" disabled={!loaded || !draft.trim()}>发送</button>}
      </form>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>
}

createRoot(document.getElementById("root")!).render(<App />)

