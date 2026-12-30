import { useEffect, useRef, useState } from "react";
import type { SessionSummary } from "../../contracts/index.ts";
import {
  createSession,
  isProductError,
  listSessions,
  openSession,
} from "./api.ts";

const currentSessionKey = "yagent.currentSession";

type ActiveOperation = "opening" | "creating" | "refreshing";

const errorMessages: Readonly<Record<string, string>> = {
  unauthenticated: "请先通过本机服务认证。",
  "session-not-found": "这个会话已不存在，或当前账号无权访问。",
  "authorization-denied": "当前账号无权访问这个会话。",
  "environment-unavailable": "会话绑定的运行环境当前不可用。",
  "host-unavailable": "Agent 服务暂时无法建立会话。",
  "storage-unavailable": "本地记录暂不可用，请稍后重试。",
  "invalid-input": "会话请求无效，请刷新后再试。",
  "request-failed": "请求没有完成，请检查本地服务后重试。",
};

function describeError(error: unknown): string {
  if (isProductError(error)) {
    return errorMessages[error.code] ?? "会话操作未能完成，请稍后重试。";
  }

  if (error instanceof TypeError) {
    return "无法连接本地服务，请确认服务已启动。";
  }

  return "会话操作未能完成，请稍后重试。";
}

function formatCreatedAt(createdAt: string): string {
  const date = new Date(createdAt);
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
          {formatCreatedAt(session.createdAt)}
        </time>
      </span>
      <span className="session-item__meta">
        {session.environment.modelId}
      </span>
    </button>
  );
}

function SessionContent({
  session,
  operation,
  onRefresh,
}: {
  session: SessionSummary | undefined;
  operation: ActiveOperation | undefined;
  onRefresh: () => void;
}) {
  const loading = operation === "opening" || operation === "creating";
  const refreshing = operation === "refreshing";

  if (loading && !session) {
    return (
      <section className="content-state" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <h1>{operation === "creating" ? "正在创建会话" : "正在打开会话"}</h1>
        <p>
          {operation === "creating"
            ? "正在保存会话信息。"
            : "正在读取会话信息。"}
        </p>
      </section>
    );
  }

  if (!session) {
    return (
      <section className="content-state content-state--empty">
        <span className="empty-mark" aria-hidden="true">
          +
        </span>
        <h1>创建一个默认会话</h1>
        <p>会话会绑定部署提供的默认模型。</p>
      </section>
    );
  }

  return (
    <article className="session-view">
      <header className="session-header">
        <div>
          <h1>{session.title}</h1>
          <p className="session-created">
            创建于{" "}
            <time dateTime={session.createdAt}>
              {formatCreatedAt(session.createdAt)}
            </time>
          </p>
        </div>
        <button
          className="button button--quiet"
          type="button"
          disabled={operation !== undefined}
          onClick={onRefresh}
        >
          {refreshing ? "刷新中…" : "刷新状态"}
        </button>
      </header>

      <section className="environment" aria-labelledby="environment-title">
        <h2 id="environment-title">模型</h2>
        <strong className="environment__model">
          {session.environment.modelId}
        </strong>
      </section>
    </article>
  );
}

