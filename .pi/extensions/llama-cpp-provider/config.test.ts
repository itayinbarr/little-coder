import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyEnvOverrides,
  DEFAULT_LITELLM_BASE_URL,
  discoverLiteLLMModels,
  fetchLiteLLMModelInfo,
  fillModelDefaults,
  liteLLMModelInfoUrlFor,
  loadProviders,
  mergeProviders,
  normalizeOpenAIBaseUrl,
  providerApiKeyForPi,
  resolveLiteLLMBaseUrl,
  resolveOverridePath,
  propsUrlFor,
  defaultModelIdFor,
  withPerModelContextWindows,
  isRouterListing,
  fetchModelList,
  contextWindowFromModelList,
  discoveredModels,
  contextWindowFromProps,
  probeContextWindow,
  probeContextWindowViaModels,
  resolveApiKey,
  withContextWindow,
  formatContextWindow,
  windowChange,
  type ProviderEntry,
} from "./config.ts";

const sampleProvider = (baseUrl: string, modelId: string): ProviderEntry => ({
  api: "openai-completions",
  baseUrl,
  apiKey: "SAMPLE_KEY",
  models: [
    {
      id: modelId,
      name: modelId,
      reasoning: true,
      input: ["text"],
      contextWindow: 32768,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ],
});

describe("resolveOverridePath", () => {
  it("prefers LITTLE_CODER_MODELS_FILE", () => {
    expect(resolveOverridePath({ LITTLE_CODER_MODELS_FILE: "/explicit.json", HOME: "/h" })).toBe("/explicit.json");
  });
  it("falls back to XDG_CONFIG_HOME", () => {
    expect(resolveOverridePath({ XDG_CONFIG_HOME: "/xdg", HOME: "/h" })).toBe(join("/xdg", "little-coder", "models.json"),);
  });
  it("falls back to HOME/.config", () => {
    expect(resolveOverridePath({ HOME: "/h" })).toBe(join("/h", ".config", "little-coder", "models.json"),);
  });
  it("falls back to USERPROFILE/.config when HOME is absent", () => {
    expect(resolveOverridePath({ USERPROFILE: "/profile" })).toBe(join("/profile", ".config", "little-coder", "models.json"),);
  });
  it("returns undefined when neither is set", () => {
    expect(resolveOverridePath({})).toBeUndefined();
  });
});

describe("mergeProviders", () => {
  it("returns the package default unchanged when there's no override", () => {
    const pkg = { llamacpp: sampleProvider("http://a/v1", "m1") };
    expect(mergeProviders(pkg, undefined)).toEqual(pkg);
  });
  it("user provider replaces same-key package provider", () => {
    const pkg = { llamacpp: sampleProvider("http://a/v1", "pkg-model") };
    const user = { llamacpp: sampleProvider("http://b/v1", "user-model") };
    const merged = mergeProviders(pkg, user);
    expect(merged.llamacpp.baseUrl).toBe("http://b/v1");
    expect(merged.llamacpp.models[0].id).toBe("user-model");
  });
  it("user provider not in package is added", () => {
    const pkg = { llamacpp: sampleProvider("http://a/v1", "m1") };
    const user = { custom: sampleProvider("http://c/v1", "c1") };
    const merged = mergeProviders(pkg, user);
    expect(Object.keys(merged).sort()).toEqual(["custom", "llamacpp"]);
  });
  it("package providers without an override are kept as-is", () => {
    const pkg = {
      llamacpp: sampleProvider("http://a/v1", "m1"),
      ollama: sampleProvider("http://o/v1", "m2"),
    };
    const user = { llamacpp: sampleProvider("http://b/v1", "m1b") };
    const merged = mergeProviders(pkg, user);
    expect(merged.ollama.baseUrl).toBe("http://o/v1");
  });
});

describe("applyEnvOverrides", () => {
  it("LLAMACPP_BASE_URL overrides llamacpp baseUrl", () => {
    const providers = { llamacpp: sampleProvider("http://file/v1", "m1") };
    const out = applyEnvOverrides(providers, { LLAMACPP_BASE_URL: "http://env/v1" });
    expect(out.llamacpp.baseUrl).toBe("http://env/v1");
  });
  it("OLLAMA_BASE_URL overrides ollama baseUrl", () => {
    const providers = { ollama: sampleProvider("http://file/v1", "m2") };
    const out = applyEnvOverrides(providers, { OLLAMA_BASE_URL: "http://env/v1" });
    expect(out.ollama.baseUrl).toBe("http://env/v1");
  });
  it("LMSTUDIO_BASE_URL overrides lmstudio baseUrl", () => {
    const providers = { lmstudio: sampleProvider("http://127.0.0.1:1234/v1", "local-model") };
    const out = applyEnvOverrides(providers, { LMSTUDIO_BASE_URL: "http://127.0.0.1:5678/v1" });
    expect(out.lmstudio.baseUrl).toBe("http://127.0.0.1:5678/v1");
  });
  it("does not alter providers without a known env knob", () => {
    const providers = { custom: sampleProvider("http://file/v1", "m") };
    const out = applyEnvOverrides(providers, { LLAMACPP_BASE_URL: "http://env/v1" });
    expect(out.custom.baseUrl).toBe("http://file/v1");
  });
});

describe("loadProviders (filesystem)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lc-providers-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("loads the package default when present", () => {
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { llamacpp: sampleProvider("http://a/v1", "m1") } }),
    );
    const result = loadProviders(dir, {});
    expect(Object.keys(result.providers)).toEqual(["llamacpp"]);
    expect(result.sources[0]).toMatchObject({ status: "ok" });
  });

  it("merges a user override file when LITTLE_CODER_MODELS_FILE points at one", () => {
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { llamacpp: sampleProvider("http://a/v1", "pkg") } }),
    );
    const userPath = join(dir, "user-models.json");
    writeFileSync(
      userPath,
      JSON.stringify({ providers: { llamacpp: sampleProvider("http://b/v1", "user") } }),
    );
    const result = loadProviders(dir, { LITTLE_CODER_MODELS_FILE: userPath });
    expect(result.providers.llamacpp.baseUrl).toBe("http://b/v1");
    expect(result.providers.llamacpp.models[0].id).toBe("user");
  });

  it("reports invalid JSON in the package default and returns empty providers", () => {
    writeFileSync(join(dir, "models.json"), "{ this is not json");
    const result = loadProviders(dir, {});
    expect(result.providers).toEqual({});
    expect(result.sources[0].status).toBe("invalid");
  });

  it("reports a missing user override without failing the load", () => {
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { llamacpp: sampleProvider("http://a/v1", "m1") } }),
    );
    const missing = join(dir, "no-such-dir", "models.json");
    const result = loadProviders(dir, { LITTLE_CODER_MODELS_FILE: missing });
    expect(result.providers.llamacpp.baseUrl).toBe("http://a/v1");
    expect(result.sources.find((s) => s.path === missing)?.status).toBe("missing");
  });

  it("env var still overrides baseUrl after merge", () => {
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { llamacpp: sampleProvider("http://file/v1", "m") } }),
    );
    const result = loadProviders(dir, { LLAMACPP_BASE_URL: "http://env/v1" });
    expect(result.providers.llamacpp.baseUrl).toBe("http://env/v1");
  });

  it("XDG_CONFIG_HOME overrides applied when no LITTLE_CODER_MODELS_FILE set", () => {
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({ providers: { llamacpp: sampleProvider("http://a/v1", "pkg") } }),
    );
    const xdg = join(dir, "xdg");
    mkdirSync(join(xdg, "little-coder"), { recursive: true });
    writeFileSync(
      join(xdg, "little-coder", "models.json"),
      JSON.stringify({ providers: { llamacpp: sampleProvider("http://x/v1", "via-xdg") } }),
    );
    const result = loadProviders(dir, { XDG_CONFIG_HOME: xdg });
    expect(result.providers.llamacpp.models[0].id).toBe("via-xdg");
  });
});

