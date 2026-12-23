import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { applyPiPatches, resolvePiRoot, PATCHES, repairJsonControlChars } from "./patch-pi.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// These tests are the upgrade safety-net for our pi source patches.
//
// A source patch can silently stop suppressing pi's UI marker when pi is
// upgraded (the surrounding code shifts and the patch no-ops). We never want
// that to be a silent production regression — so this test FAILS the moment the
// installed pi no longer matches what a patch expects, telling us to refresh
// exactly one string in patch-pi.mjs. A pi bump becomes a loud CI failure, not
// a quiet cosmetic regression for users.

describe("pi runtime patches", () => {
  it("resolves the installed pi package root", () => {
    expect(resolvePiRoot(), "could not locate @earendil-works/pi-coding-agent").toBeTruthy();
  });

  it("applies cleanly and is idempotent", () => {
    // Idempotent: safe to run repeatedly (every launch + tests). There is no
    // postinstall any more — little-coder ships no npm install scripts (#75).
    applyPiPatches();
    applyPiPatches();
    const piRoot = resolvePiRoot();
    for (const p of PATCHES) {
      const file = join(piRoot, p.rel);
      if (!existsSync(file)) continue;
      const src = readFileSync(file, "utf8");
      expect(
        src.includes(p.applied),
        `expected patch marker in ${p.rel} after applying`,
      ).toBe(true);
    }
  });

  it("leaves no un-suppressed original block (loud signal to refresh on pi upgrade)", () => {
    applyPiPatches();
    const piRoot = resolvePiRoot();
    for (const p of PATCHES) {
      const file = join(piRoot, p.rel);
      if (!existsSync(file)) continue;
      const src = readFileSync(file, "utf8");
      // After applying, the original block must be gone — either we replaced it,
      // or this pi version no longer ships it. If pi changed *around* the block
      // so our patch silently no-op'd, the original is still present → fail.
      expect(
        src.includes(p.find),
        `pi patch for "${p.rel}" no longer applies — pi likely changed. ` +
          `Refresh the find/replace in scripts/patch-pi.mjs for the new pi version.`,
      ).toBe(false);
    }
  });

  it("the patched file no longer renders the bare \"Operation aborted\" string", () => {
    applyPiPatches();
    const piRoot = resolvePiRoot();
    const file = join(piRoot, PATCHES[0].rel);
    const src = readFileSync(file, "utf8");
    // The literal only survives inside our explanatory comment, never as the
    // rendered fallback (`: "Operation aborted";`).
    expect(src.includes(': "Operation aborted";')).toBe(false);
  });
});

