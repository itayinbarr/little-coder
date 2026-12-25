import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SMALL_WINDOW_COMPACTION,
  mergeCompactionOverrides,
  registryModelKeys,
} from "./compaction-settings.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const shipped = JSON.parse(readFileSync(join(here, "..", "models.json"), "utf8"));

describe("registryModelKeys", () => {
  it("lists every shipped model, including the default", () => {
    const keys = registryModelKeys(shipped, undefined);
    expect(keys).toContain(shipped.default);
    expect(keys).toContain("llamacpp/qwen3.6-35b-a3b");
    expect(keys).toContain("ollama/qwen3.5");
  });

  it("adds the user's models and tolerates junk", () => {
    const user = { providers: { mybox: { models: [{ id: "ream-192" }, { nope: 1 }, null] }, bad: 5 } };
    const keys = registryModelKeys(shipped, user);
    expect(keys).toContain("mybox/ream-192");
    expect(registryModelKeys(undefined, "x")).toEqual([]);
  });
});

describe("mergeCompactionOverrides", () => {
  const keys = ["llamacpp/qwen4-35b-a3b", "ollama/qwen3.5"];

  it("adds small-window overrides to empty settings", () => {
    const s = { quietStartup: true };
    expect(mergeCompactionOverrides(s, keys)).toBe(true);
    expect(s.compaction.modelOverrides["llamacpp/qwen4-35b-a3b"]).toEqual(SMALL_WINDOW_COMPACTION);
    expect(s.compaction.modelOverrides["ollama/qwen3.5"]).toEqual(SMALL_WINDOW_COMPACTION);
    expect(s.compaction.reserveTokens).toBeUndefined(); // never pi's global values
  });

  it("is a no-op the second time (warm launches write nothing)", () => {
    const s = {};
    mergeCompactionOverrides(s, keys);
    expect(mergeCompactionOverrides(s, keys)).toBe(false);
  });

  it("never replaces an entry the user wrote", () => {
    const s = { compaction: { modelOverrides: { "ollama/qwen3.5": { keepRecentTokens: 1000 } } } };
    expect(mergeCompactionOverrides(s, keys)).toBe(true);
    expect(s.compaction.modelOverrides["ollama/qwen3.5"]).toEqual({ keepRecentTokens: 1000 });
  });

  it("steps aside when the user set global compaction token values", () => {
    const s = { compaction: { keepRecentTokens: 30000 } };
    expect(mergeCompactionOverrides(s, keys)).toBe(false);
    expect(s.compaction.modelOverrides).toBeUndefined();
  });

  it("keeps compaction.enabled and other keys as they are", () => {
    const s = { compaction: { enabled: false } };
    mergeCompactionOverrides(s, keys);
    expect(s.compaction.enabled).toBe(false);
  });

  it("does not try to repair a malformed compaction value", () => {
    expect(mergeCompactionOverrides({ compaction: "on" }, keys)).toBe(false);
    expect(mergeCompactionOverrides({ compaction: { modelOverrides: [] } }, keys)).toBe(false);
    expect(mergeCompactionOverrides({ compaction: { modelOverrides: 3 } }, keys)).toBe(false);
  });

  it("compacts a 16k window before it is full and leaves headroom after", () => {
    // pi: compact when tokens > window - reserve, then keep keepRecentTokens.
    for (const window of [16384, 32768, 131072]) {
      const at = window - SMALL_WINDOW_COMPACTION.reserveTokens;
      expect(at).toBeGreaterThan(SMALL_WINDOW_COMPACTION.keepRecentTokens);
      expect(at).toBeLessThan(window);
    }
  });
});