describe("shipped models.json", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(here, "..", "..", "..");

  it("registers lmstudio/local-model on http://127.0.0.1:1234/v1", () => {
    const result = loadProviders(pkgRoot, {});
    const lmstudio = result.providers.lmstudio;
    expect(lmstudio, "lmstudio provider should be present in shipped models.json").toBeDefined();
    expect(lmstudio.baseUrl).toBe("http://127.0.0.1:1234/v1");
    expect(lmstudio.api).toBe("openai-completions");
    expect(lmstudio.apiKey).toBe("LMSTUDIO_API_KEY");
    expect(lmstudio.models.find((m) => m.id === "local-model")).toBeDefined();
  });

  it("still registers llamacpp and ollama alongside lmstudio", () => {
    const result = loadProviders(pkgRoot, {});
    expect(Object.keys(result.providers).sort()).toEqual(["llamacpp", "lmstudio", "ollama"]);
  });
});

describe("fillModelDefaults (issue #36)", () => {
  // The crash was: a user models.json entry that omitted name/maxTokens/cost
  // reached pi's registry as `model.cost === undefined`, which then exploded
  // with "Cannot read properties of undefined (reading 'input')" deep in
  // applyModelOverride. Filling the same defaults pi uses internally lets a
  // minimal entry round-trip safely.
  it("fills name/maxTokens/cost/input/contextWindow/reasoning when missing", () => {
    const out = fillModelDefaults({ id: "foo.gguf" }, "llamacpp", 0);
    expect(out).toMatchObject({
      id: "foo.gguf",
      name: "foo.gguf",
      reasoning: false,
      input: ["text"],
      contextWindow: 32768,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  });

  it("preserves user-supplied values over defaults", () => {
    const out = fillModelDefaults(
      {
        id: "Qwen3.6-27B-Q4_K_M.gguf",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 262144,
      },
      "llamacpp",
      0,
    );
    expect(out.reasoning).toBe(true);
    expect(out.input).toEqual(["text", "image"]);
    expect(out.contextWindow).toBe(262144);
    // Still defaulted:
    expect(out.maxTokens).toBe(4096);
    expect(out.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("preserves unknown extra fields (e.g. _launch)", () => {
    const out: any = fillModelDefaults({ id: "x", _launch: true }, "llamacpp", 0);
    expect(out._launch).toBe(true);
  });

  it("throws with a precise pointer when id is missing", () => {
    expect(() => fillModelDefaults({}, "llamacpp", 2)).toThrow(/provider 'llamacpp' model at index 2/);
    expect(() => fillModelDefaults({ id: "" }, "llamacpp", 0)).toThrow(/missing or invalid "id"/);
  });
});

describe("loadProviders with an under-specified user override (issue #36)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lc-providers36-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a minimal user model entry no longer leaves cost undefined", () => {
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {} }));
    const userPath = join(dir, "user.json");
    writeFileSync(
      userPath,
      JSON.stringify({
        providers: {
          llamacpp: {
            api: "openai-completions",
            apiKey: "llama",
            baseUrl: "http://127.0.0.1:8020/v1",
            models: [
              {
                _launch: true,
                contextWindow: 262144,
                id: "Qwen3.6-27B-Q4_K_M.gguf",
                input: ["text", "image"],
                reasoning: true,
              },
            ],
          },
        },
      }),
    );
    const result = loadProviders(dir, { LITTLE_CODER_MODELS_FILE: userPath });
    const m = result.providers.llamacpp.models[0];
    expect(m.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(m.maxTokens).toBe(4096);
    expect(m.name).toBe("Qwen3.6-27B-Q4_K_M.gguf");
    // User-supplied values must win:
    expect(m.contextWindow).toBe(262144);
    expect(m.input).toEqual(["text", "image"]);
  });

  it("a model entry without an id is reported as invalid, not silently passed through", () => {
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {} }));
    const userPath = join(dir, "user.json");
    writeFileSync(
      userPath,
      JSON.stringify({
        providers: {
          llamacpp: {
            api: "openai-completions",
            apiKey: "k",
            baseUrl: "http://x/v1",
            models: [{ reasoning: true }],
          },
        },
      }),
    );
    const result = loadProviders(dir, { LITTLE_CODER_MODELS_FILE: userPath });
    const userSrc = result.sources.find((s) => s.path === userPath);
    expect(userSrc?.status).toBe("invalid");
    expect(userSrc?.error).toMatch(/missing or invalid "id"/);
  });
});

