import type { Api, Model } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runClaudeRequest, SYSTEM_PROMPT_ENV } from "../claude-cli.ts";
import { PROVIDER_ID } from "../model-catalog.ts";
import { CLAUDE_CODE_TOOL_DESCRIPTIONS } from "./names.ts";
import { activePrimaryCwd, getSessionState } from "./state.ts";

const WEB_FETCH_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_REDIRECTS = 5;
const MAX_PAGE_CHARS = 100_000;
const FETCH_TIMEOUT_MS = 30_000;
const WEB_SEARCH_TIMEOUT_MS = 60_000;
const WEB_SEARCH_MODEL = "claude-haiku-5-5";
const WEB_SEARCH_SYSTEM_PROMPT =
  "You run a web search for another Claude model, which is waiting on the result and can search again. " +
  "Search once, then reply with a brief summary of the results.";
/** WebFetch's User-Agent: names Pi honestly instead of posing as Claude Code. */
export const WEB_FETCH_USER_AGENT = "pi-claude-code/0.1 (compatible; Pi coding agent)";

const webFetchParameters = Type.Object(
  {
    url: Type.String({ description: "The URL to fetch content from" }),
    prompt: Type.String({ description: "The prompt to run on the fetched content" }),
    offset: Type.Optional(Type.Number({ description: "Character offset into the fetched content to start from" })),
  },
  { additionalProperties: false },
);

const webSearchParameters = Type.Object(
  {
    query: Type.String({ description: "The search query to use" }),
    allowed_domains: Type.Optional(
      Type.Array(Type.String(), { description: "Only include search results from these domains" }),
    ),
    blocked_domains: Type.Optional(
      Type.Array(Type.String(), { description: "Never include search results from these domains" }),
    ),
  },
  { additionalProperties: false },
);

/** Validate and normalize a URL the way Claude Code's WebFetch does: upgrade http->https, reject localhost/dotless hosts. */
export function normalizeWebFetchUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const issue = [{ code: "invalid_format", format: "url", path: ["url"], message: "Invalid URL" }];
    throw new Error(`<tool_use_error>InputValidationError: ${JSON.stringify(issue, null, 2)}</tool_use_error>`);
  }
  if (parsed.protocol === "http:") parsed.protocol = "https:";
  if (parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only HTTP and HTTPS URLs are supported.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".localhost") || /^\d+\.\d+\.\d+\.\d+$/u.test(host)) {
    throw new Error(
      "WebFetch cannot fetch localhost or other hostnames without a dot. To reach a local server, use Bash with curl instead.",
    );
  }
  return parsed;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&#(\d+);/gu, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/giu, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

/** Lightweight HTML -> readable markdown conversion without extra dependencies. */
export function htmlToMarkdown(html: string): string {
  let text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/giu, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/giu, "")
    .replace(/<!--([\s\S]*?)-->/gu, "");

  text = text
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/giu, (_m, level, inner) => {
      const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/gu, "")).trim();
      return clean ? `\n\n${"#".repeat(Number(level))} ${clean}\n\n` : "";
    })
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu, (_m, href, inner) => {
      const label = decodeHtmlEntities(inner.replace(/<[^>]+>/gu, "")).trim();
      return label ? `[${label}](${href})` : href;
    })
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/giu, (_m, inner) => {
      const code = decodeHtmlEntities(inner.replace(/<[^>]+>/gu, "")).trim();
      return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
    })
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/giu, (_m, inner) => `\`${decodeHtmlEntities(inner.replace(/<[^>]+>/gu, ""))}\``)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/giu, (_m, inner) => `\n- ${decodeHtmlEntities(inner.replace(/<[^>]+>/gu, "")).trim()}`)
    .replace(/<(?:p|div|section|article|header|footer|tr|blockquote|br)\b[^>]*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|section|article|header|footer|tr|blockquote|ul|ol|table)>/giu, "\n")
    .replace(/<[^>]+>/gu, "");

  return decodeHtmlEntities(text)
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function sameOriginHost(a: string, b: string): boolean {
  const norm = (h: string) => h.toLowerCase().replace(/^www\./u, "");
  return norm(a) === norm(b);
}

