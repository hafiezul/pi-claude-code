import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAUDE_CODE_MODELS,
  modelFromDiscovery,
  modelRoute,
  nativeModel,
  resolvedModelId,
  supportsDisabledThinking,
  supportsEffortMessages,
  supportsNativeToolChanges,
} from "../src/model-catalog.ts";

test("fallback catalog matches Claude Code's selectable model families", () => {
  const ids = CLAUDE_CODE_MODELS.map((model) => model.id);
  assert.deepEqual(ids, [
    "default",
    "claude-opus-5-6",
    "claude-opus-5-5",
    "claude-fable-5-2",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
  ]);
  // Subagents resolve `opus` to the first match.
  assert.equal(ids.find((id) => id.includes("opus")), "claude-opus-5-6");
  for (const model of CLAUDE_CODE_MODELS) {
    assert.equal(supportsNativeToolChanges(model.id), true, model.id);
    assert.equal(supportsEffortMessages(model.id), true, model.id);
    assert.equal(model.contextWindow, 1_000_000, model.id);
  }
});

test("Claude Code is started with the full id of the model Pi shows, never an alias", () => {
  // Without discovery, as in `pi -p`: an alias here ran Opus 5.6 for Opus 5.5.
  for (const id of ["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"]) {
    assert.equal(nativeModel(id), id);
  }
  const id = "claude-discovered-9";
  modelFromDiscovery({ value: "discovered", resolvedModel: id, displayName: "Discovered", description: "" });
  assert.equal(nativeModel(id), id);
  // Older Claude Code versions name the 1M context variant.
  modelFromDiscovery({ value: "discovered[1m]", resolvedModel: id, displayName: "Discovered", description: "" });
  assert.equal(nativeModel(id), `${id}[1m]`);
});

test("default runs the model discovery named, also from Pi's saved catalog", () => {
  const discover = (resolvedModel: string) =>
    modelFromDiscovery({ value: "default", resolvedModel, displayName: "Default", description: "", supportsAdaptiveThinking: true });
  const saved = JSON.parse(JSON.stringify(discover("claude-sonnet-5-6"))) as { id: string; name: string; baseUrl: string };
  assert.equal(saved.name, "Default (Claude Sonnet 5.6)");
  // Another process, whose own fallback names another model.
  discover("claude-opus-5-6");
  assert.equal(modelRoute(saved), "claude-sonnet-5-6");
  assert.equal(resolvedModelId(saved), "claude-sonnet-5-6");
  // A catalog saved before the route was part of it.
  assert.equal(modelRoute({ id: "default", baseUrl: "process://claude-code" }), "claude-opus-5-6");
  assert.equal(resolvedModelId(discover("claude-opus-5-5[1m]")), "claude-opus-5-5");
  discover("claude-opus-5-6");
});

test("a release Pi doesn't know yet takes over from the one before it", () => {
  const id = "claude-opus-5-99";
  assert.equal(supportsEffortMessages(id), true);
  const model = modelFromDiscovery({
    value: "opus",
    resolvedModel: id,
    displayName: "Opus 5.99",
    description: "For complex work and everyday tasks",
    supportsAdaptiveThinking: true,
    supportsThinkingOff: false,
  });
  assert.equal(model.id, id);
  assert.equal(model.name, "Claude Opus 5.99");
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.thinkingLevelMap?.off, null);
  assert.equal(supportsNativeToolChanges(id), true);
  assert.equal(supportsDisabledThinking(id), false);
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
