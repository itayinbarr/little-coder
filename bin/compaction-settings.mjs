// Compaction settings that fit a small context window (v1.21.0, issue #141).
//
// Since pi 0.84.4 pi compacts in the middle of a run, before the next assistant
// response, without aborting it. Its trigger and cut are two settings:
//
//   compact when   contextTokens > contextWindow - reserveTokens   (16384)
//   then keep      the most recent keepRecentTokens unsummarized   (20000)
//
// Those defaults are sized for cloud windows. On the 32k window little-coder's
// local models usually run with, keeping the newest 20k tokens leaves nothing
// to summarize until the window is already full: measured on Qwen4-35B-A3B,
// pi's own prepareCompaction found nothing to compact at 18k, 23k, 28k and
// 29.7k tokens, the run hit the wall, and the last turns got max_tokens 1.
// With keepRecentTokens 6144 the same session compacts from the first check
// past the threshold and drops to about a third of the window.
//
//   window   compacts at        left after compaction
//   16k      8k  (50%)          ~7.5k
//   32k      24.5k (75%)        ~7.5k
//   128k     120k (94%)         ~7.5k
//
// pi resolves these per model, from `compaction.modelOverrides["provider/id"]`
// in <agentDir>/settings.json, and the settings an extension can read are a
// copy, so the launcher is the only place that can set them. We only touch the
// models little-coder itself registers (the shipped models.json plus the
// user's override file), never pi's global compaction values, and never an
// entry or a value the user already set.

export const SMALL_WINDOW_COMPACTION = Object.freeze({
  reserveTokens: 8192,
  keepRecentTokens: 6144,
});

/** Every "provider/id" little-coder registers, shipped first, then the user's. */
export function registryModelKeys(shippedObj, userObj) {
  const keys = new Set();
  for (const obj of [shippedObj, userObj]) {
    const providers = obj && typeof obj === "object" ? obj.providers : undefined;
    if (!providers || typeof providers !== "object") continue;
    for (const [provider, entry] of Object.entries(providers)) {
      const models = Array.isArray(entry?.models) ? entry.models : [];
      for (const m of models) {
        if (m && typeof m.id === "string" && m.id.length > 0) keys.add(`${provider}/${m.id}`);
      }
    }
  }
  return [...keys];
}

/**
 * Add small-window compaction overrides for little-coder's models to a pi
 * settings object, in place. Pure apart from mutating `settings`; returns
 * whether anything changed so the caller only writes when it must.
 *
 * Left alone: a user who set `compaction.reserveTokens` or
 * `compaction.keepRecentTokens` globally (they chose their own trade-off), an
 * existing `modelOverrides` entry for a model, and any non-object value where
 * we would write (pi would reject it anyway; not ours to repair).
 */
export function mergeCompactionOverrides(settings, keys, values = SMALL_WINDOW_COMPACTION) {
  if (!settings || typeof settings !== "object" || keys.length === 0) return false;
  const existing = settings.compaction;
  if (existing !== undefined && (typeof existing !== "object" || existing === null)) return false;
  if (existing && (existing.reserveTokens !== undefined || existing.keepRecentTokens !== undefined)) {
    return false;
  }
  const overrides = existing?.modelOverrides;
  if (overrides !== undefined && (typeof overrides !== "object" || overrides === null || Array.isArray(overrides))) {
    return false;
  }

  let mutated = false;
  for (const key of keys) {
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) continue;
    settings.compaction ??= {};
    settings.compaction.modelOverrides ??= {};
    settings.compaction.modelOverrides[key] = { ...values };
    mutated = true;
  }
  return mutated;
}
