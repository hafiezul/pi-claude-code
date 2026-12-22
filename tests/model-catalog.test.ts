import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAUDE_CODE_MODELS,
  modelFromDiscovery,
  nativeModel,
  routeIdentity,
  supportsDisabledThinking,
  supportsNativeToolChanges,
} from "../src/model-catalog.ts";

test("fallback catalog matches Claude Code's selectable model families", () => {
  assert.deepEqual(
    CLAUDE_CODE_MODELS.map((model) => model.id),
    [
      "default",
      "claude-opus-5-5",
      "claude-fable-5-1",
      "claude-sonnet-5",
      "claude-haiku-4-5-20251001",
    ],
  );
  assert.equal(nativeModel("default"), "default");
  assert.equal(nativeModel("claude-opus-5-5"), "opus[1m]");
  assert.equal(nativeModel("claude-sonnet-5"), "sonnet");
  assert.equal(supportsNativeToolChanges("default"), true);
  assert.equal(supportsNativeToolChanges("claude-opus-5-5"), true);
  assert.equal(supportsNativeToolChanges("claude-fable-5-1"), true);
  assert.equal(supportsNativeToolChanges("claude-sonnet-5"), false);
});

test("a route keeps its identity when discovery names it by an alias", () => {
  const id = "claude-discovered-9";
  assert.equal(nativeModel(id), id);
  assert.equal(routeIdentity(id), id);
  modelFromDiscovery({ value: "discovered", resolvedModel: id, displayName: "Discovered", description: "" });
  assert.equal(nativeModel(id), "discovered");
  assert.equal(routeIdentity(id), id);
  // The 1M context variant is a different model to Claude Code.
  modelFromDiscovery({ value: "discovered[1m]", resolvedModel: `${id}[1m]`, displayName: "Discovered", description: "" });
  assert.equal(routeIdentity(id), `${id}[1m]`);
});

test("maps discovered aliases to stable canonical Pi model ids", () => {
  const opus = modelFromDiscovery({
    value: "opus[1m]",
    resolvedModel: "claude-opus-5-5[1m]",
    displayName: "Opus (1M context)",
    description: "Opus 5.5 with 1M context",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high", "max"],
    supportsAdaptiveThinking: true,
  });
  assert.equal(opus.id, "claude-opus-5-5");
  assert.equal(opus.name, "Claude Opus 5.5");
  assert.equal(opus.contextWindow, 1_000_000);
  assert.deepEqual(opus.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.deepEqual(opus.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  });

  const future = modelFromDiscovery({
    value: "future",
    resolvedModel: "claude-future-1",
    displayName: "Future",
    description: "A newly available model",
  });
  assert.equal(future.id, "claude-future-1");
  assert.equal(future.cost.input, 0);

  // Explicit supportsThinkingOff from Claude Code 2.1.352+ overrides the adaptive-thinking heuristic.
  const adaptiveWithOff = modelFromDiscovery({
    value: "claude-future-off",
    resolvedModel: "claude-future-off",
    displayName: "Future Off",
    description: "Adaptive model that still accepts thinking disabled",
    supportsAdaptiveThinking: true,
    supportsThinkingOff: true,
    supportedEffortLevels: ["low", "medium", "high"],
  });
  assert.equal(supportsDisabledThinking(adaptiveWithOff.id), true);
  assert.equal(adaptiveWithOff.thinkingLevelMap?.off, undefined);

  const adaptiveNoOff = modelFromDiscovery({
    value: "claude-future-no-off",
    resolvedModel: "claude-future-no-off",
    displayName: "Future No Off",
    description: "Adaptive model that rejects thinking disabled",
    supportsAdaptiveThinking: true,
    supportsThinkingOff: false,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  });
  assert.equal(supportsDisabledThinking(adaptiveNoOff.id), false);
  assert.equal(adaptiveNoOff.thinkingLevelMap?.off, null);
});