describe("propsUrlFor", () => {
  it("strips a trailing /v1 and points at the server root /props", () => {
    expect(propsUrlFor("http://127.0.0.1:8888/v1")).toBe("http://127.0.0.1:8888/props");
    expect(propsUrlFor("http://host:8888/v1/")).toBe("http://host:8888/props");
    expect(propsUrlFor("http://host:8888")).toBe("http://host:8888/props");
    expect(propsUrlFor("http://host:8888/")).toBe("http://host:8888/props");
  });
});

describe("contextWindowFromProps", () => {
  it("reads default_generation_settings.n_ctx (real llama.cpp shape)", () => {
    expect(contextWindowFromProps({ default_generation_settings: { n_ctx: 131072 } })).toBe(131072);
  });
  it("falls back to a top-level n_ctx", () => {
    expect(contextWindowFromProps({ n_ctx: 65536 })).toBe(65536);
  });
  it("returns undefined when absent or non-positive", () => {
    expect(contextWindowFromProps({})).toBeUndefined();
    expect(contextWindowFromProps({ default_generation_settings: { n_ctx: 0 } })).toBeUndefined();
    expect(contextWindowFromProps({ default_generation_settings: { n_ctx: "lots" } })).toBeUndefined();
    expect(contextWindowFromProps(null)).toBeUndefined();
  });
});

