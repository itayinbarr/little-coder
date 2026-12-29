#!/usr/bin/env node
// Idempotent, dependency-free, best-effort patches to the bundled pi runtime
// for things little-coder can't express through pi's extension API.
//
// little-coder treats pi as a substrate it owns, not a boundary — but pi is a
// normal npm dependency, so we can't ship a modified copy of it. Instead the
// launcher applies small source edits to the installed pi on every launch by
// calling applyPiPatches().
//
// Launch-time is the only hook there is, by design. little-coder ships NO npm
// install scripts: a `postinstall` was the one thing tripping Socket's AI
// malware scan (issue #75), and it was already redundant — the in-app
// `/update` and the launcher's self-update both install with --ignore-scripts
// (issue #50), so a postinstall never ran for anyone upgrading. Patching from
// the launcher also means we patch wherever pi actually lives, including
// bun's flat global layout, and it self-heals if pi is reinstalled under us.
//
// Contract: NEVER throw. A failed patch must not break a launch — the only
// consequence is the un-patched UI.
//
// Where the patches land. Since pi 0.84.3 the `pi` CLI runs from an esbuild
// bundle (dist/bundle/cli.js -> dist/bundle/chunks/chunk-<hash>.js), not from
// the unbundled dist/ tree. Patching only dist/ (what little-coder did up to
// v1.20.0, on pi 0.83) would change nothing the CLI executes. Each patch
// therefore has two targets: the bundle chunk the CLI loads, located by
// content because chunk names are content hashes, and the unbundled dist/ file
// that SDK consumers (and pi-little-coder inside a user's own pi) import.
//
// Bundle code is whitespace-minified, so injected code there must never use a
// `//` comment: the rest of that (very long) line would be commented out.
//
// Current patches:
//   1. Suppress pi's bare "Operation aborted" assistant-message marker. Harness
//      interventions surface their own single "harness intervention: …" line,
//      and a user ESC is self-evident; the stacked red marker was noise. A
//      genuine custom errorMessage (not the default abort string) is preserved.
//   2. Repair raw control characters inside a JSON-string `edits` argument to
//      the edit tool, so a multi-line replacement from a small local model is
//      recoverable instead of deadlocking the run (issue #127).
//   3. Let the thinking budget interrupt a stream without cancelling the
//      session's queued continuation (issue #155).
//
// Retired with the pi 1.11 bump: the spinner-freeze patch from PR #147. pi now
// draws the working spinner inside the editor border, and the prompt-history
// editor opts into that (`embedWorkingStatus`), so the spinner leaves the
// screen with the editor while a dialog is open and there is nothing to freeze.

import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const PI_PKG = "@earendil-works/pi-coding-agent";

const ABORT_APPLIED = 'little-coder patch: suppress the bare "Operation aborted" marker';

const ABORT_MARKER_PATCHES = [
  {
    // The bundle the CLI runs.
    chunk: true,
    applied: ABORT_APPLIED,
    find:
      'let abortMessage=message.errorMessage&&message.errorMessage!=="Request was aborted"?message.errorMessage:"Operation aborted";' +
      "this.contentContainer.addChild(new Spacer(1)),this.contentContainer.addChild(new Text(theme.fg(\"error\",abortMessage),this.outputPad,0))}",
    replace:
      `/* ${ABORT_APPLIED} */` +
      'let abortMessage=message.errorMessage&&message.errorMessage!=="Request was aborted"?message.errorMessage:null;' +
      "abortMessage&&(this.contentContainer.addChild(new Spacer(1)),this.contentContainer.addChild(new Text(theme.fg(\"error\",abortMessage),this.outputPad,0)))}",
  },
  {
    rel: "dist/modes/interactive/components/assistant-message.js",
    applied: ABORT_APPLIED,
    find:
      '                const abortMessage = message.errorMessage && message.errorMessage !== "Request was aborted"\n' +
      "                    ? message.errorMessage\n" +
      '                    : "Operation aborted";\n' +
      "                this.contentContainer.addChild(new Spacer(1));\n" +
      "                this.contentContainer.addChild(new Text(theme.fg(\"error\", abortMessage), this.outputPad, 0));",
    replace:
      `                // ${ABORT_APPLIED}.\n` +
      "                // Harness interventions surface their own single\n" +
      '                // "harness intervention: …" line, and a user ESC is self-evident.\n' +
      "                // A genuine custom errorMessage is still shown.\n" +
      '                const abortMessage = message.errorMessage && message.errorMessage !== "Request was aborted"\n' +
      "                    ? message.errorMessage\n" +
      "                    : null;\n" +
      "                if (abortMessage) {\n" +
      "                    this.contentContainer.addChild(new Spacer(1));\n" +
      "                    this.contentContainer.addChild(new Text(theme.fg(\"error\", abortMessage), this.outputPad, 0));\n" +
      "                }",
  },
];

