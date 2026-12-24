import * as http from "node:http";
import * as https from "node:https";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { AnthropicStreamEvent, NativeMessage } from "./native-types.ts";

function copy<T>(value: T): T {
  return structuredClone(value);
}

export class AnthropicCapture {
  message?: NativeMessage;
  complete = false;
  /** Error reported inside an otherwise successful (HTTP 200) event stream. */
  error?: string;
  /** The `error.type` of that stream error, such as `overloaded_error`. */
  errorType?: string;
  private pending = "";
  private readonly decoder = new TextDecoder();
  private readonly argumentsByIndex = new Map<number, string>();

  constructor(private readonly onEvent?: (event: AnthropicStreamEvent) => void) {}

  feed(chunk: Uint8Array): void {
    this.pending += this.decoder.decode(chunk, { stream: true });
    this.consumeFrames();
  }

  finish(): void {
    this.pending += this.decoder.decode();
    this.consumeFrames();
  }

  private consumeFrames(): void {
    const pending = this.pending;
    if (!pending) return;
    const hasCr = pending.includes("\r");
    let pos = 0;
    for (;;) {
      let sepIndex = -1;
      let sepLen = 2;
      if (!hasCr) {
        sepIndex = pending.indexOf("\n\n", pos);
      } else {
        const lf = pending.indexOf("\n\n", pos);
        const crlf = pending.indexOf("\r\n\r\n", pos);
        if (lf >= 0 && (crlf < 0 || lf < crlf)) {
          sepIndex = lf;
          sepLen = 2;
        } else if (crlf >= 0) {
          sepIndex = crlf;
          sepLen = 4;
        }
      }
      if (sepIndex < 0) break;

      // Extract `data:` line(s) without allocating intermediate split/filter/map arrays.
      let data = "";
      let lineStart = pos;
      while (lineStart < sepIndex) {
        let lineEnd = pending.indexOf("\n", lineStart);
        if (lineEnd < 0 || lineEnd > sepIndex) lineEnd = sepIndex;
        let trimEnd = lineEnd;
        if (hasCr && trimEnd > lineStart && pending.charCodeAt(trimEnd - 1) === 13) trimEnd -= 1;
        if (trimEnd - lineStart >= 5 && pending.startsWith("data:", lineStart)) {
          let valStart = lineStart + 5;
          while (valStart < trimEnd && (pending.charCodeAt(valStart) === 32 || pending.charCodeAt(valStart) === 9)) {
            valStart += 1;
          }
          const piece = pending.slice(valStart, trimEnd);
          data = data ? `${data}\n${piece}` : piece;
        }
        lineStart = lineEnd + 1;
      }

      pos = sepIndex + sepLen;
      if (!data || data === "[DONE]") continue;
      const event = JSON.parse(data) as AnthropicStreamEvent;
      this.apply(event);
      this.onEvent?.(event);
    }
    if (pos > 0) this.pending = pos >= pending.length ? "" : pending.slice(pos);
  }

  private apply(event: AnthropicStreamEvent): void {
    switch (event.type) {
      case "message_start":
        this.message = copy(event.message);
        break;
      case "content_block_start":
        if (this.message) this.message.content[event.index] = copy(event.content_block);
        break;
      case "content_block_delta": {
        const block = this.message?.content[event.index];
        if (!block) break;
        const delta = event.delta;
        if (delta.type === "text_delta" && block.type === "text") block.text += delta.text;
        else if (delta.type === "thinking_delta" && block.type === "thinking") block.thinking += delta.thinking;
        else if (delta.type === "signature_delta" && block.type === "thinking") {
          block.signature = (block.signature ?? "") + delta.signature;
        } else if (delta.type === "input_json_delta" && (block.type === "tool_use" || block.type === "server_tool_use")) {
          this.argumentsByIndex.set(event.index, (this.argumentsByIndex.get(event.index) ?? "") + delta.partial_json);
        }
        break;
      }
      case "content_block_stop": {
        const block = this.message?.content[event.index];
        if ((block?.type === "tool_use" || block?.type === "server_tool_use") && this.argumentsByIndex.has(event.index)) {
          const raw = this.argumentsByIndex.get(event.index) ?? "";
          block.input = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
          this.argumentsByIndex.delete(event.index);
        }
        break;
      }
      case "message_delta":
        if (this.message) {
          Object.assign(this.message, event.delta);
          if (event.usage) this.message.usage = { ...this.message.usage, ...event.usage } as NativeMessage["usage"];
        }
        break;
      case "message_stop":
        this.complete = !!this.message?.stop_reason && this.argumentsByIndex.size === 0;
        break;
      case "error": {
        const { type, message } = event.error ?? {};
        this.errorType = type;
        this.error = [type, message].filter(Boolean).join(": ") || "unknown stream error";
        break;
      }
    }
  }
}

