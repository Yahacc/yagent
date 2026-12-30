import { useEffect, useRef, useState } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import type {
  ConversationMessage,
  RunSummary,
  SessionDetail,
  SessionSummary,
} from "../../contracts/index.ts";
import {
  createSession,
  getRun,
  isProductError,
  listSessions,
  openSession,
  startRun,
} from "./api.ts";

const currentSessionKey = "yagent.currentSession";

type ActiveOperation = "opening" | "creating" | "refreshing";

interface PendingExchange {
  runId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
  userText: string;
  assistantText: string;
  phase: "starting" | "streaming" | "syncing";
}

const errorMessages: Readonly<Record<string, string>> = {
  unauthenticated: "请先通过本机服务认证。",
  "session-not-found": "这个会话已不存在，或当前账号无权访问。",
  "run-not-found": "这次运行已不存在，请刷新会话。",
  "authorization-denied": "当前账号无权访问这个会话。",
  "environment-unavailable": "会话绑定的运行环境当前不可用。",
  "host-unavailable": "Agent 服务暂时无法建立会话。",
  "storage-unavailable": "本地记录暂不可用，请稍后重试。",
  "run-active": "当前会话已有回复正在生成，请稍候。",
  "invalid-input": "发送内容无效，请调整后再试。",
  "request-failed": "请求没有完成，请检查本地服务后重试。",
};

function describeError(error: unknown): string {
  if (isProductError(error)) {
    return errorMessages[error.code] ?? "操作未能完成，请稍后重试。";
  }
  if (error instanceof TypeError) {
    return "无法连接本地服务，请确认服务已启动。";
  }
  return "操作未能完成，请稍后重试。";
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      error.name === "AbortError")
  );
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "时间未知";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function readStoredSession(): string {
  try {
    return localStorage.getItem(currentSessionKey) ?? "";
  } catch {
    return "";
  }
}

function storeCurrentSession(sessionId: string): void {
  try {
    localStorage.setItem(currentSessionKey, sessionId);
  } catch {
    // 存储被禁用时仍可在当前页面完成本次会话操作。
  }
}

function emptySession(summary: SessionSummary): SessionDetail {
  return { ...summary, messages: [], runs: [] };
}