async function fetchMarkdownWithRedirects(
  url: URL,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ kind: "content"; markdown: string } | { kind: "redirect"; redirectUrl: string; status: number } | { kind: "failed"; status: number; statusText: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("WebFetch request timed out")), FETCH_TIMEOUT_MS);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetchImpl(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": WEB_FETCH_USER_AGENT,
          accept: "text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.5",
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new Error(`HTTP ${response.status} redirect without Location header`);
        const next = new URL(location, current);
        if (!sameOriginHost(current.hostname, next.hostname)) {
          return { kind: "redirect", redirectUrl: next.toString(), status: response.status };
        }
        current = next;
        continue;
      }
      if (!response.ok) {
        return { kind: "failed", status: response.status, statusText: response.statusText };
      }
      const contentType = response.headers.get("content-type") ?? "";
      const raw = await response.text();
      const markdown = /html/iu.test(contentType) ? htmlToMarkdown(raw) : raw.trim();
      return { kind: "content", markdown };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  throw new Error(`Too many redirects while fetching ${url.toString()}`);
}

/**
 * The small fast model for side requests, as Claude Code picks it: Haiku, or the one
 * `ANTHROPIC_DEFAULT_HAIKU_MODEL` names. It stays on the session's provider: another
 * provider's Haiku (such as one on the user's subscription) is never used.
 */
export function fastModel(ctx: Partial<ExtensionContext>): Model<Api> | undefined {
  const available = ctx.modelRegistry?.getAvailable?.() ?? [];
  const provider = ctx.model?.provider;
  const candidates = provider ? available.filter((m) => m.provider === provider) : available;
  const chosen = process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL?.trim();
  return (
    (chosen ? candidates.find((m) => m.id === chosen) : undefined) ??
    candidates.find((m) => /haiku/iu.test(m.id)) ??
    ctx.model ??
    available[0]
  );
}

async function summarizePageWithModel(
  markdown: string,
  prompt: string,
  ctx: Partial<ExtensionToolContext>,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const registry = ctx.modelRegistry;
  if (!registry || typeof registry.complete !== "function") return undefined;
  const fast = fastModel(ctx);
  if (!fast) return undefined;

  const userPrompt =
    `\nWeb page content:\n---\n${markdown}\n---\n\n${prompt}\n\n` +
    "Provide a concise response based only on the content above. In your response:\n" +
    " - Enforce a strict 125-character maximum for quotes from any source document. Open Source Software is ok as long as we respect the license.\n" +
    " - Use quotation marks for exact language from articles; any language outside of the quotation should never be word-for-word the same.\n" +
    " - You are not a lawyer and never comment on the legality of your own prompts and responses.\n" +
    " - Never produce or reproduce exact song lyrics.\n";

  try {
    const response = await registry.complete(
      fast,
      {
        systemPrompt: "You summarize web pages concisely and accurately based only on the provided content.",
        messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
      },
      {
        signal,
        maxTokens: 4096,
        cacheRetention: "short",
        ...(fast.provider === PROVIDER_ID ? { env: { [SYSTEM_PROMPT_ENV]: "pi" } } : {}),
      },
    );
    const text = response.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

export async function executeWebFetch(
  params: { url: string; prompt: string; offset?: number },
  ctx: Partial<ExtensionToolContext>,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string> {
  const normalized = normalizeWebFetchUrl(params.url);
  const cacheKey = normalized.toString();
  const state = getSessionState(ctx);
  const now = Date.now();
  const cached = state.webFetchCache.get(cacheKey);
  let markdown: string;

  if (cached && now - cached.fetchedAt < WEB_FETCH_CACHE_TTL_MS) {
    markdown = cached.markdown;
  } else {
    const fetched = await fetchMarkdownWithRedirects(normalized, signal, fetchImpl);
    if (fetched.kind === "failed") {
      const status = `${fetched.status}${fetched.statusText ? ` ${fetched.statusText}` : ""}`;
      return `The server returned HTTP ${status}.\n\nThe response body was not retrieved. If this URL requires authentication, use an authenticated tool (e.g. \`gh\` for GitHub, or an MCP-provided fetch tool) instead of WebFetch.`;
    }
    if (fetched.kind === "redirect") {
      return (
        `REDIRECT DETECTED: The URL redirected to a different host (${fetched.status}): ${fetched.redirectUrl}\n` +
        `To fetch the redirected page, call WebFetch again with url: "${fetched.redirectUrl}".`
      );
    }
    markdown = fetched.markdown;
    state.webFetchCache.set(cacheKey, { markdown, fetchedAt: now });
  }

  const start = params.offset && params.offset > 0 ? Math.floor(params.offset) : 0;
  const slice = markdown.slice(start, start + MAX_PAGE_CHARS);
  const truncatedNote =
    start + slice.length < markdown.length
      ? `\n\n[Content truncated at ${slice.length} chars of ${markdown.length}; call WebFetch with offset=${start + slice.length} for more.]`
      : "";

  const answer = await summarizePageWithModel(slice, params.prompt, ctx, signal);
  if (answer) return answer + truncatedNote;
  return `Fetched content from ${cacheKey} (no model available to summarize against prompt):\n\n${slice}${truncatedNote}`;
}

export const claudeWebFetchTool = defineTool({
  name: "WebFetch",
  label: "WebFetch",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.WebFetch,
  parameters: webFetchParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const text = await executeWebFetch(params, ctx, signal);
    return { content: [{ type: "text", text }], details: undefined };
  },
});

// ---------------------------------------------------------------- WebSearch (Anthropic native web_search_20250305)

export interface WebSearchServerTool {
  type: "web_search_20250305";
  name: "web_search";
  max_uses: number;
  allowed_domains?: string[];
  blocked_domains?: string[];
}

export function buildWebSearchServerTool(params: {
  allowed_domains?: string[];
  blocked_domains?: string[];
}): WebSearchServerTool {
  if (params.allowed_domains?.length && params.blocked_domains?.length) {
    throw new Error("<tool_use_error>Error: Cannot specify both allowed_domains and blocked_domains in the same request</tool_use_error>");
  }
  return {
    type: "web_search_20250305",
    name: "web_search",
    max_uses: 8,
    ...(params.allowed_domains?.length ? { allowed_domains: params.allowed_domains } : {}),
    ...(params.blocked_domains?.length ? { blocked_domains: params.blocked_domains } : {}),
  };
}

/** Extract search result links and prose summary from an Anthropic Messages response containing `web_search_20250305` blocks. */
export function formatAnthropicWebSearchResponse(query: string, contentBlocks: readonly unknown[]): string {
  const links: Array<{ title: string; url: string }> = [];
  const seenUrls = new Set<string>();
  const textParts: string[] = [];

  for (const raw of contentBlocks) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const item of block.content) {
        if (!item || typeof item !== "object") continue;
        const result = item as Record<string, unknown>;
        if (result.type === "web_search_result" && typeof result.url === "string" && !seenUrls.has(result.url)) {
          seenUrls.add(result.url);
          links.push({
            title: typeof result.title === "string" ? result.title : result.url,
            url: result.url,
          });
        }
      }
    }
  }

  const sections: string[] = [];
  if (links.length) sections.push(`Links: ${JSON.stringify(links)}`);
  const summary = textParts.join("").trim();
  if (summary) sections.push(summary);
  const body = sections.join("\n\n") || "No search results found.";

  return (
    `Web search results for query: "${query}"\n\n${body}\n\n\n` +
    "REMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks."
  );
}

