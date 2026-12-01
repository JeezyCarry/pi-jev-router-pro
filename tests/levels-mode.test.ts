import { describe, expect, it } from "vitest";
import { resolveRoute, thinkingForDemand, type RouteEnvironment, type RouteInput } from "../src/routing/router.js";
import { effectiveConfig } from "../src/jev/config.js";
import { entryDataFromDecision } from "../src/ui/entries.js";
import type { AvailableModel } from "../src/domain/chain.js";
import type { JevRouterConfig } from "../src/domain/types.js";
import type { RouteAnalysis as JevAnalysis } from "../src/jev/client.js";

/**
 * Fork: `levels` mode. Three models (light/medium/heavy); every MODEL change
 * needs approval; the router picks the thinking level itself and shows it.
 */

const MODELS: AvailableModel[] = [
  { provider: "p", id: "light" },
  { provider: "p", id: "medium" },
  { provider: "p", id: "heavy" },
];

function jev(partial: Partial<JevAnalysis>): JevAnalysis {
  return {
    kind: "implement",
    kindConfidence: 0.9,
    kindProbabilities: { implement: 0.9 },
    complexity: 1,
    complexityConfidence: 0.8,
    budgetIntensity: 1,
    budgetIntensityConfidence: 0.8,
    deepReasoning: 0.4,
    latencyMs: 5,
    ...partial,
  };
}

const TRIVIAL = jev({ kind: "chat", complexity: 0, budgetIntensity: 0, deepReasoning: 0.1 });
const NORMAL = jev({ kind: "implement", complexity: 1.5, budgetIntensity: 1.5, deepReasoning: 0.4 });
const HARD = jev({ kind: "plan", complexity: 3, budgetIntensity: 3, deepReasoning: 0.9 });

function levelsConfig(patch: Record<string, unknown> = {}): JevRouterConfig {
  return effectiveConfig({
    mode: "levels",
    levels: {
      light: { provider: "p", model: "light" },
      medium: { provider: "p", model: "medium" },
      heavy: { provider: "p", model: "heavy" },
    },
    ...patch,
  });
}

function env(analysis: JevAnalysis, overrides: Partial<RouteEnvironment> = {}, config = levelsConfig()): RouteEnvironment {
  return {
    config,
    models: MODELS,
    spend: { today: 0, month: 0, pressure: 0 },
    eligibility: () => ({ allowed: true, notes: [] }),
    classify: async () => analysis,
    ...overrides,
  };
}

function input(partial: Partial<RouteInput> = {}): RouteInput {
  return { reason: "user", thinkingLevel: "medium", prompt: "do something", ...partial };
}

describe("levels config", () => {
  it("fills the tiers from the three models and drops the built-in kind specialists", () => {
    const config = levelsConfig();
    expect(config.routes.quick.map((t) => t.model)).toEqual(["light"]);
    expect(config.routes.standard.map((t) => t.model)).toEqual(["medium"]);
    expect(config.routes.high.map((t) => t.model)).toEqual(["medium"]);
    expect(config.routes.premium.map((t) => t.model)).toEqual(["heavy"]);
    expect(config.routes.xpremium).toEqual([]);
    expect(config.kindModels).toEqual({});
  });

  it("accepts a fallback chain per level and a custom thinking range", () => {
    const config = levelsConfig({
      levels: { medium: [{ provider: "p", model: "medium" }, { provider: "p", model: "light" }] },
      thinking: { min: "off", max: "xhigh" },
    });
    expect(config.routes.standard.map((t) => t.model)).toEqual(["medium", "light"]);
    expect(config.thinking).toEqual({ min: "off", max: "xhigh" });
  });

  it("swaps a reversed thinking range", () => {
    expect(levelsConfig({ thinking: { min: "high", max: "low" } }).thinking).toEqual({ min: "low", max: "high" });
  });
});

describe("thinkingForDemand", () => {
  it("spreads demand 0..3 over the default low..high range", () => {
    const range = { min: "low", max: "high" } as const;
    expect(thinkingForDemand(0, range)).toBe("low");
    expect(thinkingForDemand(1.5, range)).toBe("medium");
    expect(thinkingForDemand(3, range)).toBe("high");
  });

  it("stays inside the range", () => {
    expect(thinkingForDemand(3, { min: "off", max: "medium" })).toBe("medium");
    expect(thinkingForDemand(0, { min: "medium", max: "medium" })).toBe("medium");
  });
});

