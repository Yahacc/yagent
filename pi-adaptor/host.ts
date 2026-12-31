import { mkdirSync } from "node:fs";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import type { CheckpointRef, HostRef, RuntimeSnapshot } from "../contracts/session.ts";

/** 已创建的 PI 宿主：宿主引用、初始已确认检查点与释放入口。 */
export interface StartedHost {
  /** 可持久化的宿主引用。 */
  ref: HostRef;
  /** 产品可确认的初始检查点。 */
  checkpoint: CheckpointRef;
  /** 释放宿主实例；调用后不得再使用该会话。 */
  dispose(): void;
}

/**
 * 按锁定的快照创建该会话的 PI 宿主。
 *
 * 宿主只装载快照锁定的资源：显式 `ResourceLoader` 限定在会话私有目录，
 * 不参与用户全局或项目默认目录发现。凭据不来自快照，也不在此处解析或保存。
 */
export async function startSessionHost(snapshot: RuntimeSnapshot): Promise<StartedHost> {
  mkdirSync(snapshot.workspaceDir, { recursive: true });
  mkdirSync(snapshot.agentDir, { recursive: true });
  mkdirSync(snapshot.transcriptDir, { recursive: true });

  const settingsManager = SettingsManager.create(snapshot.workspaceDir, snapshot.agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd: snapshot.workspaceDir,
    agentDir: snapshot.agentDir,
    settingsManager,
    systemPrompt: snapshot.systemPrompt || undefined,
    // 第一版不装载扩展、Skill、提示模板与项目上下文，资源接入按后续议题装配。
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    model: modelOf(snapshot),
    cwd: snapshot.workspaceDir,
    agentDir: snapshot.agentDir,
    settingsManager,
    resourceLoader,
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
    // 新建宿主的 transcript 为空，初始检查点即会话起点。
    checkpoint: {
      transcriptSessionId: header.id,
      confirmedAt: new Date().toISOString(),
    },
    dispose: () => session.dispose(),
  };
}

/**
 * 由快照的模型引用构造 pi-ai 模型描述。
 *
 * 第一版不发起模型调用；`contextWindow`、`maxTokens` 等能力值只为满足宿主初始化，
 * 不代表已验证的模型能力，真实取值在文本运行议题中随模型配置锁定。
 */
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
