import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SettingsManager,
  SessionManager,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent"
import { InMemoryCredentialStore } from "@earendil-works/pi-ai"
import type {
  ModelConfigRef,
  RunTextAgent,
  SessionRunContext,
} from "../contracts/index.ts"

const PROVIDER_ID = "yagent"
const API = "openai-completions"

function usage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  }
}

function createResourceLoader(context: SessionRunContext): ResourceLoader {
  return {
    getExtensions: () => ({
      extensions: [],
      errors: [],
      runtime: createExtensionRuntime(),
    }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => context.systemPrompt || undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  }
}

function createSessionManager(context: SessionRunContext, model: ModelConfigRef): SessionManager {
  const manager = SessionManager.inMemory(context.workspace, { id: context.sessionId })
  for (const message of context.messages) {
    const timestamp = Date.parse(message.createdAt)
    if (message.role === "user") {
      manager.appendMessage({ role: "user", content: message.text, timestamp })
      continue
    }
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: message.text }],
      api: API,
      provider: PROVIDER_ID,
      model: model.modelId,
      usage: usage(),
      stopReason: "stop",
      timestamp,
    })
  }
  return manager
}

async function modelRuntime(model: ModelConfigRef): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  })
  runtime.registerProvider(PROVIDER_ID, {
    name: "Yagent",
    baseUrl: model.apiUrl,
    api: API,
    models: [{
      type: "chat",
      id: model.modelId,
      name: model.modelId,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8_192,
    }],
  })
  await runtime.setRuntimeApiKey(PROVIDER_ID, model.apiKey)
  return runtime
}

/** 使用部署模型、当前系统提示词和已确认产品历史执行一次 PI 文本运行。 */
export function createPiTextAgent(model: ModelConfigRef): RunTextAgent {
  return async (context, onTextDelta) => {
    const runtime = await modelRuntime(model)
    const piModel = runtime.getModel(PROVIDER_ID, model.modelId)
    if (!piModel) throw new Error("PI 无法建立部署模型。")

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false, maxRetries: 0 },
    })
    const sessionManager = createSessionManager(context, model)
    const { session } = await createAgentSession({
      cwd: context.workspace,
      agentDir: context.workspace,
      model: piModel,
      thinkingLevel: "off",
      modelRuntime: runtime,
      resourceLoader: createResourceLoader(context),
      sessionManager,
      settingsManager,
      noTools: "all",
    })

    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta") {
        onTextDelta(event.assistantMessageEvent.delta)
      }
    })

    try {
      const messageCountBeforePrompt = session.messages.length
      await session.prompt(context.prompt, { expandPromptTemplates: false })
      const lastAssistant = session.messages
        .slice(messageCountBeforePrompt)
        .findLast((message) => message.role === "assistant")
      if (lastAssistant?.role !== "assistant" || lastAssistant.stopReason !== "stop") {
        throw new Error("PI 运行未正常结束。")
      }
      const text = lastAssistant.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
      if (!text.trim()) throw new Error("PI 未产生助手文本。")
      return { text }
    } finally {
      unsubscribe()
      session.dispose()
    }
  }
}
