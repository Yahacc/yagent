# 02: 完成一次文本运行

**What to build:** 在 01 交付的默认会话上打通第一次文本运行：公开入口受理后由 PI 真实调用模型，增量按 UI Message Stream v1 交付，成功结果一次事务结算，并提供运行明细回读。约束见[总体设计](../../../docs/01-总体设计.md)的任务运行主线、业务约束与关键跨模块契约。

**Blocked by:** [01 创建并打开默认会话](./01-create-default-session.md) 交付的可打开会话、锁定快照、宿主引用、初始检查点与单写互斥启动路径（已验收，提交 `453c06a`）。

**Status:** ready-for-agent

**范围与前置:** 模块：`http` 运行入口与明细、`stream` v1 编码、`session` 受理与门闩、`agent-runtime` 复核与转交、`pi-adaptor` 真实模型、`storage` 原子事务（6 个；超出默认 1 个，因同一次可观察运行拆开后无法独立验收增量、终态与检查点一致性）；已确认决定：模型用 `YAGENT_MODEL`/`YAGENT_API_URL`，API Key 由执行端解析为内存凭据、不落盘不进快照；首版按 OpenAI 兼容协议接入；不含历史页面、失败终态细化、停止、跨请求去重与工具调用；预计：8 小时（3+2.5+2.5），评审与等待另计；复跑：01 的专用数据目录、可调用模型网关、固定文本与可判定回复要求，通过公开 HTTP 提交与查询。

**验收条件:**

- [ ] 在默认会话通过公开入口提交固定文本，真实模型回复按 UI Message Stream v1 增量呈现，并以已持久化成功终态结束。
- [ ] 环境复核失败时在受理前返回明确不可用结果，不启动模型、不创建活动运行。
- [ ] 成功事务完成前，消息与检查点不作为已提交结果出现；事务确认后三者在同一成功结果中可见。
- [ ] 按稳定运行标识重读明细：包含该次已提交消息、成功终态与可核对检查点事实，不泄露 PI SDK 对象、transcript 或内部路径。
- [ ] 同一会话提交第二条运行：活动门闩生效并返回稳定拒绝，第一条继续运行并结算。

**交付记录**

- **自验** 通过（提交 `2c8687f`）。`node --env-file=.env --test harness-server/run.test.ts` 4/4 通过（真实模型增量与成功终态、同请求换正文冲突、环境复核拒绝、结算前后可见性、活动门闩）；`node --test harness-server/session.test.ts` 8/8 通过；`node node_modules/typescript/bin/tsc --noEmit` 通过。对应验收条件：①真实模型约 1s 返回 `text-delta` 序列，末段为 `finish` 并随后收到 `[DONE]`，明细 `succeeded`，消息依次为用户输入与助手回复且助手正文等于增量拼接；②快照摘要被篡改后 POST 运行返回 409 `RUN_ENV_UNAVAILABLE`，未创建运行；③收到 `start` 后立即查询，明细为 `running`、消息为空、无检查点，流结束后同一明细出现两条消息与检查点；④明细 JSON 不含数据目录、`transcript`、`workspaceDir`，检查点为 16 位公开标识；⑤第二条运行返回 409 `RUN_IN_PROGRESS`，第一条仍以 `succeeded` 结算；另验证同 `requestKey` 换正文返回 409 `RUN_REQUEST_CONFLICT`，且 `start.messageId` 与已提交助手消息标识一致。未执行项：跨运行检查点续跑（属 04）、失败终态细化与停止（属 05 及后续）、跨进程去重（属 11）。
- **独立评审** 已执行（未参与实现的两个评审方，Standards 与 Spec 双轴）。阻断项已修复：受理前环境复核不在 `agent-runtime`（新增 `AgentRuntime.recheck` 与 `RuntimeUnavailableError`，复核版本、摘要与模型引用）、用户输入未作为产品消息持久化（`run_messages` 支持 user/assistant，成功事务同写两条）、同 `requestKey` 换正文静默返回旧运行（加 `text_hash` 与 409 `RUN_REQUEST_CONFLICT`，回读先于复核）、流中 `start.messageId` 与产品消息标识不一致（助手消息标识直接用运行标识）、`failed/errorCode` 越出本票范围（公开明细不暴露失败细化，CHECK 只保留本服务编码，流内错误只回 `RUN_FAILED`）、UI Message Stream v1 缺 `[DONE]` 终止帧与 `x-accel-buffering: no`（已补）。同时修复：数据类型与片段字段缺中文注释、`run-store` 匿名类型未命名、请求标识解析在会话与运行各写一份（抽 `request-key.ts`）、宿主会话头读取重复（抽公共入口）、`runText` 注释谎称从检查点续跑（改为实际行为）、测试内三份 SSE 解析重复（抽公共读取器）、会话创建依赖收窄为 `prepare/keep/discard`。遗留（不在本票范围）：`03`–`51` 未按新模板校正且多数超 1200 字。
- **集成验收** 未执行；本票只有单进程内 `http → session → agent-runtime → pi-adaptor` 链路，尚无相邻能力的跨模块集成。需未参与实现的一方复核流协议终止帧、成功事务的消息/终态/检查点一致性，及失败路径不泄露内部信息。
- **交付标识** `2c8687f`。