interface Destroyable {
  destroy(error?: Error): void;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
  "accept-encoding",
]);

const STRIPPED_RESPONSE_HEADERS = new Set(["connection", "transfer-encoding", "server", "date"]);

/**
 * Describe a relay failure without losing what Node puts outside `message`:
 * connection errors carry their reason in `code`, and a connection attempt to
 * every address of a host fails with an `AggregateError` that has no message.
 */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  let text = error.message ? `${error.name}: ${error.message}` : error.name;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && !text.includes(code)) text += ` (${code})`;
  if (error instanceof AggregateError && error.errors.length > 0) {
    text += ` [${error.errors.map(describeFailure).join("; ")}]`;
  }
  return text;
}

export class TurnRelay {
  capture: AnthropicCapture;
  used = false;
  /** This turn's request left for the upstream API. */
  sent = false;
  denied = 0;
  status?: number;
  requestId?: string;
  /** The upstream response's own headers. */
  responseHeaders: http.IncomingHttpHeaders = {};
  failure?: string;
  /** The upstream request failed before Anthropic sent a response status. */
  upstreamFailed = false;
  errorBody = Buffer.alloc(0);
  /** Claude Code's own request, kept until the turn ends. */
  originalRequestBody?: Buffer;

  private readonly upstream: URL;
  private readonly prefix = `/turn/${randomBytes(32).toString("base64url")}`;
  private readonly server: http.Server;
  private readonly sockets = new Set<Destroyable>();
  private readonly active = new Set<Promise<void>>();
  private cancelled = false;
  private closed = false;
  private baseUrl?: string;
  private transformRequest?: (body: Buffer) => Buffer;
  private requestBetas: string[] = [];
  private turnTimeoutMs: number;
  private keepOriginalBody = true;

  constructor(
    upstream = "https://api.anthropic.com",
    private readonly timeoutMs = 180_000,
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer,
    requestBetas: string[] = [],
  ) {
    this.turnTimeoutMs = timeoutMs;
    this.upstream = new URL(upstream);
    const loopback = ["127.0.0.1", "::1", "localhost"].includes(this.upstream.hostname);
    if (
      (this.upstream.protocol !== "https:" && !(this.upstream.protocol === "http:" && loopback)) ||
      this.upstream.username ||
      this.upstream.password ||
      this.upstream.search ||
      this.upstream.hash
    ) {
      throw new Error("Claude Code upstream must be HTTPS or a loopback HTTP fixture");
    }
    this.capture = new AnthropicCapture(onEvent);
    this.transformRequest = transformRequest;
    this.requestBetas = requestBetas;
    this.server = http.createServer((request, response) => {
      const operation = this.handle(request, response).finally(() => this.active.delete(operation));
      this.active.add(operation);
    });
  }

  /** Arm the persistent relay for one new Claude turn. */
  beginTurn(
    onEvent?: (event: AnthropicStreamEvent) => void,
    transformRequest?: (body: Buffer) => Buffer,
    requestBetas: string[] = [],
    timeoutMs?: number,
    keepOriginalBody = true,
  ): void {
    if (this.closed) throw new Error("Claude Code turn relay is closed");
    if (this.active.size > 0) throw new Error("Claude Code turn relay still has an active request");
    this.capture = new AnthropicCapture(onEvent);
    this.used = false;
    this.sent = false;
    this.denied = 0;
    this.status = undefined;
    this.requestId = undefined;
    this.responseHeaders = {};
    this.failure = undefined;
    this.upstreamFailed = false;
    this.errorBody = Buffer.alloc(0);
    this.originalRequestBody = undefined;
    this.transformRequest = transformRequest;
    this.requestBetas = requestBetas;
    this.turnTimeoutMs = timeoutMs ?? this.timeoutMs;
    this.keepOriginalBody = keepOriginalBody;
    this.cancelled = false;
  }

