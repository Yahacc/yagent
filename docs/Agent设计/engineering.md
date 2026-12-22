# 工程结构

[设计目录](./README.md) · [当前阶段与待定边界](./05-工程实施/当前阶段与待定边界.md) · [实施计划](./05-工程实施/实施计划.md)

当前处于设计阶段，仓库仅保留设计文档，尚未创建代码。以下为目标工程结构、依赖边界与装配约定，实施时按[实施计划](./05-工程实施/实施计划.md)逐步落地。

## 原则

- **workspace 隔离应用入口、共享契约与外部依赖；模块边界在 workspace 内用目录与依赖规则表达。**
- 具体实现只在组合根 `apps/server/src/index.ts` 创建，其余模块通过 `packages/protocol` 的端口协作。
- 外部版本敏感的依赖（PI SDK、数据库驱动）分别封装在独立包内。
- 本地单机运行，目标约定 `pnpm build` 后执行 `pnpm start` 即部署。

## 目标目录

```text
yagent/
  pnpm-workspace.yaml          # 5 个 workspace
  eslint.config.js             # 目录级依赖规则（实施时建立）
  apps/
    server/                    # Fastify 单进程，构建为 dist/server/index.cjs
      src/index.ts             # 组合根：读取配置、装配资源/存储/适配器/编排
      src/http/                # 路由、请求校验、SSE 编码、错误映射
      src/application/         # 运行编排、上下文装配、投影、工具契约
      src/resources/           # Agent 级配置与资源实现（内置上下文、清单加载、连接器、知识库、模型）
    web/                       # Vite 前端，构建为 dist/web/
      src/core/                # API、SSE 客户端、对话容器
      src/components/          # 消息、工具调用等展示组件
      src/pages/               # 页面（含独立的「我的产物」功能模块）
  packages/
    protocol/                  # 两端共用契约、请求/响应/部件类型、端口
    pi-adaptor/                # 封装 @earendil-works/pi-agent-core 与 pi-ai
    store/                     # SQLite 持久化实现
  data/                        # 运行时数据，不入库
  dist/                        # 构建产物
```

各模块职责：

- `apps/server/src/application`：运行编排、上下文装配、投影、运行注册与工具契约；不直接依赖具体资源、存储或引擎实现。
- `apps/server/src/resources`：Agent 级配置与资源模块（内置上下文、应用与助手清单加载、连接器配置、知识库配置、模型配置、产物服务适配）；模块间不互相直接引用，通过端口注入。
- `packages/protocol`：跨目录共享契约与端口；只放跨侧、跨模块共享的类型，仅单处使用的类型留在原目录。
- `packages/pi-adaptor`：封装 PI Agent Core。当前 PI 依赖导出的是 `Agent` 运行能力（创建运行、以 `prompt` 驱动模型与工具循环、订阅事件、`abort` 取消）；适配器据此对上暴露引擎无关的起始/取消/完成端口，并转换运行事件，不把 PI 原生类型泄漏到服务端。
- `packages/store`：线程、消息、运行状态等持久化（SQLite / `node:sqlite`）；上下文条目不落库，按配置清单加载。
- `apps/web`：单页对话界面及「我的产物」独立功能模块。

## 目标命令约定

以下为规划中的命令口径，实施时在根 `package.json` 中建立：

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 并行启动服务端（tsx watch）与 Vite；Vite 将 `/api` 代理到服务端；服务端默认端口 `3000`，可用 `PORT` 覆盖 |
| `pnpm check` | `tsc -b` + ESLint（`--max-warnings=0`）+ Vitest |
| `pnpm build` | esbuild 打服务端为 `dist/server/index.cjs`，Vite 打前端到 `dist/web/` |
| `pnpm start` | `node dist/server/index.cjs`，单进程同时提供 API 与静态资源 |
| `pnpm test` | `vitest run` |

测试通过 `createApp` 装配，可注入假时钟、假引擎等；`apps/server/src/index.ts` 仅在直接执行时读取 `PORT`/`HOST` 并监听。

## 依赖边界

目标由 `eslint.config.js` 的目录级规则强制（任一警告即失败）：

| 目录 / 包 | 可以依赖 |
| --- | --- |
| `packages/protocol` | 不依赖任何应用或实现包 |
| `apps/server/src/http` | `application`、`protocol` |
| `apps/server/src/application` | `protocol` 与自身模块；资源、引擎、仓储通过端口注入 |
| `apps/server/src/resources` | `protocol`；各资源模块互不 import |
| `apps/server/src/index.ts` | 服务端各模块与适配包，用于组合 |
| `packages/pi-adaptor` | `protocol`、`@earendil-works/*` |
| `packages/store` | `protocol`、`node:sqlite` |
| `apps/web` | `protocol` 与前端自身；禁止引用服务端、存储、适配包、Node 内置模块或 Fastify |

同时禁止循环依赖；`@earendil-works/*` 只能出现在 `pi-adaptor`，`node:sqlite` 只能出现在 `store`。

## 组合根装配流程（目标）

`apps/server/src/index.ts` 显式完成装配，不使用隐式扫描：

1. 读取配置并打开存储，执行迁移；
2. 加载内置上下文、已安装应用与助手的本地配置清单（目录与校验方式实现阶段确定）；
3. 加载 Agent 级连接器配置（含应用静态包附带的连接信息，如 API JSON）、知识库配置、模型配置；
4. 构造上下文系统（清单解析、装配、通用读工具）与内置工具（读工具、连接器工具、知识库查询工具），注入协议端口；
5. 构造产物服务与 PI 适配器、流式投影；
6. 构造 Orchestrator，注入以上依赖；
7. 注册 HTTP 路由并监听。

## 待定工程项

- 具体存储迁移工具、数据目录约定与配置格式。
- 上下文协议字段、本地清单目录结构、连接器配置与连接器工具/知识库查询工具的接口设计。
- 产物服务的存储方式，以及「我的产物」的管理范围（查看、编辑、删除、检索等）。
- 模块增多后 `apps/server/src` 是否需要进一步分组。