function messageText(message: AppendMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function latestRunningRun(runs: readonly RunSummary[]): RunSummary | undefined {
  return [...runs].reverse().find((run) => run.status === "running");
}

function runStatusLabel(run: RunSummary): string {
  if (run.status === "running") return "进行中";
  if (run.status === "completed") return "已完成";
  return "失败";
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, milliseconds);
    signal.addEventListener(
      "abort",
      () => {
        window.clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function SessionItem({
  session,
  selected,
  disabled,
  onSelect,
}: {
  session: SessionSummary;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      className="session-item"
      type="button"
      aria-current={selected ? "page" : undefined}
      disabled={disabled}
      onClick={onSelect}
    >
      <span className="session-item__topline">
        <span className="session-item__title">{session.title}</span>
        <time dateTime={session.createdAt}>
          {formatTime(session.createdAt)}
        </time>
      </span>
      <span className="session-item__meta">
        {session.environment.modelId}
      </span>
    </button>
  );
}

function Message({
  message,
}: {
  message: Pick<ConversationMessage, "role" | "text" | "createdAt">;
}) {
  const user = message.role === "user";
  return (
    <article className={"message message--" + message.role}>
      <div className="message__meta">
        <strong>{user ? "你" : "Agent"}</strong>
        <time dateTime={message.createdAt}>
          {formatTime(message.createdAt)}
        </time>
      </div>
      <div className="message__body">{message.text}</div>
    </article>
  );
}

function Conversation({
  session,
  pending,
}: {
  session: SessionDetail | undefined;
  pending: PendingExchange | undefined;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const messages = session?.messages ?? [];
  const pendingUserRecorded =
    pending?.userMessageId !== undefined &&
    messages.some(
      (message) => message.messageId === pending.userMessageId,
    );
  const pendingAssistantRecorded =
    pending?.assistantMessageId !== undefined &&
    messages.some(
      (message) => message.messageId === pending.assistantMessageId,
    );

  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages.length, pending?.assistantText, pending?.phase]);

  if (messages.length === 0 && !pending) {
    return (
      <div className="conversation conversation--empty" ref={scroller}>
        <div className="conversation__placeholder">
          <span aria-hidden="true">Y</span>
          <p>发送一条消息，开始一次新的对话。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="conversation" ref={scroller} aria-live="polite">
      {messages.map((message) => (
        <Message key={message.messageId} message={message} />
      ))}

      {pending && !pendingUserRecorded ? (
        <Message
          message={{
            role: "user",
            text: pending.userText,
            createdAt: new Date().toISOString(),
          }}
        />
      ) : null}

      {pending && !pendingAssistantRecorded ? (
        <article className="message message--assistant message--pending">
          <div className="message__meta">
            <strong>Agent</strong>
            <span>
              {pending.phase === "syncing" ? "正在确认" : "正在生成"}
            </span>
          </div>
          <div className="message__body">
            {pending.assistantText || (
              <span className="typing" aria-label="正在等待回复">
                <i />
                <i />
                <i />
              </span>
            )}
          </div>
        </article>
      ) : null}
    </div>
  );
}

function Composer({
  session,
  value,
  sending,
  running,
  onChange,
  onSend,
}: {
  session: SessionDetail | undefined;
  value: string;
  sending: boolean;
  running: boolean;
  onChange: (value: string) => void;
  onSend: () => void;
}) {
  const disabled = sending || running;
  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSend();
      }}
    >
      <label className="composer__label" htmlFor="message-input">
        消息
      </label>
      <textarea
        id="message-input"
        value={value}
        rows={2}
        maxLength={16_000}
        placeholder={
          session
            ? "继续对话…"
            : "输入消息，发送后会自动创建会话…"
        }
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <div className="composer__footer">
        <span>
          {running
            ? "回复生成中，完成后可以继续发送"
            : "Enter 发送 · Shift + Enter 换行"}
        </span>
        <button
          className="button button--primary composer__send"
          type="submit"
          disabled={disabled || !value.trim()}
        >
          {sending ? "发送中…" : running ? "生成中…" : "发送"}
        </button>
      </div>
    </form>
  );
}

function RunHistory({ runs }: { runs: readonly RunSummary[] }) {
  if (runs.length === 0) return null;
  return (
    <details className="run-history">
      <summary>
        运行记录
        <span>{runs.length}</span>
      </summary>
      <ol>
        {runs.map((run) => (
          <li key={run.runId}>
            <span
              className={"run-status run-status--" + run.status}
              aria-hidden="true"
            />
            <strong>{runStatusLabel(run)}</strong>
            <time dateTime={run.startedAt}>
              {formatTime(run.startedAt)}
            </time>
            {run.error ? <small>{run.error}</small> : null}
          </li>
        ))}
      </ol>
    </details>
  );
}