async function runClaudeCodeWebSearch(
  query: string,
  serverTool: WebSearchServerTool,
  ctx: Partial<ExtensionToolContext>,
  signal: AbortSignal | undefined,
): Promise<unknown[]> {
  const response = await runClaudeRequest({
    model: WEB_SEARCH_MODEL,
    cwd: activePrimaryCwd(ctx),
    systemPrompt: WEB_SEARCH_SYSTEM_PROMPT,
    frames: [
      {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: `Perform a web search for the query: ${query}` }] },
      },
    ],
    manifest: [],
    extraBody: {
      tools: [serverTool],
      thinking: { type: "disabled" },
      context_management: { edits: [] },
    },
    env: { [SYSTEM_PROMPT_ENV]: "pi" },
    cacheRetention: "short",
    signal,
    timeoutMs: WEB_SEARCH_TIMEOUT_MS,
  });
  return response.message.content;
}

export async function executeWebSearch(
  params: { query: string; allowed_domains?: string[]; blocked_domains?: string[] },
  ctx: Partial<ExtensionToolContext>,
  signal?: AbortSignal,
  search = runClaudeCodeWebSearch,
): Promise<string> {
  const serverTool = buildWebSearchServerTool(params);
  // Runs on the subscription the session already uses, so never from another provider.
  if (ctx.model?.provider !== PROVIDER_ID) {
    const where = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model selected";
    throw new Error(
      `<tool_use_error>WebSearch is unavailable here (${where}). ` +
        `It never falls back to the Claude Code subscription from another provider.</tool_use_error>`,
    );
  }
  return formatAnthropicWebSearchResponse(params.query, await search(params.query, serverTool, ctx, signal));
}

export const claudeWebSearchTool = defineTool({
  name: "WebSearch",
  label: "WebSearch",
  description: CLAUDE_CODE_TOOL_DESCRIPTIONS.WebSearch,
  parameters: webSearchParameters,
  defaultActive: false,
  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    const text = await executeWebSearch(params, ctx, signal);
    return { content: [{ type: "text", text }], details: undefined };
  },
});
