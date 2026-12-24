import { resolve } from "node:path"
import { InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai"
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
  type ExtensionError,
  type LoadedMcpConfig,
  type ResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent"

/** 单次运行选择的全部 PI 资源及连接，创建后不随运行变化。 */
export interface AgentEnvironment {
  /** 通用身份与应用指令的正文。 */
  systemPrompt: string
  /** 服务端显式选择的 Skill 文件或目录。 */
  skills?: string[]
  /** 受信任的 PI 扩展工厂。 */
  extensions?: ExtensionFactory[]
  /** 服务端解析后的 MCP 连接配置。 */
  mcpServers?: LoadedMcpConfig["servers"]
  /** 允许直接向模型声明的 PI 工具名称。扩展工具执行治理仍由 Harness 负责。 */
  tools?: string[]
  /** yagent 实现并注册的工具。 */
  customTools?: ToolDefinition[]
  /** 当前应用显式提供的文本上下文。 */
  contextFiles?: ReturnType<ResourceLoader["getAgentsFiles"]>["agentsFiles"]
}

function createResourceLoader(cwd: string, agentDir: string, settingsManager: SettingsManager, environment: AgentEnvironment) {
  const mcpServers = environment.mcpServers ?? []
  const extensionFactories: ExtensionFactory[] = [
    ...(environment.extensions ?? []),
    ...(mcpServers.length > 0
      ? [
          createMcpExtension({
            logPath: resolve(cwd, "data", "pi", "mcp.log"),
            loadConfig: () => ({
              servers: mcpServers,
              errors: [],
              autoEnableCodemode: false,
            }),
          }),
        ]
      : []),
  ]

  return new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalSkillPaths: environment.skills,
    extensionFactories,
    systemPrompt: "yagent",
    systemPromptOverride: () => environment.systemPrompt,
    appendSystemPrompt: [],
    agentsFilesOverride: () => ({ agentsFiles: environment.contextFiles ?? [] }),
  })
}

export async function createPiAgentSession(
  model: Model<"openai-completions">,
  apiKey: string,
  environment: AgentEnvironment,
  history: readonly (Parameters<SessionManager["appendMessage"]>[0])[],
  cwd = process.cwd(),
) {
  const agentDir = resolve(cwd, "data", "pi", "agent")
  const credentials = new InMemoryCredentialStore()
  await credentials.modify(model.provider, () => Promise.resolve({ type: "api_key", key: apiKey }))
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    credentials,
    refreshOnCreate: false,
  })
  modelRuntime.registerProvider(model.provider, {
    api: model.api,
    baseUrl: model.baseUrl,
    models: [model],
  })

  const settingsManager = SettingsManager.inMemory({
    cacheWarming: "off",
    retry: { enabled: false, provider: { maxRetries: 0 } },
    compaction: { enabled: false },
  })
  const resourceLoader = createResourceLoader(cwd, agentDir, settingsManager, environment)
  await resourceLoader.reload()
  const resources = resourceLoader.getExtensions()
  if (resources.errors.length || resourceLoader.getSkills().diagnostics.length) {
    throw new Error("PI 扩展或 Skill 装配失败。")
  }
  if (resources.runtime.mcpServers.list().length) {
    throw new Error("MCP 连接须通过会话配置装配。")
  }

  const sessionManager = SessionManager.inMemory(cwd)
  for (const message of history) sessionManager.appendMessage(message)

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model,
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager,
    tools: environment.tools ?? [],
    customTools: environment.customTools,
  })

  const extensionErrors: ExtensionError[] = []
  const assertHealthy = (since = 0) => {
    const errors = extensionErrors.slice(since)
    if (errors.length) {
      throw new Error("PI 扩展运行失败：" + errors.map((item) => `${item.extensionPath} (${item.event})`).join("、"))
    }
  }
  const close = async () => {
    const previousErrors = extensionErrors.length
    try {
      // 扩展先关闭 MCP 连接，再释放会话内部资源。
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })
      assertHealthy(previousErrors)
    } finally {
      session.dispose()
    }
  }
  try {
    await session.bindExtensions({
      mode: "print",
      onError: (error) => extensionErrors.push(error),
    })
    assertHealthy()
    return { session, close, assertHealthy }
  } catch (error) {
    try {
      await close()
    } catch (closeError) {
      throw new AggregateError([error, closeError], "启动 PI 会话及清理资源失败。")
    }
    throw error
  }
}
