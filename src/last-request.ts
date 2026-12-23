import type { AssistantMessage, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";

/** A session's last answered request: what Anthropic's prompt cache holds of its conversation. */
export interface LastRequest {
  model: Model<any>;
  context: TranscriptContext;
  options: SimpleStreamOptions;
  answer: AssistantMessage;
  /** When the cache entry was last written or read, by this request or by one that kept it warm. */
  cachedAt: number;
}

const requests = new Map<string, LastRequest>();

export function rememberRequest(request: LastRequest): void {
  const id = request.options.sessionId;
  // A copy: the entries stay as sent, whatever is added to the conversation later.
  if (id) requests.set(id, { ...request, context: { ...request.context, messages: [...request.context.messages] } });
}

/** Pi's cache warming read the entry again, so it lives on from then. */
export function refreshRequest(sessionId: string | undefined, cachedAt: number): void {
  const request = sessionId ? requests.get(sessionId) : undefined;
  if (request) request.cachedAt = Math.max(request.cachedAt, cachedAt);
}

export const lastRequest = (sessionId: string): LastRequest | undefined => requests.get(sessionId);

export function forgetRequest(sessionId: string): void {
  requests.delete(sessionId);
}