describe("probeContextWindow", () => {
  const okRes = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

  it("returns the server's n_ctx on success", async () => {
    const fetchImpl = (async () =>
      okRes({ default_generation_settings: { n_ctx: 131072 } })) as unknown as typeof fetch;
    expect(await probeContextWindow("http://x:8888/v1", { fetchImpl })).toBe(131072);
  });

  it("returns undefined on a non-OK response", async () => {
    const fetchImpl = (async () => ({ ok: false }) as Response) as unknown as typeof fetch;
    expect(await probeContextWindow("http://x:8888/v1", { fetchImpl })).toBeUndefined();
  });

  it("returns undefined when fetch throws (server down / unreachable)", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await probeContextWindow("http://x:8888/v1", { fetchImpl })).toBeUndefined();
  });

  it("returns undefined when the response lacks n_ctx", async () => {
    const fetchImpl = (async () => okRes({ total_slots: 1 })) as unknown as typeof fetch;
    expect(await probeContextWindow("http://x:8888/v1", { fetchImpl })).toBeUndefined();
  });

  it("honors an explicit props url override", async () => {
    let seen = "";
    const fetchImpl = (async (u: string) => {
      seen = u;
      return okRes({ default_generation_settings: { n_ctx: 40960 } });
    }) as unknown as typeof fetch;
    const got = await probeContextWindow("http://x:8888/v1", { fetchImpl, url: "http://other/props" });
    expect(seen).toBe("http://other/props");
    expect(got).toBe(40960);
  });

  it("sends the api key as a Bearer token (--api-key servers protect /props)", async () => {
    let auth: string | undefined;
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      auth = (init?.headers as Record<string, string>)?.Authorization;
      return okRes({ default_generation_settings: { n_ctx: 131072 } });
    }) as unknown as typeof fetch;
    const got = await probeContextWindow("http://x:8888/v1", { fetchImpl, apiKey: "sekrit" });
    expect(auth).toBe("Bearer sekrit");
    expect(got).toBe(131072);
  });

  it("sends no Authorization header when no key is available", async () => {
    let headers: Record<string, string> | undefined;
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>;
      return okRes({ n_ctx: 8192 });
    }) as unknown as typeof fetch;
    await probeContextWindow("http://x:8888/v1", { fetchImpl });
    expect(headers?.Authorization).toBeUndefined();
  });
});

describe("resolveApiKey", () => {
  it("resolves an env-var name to its value", () => {
    expect(resolveApiKey("LLAMACPP_API_KEY", { LLAMACPP_API_KEY: "sk-1" })).toBe("sk-1");
  });
  it("treats a value that names no env var as a literal key", () => {
    expect(resolveApiKey("raw-key-123", {})).toBe("raw-key-123");
  });
  it("returns undefined when nothing is configured", () => {
    expect(resolveApiKey(undefined, {})).toBeUndefined();
    expect(resolveApiKey("", {})).toBeUndefined();
  });
});

describe("contextWindowFromModelList (llama-swap router mode)", () => {
  const loaded = {
    id: "qwen-coder",
    status: { value: "loaded", args: ["llama-server.exe", "--alias", "qwen-coder", "--ctx-size", "200000"] },
    meta: { n_ctx: 200192, n_ctx_train: 262144 },
  };
  const unloaded = {
    id: "ornith_coder",
    status: { value: "unloaded", args: ["llama-server.exe", "--ctx-size", "200000", "--alias", "ornith_coder"] },
  };
  const router = { data: [unloaded, loaded], object: "list" };

  it("prefers meta.n_ctx of the matching model when loaded", () => {
    expect(contextWindowFromModelList(router, "qwen-coder")).toBe(200192);
  });
  it("falls back to --ctx-size in the launch args when unloaded", () => {
    expect(contextWindowFromModelList(router, "ornith_coder")).toBe(200000);
  });
  it("ignores a router /props-shaped payload with no usable n_ctx", () => {
    expect(contextWindowFromModelList({ default_generation_settings: { n_ctx: 0 } }, "qwen-coder")).toBeUndefined();
  });
  it("returns undefined when the model id is unknown among several", () => {
    expect(contextWindowFromModelList(router, "nope")).toBeUndefined();
  });
});

describe("probeContextWindowViaModels", () => {
  const listRes = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

  it("hits <root>/v1/models with the Bearer key and reads meta.n_ctx", async () => {
    let seenUrl = "";
    let auth: string | undefined;
    const fetchImpl = (async (u: string, init?: RequestInit) => {
      seenUrl = u;
      auth = (init?.headers as Record<string, string>)?.Authorization;
      return listRes({ data: [{ id: "qwen-coder", meta: { n_ctx: 200192 } }] });
    }) as unknown as typeof fetch;
    const got = await probeContextWindowViaModels("http://127.0.0.1:9090/v1", {
      fetchImpl,
      apiKey: "sekrit",
      modelId: "qwen-coder",
    });
    expect(seenUrl).toBe("http://127.0.0.1:9090/v1/models");
    expect(auth).toBe("Bearer sekrit");
    expect(got).toBe(200192);
  });

  it("returns undefined on a non-OK response or a throw", async () => {
    const bad = (async () => ({ ok: false })) as unknown as typeof fetch;
    expect(await probeContextWindowViaModels("http://x/v1", { fetchImpl: bad })).toBeUndefined();
    const throwing = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    expect(await probeContextWindowViaModels("http://x/v1", { fetchImpl: throwing })).toBeUndefined();
  });
});

// ── swap-time re-probe helpers (issue #54) ──────────────────────────────────

