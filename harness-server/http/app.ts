import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { CreateSessionResult, SessionView } from "../../contracts/session.ts";
import type { RunView } from "../../contracts/run.ts";
import { openUiStream } from "../stream/ui-message-stream.ts";
import type { AcceptedRun, RunExecution } from "../modules/session/run-lifecycle.ts";

/** HTTP 层依赖：只表达业务入口，不引用存储或 SDK 对象。 */
export interface HttpDeps {
  /** 创建会话或按请求标识回读；请求体由业务层校验形状。 */
  create(request: unknown): Promise<CreateSessionResult>;
  /** 按会话标识读取公开视图。 */
  open(sessionId: string): SessionView;
  /** 运行用例：受理、执行与明细查询。 */
  runs: {
    /** 受理运行或回读同请求运行。 */
    accept(sessionId: string, request: unknown): AcceptedRun;
    /** 执行已受理运行并结算。 */
    execute(input: RunExecution, onDelta: (delta: string) => void): Promise<RunView>;
    /** 读取运行公开明细。 */
    get(runId: string): RunView | null;
  };
}

/** 错误编码到 HTTP 状态码的唯一映射，新增编码只改这一处。 */
const STATUS_BY_CODE: Record<string, number> = {
  INVALID_REQUEST: 400,
  INVALID_RUN_REQUEST: 400,
  NOT_FOUND: 404,
  WRITER_LEASE: 503,
  RUN_IN_PROGRESS: 409,
  RUN_ENV_UNAVAILABLE: 409,
};

/** 组装公开 HTTP 入口；组合根负责注入依赖与监听端口。 */
export function createHttpApp(deps: HttpDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.post("/api/sessions", async (request, reply) => {
    const result = await deps.create(request.body);
    // 新建返回 201；同请求标识回读到既有会话返回 200，调用方可据 created 区分。
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (request) => {
    return deps.open(request.params.id);
  });

  app.post<{ Params: { id: string } }>("/api/sessions/:id/runs", async (request, reply) => {
    const accepted = deps.runs.accept(request.params.id, request.body);
    if ("existing" in accepted) return reply.status(200).send(accepted.existing);

    // 受理成功后转为流式响应：错误已在受理阶段以普通 JSON 返回。
    reply.hijack();
    const stream = openUiStream(reply.raw, accepted.runId);
    stream.start(accepted.runId);
    try {
      await deps.runs.execute(
        { ...accepted, sessionId: request.params.id },
        (delta) => stream.delta(delta),
      );
      stream.finish();
    } catch (error) {
      // 流内错误只回稳定编码，不回内部消息。
      stream.error((error as { code?: string }).code ?? "RUN_FAILED");
    }
  });

  app.get<{ Params: { runId: string } }>("/api/runs/:runId", async (request, reply) => {
    const view = deps.runs.get(request.params.runId);
    if (!view) return reply.status(404).send({ error: "NOT_FOUND", message: "运行不存在" });
    return view;
  });

  app.setErrorHandler((error: Error, _request, reply) => {
    const code = (error as { code?: string }).code;
    const status = code ? (STATUS_BY_CODE[code] ?? 500) : 500;
    if (status >= 500) {
      // 内部错误只回编码，不回细节：消息可能带出路径或进程信息。
      return reply.status(status).send({ error: code ?? "INTERNAL", message: "服务内部错误" });
    }
    return reply.status(status).send({ error: code, message: error.message });
  });

  return app;
}