  /**
   * Disarm the relay without closing the worker-scoped HTTP server: until the next
   * `beginTurn` every request is refused, so an idle worker can't reach Anthropic.
   */
  finishTurn(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    // An idle worker would otherwise hold the request and, through the closure, Pi's history.
    this.originalRequestBody = undefined;
    this.transformRequest = undefined;
    for (const socket of this.sockets) socket.destroy(new Error("Claude Code request aborted"));
    this.sockets.clear();
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${address.port}${this.prefix}`;
    return this.baseUrl;
  }

  errorText(): string {
    if (this.capture.error) return this.capture.error;
    const text = this.errorBody.toString("utf8");
    try {
      const payload = JSON.parse(text) as { error?: { message?: unknown } };
      return typeof payload.error?.message === "string" ? payload.error.message : text;
    } catch {
      return text;
    }
  }

  abort(): void {
    this.finishTurn();
  }

  async settled(): Promise<void> {
    await Promise.allSettled([...this.active]);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort();
    await new Promise<void>((resolve) => {
      if (!this.server.listening) return resolve();
      this.server.close(() => resolve());
      // Only here: in Bun, which standalone Pi runs on, this also stops the server.
      this.server.closeAllConnections?.();
    });
    await this.settled();
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method !== "POST" || requestUrl.pathname !== `${this.prefix}/v1/messages` || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }

    if (this.cancelled || this.used) {
      this.denied += 1;
      const body = Buffer.from(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "PI_CLAUDE_CODE_TURN_RELAY_CONSUMED" },
        }),
      );
      response.writeHead(400, { "content-type": "application/json", "content-length": body.length }).end(body);
      return;
    }
    this.used = true;
    this.sockets.add(request);
    this.sockets.add(response);

    let upstreamRequest: http.ClientRequest | undefined;
    try {
      let body = await this.readBody(request);
      if (this.cancelled) return;
      if (this.keepOriginalBody) this.originalRequestBody = body;
      if (this.transformRequest) body = this.transformRequest(body);

      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (!STRIPPED_REQUEST_HEADERS.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
      }
      headers["accept-encoding"] = "identity";
      headers["content-length"] = body.length;
      if (this.requestBetas.length > 0) {
        const existing = Array.isArray(headers["anthropic-beta"])
          ? headers["anthropic-beta"].join(",")
          : String(headers["anthropic-beta"] ?? "");
        headers["anthropic-beta"] = [
          ...new Set([
            ...existing.split(",").map((value) => value.trim()).filter(Boolean),
            ...this.requestBetas,
          ]),
        ].join(",");
      }

      const pathPrefix = this.upstream.pathname.replace(/\/$/u, "");
      this.sent = true;
      const transport = this.upstream.protocol === "https:" ? https : http;
      upstreamRequest = transport.request({
        protocol: this.upstream.protocol,
        hostname: this.upstream.hostname,
        port: this.upstream.port || undefined,
        method: "POST",
        path: `${pathPrefix}/v1/messages${requestUrl.search}`,
        headers,
        timeout: this.turnTimeoutMs,
        // Bun, which standalone Pi runs on, silently sends a request again when a kept connection
        // drops, even in the middle of the answer. Only a connection of its own is never retried.
        ...(process.versions.bun ? { agent: false } : {}),
      });
      this.sockets.add(upstreamRequest);

      const upstreamResponse = await new Promise<http.IncomingMessage>((resolve, reject) => {
        upstreamRequest!.once("response", resolve);
        upstreamRequest!.once("error", reject);
        upstreamRequest!.end(body);
      });
      this.sockets.add(upstreamResponse);
      this.status = upstreamResponse.statusCode;
      this.responseHeaders = upstreamResponse.headers;
      this.requestId =
        String(upstreamResponse.headers["request-id"] ?? upstreamResponse.headers["x-request-id"] ?? "") || undefined;

      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase()) && value !== undefined) responseHeaders[name] = value;
      }
      responseHeaders.connection = "close";
      response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);

      for await (const rawChunk of upstreamResponse) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (this.status === 200) this.capture.feed(chunk);
        else if (this.errorBody.length < 65_536) {
          this.errorBody = Buffer.concat([this.errorBody, chunk]).subarray(0, 65_536);
        }
        if (!response.write(chunk)) await this.waitForDrain(response);
      }
      if (this.status === 200) this.capture.finish();
      response.end();
    } catch (error) {
      this.failure = describeFailure(error);
      this.upstreamFailed = upstreamRequest !== undefined && this.status === undefined && !this.cancelled;
      if (!response.headersSent) response.writeHead(this.cancelled ? 499 : 502).end();
      else response.destroy();
    } finally {
      if (upstreamRequest) this.sockets.delete(upstreamRequest);
      this.sockets.delete(request);
      this.sockets.delete(response);
      upstreamRequest?.destroy();
    }
  }

  private async waitForDrain(response: http.ServerResponse): Promise<void> {
    const done = new AbortController();
    const closed = once(response, "close", { signal: done.signal }).then(() => {
      throw new Error("Claude Code disconnected from the turn relay");
    });
    try {
      await Promise.race([once(response, "drain", { signal: done.signal }), closed]);
    } finally {
      done.abort();
    }
  }

  private async readBody(request: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const rawChunk of request) chunks.push(Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk));
    return Buffer.concat(chunks);
  }
}
