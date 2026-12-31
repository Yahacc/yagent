import { createAgentSession, SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import type { CheckpointRef, HostRef, RuntimeSnapshot } from "../contracts/session.ts";

/** 已启动的 PI 宿主：宿主引用、初始已确认检查点与释放入口。 */
export interface StartedHost {
  /** 可持久化的宿主引用。 */
  ref: HostRef;
  /** 产品可确认的初始检查点。 */
  checkpoint: CheckpointRef;
  /** 释放宿主实例；调用后不得再使用该会话。 */
  dispose(): void;
}

/**
 * 按锁定的快照启动一次运行的 PI 宿主。
 *
 * 宿主使用独立目录与独立 `AgentSession`，不参与用户全局或项目默认目录发现；
 * 模型凭据不来自快照，也不在此处解析或保存。
 */
export async function startHost(snapshot: RuntimeSnapshot): Promise<StartedHost> {
  const { session } = await createAgentSession({
    model: modelOf(snapshot),
    cwd: snapshot.workspaceDir,
    agentDir: snapshot.agentDir,
    sessionManager: SessionManager.create(snapshot.workspaceDir, snapshot.transcriptDir),
    noTools: "all",
    tools: [],
  });

  const header = session.sessionManager.getHeader();
  if (!header) {
    session.dispose();
    throw new Error("PI 宿主未返回 transcript 会话头，无法登记宿主引用");
  }

  return {
    ref: {
      adapter: `pi-coding-agent@${VERSION}`,
      transcriptSessionId: header.id,
      transcriptDir: snapshot.transcriptDir,
    },
    // 新建宿主的 transcript 为空，初始检查点即会话起点，条目数为 0。
    checkpoint: {
      transcriptSessionId: header.id,
      entryCount: 0,
      confirmedAt: new Date().toISOString(),
    },
    dispose: () => session.dispose(),
  };
}

/** 由快照的模型引用构造 pi-ai 模型描述；不含任何凭据。 */
function modelOf(snapshot: RuntimeSnapshot): Model<Api> {
  return {
    id: snapshot.modelRef.id,
    name: snapshot.modelRef.id,
    provider: "yagent",
    api: snapshot.modelRef.api as Api,
    baseUrl: snapshot.modelRef.baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}
