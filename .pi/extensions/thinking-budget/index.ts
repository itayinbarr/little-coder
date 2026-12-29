import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessIntervention } from "../_shared/intervention.ts";

// pi's thinking-level union (not re-exported from the package root). Mirrors
// settings-manager's ThinkingLevel; structurally assignable to pi's own type.
type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

// Port of the thinking-budget cap + partial-trace reuse logic from
// providers.py. little-coder's Python implementation aborts the stream
// mid-flight when thinking tokens cross the budget, re-injects the partial
// trace as assistant context, and retries with thinking disabled. Pi's
// AgentSession doesn't expose mid-stream abort-and-replace, so we approximate
// it: count thinking tokens, and on breach disable thinking + queue a
// commit-to-an-implementation nudge, then abort the over-long turn.
//
// Recover in message_update while the extension is live (#8). In pi 1.x a
// session abort also stops queue draining, leaving the follow-up undelivered.
// The launcher adds interruptForBudget to stop just the current stream (#155).
// Keep thinking off across the continuation until the next fresh prompt.

const DEFAULT_BUDGET = 4096;

// Per-run rolling state.
let thinkingChars = 0;
let budgetForTurn = DEFAULT_BUDGET;
let aborted = false;
// True from a budget breach until the next genuine user input. While set, we
// re-assert thinking "off" at the start of every turn so the restart turn (and
// any follow-on turns of the same task) can't silently come back with thinking
// re-enabled by the post-replacement profile resolution.
let forcedOff = false;
// The thinking level in effect when we first forced it off, restored on the
// next user input so a new task is unaffected.
let priorLevel: ThinkingLevel | undefined;
let overrideNoticed = false;

function positive(n: number): number | undefined {
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function charsToTokens(chars: number): number {
  // Matches local/context_manager.estimate_tokens (len/3.5)
  return Math.ceil(chars / 3.5);
}

// setThinkingLevel / getThinkingLevel are guarded: a stale-ctx throw must never
// escape (pi reports an uncaught extension throw as a hard "Extension error"),
// and older SDK builds may lack the getter.
function safeGetThinkingLevel(pi: ExtensionAPI): ThinkingLevel | undefined {
  try {
    return typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined;
  } catch {
    return undefined;
  }
}

function safeSetThinkingLevel(pi: ExtensionAPI, level: ThinkingLevel): void {
  try {
    pi.setThinkingLevel(level);
  } catch {
    // Stale ctx / unsupported — leave the level alone rather than crash the run.
  }
}

export default function (pi: ExtensionAPI) {
  let textOnly = false;

  // A new session (startup, /clear, resume, reload) is a clean slate — clear
  // everything, including the forced-off window. The recovery restart does NOT
  // fire session_start (it's a follow-up within the same session), so this
  // never clobbers the re-assertion. Also stops module-scoped state leaking
  // across sessions in-process.
  pi.on("session_start", async () => {
    thinkingChars = 0;
    aborted = false;
    forcedOff = false;
    priorLevel = undefined;
    overrideNoticed = false;
  });

  // Hard reset of per-turn counters between agent runs. `forcedOff` /
  // `priorLevel` are deliberately NOT reset here: agent_start ALSO fires for
  // the recovery restart turn, and clearing the force there would let thinking
  // come straight back on — exactly the bug. They are cleared on `input`
  // (a genuinely new user task) or `session_start`.
  pi.on("agent_start", async () => {
    thinkingChars = 0;
    aborted = false;
  });

  // A prompt queued during this run must not reset its budget or re-enable
  // thinking mid-recovery (#131).
  pi.on("input", async (event) => {
    if (event.source === "extension" || event.streamingBehavior) return;
    if (forcedOff) {
      if (priorLevel !== undefined) safeSetThinkingLevel(pi, priorLevel);
      forcedOff = false;
      priorLevel = undefined;
    }
    thinkingChars = 0;
    aborted = false;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const opts: any = (event as any).systemPromptOptions ?? {};
    const lc = opts.littleCoder ?? {};
    textOnly = lc.textOnly === true;
    const profileBudget = positive(Number(lc.thinkingBudget));
    const envBudget = positive(Number(process.env.LITTLE_CODER_THINKING_BUDGET));
    // The shipped settings give every profile a budget, so the env var has to
    // win to be of any use. Benchmark runs keep the profile's budget so
    // benchmark_overrides stay reproducible.
    if (process.env.LITTLE_CODER_BENCHMARK) {
      budgetForTurn = profileBudget ?? envBudget ?? DEFAULT_BUDGET;
      return;
    }
    budgetForTurn = envBudget ?? profileBudget ?? DEFAULT_BUDGET;
    if (
      envBudget !== undefined &&
      profileBudget !== undefined &&
      envBudget !== profileBudget &&
      !overrideNoticed
    ) {
      overrideNoticed = true;
      try {
        ctx.ui.notify(
          `thinking-budget: LITTLE_CODER_THINKING_BUDGET=${envBudget} overrides the profile's ${profileBudget}`,
          "info",
        );
      } catch {
        // best-effort
      }
    }
  });

  pi.on("turn_start", async () => {
    thinkingChars = 0;
    aborted = false;
    // Re-assert "off" for the restart turn (and any follow-on turns of the same
    // task). After the session replacement triggered by the abort, the new
    // run can otherwise resolve thinking back to the profile default.
    if (forcedOff) safeSetThinkingLevel(pi, "off");
  });

  // A fast provider may have buffered a successful finish before the budget
  // interrupt reached it. Without this, pi drains the nudge on the already
  // aborted signal (or attempts tool calls) instead of ending this turn.
  pi.on("message_end", ({ message }) => {
    if (!aborted || message.role !== "assistant") return;
    if (message.stopReason === "aborted" || message.stopReason === "error") return;
    return { message: { ...message, stopReason: "aborted" } };
  });

  pi.on("message_update", async (event, ctx) => {
    const ev: any = (event as any).assistantMessageEvent;
    if (!ev) return;
    if (ev.type !== "thinking_delta") return;
    const delta = typeof ev.delta === "string" ? ev.delta : "";
    thinkingChars += delta.length;
    if (aborted || ctx.signal?.aborted) return;
    const tokens = charsToTokens(thinkingChars);
    if (tokens <= budgetForTurn) return;

    aborted = true;
    const { interruptForBudget } = ctx as typeof ctx & {
      interruptForBudget?: (nudge: string) => void;
    };
    // Never repeat the nudge if the provider ignored "off". A text-only
    // turn also cannot safely resume after its tool guard has ended.
    if (forcedOff || textOnly || !interruptForBudget) {
      ctx.abort();
      harnessIntervention(ctx, "thinking budget exceeded. Stopping without another retry.");
      return;
    }
    priorLevel = safeGetThinkingLevel(pi);
    forcedOff = true;
    safeSetThinkingLevel(pi, "off");
    interruptForBudget(
      "[thinking budget exceeded] Please commit to an implementation now. " +
        "Stop deliberating and use your tools to make progress.",
    );
    harnessIntervention(
      ctx,
      "the model has thought long enough — forcing it to start implementing.",
    );
  });
}
