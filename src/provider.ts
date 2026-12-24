import {
  createAssistantMessageEventStream,
  createProvider,
  type AssistantMessageEventStream,
  type AuthContext,
  type Model,
  type Provider,
  type ProviderEnv,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { compactingEarlier } from "./auto-compact.ts";
import { PROMPT_CACHE } from "./cache-retention.ts";
import { claudeCodeEnv, rememberProviderEnv } from "./env.ts";
import { API_ID, CLAUDE_CODE_MODELS, modelFromDiscovery, PROVIDER_ID } from "./model-catalog.ts";
import { loadModule } from "./load-module.ts";

const POWERSHELL_ENV = "PI_CLAUDE_CODE_POWERSHELL";

let loadedStream: ((model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream) | undefined;

/**
 * Lazy wrapper around `streamClaudeCode` so loading the extension does not eagerly
 * parse `stream.ts`, `claude-cli.ts`, `turn-relay.ts`, and `transcript.ts` (~4.4K LOC)
 * on sessions that never invoke a `claude-code` model.
 */
export function lazyStreamClaudeCode(
  model: Model<any>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  if (loadedStream) return loadedStream(model, context, options);
  const out = createAssistantMessageEventStream();
  void loadModule(() => import("./stream.ts")).then(
    async ({ streamClaudeCode }) => {
      loadedStream = streamClaudeCode;
      const inner = streamClaudeCode(model, context, options);
      for await (const event of inner) out.push(event);
      out.end();
    },
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      out.push({
        type: "error",
        reason: "error",
        error: {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "error",
          errorMessage: message,
          timestamp: Date.now(),
        },
      });
      out.end();
    },
  );
  return out;
}

const PROVIDER_ENV_NAMES = [
  "PI_CLAUDE_CODE_COMMAND",
  "PI_CLAUDE_CODE_CONFIG_DIR",
  "CLAUDE_CONFIG_DIR",
  "PI_CLAUDE_CODE_TOOLS",
  "PI_CLAUDE_CODE_SYSTEM_PROMPT",
  "PI_CACHE_RETENTION",
  POWERSHELL_ENV,
] as const;

async function providerEnvironment(ctx: AuthContext): Promise<ProviderEnv | undefined> {
  const env: ProviderEnv = {};
  await Promise.all(
    PROVIDER_ENV_NAMES.map(async (name) => {
      const value = await ctx.env(name);
      if (value !== undefined) env[name] = value;
    }),
  );
  return Object.keys(env).length ? env : undefined;
}

export function createClaudeCodeProvider(): Provider<typeof API_ID> {
  let discoveredIds: Set<string> | undefined;
  const externalOAuthMarker = () => ({
    type: "oauth" as const,
    access: "claude-code-external",
    refresh: "claude-code-external",
    expires: Date.now() + 365 * 24 * 60 * 60 * 1_000,
  });
  const provider = createProvider<typeof API_ID>({
    id: PROVIDER_ID,
    name: "Claude Code Subscription (Experimental)",
    baseUrl: "process://claude-code",
    auth: {
      apiKey: {
        name: "Claude Code login",
        // Report the external Claude Code subscription as OAuth-shaped auth so
        // Pi can label list-price accounting as "(sub)". Requests still resolve
        // through this ambient method; credentials remain owned by Claude Code.
        async check({ ctx, signal }) {
          rememberProviderEnv(await providerEnvironment(ctx));
          const { lastClaudeStatus } = await loadModule(() => import("./claude-cli.ts"));
          const status = await lastClaudeStatus(claudeCodeEnv(), signal);
          // Only report the provider as configured when Claude Code is
          // installed and logged in, so Pi hides its models otherwise.
          if (!status.available || !status.loggedIn) return undefined;
          return {
            type: status.subscription ? "oauth" : "api_key",
            source: status.subscription ? `Claude Code ${status.plan ?? "subscription"}` : "Claude Code CLI",
          };
        },
        async resolve({ ctx, signal }) {
          signal.throwIfAborted();
          const providerEnv = await providerEnvironment(ctx);
          rememberProviderEnv(providerEnv);
          return {
            auth: { apiKey: "external-process" },
            env: providerEnv,
            source: "Claude Code CLI",
          };
        },
      },
      // Metadata marker for Pi's subscription-aware UI. This is deliberately
      // not the request auth path and never imports Claude Code credentials.
      // Login and logout are handled by the Claude Code CLI itself.
      oauth: {
        name: "Claude Code subscription (managed by Claude Code)",
        isSubscription: true,
        async login() {
          throw new Error(
            "Claude Code manages its own login. Run `claude auth login` in a terminal instead; " +
              "this provider uses it automatically.",
          );
        },
        async refresh(_credential, signal) {
          const { getClaudeStatus, LOGIN_HINT } = await loadModule(() => import("./claude-cli.ts"));
          const status = await getClaudeStatus(claudeCodeEnv(), signal);
          if (!status.subscription) throw new Error(status.detail ?? LOGIN_HINT);
          return externalOAuthMarker();
        },
        async toAuth() {
          return { apiKey: "external-process" };
        },
      },
    },
    models: CLAUDE_CODE_MODELS,
    async fetchModels({ signal }) {
      const { discoverClaudeModels } = await loadModule(() => import("./claude-cli.ts"));
      const models = (await discoverClaudeModels(claudeCodeEnv(), signal)).map((info) => modelFromDiscovery(info));
      discoveredIds = new Set(models.map((model) => model.id));
      return models;
    },
    filterModels(models) {
      const ids = discoveredIds;
      return ids ? models.filter((model) => ids.has(model.id)) : models;
    },
    api: {
      stream: lazyStreamClaudeCode,
      streamSimple: lazyStreamClaudeCode,
    },
  });
  return {
    ...provider,
    // Only what Pi is shown: its saved catalog keeps the real windows, so that a change of the
    // setting also reaches `pi -p`.
    getModels: () => compactingEarlier(provider.getModels()),
    getAllModels: () => compactingEarlier(provider.getModels()),
    // `pi -p`, which subagents use, runs on the saved catalog without discovery. That one
    // holds the cache lifetimes of the process that saved it; this one's can differ.
    refreshModels: (context) =>
      provider.refreshModels!({
        ...context,
        stored: context.stored && {
          ...context.stored,
          models: context.stored.models.map((model) => ({ ...model, promptCache: PROMPT_CACHE })),
        },
      }),
  };
}

let sharedProvider: Provider<typeof API_ID> | undefined;

/**
 * Shared singleton provider instance for in-process subagents so they reuse the parent's
 * discovered model filter and warm lazy stream reference without duplicating provider setup.
 */
export function getSharedClaudeCodeProvider(): Provider<typeof API_ID> {
  return (sharedProvider ??= createClaudeCodeProvider());
}

export { API_ID, PROVIDER_ID };
