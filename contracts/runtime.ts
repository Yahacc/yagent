/** PI Host 创建初始逻辑空根后返回的受控引用。 */
export interface HostSessionRefs {
  /** 宿主会话引用。 */
  hostSessionRef: string
  /** 已确认的初始空根引用。 */
  checkpointRef: string
}

/** 以产品会话标识和工作目录建立 PI 初始空根。 */
export type CreateHostSession = (sessionId: string, workspace: string) => HostSessionRefs