// ── patch 2: edit-tool `edits` JSON repair (issue #127) ─────────────────────
//
// pi already handles a model that sends `edits` as a JSON *string* instead of
// an array. That recovery is a bare `JSON.parse` in a `try`, and it fails on
// the single most common way a small local model writes one: raw, unescaped
// newlines inside the `oldText` / `newText` values, which is what multi-line
// code IS. `JSON.parse` throws "Bad control character in string literal", the
// empty `catch` swallows it, `edits` stays a string, and schema validation
// then refuses the call with `edits.0: must be object`.
//
// The consequence is worse than one failed call. `write` is refused for a file
// that already exists (write-guard, by design), and `edit` cannot be produced,
// so a model that has correctly diagnosed a bug has no way left to deliver the
// patch. brlucasdx measured six of these in a single session.
//
// This cannot be fixed from an extension: pi's agent loop runs
// prepareArguments -> validateToolArguments -> beforeToolCall, so validation
// has already rejected the call before any `tool_call` hook sees it. Patching
// pi's own recovery is the only place the repair can live.

/**
 * Escape raw CR / LF / TAB that appear INSIDE JSON string literals, leaving
 * structural whitespace between tokens untouched.
 *
 * Quote/escape state is tracked so a `"` that is itself escaped (`\"`) does not
 * flip the parser out of the string, which is exactly the case in code being
 * edited. Total and allocation-cheap; a string that needs no repair comes back
 * unchanged and re-parses identically.
 *
 * NOTE: this function is injected into pi's source verbatim via
 * `String(repairJsonControlChars)`, so it must not reference anything outside
 * its own body. The export exists so the unit tests exercise the SAME code that
 * ships, rather than a copy that can drift from it.
 */
export function repairJsonControlChars(text) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (const ch of text) {
    if (esc) {
      out += ch;
      esc = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      out += ch;
      continue;
    }
    if (inStr) {
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
    }
    out += ch;
  }
  return out;
}

const EDIT_REPAIR_APPLIED = "little-coder patch: repair raw control chars in a JSON-string `edits`";

/** The repair, as one expression that leaves `args.edits` an array (or alone). */
function editRepairBody() {
  return (
    `try{let repair=${String(repairJsonControlChars)};` +
    "let repaired=JSON.parse(repair(args.edits));" +
    "Array.isArray(repaired)?args.edits=repaired:isSingleEditInput(repaired)&&(args.edits=[repaired])}catch{}"
  );
}

const EDIT_REPAIR_PATCHES = [
  {
    // The bundle the CLI runs: pi's own try/catch around JSON.parse, minified.
    chunk: true,
    applied: EDIT_REPAIR_APPLIED,
    find:
      "try{let parsed=JSON.parse(args.edits);Array.isArray(parsed)?args.edits=parsed:" +
      "isSingleEditInput(parsed)&&(args.edits=[parsed])}catch{}",
    replace:
      "try{let parsed=JSON.parse(args.edits);Array.isArray(parsed)?args.edits=parsed:" +
      `isSingleEditInput(parsed)&&(args.edits=[parsed])}catch{/* ${EDIT_REPAIR_APPLIED} (issue #127) */` +
      editRepairBody() +
      "}",
  },
  {
    rel: "dist/core/tools/edit.js",
    applied: EDIT_REPAIR_APPLIED,
    find:
      "            else if (isSingleEditInput(parsed)) {\n" +
      "                args.edits = [parsed];\n" +
      "            }\n" +
      "        }\n" +
      "        catch { }\n",
    replace:
      "            else if (isSingleEditInput(parsed)) {\n" +
      "                args.edits = [parsed];\n" +
      "            }\n" +
      "        }\n" +
      `        catch {\n` +
      `            // ${EDIT_REPAIR_APPLIED} (issue #127).\n` +
      "            // Small local models emit literal newlines inside oldText/newText;\n" +
      '            // JSON.parse rejects those as "Bad control character in string\n' +
      "            // literal\", and the original empty catch left `edits` a string for\n" +
      "            // schema validation to refuse.\n" +
      `            ${editRepairBody()}\n` +
      "        }\n",
  },
];

