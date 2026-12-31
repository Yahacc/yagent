import type { ServerResponse } from "node:http";

/** UI Message Stream v1 的响应头；协议标识必须与客户端解析一致。 */
export const UI_MESSAGE_STREAM_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "x-vercel-ai-ui-message-stream": "v1",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
} as const;

/** UI Message Stream v1 片段；只表达已产生或已提交的事实。 */
type UiStreamPart =
  | { type: "start"; messageId: string }
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "finish" }
  | { type: "error"; errorText: string };

/** 向客户端写入 v1 片段的编码器。 */
export interface UiStreamWriter {
  /** 声明消息开始。 */
  start(messageId: string): void;
  /** 交付一段文本增量。 */
  delta(text: string): void;
  /** 结束文本块并结束本流。 */
  finish(): void;
  /** 以错误片段结束本流。 */
  error(errorText: string): void;
}

/**
 * 打开响应流。
 *
 * 只负责协议编码；是否发布成功结果由调用方在持久化事务确认后决定。
 */
export function openUiStream(response: ServerResponse, textId: string): UiStreamWriter {
  response.writeHead(200, UI_MESSAGE_STREAM_HEADERS);

  let textStarted = false;
  const write = (part: UiStreamPart): void => {
    response.write(`data: ${JSON.stringify(part)}\n\n`);
  };

  return {
    start(messageId: string): void {
      write({ type: "start", messageId });
    },
    delta(text: string): void {
      if (!textStarted) {
        write({ type: "text-start", id: textId });
        textStarted = true;
      }
      write({ type: "text-delta", id: textId, delta: text });
    },
    finish(): void {
      if (textStarted) write({ type: "text-end", id: textId });
      write({ type: "finish" });
      response.end();
    },
    error(errorText: string): void {
      write({ type: "error", errorText });
      response.end();
    },
  };
}
