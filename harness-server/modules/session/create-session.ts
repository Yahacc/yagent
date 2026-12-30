import { randomUUID } from "node:crypto"
import type {
  CreateHostSession,
  HostSessionRefs,
  ModelConfigRef,
  RunSummary,
  RunTextAgent,
  RuntimeEnvironmentSnapshot,
  SessionApplicationPort,
  SessionDetail,
  SessionSummary,
} from "../../../contracts/index.ts"
import { ProductFailure } from "../../product-error.ts"
import {
  startTextRun,
  type TextRunStore,
} from "./start-text-run.ts"

/** 随会话一起提交的内部创建记录。 */
export interface NewSessionRecord {
  /** 由服务端认证的会话所有者。 */
  principalId: string
  /** 本次预分配的会话标识。 */
  sessionId: string
  /** 保存和展示的会话标题。 */
  title: string
  /** 创建时刻，使用 UTC RFC 3339。 */
  createdAt: string
  /** 会话所用的模型和工作目录。 */
  environment: RuntimeEnvironmentSnapshot
  /** PI Host 会话及其初始检查点。 */
  host: HostSessionRefs
}

/** 创建会话需要的工作目录、原子写入及授权查询。 */
export interface SessionStore {
  /** 校验创建权限并预备会话的独立工作目录。 */
  prepareWorkspace(principalId: string, sessionId: string): string
  /** 已确认未提交时，移除新建的空目录。 */
  discardWorkspace(sessionId: string): void
  /** 复核创建权限并原子提交会话。 */
  commitSession(record: NewSessionRecord): SessionSummary
  /** 查询获准读取的会话及已提交历史。 */
  findSessionDetail(principalId: string, sessionId: string): SessionDetail | undefined
  /** 查询获准读取的单个运行。 */
  findRun(principalId: string, sessionId: string, runId: string): RunSummary | undefined
  /** 列出当前主体获准读取的会话。 */
  listSessions(principalId: string): SessionSummary[]
}

export interface SessionApplication extends SessionApplicationPort {
  /** 等待所有已受理后台运行完成结算。 */
  waitForRuns(): Promise<void>
}

export function createSessionApplication(
  store: SessionStore & TextRunStore,
  createHostSession: CreateHostSession,
  defaultModel: ModelConfigRef,
  systemPrompt: string,
  runTextAgent: RunTextAgent,
): SessionApplication {
  const { modelId, apiUrl } = defaultModel
  const pendingRuns = new Set<Promise<void>>()
  return {
    createSession(principalId) {
      const sessionId = randomUUID()
      const workspace = store.prepareWorkspace(principalId, sessionId)
      try {
        let host: HostSessionRefs
        try {
          host = createHostSession(sessionId, workspace)
        } catch (cause) {
          throw new ProductFailure("host-unavailable", { cause })
        }
        return store.commitSession({
          principalId,
          sessionId,
          title: "新会话",
          createdAt: new Date().toISOString(),
          environment: { modelId, apiUrl, workspace },
          host,
        })
      } catch (error) {
        try {
          store.discardWorkspace(sessionId)
        } catch (cleanupError) {
          throw new ProductFailure("storage-unavailable", {
            cause: new AggregateError([error, cleanupError], "会话创建失败，工作区无法安全回收。"),
          })
        }
        throw error
      }
    },
    listSessions: store.listSessions,
    openSession(principalId, sessionId) {
      const session = store.findSessionDetail(principalId, sessionId)
      if (!session) throw new ProductFailure("session-not-found")
      return session
    },
    getRun(principalId, sessionId, runId) {
      const run = store.findRun(principalId, sessionId, runId)
      if (!run) throw new ProductFailure("run-not-found")
      return run
    },
    startRun(principalId, sessionId, text) {
      const run = startTextRun(
        store,
        runTextAgent,
        defaultModel,
        systemPrompt,
        principalId,
        sessionId,
        text,
      )
      pendingRuns.add(run.settlement)
      void run.settlement.then(
        () => pendingRuns.delete(run.settlement),
        () => pendingRuns.delete(run.settlement),
      )
      return run.chunks
    },
    async waitForRuns() {
      while (pendingRuns.size > 0) {
        await Promise.allSettled([...pendingRuns])
      }
    },
  }
}
