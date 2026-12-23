# yagent

本机单用户对话验证。页面通过 Fastify 调用 PI 1.7.0，将对话保存到 `data/chat.json`。刷新可读回历史，服务重启后未完成的回复显示为中断。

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

访问 [http://127.0.0.1:3000](http://127.0.0.1:3000)。开发时，可分别运行 `pnpm dev` 和 `pnpm dev:web`，打开 Vite 提供的地址。