export function App() {
  const [sessions, setSessions] = useState<readonly SessionSummary[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [session, setSession] = useState<SessionSummary>();
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [operation, setOperation] = useState<ActiveOperation | undefined>(
    undefined,
  );
  const [error, setError] = useState("");
  const requestController = useRef<AbortController | undefined>(undefined);
  const createPending = useRef(false);
  const creating = operation === "creating";

  function beginRequest(nextOperation: ActiveOperation): AbortController {
    requestController.current?.abort();
    const controller = new AbortController();
    requestController.current = controller;
    setOperation(nextOperation);
    setError("");
    return controller;
  }

  function isCurrentRequest(controller: AbortController): boolean {
    return (
      !controller.signal.aborted &&
      controller === requestController.current
    );
  }

  function finishRequest(controller: AbortController): void {
    if (isCurrentRequest(controller)) setOperation(undefined);
  }

  function select(sessionId: string): void {
    if (sessionId === selectedId && (session || operation === "opening")) {
      return;
    }

    const controller = beginRequest("opening");
    setSelectedId(sessionId);
    setSession(undefined);
    storeCurrentSession(sessionId);

    void openSession(sessionId, controller.signal)
      .then((nextSession) => {
        if (!isCurrentRequest(controller)) return;
        setSession(nextSession);
        setSelectedId(nextSession.sessionId);
        storeCurrentSession(nextSession.sessionId);
      })
      .catch((requestError: unknown) => {
        if (!isCurrentRequest(controller)) return;
        const message = describeError(requestError);
        if (message) setError(message);
      })
      .finally(() => {
        finishRequest(controller);
      });
  }

  useEffect(() => {
    requestController.current?.abort();
    const controller = new AbortController();
    requestController.current = controller;
    setLoadingSessions(true);
    setOperation(undefined);
    setError("");

    void listSessions(controller.signal)
      .then((result) => {
        if (!isCurrentRequest(controller)) return;

        setSessions(result.sessions);
        setLoadingSessions(false);
        const storedId = readStoredSession();
        const preferred = result.sessions.find(
          (session) => session.sessionId === storedId,
        );
        const target = preferred ?? result.sessions[0];

        if (!target) {
          setSelectedId("");
          setSession(undefined);
          return;
        }

        select(target.sessionId);
      })
      .catch((requestError: unknown) => {
        if (!isCurrentRequest(controller)) return;
        setError(describeError(requestError));
      })
      .finally(() => {
        if (isCurrentRequest(controller)) setLoadingSessions(false);
      });

    return () => {
      requestController.current?.abort();
      requestController.current = undefined;
    };
  }, []);

  async function handleCreate(): Promise<void> {
    if (creating || loadingSessions || createPending.current) return;

    createPending.current = true;
    const controller = beginRequest("creating");

    try {
      const created = await createSession(controller.signal);
      if (!isCurrentRequest(controller)) return;

      setSession(created);
      setSelectedId(created.sessionId);
      storeCurrentSession(created.sessionId);
      setSessions((current) => [
        created,
        ...current.filter(
          (session) => session.sessionId !== created.sessionId,
        ),
      ]);
    } catch (requestError) {
      if (!isCurrentRequest(controller)) return;
      setError(describeError(requestError));
    } finally {
      createPending.current = false;
      finishRequest(controller);
    }
  }

  async function handleRefresh(): Promise<void> {
    if (operation !== undefined || !selectedId) return;

    const sessionId = selectedId;
    const controller = beginRequest("refreshing");

    try {
      const [result, nextSession] = await Promise.all([
        listSessions(controller.signal),
        openSession(sessionId, controller.signal),
      ]);
      if (!isCurrentRequest(controller)) return;

      setSessions(result.sessions);
      setSession(nextSession);
      setSelectedId(nextSession.sessionId);
      storeCurrentSession(nextSession.sessionId);
    } catch (requestError) {
      if (!isCurrentRequest(controller)) return;
      setError(describeError(requestError));
    } finally {
      finishRequest(controller);
    }
  }

  const busy = creating || loadingSessions;

  return (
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
          {creating ? "正在创建…" : "新建会话"}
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
              <p className="sidebar-empty">创建后，会话会显示在这里。</p>
            ) : (
              sessions.map((session) => (
                <SessionItem
                  key={session.sessionId}
                  session={session}
                  selected={session.sessionId === selectedId}
                  disabled={creating}
                  onSelect={() => select(session.sessionId)}
                />
              ))
            )}
          </div>
        </aside>

        <section className="workspace" aria-live="polite">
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
            operation={operation}
            onRefresh={() => void handleRefresh()}
          />
        </section>
      </div>
    </main>
  );
}