describe("withContextWindow", () => {
  const models = [
    fillModelDefaults({ id: "a", contextWindow: 32768 }, "llamacpp", 0),
    fillModelDefaults({ id: "b", contextWindow: 8192 }, "llamacpp", 1),
  ];
  it("re-stamps every model with the new window, preserving other fields", () => {
    const out = withContextWindow(models, 131072);
    expect(out.map((m) => m.contextWindow)).toEqual([131072, 131072]);
    expect(out.map((m) => m.id)).toEqual(["a", "b"]);
    expect(out[0].cost).toEqual(models[0].cost);
  });
  it("does not mutate the input", () => {
    withContextWindow(models, 999);
    expect(models[0].contextWindow).toBe(32768);
  });
});

describe("formatContextWindow", () => {
  it("renders ×1024 windows as clean k labels", () => {
    expect(formatContextWindow(131072)).toBe("128k");
    expect(formatContextWindow(32768)).toBe("32k");
    expect(formatContextWindow(16384)).toBe("16k");
  });
  it("rounds non-power-of-two windows to the nearest k", () => {
    expect(formatContextWindow(90000)).toBe("88k");
  });
});

describe("windowChange", () => {
  it("returns the transition when the probed window differs", () => {
    expect(windowChange(32768, 131072)).toEqual({ from: 32768, to: 131072 });
  });
  it("reports a shrink (the 128k → 16k case the notice exists for)", () => {
    expect(windowChange(131072, 16384)).toEqual({ from: 131072, to: 16384 });
  });
  it("returns null when the window is unchanged", () => {
    expect(windowChange(131072, 131072)).toBeNull();
  });
  it("returns null when the probe failed (undefined)", () => {
    expect(windowChange(131072, undefined)).toBeNull();
  });
  it("surfaces a first-known window even when nothing was registered yet", () => {
    expect(windowChange(undefined, 32768)).toEqual({ from: undefined, to: 32768 });
  });
});

