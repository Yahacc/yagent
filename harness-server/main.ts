import { startService } from "./service.ts";

const port = Number(process.env.PORT ?? 3000);
const dataDir = process.env.YAGENT_DATA_DIR?.trim() || "./data";
const principalRef = process.env.YAGENT_PRINCIPAL_ID?.trim() || "local";
const modelId = process.env.YAGENT_MODEL?.trim() ?? "";
const baseUrl = process.env.YAGENT_API_URL?.trim() ?? "";
const api = process.env.YAGENT_MODEL_API?.trim() || "openai-completions";
const systemPrompt = process.env.YAGENT_SYSTEM_PROMPT ?? "";

if (!modelId || !baseUrl) {
  console.error("缺少默认模型配置：请设置 YAGENT_MODEL 与 YAGENT_API_URL");
  process.exit(1);
}
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  console.error(`端口不合法：${process.env.PORT}`);
  process.exit(1);
}

try {
  const service = await startService({
    dataDir,
    principalRef,
    modelRef: { id: modelId, api, baseUrl },
    systemPrompt,
    port,
  });
  console.log(`yagent 已启动：${service.url}（数据目录 ${dataDir}）`);

  const stop = async () => {
    await service.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} catch (error) {
  const code = (error as { code?: string }).code;
  if (code === "WRITER_LEASE" || code === "LEGACY_DATA" || code === "RUNTIME_CONFIG") {
    console.error(`启动被拒绝：${(error as Error).message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
}
