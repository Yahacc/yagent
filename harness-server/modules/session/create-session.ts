import { randomUUID } from "node:crypto"
import type {
  CreateHostSession,
  HostSessionRefs,
  RuntimeEnvironmentSnapshot,
  SessionApplicationPort,
  SessionSummary,
} from "../../../contracts/index.ts"
import { ProductFailure } from "../../product-error.ts"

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
  /** 查询获准打开的会话。 */
  findSession(principalId: string, sessionId: string): SessionSummary | undefined
  /** 列出当前主体获准读取的会话。 */
  listSessions(principalId: string): SessionSummary[]
}

export function createSessionApplication(
  store: SessionStore,
  createHostSession: CreateHostSession,
  { modelId, apiUrl }: Pick<RuntimeEnvironmentSnapshot, "modelId" | "apiUrl">,
): SessionApplicationPort {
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
      const session = store.findSession(principalId, sessionId)
      if (!session) throw new ProductFailure("session-not-found")
      return session
    },
  }
}
