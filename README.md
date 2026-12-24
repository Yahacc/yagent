# yagent

yagent 是基于 `@earendil-works/pi-coding-agent` 1.7.0 构建的通用 Agent 运行平台，由 Harness、PI Agent 适配器、本地存储适配器和多个可选应用扩展包组成。每个运行环境可装配模型、系统提示词、Skill、PI 扩展、MCP、自定义工具和上下文资源。

[设计文档](./docs/Agent设计/README.md)

需要 Node.js 22.19 或更高版本和 pnpm。

```powershell
pnpm install
Copy-Item .env.example .env
```

在 `.env` 填写 `YAGENT_API_KEY`。默认模型是 `gpt-4.1-mini`，也可通过 `YAGENT_MODEL` 和 `YAGENT_BASE_URL` 接入 OpenAI Chat Completions 兼容的文本模型。

```powershell
pnpm build
pnpm start
```

访问 [http://127.0.0.1:3000](http://127.0.0.1:3000)，新建会话后可提交：`请新建 notes.md，正文写入「本地文件测试」。` 模型调用 `create_markdown` 后，页面会在运行结果中显示已提交的下载项。

当前运行入口仅面向本机单用户。新会话通过产品接口和 AI SDK UI Message Stream v1 通信，产品记录、PI transcript 和产物保存在 `data/harness/`；原有 `data/chat.json` 与 `data/replies/` 不读取、不迁移。模型端点需支持 OpenAI Chat Completions 的流式工具调用。开发时分别运行 `pnpm dev` 和 `pnpm dev:web`。
