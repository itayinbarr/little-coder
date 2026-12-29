import { describe, it, expect, beforeEach, afterEach } from "vitest";
import setupExtension from "./index.ts";

// Exercise the char→token conversion (matches local/context_manager.py)
function charsToTokens(chars: number): number {
  return Math.ceil(chars / 3.5);
}

describe("thinking budget token estimation", () => {
  it("converts chars to tokens via /3.5", () => {
    expect(charsToTokens(0)).toBe(0);
    expect(charsToTokens(3)).toBe(1);
    expect(charsToTokens(7)).toBe(2);
    expect(charsToTokens(3500)).toBe(1000);
  });
  it("4096 tokens ~ 14336 chars (the v1.5.0 default budget)", () => {
    expect(charsToTokens(14336)).toBe(4096);
    expect(charsToTokens(14337)).toBeGreaterThan(4096);
  });
});

// ── Issue #8 regression coverage (second reproduction, 1.4.3) ───────────────
// Recovery must run against a live pi (#8). Stop just the current stream,
// leaving the session free to drain its continuation (#155). The launcher
// test exercises the real queue and print-mode settlement.

interface Handler {
  (event: any, ctx: any): Promise<unknown> | unknown;
}

function makeHarness(initialLevel = "high") {
  const calls: string[] = []; // ordered log across pi + ctx
  const followUps: string[] = [];
  const notifies: string[] = [];
  let level = initialLevel;
  const handlers: Record<string, Handler[]> = {};
  const pi = {
    handlers,
    on(name: string, h: Handler) {
      (handlers[name] ??= []).push(h);
    },
    getThinkingLevel() {
      return level;
    },
    setThinkingLevel(l: string) {
      level = l;
      calls.push(`set:${l}`);
    },
  };
  const ctx = {
    interruptForBudget(m: string) {
      followUps.push(m);
      calls.push("interrupt");
    },
    abort() {
      calls.push("abort");
    },
    ui: {
      notify(m: string) {
        notifies.push(m);
        calls.push("notify");
      },
    },
  };
  return {
    pi,
    ctx,
    calls,
    followUps,
    notifies,
    level: () => level,
    setLevelExternally: (l: string) => {
      level = l;
    },
  };
}

async function fire(pi: any, name: string, event: any, ctx: any) {
  for (const h of pi.handlers[name] ?? []) await h(event, ctx);
}

function thinkingDelta(s: string) {
  return { assistantMessageEvent: { type: "thinking_delta", delta: s } };
}

// Always begin from a clean session — resets the extension's module-scoped
// state so cases don't leak `forcedOff` / `priorLevel` into one another (and
// mirrors real startup: session_start always precedes the first agent run).
async function startRun(h: ReturnType<typeof makeHarness>) {
  await fire(h.pi, "session_start", {}, h.ctx);
  await fire(h.pi, "agent_start", {}, h.ctx);
  await fire(h.pi, "before_agent_start", { systemPromptOptions: {} }, h.ctx);
  await fire(h.pi, "turn_start", {}, h.ctx);
}

