/**
 * Provider registry — the provider-keyed egress map for the orchestrator's LLM
 * proxy.
 *
 * CA-1 / shared substrate (Stage I). This is the "provider-PLUGGABLE egress, not
 * an OpenRouter-shaped pipe" leg of the agent-subject control surface. The
 * orchestrator's `handleLlmRequest` (the host-mediated LLM proxy) dispatches on
 * the `provider` carried per-request by the worker's resolved model, looking up
 * the egress `{ baseUrl, keyEnv }` here. An UNKNOWN provider is the only 400.
 *
 * Note on baseUrl: Pi's own catalog (`getModel(provider, id)`) already stamps the
 * correct `baseUrl` onto the resolved model (verified: deepseek →
 * https://api.deepseek.com, openrouter → https://openrouter.ai/api/v1), and Pi's
 * `streamSimple` uses `model.baseUrl`. So this registry's `baseUrl` is the
 * AUTHORITATIVE proxy-side value (used for the orchestrator's own routing/logging
 * and as the egress contract); it is intentionally identical to Pi's catalog so
 * the two never disagree. `keyEnv` is the load-bearing field: it tells the proxy
 * WHICH env var holds the key for that provider (DEEPSEEK_API_KEY vs
 * OPENROUTER_API_KEY), which is exactly what the old hardcoded-OpenRouter egress
 * got wrong for a deepseek model.
 *
 * PURE / no-import: declares data + two pure lookups. No Pi, no I/O, no network.
 */

/**
 * How the host finds the credential for a provider. `environment`: the first of `keyEnv`, then `fallbackKeyEnvs`, that
 * is set. `none`: a keyless local server (llama.cpp, LM Studio); the egress sends a fixed placeholder so the
 * OpenAI-compatible client has something to put in its Authorization header, and the server ignores it.
 */
export type ProviderCredentialBinding =
	| { readonly kind: "environment"; readonly keyEnv: string; readonly fallbackKeyEnvs?: readonly string[] }
	| { readonly kind: "none" };

/** The wire API the host's egress speaks to a provider. Host-owned, like `baseUrl`: a worker never chooses it. */
export type ProviderApi = "openai-completions" | "anthropic-messages";

/** One provider's egress contract: where to send, in which API, and how the host resolves credentials. */
export interface ProviderEntry {
	/** The provider's API base URL (matches Pi's catalog baseUrl for that provider). */
	readonly baseUrl: string;
	/**
	 * An environment variable that, when set, replaces `baseUrl` (a local server's address is the operator's choice,
	 * never a constant). Only local providers take one: a hosted provider's address is part of the egress contract.
	 */
	readonly baseUrlEnv?: string;
	readonly api: ProviderApi;
	readonly credential: ProviderCredentialBinding;
	/** Compatibility/readability alias for environment-backed providers. */
	readonly keyEnv?: string;
	/**
	 * The person runs this model on their own hardware: no Sophia provider spend, so no price, no markup and no credit
	 * gate. Token testimony and the runtime's token ceilings still apply.
	 */
	readonly local?: boolean;
}

/** The placeholder bearer a keyless local server receives. */
export const LOCAL_PROVIDER_PLACEHOLDER_KEY = "local-no-key";

/**
 * The known providers' egress contracts. KEYED BY PROVIDER. This is the registry
 * the orchestrator dispatches over: a provider present here is routed to its
 * `baseUrl` with its credential; a provider absent here is rejected (400/unknown).
 *
 * Mirrors Pi's `env-api-keys.js` mapping for the providers choreograph speaks
 * (deepseek → DEEPSEEK_API_KEY, openrouter → OPENROUTER_API_KEY) so the proxy's
 * key resolution and Pi's internal `getEnvApiKey` never disagree.
 */
