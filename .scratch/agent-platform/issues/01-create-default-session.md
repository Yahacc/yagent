# 01: 创建并打开默认会话

**What to build:** 用户可以创建并打开一个通用 Agent 会话。系统提交用于创建会话的最小运行环境快照、会话归属、PI Host 引用和初始已确认检查点后，才向用户展示该会话。

**Blocked by:** None (can start immediately)

**Status:** resolved

**决策** 本机服务使用 Basic Auth 建立单一可信主体。默认模型由部署配置提供，API Key 只在进程内校验且不落库；当前默认会话尚未进入运行链路，不提前配置或保存系统提示词正文。

- [x] 从正常使用入口创建会话并查询其已提交的初始状态。
- [x] 验证会话、最小运行环境快照、PI Host 引用和初始检查点对应同一会话提交，创建失败时不暴露可用的半成品会话。

**验收证据** `harness-server/session.test.ts` 经真实 HTTP、SQLite 和 PI `SessionManager.inMemory()` 验证创建、打开、主体隔离、原子提交、提交结果不确定时的独立查证、失败清理、重启恢复及完整 v1 数据迁移。`pnpm check` 与 `node --test harness-server/session.test.ts` 通过。
