import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { applyPiPatches, resolvePiRoot, PATCHES, patchTarget, repairJsonControlChars } from "./patch-pi.mjs";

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

  it("finds a target for every patch, including the bundle chunk the CLI runs", () => {
    const piRoot = resolvePiRoot();
    for (const p of PATCHES) {
      expect(
        patchTarget(piRoot, p),
        `no file for patch "${p.applied}" (${p.rel ?? "bundle chunk"}): pi likely changed. ` +
          `Refresh the find/replace in scripts/patch-pi.mjs for the new pi version.`,
      ).toBeTruthy();
    }
    // The CLI entry really is the bundle; if pi ever goes back to running
    // dist/ directly, the chunk patches are pointless and this should say so.
    const pkg = JSON.parse(readFileSync(join(piRoot, "package.json"), "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
    expect(bin).toMatch(/dist\/bundle\//);
  });

  it("applies cleanly and is idempotent", () => {
    // Idempotent: safe to run repeatedly (every launch + tests). There is no
    // postinstall any more — little-coder ships no npm install scripts (#75).
    applyPiPatches();
    applyPiPatches();
    const piRoot = resolvePiRoot();
    for (const p of PATCHES) {
      const file = patchTarget(piRoot, p);
      const src = readFileSync(file, "utf8");
      expect(src.includes(p.applied), `expected patch marker in ${file} after applying`).toBe(true);
      // Applied exactly once.
      expect(src.split(p.applied).length - 1, `patch applied more than once in ${file}`).toBe(1);
    }
  });

  it("leaves no un-suppressed original block (loud signal to refresh on pi upgrade)", () => {
    applyPiPatches();
    const piRoot = resolvePiRoot();
    for (const p of PATCHES) {
      const src = readFileSync(patchTarget(piRoot, p), "utf8");
      expect(
        src.includes(p.find),
        `pi patch "${p.applied}" no longer applies to ${p.rel ?? "the bundle"}: pi likely changed. ` +
          `Refresh the find/replace in scripts/patch-pi.mjs for the new pi version.`,
      ).toBe(false);
    }
  });

  it("the bundle the CLI runs no longer renders the bare \"Operation aborted\" fallback", () => {
    applyPiPatches();
    const piRoot = resolvePiRoot();
    const chunkPatch = PATCHES.find((p) => p.chunk && p.applied.includes("Operation aborted"));
    const src = readFileSync(patchTarget(piRoot, chunkPatch), "utf8");
    expect(src.includes(':"Operation aborted";this.contentContainer')).toBe(false);
  });

  it("the patched bundle still parses as JavaScript", async () => {
    applyPiPatches();
    const piRoot = resolvePiRoot();
    // Importing the SDK bundle evaluates the patched chunk; a broken injection
    // (say, a `//` comment swallowing the rest of a minified line) throws here.
    const mod = await import(pathToFileURL(join(piRoot, "dist/bundle/index.js")).href);
    expect(typeof mod.createEditTool).toBe("function");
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

  // Both copies: the bundle is what `little-coder` (and `pi`) run, dist/ is
  // what SDK consumers import.
  for (const entry of ["dist/bundle/index.js", "dist/core/tools/index.js"]) {
    it(`pi's own edit tool recovers the array after patching (${entry})`, async () => {
      applyPiPatches();
      const piRoot = resolvePiRoot();
      const tools = await import(pathToFileURL(join(piRoot, entry)).href);
      const prepared = tools.createEditTool(process.cwd()).prepareArguments({
        path: "x.py",
        edits: RAW,
      });
      expect(Array.isArray(prepared.edits), "edits should have been repaired into an array").toBe(true);
      expect(prepared.edits[0].newText).toBe("def parse(text):\n    return 1");
    });

    it(`a single raw-newline edit object is repaired too (${entry})`, async () => {
      applyPiPatches();
      const piRoot = resolvePiRoot();
      const tools = await import(pathToFileURL(join(piRoot, entry)).href);
      const prepared = tools.createEditTool(process.cwd()).prepareArguments({
        path: "x.py",
        edits: '{"oldText": "a\n b", "newText": "c\n d"}',
      });
      expect(prepared.edits).toEqual([{ oldText: "a\n b", newText: "c\n d" }]);
    });
  }
});
