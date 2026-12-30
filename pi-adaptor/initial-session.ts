import { SessionManager } from "@earendil-works/pi-coding-agent"
import type { HostSessionRefs } from "../contracts/index.ts"

/** 使用真实 PI SessionManager 确认空根，由调用方保存宿主与检查点引用。 */
export function createInitialSession(sessionId: string, workspace: string): HostSessionRefs {
  const manager = SessionManager.inMemory(workspace, { id: sessionId })
  if (manager.getSessionId() !== sessionId || manager.isPersisted() ||
      manager.getSessionFile() !== undefined || manager.getLeafId() !== null) {
    throw new Error("PI 未为产品会话建立初始逻辑空根。")
  }

  // 空根没有 transcript 条目。以产品会话区分每个宿主及其初始检查点。
  return {
    hostSessionRef: "host:" + sessionId,
    checkpointRef: "root:" + sessionId,
  }
}
