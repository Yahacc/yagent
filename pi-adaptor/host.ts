import { mkdirSync } from "node:fs";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import type { Credential } from "@earendil-works/pi-ai";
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

/** 文本运行结果：已结算的助手回复与本次运行结束时确认的检查点。 */
export interface TextRunResult {
  /** 助手回复全文。 */
  text: string;
  /** 运行结束时产品可确认的检查点。 */
  checkpoint: CheckpointRef;
}

/**
 * 按锁定的快照创建该会话的 PI 宿主。
 *
 * 宿主只装载快照锁定的资源：显式 `ResourceLoader` 限定在会话私有目录，
 * 不参与用户全局或项目默认目录发现。
 */
export async function startSessionHost(snapshot: RuntimeSnapshot): Promise<StartedHost> {
  const opened = await openHostWithHeader(snapshot);
  return {
    ref: {
      adapter: `pi-coding-agent@${VERSION}`,
      transcriptSessionId: opened.header.id,
      transcriptDir: snapshot.transcriptDir,
    },
    // 新建宿主的 transcript 为空，初始检查点即会话起点。
    checkpoint: { transcriptSessionId: opened.header.id, confirmedAt: new Date().toISOString() },
    dispose: opened.dispose,
  };
}

/**
 * 在已锁定的会话目录上启动宿主并完成一次文本运行。
 *
 * 增量通过 `onDelta` 实时交付；凭据只在本次调用内解析为内存凭据，不写入快照、
 * 产品记录或任何磁盘文件。宿主在结算后释放，检查点由调用方在产品事务中确认。
 * 从既有检查点续跑由 04 议题实现，这里只保证新建宿主上的单次运行。
 */
export async function runText(
  snapshot: RuntimeSnapshot,
  text: string,
  onDelta: (delta: string) => void,
): Promise<TextRunResult> {
  const opened = await openHostWithHeader(snapshot);

  let streamed = "";
  const unsubscribe = opened.session.subscribe((event) => {
    if (event.type !== "message_update") return;
    if (event.assistantMessageEvent.type !== "text_delta") return;
    const delta = event.assistantMessageEvent.delta;
    streamed += delta;
    onDelta(delta);
  });

  try {
    await opened.session.prompt(text);
  } catch (error) {
    opened.dispose();
    throw error;
  } finally {
    unsubscribe();
  }

  const reply = streamed || lastAssistantText(opened.session);
  opened.dispose();
  if (!reply) throw new Error("模型未返回可用文本");
  return {
    text: reply,
    checkpoint: { transcriptSessionId: opened.header.id, confirmedAt: new Date().toISOString() },
  };
}

/**
 * 打开宿主并取 transcript 会话头。
 *
 * 会话头缺失说明宿主没有真正建立 transcript：立即释放并失败，避免把无检查点的宿主
 * 当成可用运行环境。
 */
async function openHostWithHeader(snapshot: RuntimeSnapshot) {
  const opened = await openHost(snapshot);
  const header = opened.session.sessionManager.getHeader();
  if (!header) {
    opened.dispose();
    throw new Error("PI 宿主未返回 transcript 会话头，无法确认检查点");
  }
  return { ...opened, header };
}

/** 内部已打开的宿主：PI 会话与释放入口。 */
async function openHost(snapshot: RuntimeSnapshot) {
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
    modelRuntime: await createModelRuntime(),
    cwd: snapshot.workspaceDir,
    agentDir: snapshot.agentDir,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.create(snapshot.workspaceDir, snapshot.transcriptDir),
    noTools: "all",
    tools: [],
  });

  return { session, dispose: () => session.dispose() };
}

/**
 * 创建仅存于本次调用内存的模型运行时。
 *
 * 凭据来自执行端环境变量，写入内存凭据存储；进程退出即失效，不落盘。
 */
async function createModelRuntime(): Promise<ModelRuntime> {
  const apiKey = process.env.YAGENT_API_KEY?.trim();
  const credentials = new Map<string, Credential>();
  const runtime = await ModelRuntime.create({
    credentials: {
      async read(providerId: string) {
        return credentials.get(providerId);
      },
      async list() {
        return [...credentials].map(([providerId, value]) => ({ providerId, type: value.type }));
      },
      async modify(
        providerId: string,
        fn: (current: Credential | undefined) => Promise<Credential | undefined>,
      ) {
        const next = await fn(credentials.get(providerId));
        if (next) credentials.set(providerId, next);
        else credentials.delete(providerId);
        return next;
      },
      async delete(providerId: string) {
        credentials.delete(providerId);
      },
    },
    refreshOnCreate: false,
    allowModelNetwork: false,
    modelsPath: null,
  });
  if (apiKey) await runtime.setRuntimeApiKey("openai", apiKey);
  return runtime;
}

/**
 * 由快照的模型引用构造 pi-ai 模型描述。
 *
 * 第一版按 OpenAI 兼容协议接入部署提供的模型服务；`contextWindow`、`maxTokens`
 * 等能力值只为满足宿主初始化，不代表已验证的模型能力。
 */
function modelOf(snapshot: RuntimeSnapshot): Model<Api> {
  return {
    id: snapshot.modelRef.id,
    name: snapshot.modelRef.id,
    provider: "openai",
    api: snapshot.modelRef.api as Api,
    baseUrl: baseUrlOf(snapshot.modelRef.baseUrl),
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

/** 归一化模型服务地址：OpenAI 兼容网关需要版本段，已带 `/v1` 时不重复追加。 */
function baseUrlOf(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** 从会话状态取最后一条助手消息的文本，作为增量缺失时的兜底。 */
function lastAssistantText(session: { state: { messages: readonly unknown[] } }): string {
  for (const message of [...session.state.messages].reverse()) {
    const candidate = message as { role?: string; content?: unknown };
    if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) continue;
    const text = candidate.content
      .filter((part): part is { type: "text"; text: string } =>
        typeof part === "object" && part !== null && (part as { type?: string }).type === "text",
      )
      .map((part) => part.text)
      .join("");
    if (text) return text;
  }
  return "";
}