describe("thinking-budget recovery (issue #8)", () => {
  beforeEach(() => {
    process.env.LITTLE_CODER_THINKING_BUDGET = "10"; // tiny budget for short strings
  });
  afterEach(() => {
    delete process.env.LITTLE_CODER_THINKING_BUDGET;
  });

  it("registers NO turn_end handler (recovery must not run against a stale pi)", () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    expect(h.pi.handlers["turn_end"]).toBeUndefined();
  });

  it("on breach, turns thinking off before interrupting the stream", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);

    await fire(h.pi, "message_update", thinkingDelta("x".repeat(1000)), h.ctx);

    expect(h.calls).toEqual(["set:off", "interrupt", "notify"]);
    expect(h.level()).toBe("off");
    expect(h.followUps).toHaveLength(1);
    expect(h.followUps[0]).toMatch(/thinking budget exceeded/i);
    expect(h.notifies[0]).toMatch(/harness intervention:.*thought long enough/i);
  });

  it("does not double-abort across multiple bursts in the same turn", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(1000)), h.ctx);
    await fire(h.pi, "message_update", thinkingDelta("y".repeat(1000)), h.ctx);
    await fire(h.pi, "message_update", thinkingDelta("z".repeat(1000)), h.ctx);

    expect(h.calls.filter((c) => c === "interrupt")).toHaveLength(1);
    expect(h.followUps).toHaveLength(1);
  });

  it("stops if the provider ignores off instead of nudging forever", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(40)), h.ctx);
    await fire(h.pi, "turn_start", {}, h.ctx);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(40)), h.ctx);
    expect(h.followUps).toHaveLength(1);
    expect(h.calls.filter(c => c === "abort")).toHaveLength(1);
  });

  it("does not reset the budget for a prompt queued during streaming", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(30)), h.ctx);
    await fire(h.pi, "input", { source: "interactive", streamingBehavior: "steer" }, h.ctx);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(10)), h.ctx);
    expect(h.followUps).toHaveLength(1);
  });

  it("does not restart an already cancelled stream", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(40)), {
      ...h.ctx, signal: AbortSignal.abort(),
    });
    expect(h.calls).toEqual([]);
  });

  it("falls back to an ordinary abort without launcher support", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(40)), {
      ...h.ctx, interruptForBudget: undefined,
    });
    expect(h.calls).toEqual(["abort", "notify"]);
  });

  it("does not turn a guarded plan or report into an implementation run", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "before_agent_start", {
      systemPromptOptions: { littleCoder: { textOnly: true } },
    }, h.ctx);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(40)), h.ctx);
    expect(h.calls).toEqual(["abort", "notify"]);
    expect(h.followUps).toEqual([]);
  });

  it("does not fire under budget", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("ok"), h.ctx); // 2 chars < 10 tokens
    expect(h.calls).toEqual([]);
    expect(h.level()).toBe("high");
  });

  it("re-asserts thinking off on the restart turn even if pi re-enables it", async () => {
    const h = makeHarness();
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(1000)), h.ctx); // breach → off

    // Simulate the post-abort session replacement re-resolving thinking to the
    // profile default. The bug was that this stuck; the fix re-asserts off.
    h.setLevelExternally("high");
    await fire(h.pi, "agent_start", {}, h.ctx); // restart run after the followUp
    await fire(h.pi, "before_agent_start", { systemPromptOptions: {} }, h.ctx);
    await fire(h.pi, "turn_start", {}, h.ctx);

    expect(h.level()).toBe("off");
  });

  it("restores the prior thinking level on the next genuine user input", async () => {
    const h = makeHarness("medium");
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(1000)), h.ctx); // breach
    expect(h.level()).toBe("off");

    // A new user prompt ends the forced-off window and restores the level.
    await fire(h.pi, "input", { text: "next task" }, h.ctx);
    expect(h.level()).toBe("medium");

    // And the force is cleared: a subsequent turn does NOT re-disable thinking.
    await fire(h.pi, "turn_start", {}, h.ctx);
    expect(h.level()).toBe("medium");
  });

  it("extension input does not re-enable thinking (#131)", async () => {
    const h = makeHarness("high");
    setupExtension(h.pi as any);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(1000)), h.ctx); // breach
    expect(h.level()).toBe("off");

    // Other extensions may also queue input during recovery.
    await fire(h.pi, "input", { text: h.followUps[0], source: "extension" }, h.ctx);
    expect(h.level()).toBe("off");
    await fire(h.pi, "agent_start", {}, h.ctx);
    await fire(h.pi, "turn_start", {}, h.ctx);
    expect(h.level()).toBe("off");

    // A real prompt afterwards still restores the user's level.
    await fire(h.pi, "input", { text: "next task", source: "interactive" }, h.ctx);
    expect(h.level()).toBe("high");
  });

  it("a fresh task (no prior breach) is never forced off", async () => {
    const h = makeHarness("low");
    setupExtension(h.pi as any);
    await fire(h.pi, "input", { text: "task" }, h.ctx);
    await startRun(h);
    await fire(h.pi, "message_update", thinkingDelta("ok"), h.ctx);
    expect(h.level()).toBe("low");
    expect(h.calls).toEqual([]);
  });
});

describe("thinking-budget resolution", () => {
  afterEach(() => {
    delete process.env.LITTLE_CODER_THINKING_BUDGET;
    delete process.env.LITTLE_CODER_BENCHMARK;
  });

  // Profile budget 100 tokens (~350 chars). 200 chars ≈ 58 tokens: under the
  // profile budget, over an env budget of 10.
  async function runWithProfileBudget(h: ReturnType<typeof makeHarness>) {
    await fire(h.pi, "session_start", {}, h.ctx);
    await fire(h.pi, "agent_start", {}, h.ctx);
    await fire(
      h.pi,
      "before_agent_start",
      { systemPromptOptions: { littleCoder: { thinkingBudget: 100 } } },
      h.ctx,
    );
    await fire(h.pi, "turn_start", {}, h.ctx);
    await fire(h.pi, "message_update", thinkingDelta("x".repeat(200)), h.ctx);
  }

  it("the env budget wins over a profile budget", async () => {
    process.env.LITTLE_CODER_THINKING_BUDGET = "10";
    const h = makeHarness();
    setupExtension(h.pi as any);
    await runWithProfileBudget(h);
    expect(h.calls).toContain("interrupt");
    expect(h.notifies[0]).toMatch(/LITTLE_CODER_THINKING_BUDGET=10 overrides the profile's 100/);
  });

  it("a profile budget wins over the env budget in benchmark mode", async () => {
    process.env.LITTLE_CODER_THINKING_BUDGET = "10";
    process.env.LITTLE_CODER_BENCHMARK = "terminal_bench";
    const h = makeHarness();
    setupExtension(h.pi as any);
    await runWithProfileBudget(h);
    expect(h.calls).toEqual([]);
  });

  it("an invalid env budget falls back to the profile budget", async () => {
    process.env.LITTLE_CODER_THINKING_BUDGET = "lots";
    const h = makeHarness();
    setupExtension(h.pi as any);
    await runWithProfileBudget(h);
    expect(h.calls).toEqual([]);
  });
});