// ── confirm-dialog flash: freeze the working spinner while a dialog is open ─
//
// Repro (man-in-the-loop, scripts/repro-confirm-flash.mjs, since removed):
// with a tall confirm dialog the working spinner sits above the terminal
// viewport; its 80ms Loader tick is a change pi-tui cannot diff in place, so
// every tick triggered a full-screen clear+redraw — 104 clears at ~82ms
// intervals, i.e. the dialog flashing ~12x/second. The patch stops the Loader
// while the dialog is open and resumes it after.
describe("spinner freeze during extension dialogs", () => {
  /** A fake InteractiveMode `this` plus a real pi-tui Loader as the spinner. */
  async function makeHarness() {
    const piRoot = resolvePiRoot();
    const { Loader } = await import(
      // pi-tui is nested under the pi package; resolve it the same way the
      // patch target module does.
      `file://${join(piRoot, "node_modules/@earendil-works/pi-tui/dist/index.js")}`
    );
    const { initTheme } = await import(
      pathToFileURL(join(piRoot, "dist/modes/interactive/theme/theme.js")).href
    );
    initTheme("dark");
    const { InteractiveMode } = await import(
      pathToFileURL(join(piRoot, "dist/modes/interactive/interactive-mode.js")).href
    );
    const renders = [];
    const ui = { setFocus() {}, requestRender() { renders.push(Date.now()); } };
    const spinner = new Loader(ui, (s) => s, (s) => s, "Working…");
    const self = {
      extensionSelector: undefined,
      _selectorPausedIndicator: undefined,
      activeStatusIndicator: spinner,
      editorContainer: { clear() {}, addChild() {} },
      editor: { dispose() {} },
      ui,
    };
    return { InteractiveMode, spinner, self, renders };
  }

  it("freezes the spinner while the dialog is open, resumes after", async () => {
    const { InteractiveMode, spinner, self, renders } = await makeHarness();
    // The dialog is open and stays open (promise intentionally not awaited).
    InteractiveMode.prototype.showExtensionSelector.call(self, "About to execute:\n\npython3 x.py", ["Yes", "No"], {});
    expect(spinner.intervalId, "spinner animation must be stopped while the dialog is open").toBe(null);
    const rendersWhileOpen = renders.length;
    await sleep(300); // ~3 spinner ticks worth of time
    expect(renders.length, "no animation-driven renders while the dialog is open").toBe(rendersWhileOpen);

    InteractiveMode.prototype.hideExtensionSelector.call(self);
    expect(spinner.intervalId, "spinner animation must resume after the dialog closes").not.toBe(null);
    await sleep(300);
    expect(renders.length, "spinner must be animating again after the dialog closes").toBeGreaterThan(rendersWhileOpen);
    spinner.stop();
  });

  it("does not resume a spinner that was replaced while the dialog was open", async () => {
    const { InteractiveMode, spinner, self } = await makeHarness();
    InteractiveMode.prototype.showExtensionSelector.call(self, "t", ["Yes", "No"], {});
    expect(spinner.intervalId).toBe(null);
    // The agent finished / state changed while the dialog was open: pi
    // replaces (and disposes) the status indicator. The frozen old spinner
    // must NOT be restarted by hideExtensionSelector.
    self.activeStatusIndicator = undefined;
    InteractiveMode.prototype.hideExtensionSelector.call(self);
    expect(spinner.intervalId, "a disposed/replaced indicator must stay stopped").toBe(null);
    spinner.stop();
  });

  it("hide without a shown dialog is a no-op", async () => {
    const { InteractiveMode, spinner, self } = await makeHarness();
    spinner.stop();
    InteractiveMode.prototype.hideExtensionSelector.call(self);
    expect(spinner.intervalId, "nothing to resume when no dialog was shown").toBe(null);
  });
});

// ── issue #127: raw control characters in a JSON-string `edits` ─────────────
describe("edit-tool JSON repair (issue #127)", () => {
  // The exact payload shape brlucasdx reported: a model writes the replacement
  // as multi-line code, so the JSON string carries literal newlines.
  const RAW = '[{"oldText": "def parse(text):\n    pass", "newText": "def parse(text):\n    return 1"}]';

  it("the unrepaired payload is what JSON.parse actually rejects", () => {
    expect(() => JSON.parse(RAW)).toThrow(/control character/i);
  });

  it("escapes control chars inside strings and preserves the newlines", () => {
    const parsed = JSON.parse(repairJsonControlChars(RAW));
    expect(parsed).toEqual([
      { oldText: "def parse(text):\n    pass", newText: "def parse(text):\n    return 1" },
    ]);
  });

  it("leaves structural whitespace between tokens alone", () => {
    // The newline here is NOT inside a string literal, so it must survive as
    // structural whitespace rather than become a literal \n in a value.
    const out = repairJsonControlChars('{\n  "a": "b"\n}');
    expect(out).toBe('{\n  "a": "b"\n}');
    expect(JSON.parse(out)).toEqual({ a: "b" });
  });

  it("does not let an escaped quote flip it out of the string", () => {
    // `\"` inside a value is ordinary in code being edited; treating it as a
    // string terminator would leave the following newline unescaped.
    const out = repairJsonControlChars('{"a": "say \\"hi\\"\nthen stop"}');
    expect(JSON.parse(out)).toEqual({ a: 'say "hi"\nthen stop' });
  });

  it("is a no-op on already-valid JSON", () => {
    const valid = '[{"oldText":"a\\nb","newText":"c"}]';
    expect(repairJsonControlChars(valid)).toBe(valid);
  });

  it("pi's own edit tool recovers the array after patching", async () => {
    applyPiPatches();
    const piRoot = resolvePiRoot();
    const tools = await import(
      pathToFileURL(join(piRoot, "dist/core/tools/index.js")).href
    );
    const prepared = tools.createEditTool(process.cwd()).prepareArguments({
      path: "x.py",
      edits: RAW,
    });
    expect(Array.isArray(prepared.edits), "edits should have been repaired into an array").toBe(true);
    expect(prepared.edits[0].newText).toBe("def parse(text):\n    return 1");
  });
});