export const PROVIDER_REGISTRY: Record<string, ProviderEntry> = {
	openrouter: {
		baseUrl: "https://openrouter.ai/api/v1",
		api: "openai-completions",
		credential: { kind: "environment", keyEnv: "OPENROUTER_API_KEY" },
		keyEnv: "OPENROUTER_API_KEY",
	},
	deepseek: {
		baseUrl: "https://api.deepseek.com",
		api: "openai-completions",
		credential: { kind: "environment", keyEnv: "DEEPSEEK_API_KEY" },
		keyEnv: "DEEPSEEK_API_KEY",
	},
	// Local inference through LM Studio's OpenAI-compatible server. The default is the Lima dev VM's name for the
	// host Mac (`host.lima.internal`); `LMSTUDIO_BASE_URL` points it anywhere else. Keyless: LM Studio ignores the
	// bearer.
	lmstudio: {
		baseUrl: "http://host.lima.internal:1234/v1",
		baseUrlEnv: "LMSTUDIO_BASE_URL",
		api: "openai-completions",
		credential: { kind: "none" },
		local: true,
	},
	// Local inference through llama.cpp's `llama-server` (OpenAI-compatible, `/v1`). `LLAMA_BASE_URL` is the same
	// variable Pi's own llama.cpp provider reads. Keyless unless the server was started with `--api-key`, which this
	// host does not support yet.
	llamacpp: {
		baseUrl: "http://127.0.0.1:8080/v1",
		baseUrlEnv: "LLAMA_BASE_URL",
		api: "openai-completions",
		credential: { kind: "none" },
		local: true,
	},
	// Anthropic first-party, through the Messages API (never an OpenAI-compatible shim). The credential is a Claude
	// Console API key (`ANTHROPIC_API_KEY`). `ANTHROPIC_OAUTH_TOKEN` is still read when no key is set, so hosts
	// configured before keys were supported keep working.
	anthropic: {
		baseUrl: "https://api.anthropic.com",
		api: "anthropic-messages",
		credential: { kind: "environment", keyEnv: "ANTHROPIC_API_KEY", fallbackKeyEnvs: ["ANTHROPIC_OAUTH_TOKEN"] },
		keyEnv: "ANTHROPIC_API_KEY",
	},
};

/** True iff `p` is a provider the egress can route (present in the registry). */
export function isKnownProvider(p: string): boolean {
	return Object.hasOwn(PROVIDER_REGISTRY, p);
}

/** True iff `p` is a known provider the person runs on their own hardware (unpriced, never credit-gated). */
export function isLocalProvider(p: string): boolean {
	return isKnownProvider(p) && PROVIDER_REGISTRY[p].local === true;
}

/**
 * The egress contract for `p`, or `undefined` when `p` is not a known provider. A local provider's `baseUrl` is
 * replaced by its `baseUrlEnv` when that is set (trailing slashes dropped); every other field is the registry's.
 */
export function resolveProviderEntry(p: string, env: NodeJS.ProcessEnv = process.env): ProviderEntry | undefined {
	if (!isKnownProvider(p)) return undefined;
	const entry = PROVIDER_REGISTRY[p];
	const override = entry.baseUrlEnv ? env[entry.baseUrlEnv]?.trim().replace(/\/+$/, "") : undefined;
	return override ? { ...entry, baseUrl: override } : entry;
}

/** Every environment variable that can hold a provider credential (the sandbox scrubs all of them). */
export function providerCredentialEnvNames(): string[] {
	return Object.values(PROVIDER_REGISTRY).flatMap((entry) =>
		entry.credential.kind === "environment"
			? [entry.credential.keyEnv, ...(entry.credential.fallbackKeyEnvs ?? [])]
			: [],
	);
}

/**
 * The credential the egress sends for `entry`: the first set variable of an `environment` binding, the placeholder
 * for a keyless local server, or `undefined` when an `environment` binding has nothing set.
 */
export function providerApiKey(entry: ProviderEntry, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (entry.credential.kind === "none") return LOCAL_PROVIDER_PLACEHOLDER_KEY;
	for (const name of [entry.credential.keyEnv, ...(entry.credential.fallbackKeyEnvs ?? [])]) {
		const value = env[name];
		if (value) return value;
	}
	return undefined;
}