function SessionContent({
  session,
  pending,
  operation,
  composer,
  sending,
  onComposerChange,
  onSend,
  onRefresh,
}: {
  session: SessionDetail | undefined;
  pending: PendingExchange | undefined;
  operation: ActiveOperation | undefined;
  composer: string;
  sending: boolean;
  onComposerChange: (value: string) => void;
  onSend: () => void;
  onRefresh: () => void;
}) {
  const runningRun = session
    ? latestRunningRun(session.runs)
    : undefined;
  const running = sending || runningRun !== undefined || pending !== undefined;

  if (
    !session &&
    !pending &&
    (operation === "opening" || operation === "creating")
  ) {
    return (
      <section className="content-state" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <h1>{operation === "creating" ? "正在创建会话" : "正在打开会话"}</h1>
        <p>
          {operation === "creating"
            ? "正在保存会话信息。"
            : "正在读取对话记录。"}
        </p>
      </section>
    );
  }

  if (!session) {
    return (
      <section className="empty-chat">
        <header className="welcome-header">
          <span className="welcome-mark" aria-hidden="true">
            Y
          </span>
          <div>
            <p>YAGENT</p>
            <h1>从一个问题开始</h1>
            <span>发送后会自动创建会话，并保存对话记录。</span>
          </div>
        </header>
        <section className="chat-surface">
          <Conversation session={undefined} pending={pending} />
          <Composer
            session={undefined}
            value={composer}
            sending={sending}
            running={running}
            onChange={onComposerChange}
            onSend={onSend}
          />
        </section>
      </section>
    );
  }

  return (
    <article className="session-view">
      <header className="session-header">
        <div>
          <p className="session-kicker">当前会话</p>
          <h1>{session.title}</h1>
          <p className="session-created">
            创建于{" "}
            <time dateTime={session.createdAt}>
              {formatTime(session.createdAt)}
            </time>
            <span aria-hidden="true"> · </span>
            {session.environment.modelId}
          </p>
        </div>
        <div className="session-actions">
          <span
            className={
              "session-state" +
              (running ? " session-state--running" : "")
            }
          >
            <i aria-hidden="true" />
            {running ? "正在生成" : "可以继续对话"}
          </span>
          <button
            className="button button--quiet"
            type="button"
            disabled={operation !== undefined || running}
            onClick={onRefresh}
          >
            {operation === "refreshing" ? "刷新中…" : "刷新状态"}
          </button>
        </div>
      </header>

      <section className="chat-surface" aria-label="对话内容">
        <Conversation session={session} pending={pending} />
        <Composer
          session={session}
          value={composer}
          sending={sending}
          running={running}
          onChange={onComposerChange}
          onSend={onSend}
        />
      </section>

      <RunHistory runs={session.runs} />
    </article>
  );
}