describe("discoveredModels (router mode, issue #112)", () => {
  const declared = [{ id: "qwen3.6-35b-a3b" }];
  const router = {
    data: [
      { id: "LFM2.5-8B-A1B-GGUF", meta: { n_ctx: 65536 } },
      { id: "qwen-coder", status: { value: "unloaded", args: ["llama-server", "--ctx-size", "200000"] } },
      { id: "qwen3.6-35b-a3b", meta: { n_ctx: 131072 } },
    ],
  };

  it("adds the served ids models.json has never heard of", () => {
    const got = discoveredModels(router, declared, 32768);
    expect(got.map((m) => m.id)).toEqual(["LFM2.5-8B-A1B-GGUF", "qwen-coder"]);
  });

  it("takes each model's own window, falling back when it has none", () => {
    const got = discoveredModels(router, declared, 32768);
    expect(got[0].contextWindow).toBe(65536);   // meta.n_ctx
    expect(got[1].contextWindow).toBe(200000);  // --ctx-size, unloaded
    expect(discoveredModels({ data: [{ id: "a" }, { id: "b" }] }, [], 32768)[0].contextWindow).toBe(32768);
  });

  it("never shadows a declared id", () => {
    expect(discoveredModels(router, declared, 32768).some((m) => m.id === "qwen3.6-35b-a3b")).toBe(false);
  });

  it("stays out of the way of an ordinary single-model server", () => {
    // The common local case: one model, whose raw served id differs from the
    // friendly models.json alias. Registering both would be duplicate noise.
    expect(discoveredModels({ data: [{ id: "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf", meta: { n_ctx: 131072 } }] }, declared, 32768)).toEqual([]);
    expect(discoveredModels({ data: [] }, declared, 32768)).toEqual([]);
    expect(discoveredModels(null, declared, 32768)).toEqual([]);
  });

  it("shapes a discovered model like a declared one", () => {
    const m = discoveredModels(router, declared, 32768)[0];
    expect(m).toMatchObject({ name: "LFM2.5-8B-A1B-GGUF", reasoning: false, input: ["text"], maxTokens: 4096 });
    expect(m.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});

// ── issue #121: the probe must ask about the DECLARED default, and a router's
// per-model windows must survive registration ──────────────────────────────
describe("router-mode context windows (issue #121)", () => {
  // @araujoigor's setup: three presets of one model, the 64k listed first and
  // the 128k declared as the default.
  const LISTING = {
    data: [
      { id: "qwen-64k", status: { args: ["--ctx-size", "65536"] } },
      { id: "qwen-128k", meta: { n_ctx: 131072 } },
      { id: "qwen-256k", status: { args: ["--ctx-size", "262144"] } },
    ],
  };
  const declared = [
    fillModelDefaults({ id: "qwen-64k" }, "llamacpp", 0),
    fillModelDefaults({ id: "qwen-128k" }, "llamacpp", 1),
    fillModelDefaults({ id: "qwen-256k" }, "llamacpp", 2),
  ];

  describe("defaultModelIdFor", () => {
    it("returns the id when the default names this provider", () => {
      expect(defaultModelIdFor("llamacpp", "llamacpp/qwen-128k")).toBe("qwen-128k");
    });

    it("returns undefined for another provider's default", () => {
      expect(defaultModelIdFor("ollama", "llamacpp/qwen-128k")).toBeUndefined();
    });

    it("keeps slashes in the model id, because llama-swap preset ids have them", () => {
      expect(defaultModelIdFor("llamacpp", "llamacpp/unsloth/Qwen3.6-35B-A3B-GGUF")).toBe(
        "unsloth/Qwen3.6-35B-A3B-GGUF",
      );
    });

    it("tolerates a missing or malformed default", () => {
      expect(defaultModelIdFor("llamacpp", undefined)).toBeUndefined();
      expect(defaultModelIdFor("llamacpp", "no-slash-here")).toBeUndefined();
    });
  });

  it("loadProviders carries the top-level default through", () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-default-"));
    try {
      writeFileSync(
        join(dir, "models.json"),
        JSON.stringify({ default: "llamacpp/qwen-128k", providers: { llamacpp: { api: "openai-completions", baseUrl: "http://x/v1", apiKey: "K", models: [{ id: "qwen-64k" }] } } }),
      );
      expect(loadProviders(dir, {}).defaultRef).toBe("llamacpp/qwen-128k");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stamps each model with its OWN window, not one value across all three", () => {
    const out = withPerModelContextWindows(declared, LISTING);
    expect(out.map((m) => [m.id, m.contextWindow])).toEqual([
      ["qwen-64k", 65536],
      ["qwen-128k", 131072],
      ["qwen-256k", 262144],
    ]);
  });

  it("this is the bug: blanket stamping shrinks the 128k and 256k models to 64k", () => {
    // The old path probed models[0] (the 64k preset) and stamped every model
    // with the result, which is why the default compacted at half its window.
    const wrong = withContextWindow(declared, 65536);
    expect(wrong.every((m) => m.contextWindow === 65536)).toBe(true);
  });

  it("leaves a model the router does not describe on its declared window", () => {
    const withUnknown = [...declared, fillModelDefaults({ id: "not-served", contextWindow: 8192 }, "llamacpp", 3)];
    const out = withPerModelContextWindows(withUnknown, LISTING);
    // No blanket fallback: a number the user chose beats another model's reading.
    expect(out.find((m) => m.id === "not-served")?.contextWindow).toBe(8192);
  });

  describe("isRouterListing", () => {
    it("more than one served model is a router", () => {
      expect(isRouterListing(LISTING)).toBe(true);
    });

    it("one model is an ordinary local server, not a router", () => {
      expect(isRouterListing({ data: [{ id: "only" }] })).toBe(false);
    });

    it("garbage is not a router", () => {
      expect(isRouterListing(null)).toBe(false);
      expect(isRouterListing({})).toBe(false);
    });
  });

  describe("fetchModelList", () => {
    it("returns the parsed listing and sends the key as a Bearer token", async () => {
      let seen: any;
      const json = await fetchModelList("http://h:1/v1", {
        apiKey: "sk-x",
        fetchImpl: (async (_u: string, init: any) => {
          seen = init;
          return { ok: true, json: async () => LISTING };
        }) as any,
      });
      expect(json).toEqual(LISTING);
      expect(seen.headers.Authorization).toBe("Bearer sk-x");
    });

    it("returns undefined rather than throwing when the server is down", async () => {
      const json = await fetchModelList("http://h:1/v1", {
        fetchImpl: (async () => {
          throw new Error("ECONNREFUSED");
        }) as any,
      });
      expect(json).toBeUndefined();
    });
  });
});

// ── issue #132: native LiteLLM proxy provider support ─────────────────────────
describe("LiteLLM provider support (issue #132)", () => {
  describe("normalizeOpenAIBaseUrl", () => {
    it("appends /v1 when omitted and strips trailing slashes", () => {
      expect(normalizeOpenAIBaseUrl("http://127.0.0.1:4000")).toBe("http://127.0.0.1:4000/v1");
      expect(normalizeOpenAIBaseUrl("http://127.0.0.1:4000/")).toBe("http://127.0.0.1:4000/v1");
      expect(normalizeOpenAIBaseUrl("http://127.0.0.1:4000/v1")).toBe("http://127.0.0.1:4000/v1");
      expect(normalizeOpenAIBaseUrl("http://127.0.0.1:4000/v1/")).toBe("http://127.0.0.1:4000/v1");
    });

    it("preserves subpath prefixes", () => {
      expect(normalizeOpenAIBaseUrl("https://gateway.corp.internal/litellm")).toBe(
        "https://gateway.corp.internal/litellm/v1",
      );
      expect(normalizeOpenAIBaseUrl("https://gateway.corp.internal/litellm/v1/")).toBe(
        "https://gateway.corp.internal/litellm/v1",
      );
    });
  });

  describe("resolveLiteLLMBaseUrl", () => {
    it("reads LITELLM_BASE_URL and falls back to LITELLM_API_BASE", () => {
      expect(resolveLiteLLMBaseUrl({ LITELLM_BASE_URL: "https://litellm.corp.internal" })).toBe(
        "https://litellm.corp.internal/v1",
      );
      expect(resolveLiteLLMBaseUrl({ LITELLM_API_BASE: "http://10.0.0.5:4000/v1" })).toBe(
        "http://10.0.0.5:4000/v1",
      );
      expect(
        resolveLiteLLMBaseUrl({
          LITELLM_BASE_URL: "https://primary.internal",
          LITELLM_API_BASE: "https://fallback.internal",
        }),
      ).toBe("https://primary.internal/v1");
      expect(resolveLiteLLMBaseUrl({})).toBeUndefined();
      expect(resolveLiteLLMBaseUrl({ LITELLM_BASE_URL: "   " })).toBeUndefined();
    });
  });

  describe("applyEnvOverrides with LiteLLM", () => {
    const base = { llamacpp: sampleProvider("http://127.0.0.1:8888/v1", "m1") };

    it("does not activate litellm when no LITELLM_* env vars are set", () => {
      const out = applyEnvOverrides(base, {});
      expect(out.litellm).toBeUndefined();
    });

    it("activates litellm when LITELLM_BASE_URL is set without an API key", () => {
      const out = applyEnvOverrides(base, { LITELLM_BASE_URL: "http://10.0.0.8:4000" });
      expect(out.litellm).toEqual({
        api: "openai-completions",
        baseUrl: "http://10.0.0.8:4000/v1",
        apiKey: "noop",
        models: [],
      });
    });

    it("activates litellm when LITELLM_API_BASE is set", () => {
      const out = applyEnvOverrides(base, { LITELLM_API_BASE: "http://10.0.0.8:4000/v1/" });
      expect(out.litellm?.baseUrl).toBe("http://10.0.0.8:4000/v1");
      expect(out.litellm?.apiKey).toBe("noop");
    });

    it("activates litellm on default port 4000 when only LITELLM_API_KEY is set", () => {
      const out = applyEnvOverrides(base, { LITELLM_API_KEY: "sk-team-123" });
      expect(out.litellm).toEqual({
        api: "openai-completions",
        baseUrl: DEFAULT_LITELLM_BASE_URL,
        apiKey: "$LITELLM_API_KEY",
        models: [],
      });
    });

    it("overrides and normalizes a user-declared litellm entry while keeping its models", () => {
      const withUser = {
        ...base,
        litellm: sampleProvider("http://127.0.0.1:4000", "team-qwen"),
      };
      expect(applyEnvOverrides(withUser, {}).litellm.baseUrl).toBe("http://127.0.0.1:4000/v1");
      const overridden = applyEnvOverrides(withUser, { LITELLM_BASE_URL: "https://proxy.corp" });
      expect(overridden.litellm.baseUrl).toBe("https://proxy.corp/v1");
      expect(overridden.litellm.models[0].id).toBe("team-qwen");
    });
  });

  describe("resolveApiKey and providerApiKeyForPi", () => {
    it("resolves $VAR and ${VAR} references in resolveApiKey", () => {
      expect(resolveApiKey("$LITELLM_API_KEY", { LITELLM_API_KEY: "sk-live" })).toBe("sk-live");
      expect(resolveApiKey("${LITELLM_API_KEY}", { LITELLM_API_KEY: "sk-live" })).toBe("sk-live");
      expect(resolveApiKey("$LITELLM_API_KEY", {})).toBeUndefined();
    });

    it("translates bare env-var names to $VAR for pi when the env var is set", () => {
      expect(providerApiKeyForPi("LITELLM_API_KEY", { LITELLM_API_KEY: "sk-live" })).toBe("$LITELLM_API_KEY");
      expect(providerApiKeyForPi("LLAMACPP_API_KEY", { LLAMACPP_API_KEY: "secret" })).toBe("$LLAMACPP_API_KEY");
    });

    it("passes $VAR, !cmd, literal keys, and unset placeholders through unchanged", () => {
      expect(providerApiKeyForPi("$LITELLM_API_KEY", { LITELLM_API_KEY: "sk-live" })).toBe("$LITELLM_API_KEY");
      expect(providerApiKeyForPi("!op read litellm", {})).toBe("!op read litellm");
      expect(providerApiKeyForPi("sk-raw-123", {})).toBe("sk-raw-123");
      expect(providerApiKeyForPi("noop", {})).toBe("noop");
      expect(providerApiKeyForPi("LLAMACPP_API_KEY", {})).toBe("LLAMACPP_API_KEY");
    });
  });

  describe("liteLLMModelInfoUrlFor and fetchLiteLLMModelInfo", () => {
    it("derives <root>/model/info from /v1 or root base URLs", () => {
      expect(liteLLMModelInfoUrlFor("http://127.0.0.1:4000/v1")).toBe("http://127.0.0.1:4000/model/info");
      expect(liteLLMModelInfoUrlFor("https://corp.internal/litellm/v1/")).toBe(
        "https://corp.internal/litellm/model/info",
      );
      expect(liteLLMModelInfoUrlFor("http://127.0.0.1:4000")).toBe("http://127.0.0.1:4000/model/info");
    });

    it("sends Authorization header when apiKey is set and omits it otherwise", async () => {
      const seen: { url: string; auth?: string }[] = [];
      const fetchImpl = (async (u: string, init?: RequestInit) => {
        seen.push({ url: u, auth: (init?.headers as Record<string, string>)?.Authorization });
        return { ok: true, json: async () => ({ data: [] }) };
      }) as unknown as typeof fetch;

      await fetchLiteLLMModelInfo("http://proxy:4000/v1", { fetchImpl, apiKey: "sk-key" });
      await fetchLiteLLMModelInfo("http://proxy:4000/v1", { fetchImpl });
      expect(seen).toEqual([
        { url: "http://proxy:4000/model/info", auth: "Bearer sk-key" },
        { url: "http://proxy:4000/model/info", auth: undefined },
      ]);
    });

    it("returns undefined on non-OK (e.g. 403 restricted virtual key) or network error", async () => {
      const forbidden = (async () => ({ ok: false, status: 403 })) as unknown as typeof fetch;
      expect(await fetchLiteLLMModelInfo("http://proxy:4000/v1", { fetchImpl: forbidden })).toBeUndefined();
      const down = (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch;
      expect(await fetchLiteLLMModelInfo("http://proxy:4000/v1", { fetchImpl: down })).toBeUndefined();
    });
  });

  describe("discoverLiteLLMModels", () => {
    const INFO = {
      data: [
        {
          model_name: "qwen3-coder",
          model_info: {
            mode: "chat",
            max_input_tokens: 131072,
            max_output_tokens: 16384,
            supports_vision: true,
            supports_reasoning: true,
            input_cost_per_token: 0.000003,
            output_cost_per_token: 0.000015,
            cache_read_input_token_cost: 0.0000003,
            cache_creation_input_token_cost: 0.00000375,
          },
        },
        // Duplicate replica entry for the same load-balanced model_name:
        {
          model_name: "qwen3-coder",
          model_info: { mode: "chat", max_input_tokens: 65536 },
        },
        {
          model_name: "text-embedding-3-small",
          model_info: { mode: "embedding", max_input_tokens: 8192 },
        },
        {
          model_name: "admin-only-model",
          model_info: { mode: "chat", max_input_tokens: 200000 },
        },
      ],
    };

    const LIST = {
      data: [
        { id: "qwen3-coder" },
        { id: "text-embedding-3-small" },
        { id: "wildcard-alias" },
      ],
    };

    it("scopes to /v1/models, enriches from /model/info, and filters non-chat modes", () => {
      const models = discoverLiteLLMModels([], INFO, LIST, 32768);
      expect(models.map((m) => m.id)).toEqual(["qwen3-coder", "wildcard-alias"]);
      expect(models[0]).toMatchObject({
        id: "qwen3-coder",
        name: "qwen3-coder",
        contextWindow: 131072,
        maxTokens: 16384,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      });
      // Model in /v1/models without /model/info entry gets clean defaults
      expect(models[1]).toMatchObject({
        id: "wildcard-alias",
        contextWindow: 32768,
        maxTokens: 4096,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      });
    });

    it("falls back to /v1/models alone when /model/info is unavailable, even for a single model", () => {
      const models = discoverLiteLLMModels([], undefined, { data: [{ id: "single-local-qwen" }] }, 32768);
      expect(models).toHaveLength(1);
      expect(models[0].id).toBe("single-local-qwen");
      expect(models[0].contextWindow).toBe(32768);
    });

    it("falls back to /model/info alone when /v1/models is unavailable and deduplicates replicas", () => {
      const models = discoverLiteLLMModels([], INFO, undefined, 32768);
      expect(models.map((m) => m.id)).toEqual(["qwen3-coder", "admin-only-model"]);
      expect(models[0].contextWindow).toBe(131072);
    });

    it("preserves user-declared models without shadowing them", () => {
      const declared = [fillModelDefaults({ id: "qwen3-coder", contextWindow: 65536, reasoning: false }, "litellm", 0)];
      const models = discoverLiteLLMModels(declared, INFO, LIST, 32768);
      expect(models.map((m) => m.id)).toEqual(["qwen3-coder", "wildcard-alias"]);
      expect(models[0].contextWindow).toBe(65536);
      expect(models[0].reasoning).toBe(false);
    });

    it("returns declared models unchanged when both endpoints fail", () => {
      const declared = [fillModelDefaults({ id: "pinned-model" }, "litellm", 0)];
      expect(discoverLiteLLMModels(declared, undefined, undefined)).toEqual(declared);
      expect(discoverLiteLLMModels([], undefined, undefined)).toEqual([]);
    });
  });
});
