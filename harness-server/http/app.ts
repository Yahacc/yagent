import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { CreateSessionResult, SessionView } from "../../contracts/session.ts";

/** HTTP 层依赖：只表达业务入口，不引用存储或 SDK 对象。 */
export interface HttpDeps {
  /** 创建会话或按请求标识回读；请求体由业务层校验形状。 */
  create(request: unknown): Promise<CreateSessionResult>;
  /** 按会话标识读取公开视图。 */
  open(sessionId: string): SessionView;
}

/** 错误编码到 HTTP 状态码的唯一映射，新增编码只改这一处。 */
const STATUS_BY_CODE: Record<string, number> = {
  INVALID_REQUEST: 400,
  NOT_FOUND: 404,
  WRITER_LEASE: 503,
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
