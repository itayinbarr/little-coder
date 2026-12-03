import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import setupProvider from "./index.ts";

function fakePi() {
  const registers: { name: string; config: any }[] = [];
  const pi = {
    registerProvider(name: string, config: any) {
      registers.push({ name, config });
    },
    on() {},
  };
  return { pi, registers };
}

describe("llama-cpp-provider LiteLLM startup integration (issue #132)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.LITELLM_BASE_URL;
    delete process.env.LITELLM_API_BASE;
    delete process.env.LITELLM_API_KEY;
    delete process.env.LITTLE_CODER_NO_CTX_PROBE;
    delete process.env.LITTLE_CODER_MODELS_FILE;
  });

  it("discovers models from /model/info + /v1/models with Bearer auth when LITELLM_BASE_URL and LITELLM_API_KEY are set", async () => {
    process.env.LITELLM_BASE_URL = "https://litellm.team.internal";
    process.env.LITELLM_API_KEY = "sk-team-secret";

    const seen: { url: string; auth?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (u.startsWith("https://litellm.team.internal")) {
          seen.push({ url: u, auth });
        }
        if (u === "https://litellm.team.internal/model/info") {
          return {
            ok: true,
            json: async () => ({
              data: [
                {
                  model_name: "local/qwen3.6-35b",
                  model_info: {
                    mode: "chat",
                    max_input_tokens: 131072,
                    max_output_tokens: 8192,
                    supports_vision: true,
                    supports_reasoning: true,
                    input_cost_per_token: 0.000001,
                    output_cost_per_token: 0.000002,
                  },
                },
                {
                  model_name: "embed-small",
                  model_info: { mode: "embedding" },
                },
              ],
            }),
          } as any;
        }
        if (u === "https://litellm.team.internal/v1/models") {
          return {
            ok: true,
            json: async () => ({
              data: [{ id: "local/qwen3.6-35b" }, { id: "embed-small" }],
            }),
          } as any;
        }
        return { ok: false } as any;
      }),
    );

    const { pi, registers } = fakePi();
    await setupProvider(pi as any);

    const litellm = registers.find((r) => r.name === "litellm");
    expect(litellm).toBeDefined();
    expect(litellm!.config.baseUrl).toBe("https://litellm.team.internal/v1");
    expect(litellm!.config.api).toBe("openai-completions");
    expect(litellm!.config.apiKey).toBe("$LITELLM_API_KEY");
    expect(litellm!.config.models).toHaveLength(1);
    expect(litellm!.config.models[0]).toMatchObject({
      id: "local/qwen3.6-35b",
      contextWindow: 131072,
      maxTokens: 8192,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    });

    expect(seen.sort((a, b) => a.url.localeCompare(b.url))).toEqual([
      { url: "https://litellm.team.internal/model/info", auth: "Bearer sk-team-secret" },
      { url: "https://litellm.team.internal/v1/models", auth: "Bearer sk-team-secret" },
    ]);
  });

  it("supports unauthenticated local proxy via LITELLM_API_BASE and falls back when /model/info is 403", async () => {
    process.env.LITELLM_API_BASE = "http://127.0.0.1:4000/";

    const authHeaders: (string | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.startsWith("http://127.0.0.1:4000")) {
          authHeaders.push((init?.headers as Record<string, string>)?.Authorization);
        }
        if (u === "http://127.0.0.1:4000/model/info") {
          return { ok: false, status: 403 } as any;
        }
        if (u === "http://127.0.0.1:4000/v1/models") {
          return { ok: true, json: async () => ({ data: [{ id: "team-coder" }] }) } as any;
        }
        return { ok: false } as any;
      }),
    );

    const { pi, registers } = fakePi();
    await setupProvider(pi as any);

    const litellm = registers.find((r) => r.name === "litellm");
    expect(litellm).toBeDefined();
    expect(litellm!.config.baseUrl).toBe("http://127.0.0.1:4000/v1");
    expect(litellm!.config.apiKey).toBe("noop");
    expect(litellm!.config.models.map((m: any) => m.id)).toEqual(["team-coder"]);
    expect(authHeaders).toEqual([undefined, undefined]);
  });

  it("honors LITTLE_CODER_NO_CTX_PROBE=1 and translates bare LITELLM_API_KEY in user models.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-litellm-"));
    try {
      const userPath = join(dir, "models.json");
      writeFileSync(
        userPath,
        JSON.stringify({
          providers: {
            litellm: {
              api: "openai-completions",
              baseUrl: "http://litellm.local:4000",
              apiKey: "LITELLM_API_KEY",
              models: [{ id: "pinned-model", contextWindow: 65536, reasoning: true }],
            },
          },
        }),
      );
      process.env.LITTLE_CODER_MODELS_FILE = userPath;
      process.env.LITTLE_CODER_NO_CTX_PROBE = "1";
      process.env.LITELLM_API_KEY = "sk-pinned";

      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const { pi, registers } = fakePi();
      await setupProvider(pi as any);

      expect(fetchMock).not.toHaveBeenCalled();
      const litellm = registers.find((r) => r.name === "litellm");
      expect(litellm).toBeDefined();
      expect(litellm!.config.baseUrl).toBe("http://litellm.local:4000/v1");
      expect(litellm!.config.apiKey).toBe("$LITELLM_API_KEY");
      expect(litellm!.config.models.map((m: any) => m.id)).toEqual(["pinned-model"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not register litellm or probe port 4000 when no LITELLM_* env vars are set", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        return { ok: false } as any;
      }),
    );

    const { pi, registers } = fakePi();
    await setupProvider(pi as any);

    expect(registers.some((r) => r.name === "litellm")).toBe(false);
    expect(urls.some((u) => u.includes("4000") || u.includes("/model/info"))).toBe(false);
  });
});