// Session.abort() stops queue draining too. The budget needs the lower-level
// Agent.abort(), with the follow-up already in the queue. Use pi's synchronous
// enqueue path so an async input hook cannot start a new run after settlement.
// Keep both edits opt-in: either half on its own still performs a normal abort.
const interrupt = `if (budgetNudge) {
                    if (this._agentRunAbortRequested || this.agent.signal?.aborted) return;
                    if (!this.agent.hasQueuedMessages()) void this._queueFollowUp(budgetNudge);
                    this.agent.abort();
                    return;
                }`;
const TURN_ABORT_PATCHES = [
  {
    chunk: true,
    applied: "interruptForBudget:nudge=>",
    find: "runner.abortFn()},hasPendingMessages:",
    replace: "runner.abortFn()},interruptForBudget:nudge=>{runner.assertActive(),runner.abortFn(nudge)},hasPendingMessages:",
  },
  {
    chunk: true,
    applied: "abort:budgetNudge=>",
    find: "abort:()=>{if(this._extensionAbortHandler)",
    replace: `abort:budgetNudge=>{${interrupt}if(this._extensionAbortHandler)`,
  },
  {
    rel: "dist/core/extensions/runner.js",
    applied: "interruptForBudget: (nudge) =>",
    find: "runner.abortFn();\n            },\n            hasPendingMessages:",
    replace: `runner.abortFn();
            },
            interruptForBudget: (nudge) => {
                runner.assertActive();
                runner.abortFn(nudge);
            },
            hasPendingMessages:`,
  },
  {
    rel: "dist/core/agent-session.js",
    applied: "abort: (budgetNudge) =>",
    find: "abort: () => {\n                if (this._extensionAbortHandler)",
    replace: `abort: (budgetNudge) => {
                ${interrupt}
                if (this._extensionAbortHandler)`,
  },
];

export const PATCHES = [...ABORT_MARKER_PATCHES, ...EDIT_REPAIR_PATCHES, ...TURN_ABORT_PATCHES];

const CHUNK_DIR = join("dist", "bundle", "chunks");

/**
 * The file a patch applies to, or null. A `rel` patch names its file; a
 * `chunk` patch lives in whichever bundle chunk contains its find (or its
 * marker, once applied). Chunk names are content hashes, so they cannot be
 * pinned, and they change when the patch itself is written.
 */
export function patchTarget(piRoot, p) {
  if (p.rel) {
    const file = join(piRoot, p.rel);
    return existsSync(file) ? file : null;
  }
  const dir = join(piRoot, CHUNK_DIR);
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".js")) continue;
    const file = join(dir, name);
    const src = readFileSync(file, "utf8");
    if (src.includes(p.applied) || src.includes(p.find)) return file;
  }
  return null;
}

export function resolvePiRoot(piRootOverride) {
  if (piRootOverride && existsSync(join(piRootOverride, "package.json"))) {
    return piRootOverride;
  }
  // 1) Module resolution (respects npm hoisting).
  try {
    const require = createRequire(import.meta.url);
    return dirname(require.resolve(`${PI_PKG}/package.json`));
  } catch {
    // pi may not export package.json — fall through.
  }
  // 2) Nested node_modules next to this package root (scripts/ -> ..).
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const nested = join(here, "..", "node_modules", ...PI_PKG.split("/"));
    if (existsSync(join(nested, "package.json"))) return nested;
  } catch {
    // ignore
  }
  return null;
}

/**
 * Apply all pi patches in place. Best-effort and idempotent.
 * @param {string} [piRootOverride] Known pi package root. The launcher passes
 *   its already-resolved path (the layout it actually spawns); when omitted we
 *   fall back to resolving pi ourselves.
 */
export function applyPiPatches(piRootOverride) {
  const piRoot = resolvePiRoot(piRootOverride);
  if (!piRoot) return;
  for (const p of PATCHES) {
    try {
      const file = patchTarget(piRoot, p);
      if (!file) continue;
      const src = readFileSync(file, "utf8");
      if (src.includes(p.applied)) continue; // already patched
      if (!src.includes(p.find)) continue; // pi changed — skip silently
      writeFileSync(file, src.replace(p.find, p.replace));
    } catch {
      // best-effort: never break install or launch
    }
  }
}