export function App() {
  const [sessions, setSessions] = useState<readonly SessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [session, setSession] = useState<SessionDetail>();
  const [pending, setPending] = useState<PendingExchange>();
  const [composer, setComposer] = useState("");
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [operation, setOperation] = useState<ActiveOperation>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const sessionRequest = useRef<AbortController | undefined>(undefined);
  const runRequest = useRef<AbortController | undefined>(undefined);
  const selectedIdRef = useRef("");
  const sendingRef = useRef(false);
  const createPending = useRef(false);

  function beginSessionRequest(
    nextOperation: ActiveOperation,
  ): AbortController {
    sessionRequest.current?.abort();
    const controller = new AbortController();
    sessionRequest.current = controller;
    setOperation(nextOperation);
    setError("");
    return controller;
  }

  function isCurrentSessionRequest(
    controller: AbortController,
    sessionId?: string,
  ): boolean {
    return (
      !controller.signal.aborted &&
      sessionRequest.current === controller &&
      (sessionId === undefined || selectedIdRef.current === sessionId)
    );
  }

  function finishSessionRequest(controller: AbortController): void {
    if (isCurrentSessionRequest(controller)) setOperation(undefined);
  }

  function updateSessionSummary(summary: SessionSummary): void {
    setSessions((current) => [
      summary,
      ...current.filter(
        (item) => item.sessionId !== summary.sessionId,
      ),
    ]);
  }

  async function followRun(
    sessionId: string,
    runId: string,
    controller: AbortController,
  ): Promise<void> {
    try {
      while (
        !controller.signal.aborted &&
        selectedIdRef.current === sessionId
      ) {
        const latest = await getRun(sessionId, runId, controller.signal);
        if (
          controller.signal.aborted ||
          selectedIdRef.current !== sessionId
        ) {
          return;
        }
        setSession((current) => {
          if (!current || current.sessionId !== sessionId) return current;
          return {
            ...current,
            runs: current.runs.map((run) =>
              run.runId === latest.runId ? latest : run,
            ),
          };
        });

        if (latest.status !== "running") {
          const detail = await openSession(sessionId, controller.signal);
          if (
            !controller.signal.aborted &&
            selectedIdRef.current === sessionId
          ) {
            setSession(detail);
            updateSessionSummary(detail);
          }
          return;
        }
        await delay(1_000, controller.signal);
      }
    } catch (requestError) {
      if (
        !isAbortError(requestError) &&
        selectedIdRef.current === sessionId
      ) {
        setError(describeError(requestError));
      }
    }
  }

  function applyDetail(
    detail: SessionDetail,
    controller: AbortController,
  ): void {
    if (!isCurrentSessionRequest(controller, detail.sessionId)) return;
    setSession(detail);
    setSelectedId(detail.sessionId);
    selectedIdRef.current = detail.sessionId;
    storeCurrentSession(detail.sessionId);
  }

  function select(sessionId: string): void {
    if (
      sessionId === selectedIdRef.current &&
      (session || operation === "opening")
    ) {
      return;
    }

    runRequest.current?.abort();
    setPending(undefined);
    setComposer("");
    const controller = beginSessionRequest("opening");
    selectedIdRef.current = sessionId;
    setSelectedId(sessionId);
    setSession(undefined);
    storeCurrentSession(sessionId);

    void openSession(sessionId, controller.signal)
      .then((detail) => {
        applyDetail(detail, controller);
        if (!isCurrentSessionRequest(controller, detail.sessionId)) return;
        const runningRun = latestRunningRun(detail.runs);
        if (runningRun) {
          void followRun(detail.sessionId, runningRun.runId, controller);
        }
      })
      .catch((requestError: unknown) => {
        if (
          !isAbortError(requestError) &&
          isCurrentSessionRequest(controller, sessionId)
        ) {
          setError(describeError(requestError));
        }
      })
      .finally(() => {
        finishSessionRequest(controller);
      });
  }

  useEffect(() => {
    sessionRequest.current?.abort();
    runRequest.current?.abort();
    const controller = new AbortController();
    sessionRequest.current = controller;
    setLoadingSessions(true);
    setOperation(undefined);
    setError("");

    void listSessions(controller.signal)
      .then((result) => {
        if (!isCurrentSessionRequest(controller)) return;
        setSessions(result.sessions);
        setLoadingSessions(false);

        const storedId = readStoredSession();
        const preferred = result.sessions.find(
          (item) => item.sessionId === storedId,
        );
        const target = preferred ?? result.sessions[0];
        if (!target) {
          selectedIdRef.current = "";
          setSelectedId("");
          setSession(undefined);
          return;
        }
        select(target.sessionId);
      })
      .catch((requestError: unknown) => {
        if (
          !isAbortError(requestError) &&
          isCurrentSessionRequest(controller)
        ) {
          setError(describeError(requestError));
        }
      })
      .finally(() => {
        if (isCurrentSessionRequest(controller)) {
          setLoadingSessions(false);
        }
      });

    return () => {
      sessionRequest.current?.abort();
      runRequest.current?.abort();
      sessionRequest.current = undefined;
      runRequest.current = undefined;
    };
  }, []);

  async function handleCreate(): Promise<void> {
    if (createPending.current || loadingSessions || operation !== undefined) {
      return;
    }

    createPending.current = true;
    runRequest.current?.abort();
    setPending(undefined);
    setComposer("");
    const controller = beginSessionRequest("creating");

    try {
      const created = await createSession(controller.signal);
      if (!isCurrentSessionRequest(controller)) return;
      setSession(emptySession(created));
      setSelectedId(created.sessionId);
      selectedIdRef.current = created.sessionId;
      storeCurrentSession(created.sessionId);
      updateSessionSummary(created);
    } catch (requestError) {
      if (
        !isAbortError(requestError) &&
        isCurrentSessionRequest(controller)
      ) {
        setError(describeError(requestError));
      }
    } finally {
      createPending.current = false;
      finishSessionRequest(controller);
    }
  }

  async function handleRefresh(): Promise<void> {
    if (
      operation !== undefined ||
      sending ||
      !selectedId ||
      latestRunningRun(session?.runs ?? [])
    ) {
      return;
    }

    runRequest.current?.abort();
    const sessionId = selectedId;
    const controller = beginSessionRequest("refreshing");
    try {
      const [result, detail] = await Promise.all([
        listSessions(controller.signal),
        openSession(sessionId, controller.signal),
      ]);
      if (!isCurrentSessionRequest(controller, sessionId)) return;
      setSessions(result.sessions);
      applyDetail(detail, controller);
      const runningRun = latestRunningRun(detail.runs);
      if (runningRun) {
        void followRun(detail.sessionId, runningRun.runId, controller);
      }
    } catch (requestError) {
      if (
        !isAbortError(requestError) &&
        isCurrentSessionRequest(controller, sessionId)
      ) {
        setError(describeError(requestError));
      }
    } finally {
      finishSessionRequest(controller);
    }
  }

  async function handleSend(submittedText = composer): Promise<void> {
    const text = submittedText.trim();
    if (
      !text ||
      sendingRef.current ||
      latestRunningRun(session?.runs ?? [])
    ) {
      return;
    }

    sendingRef.current = true;
    setSending(true);
    setComposer("");
    setError("");
    setPending({
      userText: text,
      assistantText: "",
      phase: "starting",
    });

    let target = session;
    let createController: AbortController | undefined;
    let runController: AbortController | undefined;
    let baselineMessageCount = 0;

    try {
      if (!target) {
        createController = beginSessionRequest("creating");
        const created = await createSession(createController.signal);
        if (!isCurrentSessionRequest(createController)) return;
        target = emptySession(created);
        setSession(target);
        setSelectedId(created.sessionId);
        selectedIdRef.current = created.sessionId;
        storeCurrentSession(created.sessionId);
        updateSessionSummary(created);
        finishSessionRequest(createController);
      }

      if (!target) return;
      const sessionId = target.sessionId;
      baselineMessageCount = target.messages.length;
      runRequest.current?.abort();
      runController = new AbortController();
      runRequest.current = runController;

      try {
        await startRun(
          sessionId,
          text,
          runController.signal,
          (event) => {
            if (
              runController?.signal.aborted ||
              selectedIdRef.current !== sessionId
            ) return;
            if (event.type === "start") {
              setPending((current) =>
                current
                  ? {
                      ...current,
                      runId: event.runId,
                      userMessageId: event.userMessageId,
                      assistantMessageId: event.assistantMessageId,
                      phase: "streaming",
                    }
                  : current,
              );
            } else if (event.type === "text-delta") {
              setPending((current) =>
                current
                  ? {
                      ...current,
                      assistantText: current.assistantText + event.delta,
                      phase: "streaming",
                    }
                  : current,
              );
            } else {
              setPending((current) =>
                current ? { ...current, phase: "syncing" } : current,
              );
            }
          },
        );
      } catch (requestError) {
        if (
          runController.signal.aborted ||
          isAbortError(requestError) ||
          selectedIdRef.current !== sessionId
        ) return;

        setPending((current) =>
          current ? { ...current, phase: "syncing" } : current,
        );
        let detail: SessionDetail;
        try {
          detail = await openSession(sessionId, runController.signal);
        } catch {
          if (
            !runController.signal.aborted &&
            selectedIdRef.current === sessionId
          ) {
            setComposer(text);
            setPending(undefined);
            setError(describeError(requestError));
          }
          return;
        }

        if (
          runController.signal.aborted ||
          selectedIdRef.current !== sessionId
        ) return;

        setSession(detail);
        updateSessionSummary(detail);
        setPending(undefined);

        const accepted = detail.messages
          .slice(baselineMessageCount)
          .some((message) => message.role === "user" && message.text === text);
        const runningRun = latestRunningRun(detail.runs);

        if (runningRun) {
          void followRun(detail.sessionId, runningRun.runId, runController);
        }
        if (!accepted) {
          setComposer(text);
          setError(
            runningRun
              ? errorMessages["run-active"] ?? "当前会话已有运行。"
              : describeError(requestError),
          );
        }
        return;
      }

      if (
        runController.signal.aborted ||
        selectedIdRef.current !== sessionId
      ) return;
      setPending((current) =>
        current ? { ...current, phase: "syncing" } : current,
      );
      const detail = await openSession(sessionId, runController.signal);
      if (
        runController.signal.aborted ||
        selectedIdRef.current !== sessionId
      ) return;
      setSession(detail);
      updateSessionSummary(detail);
      setPending(undefined);
      const runningRun = latestRunningRun(detail.runs);
      if (runningRun) {
        void followRun(detail.sessionId, runningRun.runId, runController);
      }
    } catch (requestError) {
      if (
        !isAbortError(requestError) &&
        selectedIdRef.current === target?.sessionId
      ) {
        setPending(undefined);
        setError(describeError(requestError));
      }
    } finally {
      if (createController) finishSessionRequest(createController);
      sendingRef.current = false;
      setSending(false);
    }
  }

  const busy =
    loadingSessions ||
    operation === "opening" ||
    operation === "creating";
  const running = sending || pending !== undefined ||
    latestRunningRun(session?.runs ?? []) !== undefined;
  const assistantMessages = session?.messages ?? [];
  const runtime = useExternalStoreRuntime<ConversationMessage>({
    messages: assistantMessages,
    isRunning: running,
    isSendDisabled: busy || running,
    onNew: async (message) => {
      await handleSend(messageText(message));
    },
    convertMessage: (message): ThreadMessageLike => ({
      id: message.messageId,
      role: message.role,
      content: message.text,
      createdAt: new Date(message.createdAt),
      metadata: { runId: message.runId },
    }),
  });
  function sendThroughRuntime(): void {
    if (!composer.trim()) return;
    runtime.thread.composer.setText(composer);
    runtime.thread.composer.send();
  }

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <main className="app-shell">
      <header className="app-header">
        <a className="brand" href="/" aria-label="Yagent 首页">
          <span className="brand-mark" aria-hidden="true">
            Y
          </span>
          <strong>yagent</strong>
        </a>
        <button
          className="button button--primary"
          type="button"
          disabled={busy}
          onClick={() => void handleCreate()}
        >
          <span aria-hidden="true">＋</span>
          {operation === "creating" ? "正在创建…" : "新建会话"}
        </button>
      </header>

      <div className="app-body">
        <aside className="session-sidebar" aria-label="会话列表">
          <div className="sidebar-heading">
            <h2>会话</h2>
          </div>
          <div className="session-list">
            {loadingSessions && sessions.length === 0 ? (
              <div className="sidebar-skeleton" aria-label="正在加载会话">
                <span />
                <span />
                <span />
              </div>
            ) : sessions.length === 0 ? (
              <p className="sidebar-empty">
                直接发送消息即可创建第一个会话。
              </p>
            ) : (
              sessions.map((item) => (
                <SessionItem
                  key={item.sessionId}
                  session={item}
                  selected={item.sessionId === selectedId}
                  disabled={operation === "creating"}
                  onSelect={() => select(item.sessionId)}
                />
              ))
            )}
          </div>
        </aside>

        <section className="workspace">
          {error ? (
            <div className="notice" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setError("")}>
                关闭
              </button>
            </div>
          ) : null}
          <SessionContent
            session={session}
            pending={pending}
            operation={operation}
            composer={composer}
            sending={sending}
            onComposerChange={setComposer}
            onSend={sendThroughRuntime}
            onRefresh={() => void handleRefresh()}
          />
        </section>
      </div>
      </main>
    </AssistantRuntimeProvider>
  );
}