describe("levels mode routing", () => {
  it("asks approval for a model change and switches when approved", async () => {
    const asked: string[] = [];
    const result = await resolveRoute(
      input({ previous: { provider: "p", id: "light", thinkingLevel: "low" } }),
      env(HARD, {
        confirmSwitch: async (decision) => {
          asked.push(decision.model.id);
          return true;
        },
      }),
    );
    expect(asked).toEqual(["heavy"]);
    expect(result.route).toMatchObject({ provider: "p", id: "heavy", thinkingLevel: "high" });
  });

  it("keeps the current model when you decline, but still adapts the thinking level", async () => {
    const result = await resolveRoute(
      input({ previous: { provider: "p", id: "medium", thinkingLevel: "low" } }),
      env(HARD, { confirmSwitch: async () => false }),
    );
    expect(result.decision.action).toBe("skipped");
    expect(result.route).toMatchObject({ provider: "p", id: "medium", thinkingLevel: "high" });
  });

  it("never switches model when it cannot ask (no UI)", async () => {
    const result = await resolveRoute(input({ previous: { provider: "p", id: "medium", thinkingLevel: "low" } }), env(HARD));
    expect(result.route.id).toBe("medium");
    expect(result.decision.action).toBe("skipped");
  });

  it("'suggest subagent' keeps the current model and tells the caller which model to use", async () => {
    const suggested: string[] = [];
    const result = await resolveRoute(
      input({ previous: { provider: "p", id: "medium", thinkingLevel: "low" } }),
      env(TRIVIAL, {
        confirmSwitch: async () => "subagent",
        suggestSubagent: (decision) => suggested.push(`${decision.target.provider}/${decision.target.model}`),
      }),
    );
    expect(suggested).toEqual(["p/light"]);
    expect(result.route.id).toBe("medium");
    expect(result.decision.action).toBe("skipped");
  });

  it("does not call suggestSubagent when you simply decline", async () => {
    const suggested: string[] = [];
    await resolveRoute(
      input({ previous: { provider: "p", id: "medium", thinkingLevel: "low" } }),
      env(TRIVIAL, { confirmSwitch: async () => false, suggestSubagent: (d) => suggested.push(d.model.id) }),
    );
    expect(suggested).toEqual([]);
  });

  it("changes only the thinking level on the same model without asking, and shows it", async () => {
    let asked = 0;
    const result = await resolveRoute(
      input({ previous: { provider: "p", id: "medium", thinkingLevel: "low" } }),
      env(NORMAL, {
        confirmSwitch: async () => {
          asked += 1;
          return false;
        },
      }),
    );
    expect(asked).toBe(0);
    expect(result.route).toMatchObject({ id: "medium", thinkingLevel: "medium" });
    expect(result.decision.notes).toContain("thinking low → medium");
  });

  it("gives a light request a lower thinking level than a normal one", async () => {
    const light = await resolveRoute(input({ previous: { provider: "p", id: "light", thinkingLevel: "high" } }), env(TRIVIAL));
    const normal = await resolveRoute(input({ previous: { provider: "p", id: "medium", thinkingLevel: "low" } }), env(NORMAL));
    expect(light.route).toMatchObject({ id: "light", thinkingLevel: "low" });
    expect(normal.route.thinkingLevel).toBe("medium");
  });

  it("asks before a fallback to another model, and declines when it cannot ask", async () => {
    const failed = { model: { provider: "p", id: "medium" }, message: { stopReason: "error", errorMessage: "503 overloaded" } };
    const base = input({ reason: "retry", failed, previous: { provider: "p", id: "medium" }, state: { lastTier: "standard", lastKind: "implement" } });

    const asked: string[] = [];
    const approved = await resolveRoute(base, env(NORMAL, { confirmSwitch: async (d) => (asked.push(d.model.id), true) }, levelsConfig({ levels: { medium: [{ provider: "p", model: "medium" }, { provider: "p", model: "heavy" }] } })));
    expect(asked).toEqual(["heavy"]);
    expect(approved.decision.action).toBe("fallback");

    const noUi = await resolveRoute(base, env(NORMAL, {}, levelsConfig({ levels: { medium: [{ provider: "p", model: "medium" }, { provider: "p", model: "heavy" }] } })));
    expect(noUi.decision.action).toBe("skipped");
    expect(noUi.route.id).toBe("medium");
  });

  it("shows the level name and thinking level in the chat entry", async () => {
    const result = await resolveRoute(input({ previous: { provider: "p", id: "medium", thinkingLevel: "low" } }), env(NORMAL));
    const entry = entryDataFromDecision(result.decision, 0, true);
    expect(entry.level).toBe("medium");
    expect(entry.thinkingLevel).toBe("medium");
  });
});

describe("other modes are unchanged", () => {
  it("auto mode still pins the thinking level of the route", async () => {
    const config = effectiveConfig({
      useDefaultModels: false,
      routes: { standard: [{ provider: "p", model: "medium", thinkingLevel: "high" }] },
      kindModels: {},
    });
    const result = await resolveRoute(input(), env(NORMAL, {}, config));
    expect(result.route.thinkingLevel).toBe("high");
  });
});
