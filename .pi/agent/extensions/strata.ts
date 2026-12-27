import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";

const DISCOVERY_TIMEOUT_MS = 5000;
const REFRESH_TIMEOUT_MS = 15000;

interface StrataEndpoint {
  provider: string;
  url: string;
  key: string;
}

interface StrataApiModel {
  id: string;
  type?: string;
  reasoning?: boolean;
  supports_reasoning?: boolean;
  context_length?: number;
  max_context_length?: number;
  max_model_len?: number;
  limit?: { output?: number };
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
}

interface EndpointLoadResult {
  endpoints: StrataEndpoint[];
  errors: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function endpointsPath(): string {
  return join(getAgentDir(), "strata-endpoints.json");
}

function isProviderId(value: string): boolean {
  // Existing IDs such as "strata laptop" intentionally allow spaces and uppercase.
  return /^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(value);
}

function normalizeBaseUrl(value: string): string {
  const input = value.trim();
  const withScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input) ? input : `http://${input}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("Enter a Strata URL such as 127.0.0.1:8080/v1 or https://host/v1");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Strata URL must use http:// or https://");
  }
  parsed.search = "";
  parsed.hash = "";
  let pathname = parsed.pathname.replace(/\/+$/, "").replace(/^\/+/g, "/");
  if (!pathname.endsWith("/v1")) pathname = `${pathname}/v1`;
  parsed.pathname = pathname;
  return parsed.toString();
}

function readEndpoints(): EndpointLoadResult {
  const path = endpointsPath();
  if (!existsSync(path)) return { endpoints: [], errors: [] };
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { endpoints: [], errors: [`${path}: ${errorMessage(error)}`] };
  }
  if (!Array.isArray(value)) {
    return { endpoints: [], errors: [`${path} must contain an array`] };
  }

  const endpoints: StrataEndpoint[] = [];
  const errors: string[] = [];
  const providers = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const entry = value[index] as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.provider !== "string" || !entry.provider.trim()
      || typeof entry.url !== "string" || typeof entry.key !== "string" || !entry.key.trim()) {
      errors.push(`${path}: entry ${index}: expected { provider, url, key }`);
      continue;
    }
    if (providers.has(entry.provider)) {
      errors.push(`${path}: entry ${index}: duplicate provider ${entry.provider}`);
      continue;
    }
    try {
      const url = normalizeBaseUrl(entry.url);
      providers.add(entry.provider);
      endpoints.push({ provider: entry.provider, url, key: entry.key.trim() });
    } catch (error) {
      errors.push(`${path}: entry ${index}: ${errorMessage(error)}`);
    }
  }
  return { endpoints, errors };
}

function writeAtomic(path: string, contents: string): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* best effort cleanup */ }
    throw new Error(`Could not save ${path}: ${errorMessage(error)}`);
  }
}

function writeEndpoints(endpoints: StrataEndpoint[]): void {
  writeAtomic(endpointsPath(), `${JSON.stringify(endpoints, null, 2)}\n`);
}

function isChatModel(model: StrataApiModel): boolean {
  if (model.type !== undefined && model.type !== "chat" && model.type !== "model") return false;
  const output = Array.isArray(model.architecture?.output_modalities) ? model.architecture.output_modalities : undefined;
  return output === undefined || output.includes("text");
}

function toPiModel(model: StrataApiModel): ProviderModelConfig {
  const input: ("text" | "image")[] = Array.isArray(model.architecture?.input_modalities) && model.architecture.input_modalities.includes("image")
    ? ["text", "image"]
    : ["text"];
  const contextWindow = model.context_length ?? model.max_context_length ?? model.max_model_len ?? 128000;
  const outputLimit = model.limit?.output ?? 16384;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || !Number.isFinite(outputLimit) || outputLimit <= 0) {
    throw new Error(`Strata model ${model.id} has invalid context or output limits`);
  }
  return {
    id: model.id,
    name: model.id,
    api: "openai-completions",
    input,
    // Strata /models omits reasoning capability; preserve the prior default unless a flag is supplied.
    reasoning: typeof model.reasoning === "boolean" ? model.reasoning : typeof model.supports_reasoning === "boolean" ? model.supports_reasoning : true,
    contextWindow,
    maxTokens: Math.min(outputLimit, contextWindow),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

type PiModel = ProviderModelConfig;

function literalApiKey(key: string): string {
  // A callback is required: "$$" in a replacement string inserts one dollar.
  return key.replaceAll("$", () => "$$").replace(/^!/, "$!");
}

async function fetchEndpointModels(
  endpoint: StrataEndpoint,
  key: string,
  baseUrl = endpoint.url,
  signal?: AbortSignal,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<PiModel[]> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`Strata provider ${endpoint.provider} returned HTTP ${response.status}`);
  const payload = await response.json() as { data?: unknown };
  if (!Array.isArray(payload.data)) {
    throw new Error(`Strata provider ${endpoint.provider} returned an invalid /models response`);
  }
  const models: StrataApiModel[] = [];
  for (let index = 0; index < payload.data.length; index++) {
    const entry = payload.data[index] as StrataApiModel | null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
      throw new Error(`Strata provider ${endpoint.provider} returned an invalid model at index ${index}`);
    }
    models.push(entry);
  }
  return models.filter(isChatModel).map(toPiModel);
}

function registerEndpoint(pi: ExtensionAPI, endpoint: StrataEndpoint, initialModels: PiModel[] = []): void {
  // No persisted catalog is written here; offline --list-models has no Strata entries.
  let currentModels = initialModels;
  pi.registerProvider(endpoint.provider, {
    name: endpoint.provider,
    baseUrl: endpoint.url,
    apiKey: literalApiKey(endpoint.key),
    api: "openai-completions",
    models: currentModels,
    async refreshModels(context) {
      if (!context.allowNetwork) return currentModels;
      const models = await fetchEndpointModels(endpoint, endpoint.key, context.baseUrl ?? endpoint.url, context.signal, REFRESH_TIMEOUT_MS);
      currentModels = models;
      return models;
    },
  });
}

export default function (pi: ExtensionAPI): void {
  const { endpoints, errors: configErrors } = readEndpoints();
  const registrationErrors: string[] = [];
  for (const endpoint of endpoints) {
    try {
      registerEndpoint(pi, endpoint);
    } catch (error) {
      registrationErrors.push(`${endpoint.provider}: ${errorMessage(error)}`);
    }
  }

  let activeRefresh: AbortController | undefined;
  pi.on("session_start", (_event, ctx) => {
    activeRefresh?.abort();
    activeRefresh = undefined;
    ctx.ui.setStatus("strata", undefined);
    for (const error of [...configErrors, ...registrationErrors]) {
      ctx.ui.notify(`strata: ${error}`, "error");
    }
    if (endpoints.length === 0) return;

    const controller = new AbortController();
    activeRefresh = controller;
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
    ctx.ui.setStatus("strata", "Discovering models...");
    void (async () => {
      try {
        const result = await ctx.modelRegistry.refresh({
          providers: endpoints.map((endpoint) => endpoint.provider),
          signal,
        });
        for (const [provider, error] of result.errors) {
          ctx.ui.notify(`Strata provider ${provider}: ${error.message}`, "error");
        }
      } catch (error) {
        ctx.ui.notify(`Strata model refresh failed: ${errorMessage(error)}`, "error");
      } finally {
        clearTimeout(timeout);
        if (activeRefresh === controller) {
          activeRefresh = undefined;
          ctx.ui.setStatus("strata", undefined);
        }
      }
    })();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    activeRefresh?.abort();
    activeRefresh = undefined;
    ctx.ui.setStatus("strata", undefined);
  });

  pi.registerCommand("strata-setup", {
    description: "Add or update a local or remote Strata endpoint",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      try {
        if (configErrors.length > 0) {
          const confirmed = await ctx.ui.confirm(
            "Reset Strata endpoint config?",
            `The file ${endpointsPath()} contains invalid entries. Overwrite it with valid entries and the new endpoint?`,
          );
          if (!confirmed) return;
        }
        const existing = endpoints.find((entry) => entry.provider === "strata-local") ?? endpoints[0];
        const providerInput = await ctx.ui.editor("Strata provider ID:", existing?.provider ?? "strata-local");
        if (providerInput === undefined) return;
        const provider = providerInput.trim();
        if (!isProviderId(provider)) {
          ctx.ui.notify("Provider ID may contain letters, numbers, spaces, underscores, and hyphens", "error");
          return;
        }
        const urlInput = await ctx.ui.editor("Strata base URL:", existing?.url ?? "127.0.0.1:8080/v1");
        if (urlInput === undefined) return;
        let url: string;
        try {
          url = normalizeBaseUrl(urlInput);
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : "Invalid Strata URL", "error");
          return;
        }
        const key = await ctx.ui.input("API key (required for this endpoint):");
        if (key === undefined) return;
        const normalizedKey = key.trim();
        if (!normalizedKey) {
          ctx.ui.notify("API key is required", "error");
          return;
        }
        const endpoint = { provider, url, key: normalizedKey };
        const updated = [...endpoints];
        const index = updated.findIndex((entry) => entry.provider === provider);
        if (index >= 0) updated[index] = endpoint;
        else updated.push(endpoint);

        ctx.ui.setStatus("strata-setup", `Discovering models at ${url}...`);
        let models: PiModel[] = [];
        let discoveryError: string | undefined;
        try {
          models = await fetchEndpointModels(endpoint, normalizedKey, url, ctx.signal);
        } catch (error) {
          discoveryError = errorMessage(error);
        }

        const path = endpointsPath();
        let previousContents: string | undefined;
        try {
          previousContents = existsSync(path) ? readFileSync(path, "utf8") : undefined;
          writeEndpoints(updated);
        } catch (error) {
          ctx.ui.notify(errorMessage(error), "error");
          return;
        }
        const keepExistingProvider =
          discoveryError !== undefined && index >= 0 && ctx.modelRegistry.getProvider(provider) !== undefined;
        if (!keepExistingProvider) {
          try {
            registerEndpoint(pi, endpoint, models);
            for (let errorIndex = registrationErrors.length - 1; errorIndex >= 0; errorIndex--) {
              if (registrationErrors[errorIndex].startsWith(`${provider}: `)) registrationErrors.splice(errorIndex, 1);
            }
          } catch (error) {
            let rollbackError: string | undefined;
            try {
              if (previousContents === undefined) unlinkSync(path);
              else writeAtomic(path, previousContents);
            } catch (rollback) {
              rollbackError = errorMessage(rollback);
            }
            const message = `Could not register Strata provider ${provider}: ${errorMessage(error)}${rollbackError ? `; rollback failed: ${rollbackError}` : ""}`;
            ctx.ui.notify(message, "error");
            return;
          }
        }
        endpoints.splice(0, endpoints.length, ...updated);
        configErrors.length = 0;
        let message: string;
        if (discoveryError) {
          const retry = keepExistingProvider
            ? "The existing provider registration was kept; endpoint changes apply on the next session start."
            : "Models will retry at the next session start.";
          message = `Saved ${provider}, but discovery failed: ${discoveryError}. ${retry}`;
        } else {
          const noun = models.length === 1 ? "model" : "models";
          message = `Connected to ${url}: ${models.length} ${noun} discovered`;
        }
        ctx.ui.notify(message, discoveryError ? "error" : "info");
      } finally {
        ctx.ui.setStatus("strata-setup", undefined);
      }
    },
  });
}
