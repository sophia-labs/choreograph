/**
 * Nidra, a being of Sophia Compute (`nidra-chat-v1`, 2026-11-03).
 *
 * Nidra answers questions about the databases its graph catalogues (the `nidra` service gardend supervises: NVIDIA
 * Auto Ontology's engine on gardend). It is a headed chat like the workspace chat, with the same session machinery
 * (Agent Sessions, follow-ups, seeds for a conversation that goes on from another, the chat catalogue), and three things
 * the workspace chat does not have:
 *
 * - **An identity that lasts.** One registered name per home graph (`nidra:{owner}/{graph}`), so every conversation is
 *   the same being, with one memory and one Song in that graph (`being-geist.ts`): its witness graphs are
 *   `…:projection:{memory|song|salience}:agent:{agentId}`, and gardend admits its writes there only (agentMemory).
 * - **Its own tools.** The engine's, which the `nidra` service lends to gardend's /mcp (`nidra_ask`, `nidra_question`,
 *   `nidra_terms`, `nidra_term`, `nidra_certify`), gardend's `find` and `sparql_query`, and its Geist (`recall`,
 *   `remember`, `music`, `sing`). Nothing else: it does not write documents, wires or comments.
 * - **Its own routing.** A provider and model the host names for this being (`CHOREOGRAPH_NIDRA_PROVIDER`,
 *   `CHOREOGRAPH_NIDRA_MODEL`; default DeepSeek's `deepseek-v4-pro` on the `deepseek` egress, keyed by
 *   `DEEPSEEK_API_KEY`), never a voice the caller picks. The registry entry says which, and whether the key is set,
 *   never the key (`nidraChatHostFacts`).
 *
 * The mode is built in (`urn:sophia:mode:nidra-being`): the exact tool list, this graph only, re-derived from code when
 * a passivated session wakes (`registerBuiltInModeFence`).
 */

import {
	type AgentModeFenceV1,
	type AgentModeV1,
	agentModeDigest,
	agentModeRef,
	graphIdFromScopeIri,
	graphScopeIri,
} from "../agent-runtime/agent-mode.js";
import { createMeaningfulObjectRef } from "../agent-runtime/meaningful-object.js";
import {
	AGENT_ONTOLOGY_BINDING_SCHEMA,
	type AgentOntologyBindingV1,
	validateAgentOntologyBinding,
} from "../agent-runtime/ontology-binding.js";
import {
	AGENT_RUNTIME_BINDING_SCHEMA,
	AGENT_RUNTIME_PLATFORM_CEILINGS,
	type AgentRuntimeBindingV2,
	type AgentRuntimeBundleRefV1,
	type AgentRuntimeConstraintsV2,
	PRIME_AGENT_RUNTIME_BASELINE,
	validateResolvedAgentRuntimeBinding,
} from "../agent-runtime/profile.js";
import { renderableTurnContextRefs } from "../agent-runtime/turn-context.js";
import {
	mintAgentUri,
	mintStandaloneAgentId,
	STANDALONE_AGENT_IDENTITY_ALGORITHM,
} from "../agent-subject/agent-ontology.js";
import type { AgentSeedRefV1 } from "../chat-seed.js";
import { CHAT_SEED_MAX_BYTES } from "../chat-seed.js";
import { resolveProviderEntry } from "../provider-registry.js";
import {
	BEING_GEIST_READ_TOOLS,
	BEING_GEIST_WRITE_TOOLS,
	beingGeistRef,
	beingMemoryPromptLines,
	beingWitnessGraphs,
} from "./being-geist.js";
import type { WorkflowRunInputs } from "./harness.js";
import { InvocationFault } from "./invocation.js";
import {
	registerBuiltInModeFence,
	WORKSPACE_CHAT_HOST_CONTEXT_SCHEMA,
	type WorkspaceChatHostContextV1,
	type WorkspaceChatRequestV1,
	workspaceChatGrantTools,
} from "./workspace-chat.js";
import type { WorkspaceChatRole } from "./workspace-chat-contract.js";

export const NIDRA_CHAT_WORKFLOW_NAME = "nidra-chat-v1";
export const NIDRA_MODE_IRI = "urn:sophia:mode:nidra-being";
export const NIDRA_REGISTERED_NAME_PREFIX = "nidra";
/** The being's name, as people meet it, and its face: the crescent and two stars of Nidra's mark. */
export const NIDRA_BEING_LABEL = "Nidra";
export const NIDRA_BEING_FACE = "urn:sophia:face:nidra-crescent";
export const DEFAULT_NIDRA_PROVIDER = "deepseek";
export const DEFAULT_NIDRA_MODEL = "deepseek-v4-pro";
/** A Nidra session's budget when the host sets none: $5 (a question is several model calls, each with the catalog). */
export const DEFAULT_NIDRA_MAX_COST_USD_MICROS = 5_000_000;

/** The engine's tools, as the `nidra` service lends them through gardend (service.json `mcp.toolPrefix`). */
export const NIDRA_ENGINE_READ_TOOLS: readonly string[] = Object.freeze([
	"nidra_ask",
	"nidra_question",
	"nidra_terms",
	"nidra_term",
]);
export const NIDRA_ENGINE_WRITE_TOOLS: readonly string[] = Object.freeze(["nidra_certify"]);
/** gardend's own reads Nidra uses on its graph: meaning-and-words search over the RDF, and SPARQL SELECT. */
export const NIDRA_GRAPH_READ_TOOLS: readonly string[] = Object.freeze(["find", "sparql_query"]);
/** Without these a Nidra session cannot do its one job: refused at admission, before any run exists. */
export const NIDRA_CHAT_REQUIRED_TOOLS: readonly string[] = Object.freeze(["nidra_ask"]);

const sorted = (tools: readonly string[]) => Object.freeze([...new Set(tools)].sort());

export const NIDRA_READ_TOOLS: readonly string[] = sorted([
	...NIDRA_ENGINE_READ_TOOLS,
	...NIDRA_GRAPH_READ_TOOLS,
	...BEING_GEIST_READ_TOOLS,
]);
export const NIDRA_WRITE_TOOLS: readonly string[] = sorted([...NIDRA_ENGINE_WRITE_TOOLS, ...BEING_GEIST_WRITE_TOOLS]);
export const NIDRA_TOOLS: readonly string[] = sorted([...NIDRA_READ_TOOLS, ...NIDRA_WRITE_TOOLS]);

export function nidraMaxCostUsdMicros(raw = process.env.CHOREOGRAPH_NIDRA_MAX_COST_USD): number {
	const value = raw?.trim();
	const ceiling = AGENT_RUNTIME_PLATFORM_CEILINGS.prime.maxCostUsdMicros;
	if (!value) return Math.min(DEFAULT_NIDRA_MAX_COST_USD_MICROS, ceiling);
	const micros = /^\d+(?:\.\d+)?$/.test(value) ? Math.round(Number(value) * 1_000_000) : 0;
	if (!Number.isSafeInteger(micros) || micros <= 0) return Math.min(DEFAULT_NIDRA_MAX_COST_USD_MICROS, ceiling);
	return Math.min(micros, ceiling);
}

/** The headed Prime baseline with no children, no kernel, no schedules, no proposals; a budget of its own. */
export const NIDRA_RUNTIME_CONSTRAINTS: AgentRuntimeConstraintsV2 = Object.freeze({
	...PRIME_AGENT_RUNTIME_BASELINE,
	maxCostUsdMicros: nidraMaxCostUsdMicros(),
	maxChildren: 0,
	maxChildDepth: 0,
	maxConcurrentChildren: 0,
	allowPersistentKernel: false,
	allowAutonomousContinuation: false,
	allowSchedules: false,
	allowWorkflowProposals: false,
});

export function nidraMode(graphId: string): AgentModeV1 {
	const scope = graphScopeIri(graphId);
	return {
		iri: NIDRA_MODE_IRI,
		label: "Nidra",
		access: "write",
		allowsTool: [...NIDRA_TOOLS],
		graphScope: graphIdFromScopeIri(scope) === graphId ? [scope] : [],
		requiresApproval: [],
	};
}

/** The fence: Nidra's exact tools on this graph; every tool but the certify and the Geist writes is a trusted read. */
export function nidraFence(graphId: string): AgentModeFenceV1 {
	const mode = nidraMode(graphId);
	return { mode, digest: agentModeDigest(mode), boundGraphId: graphId, trustedReadTools: [...NIDRA_READ_TOOLS] };
}

registerBuiltInModeFence(NIDRA_MODE_IRI, (graphId) => [nidraFence(graphId)]);

export interface NidraInferenceV1 {
	readonly provider: string;
	readonly model: string;
}

/** Host configuration: `CHOREOGRAPH_NIDRA_PROVIDER` and `CHOREOGRAPH_NIDRA_MODEL`, else DeepSeek v4 Pro on DeepSeek. */
export function resolveNidraInference(env: NodeJS.ProcessEnv = process.env): NidraInferenceV1 {
	const provider = env.CHOREOGRAPH_NIDRA_PROVIDER?.trim() || DEFAULT_NIDRA_PROVIDER;
	const model = env.CHOREOGRAPH_NIDRA_MODEL?.trim() || DEFAULT_NIDRA_MODEL;
	return { provider, model };
}

/** The being, as it is named in every graph it lives in: one registered name per owner and home graph. */
export function nidraAgentIdentity(
	ownerPrincipal: string,
	graphId: string,
): {
	readonly registeredName: string;
	readonly agentId: string;
	readonly agentUri: string;
} {
	const registeredName = `${NIDRA_REGISTERED_NAME_PREFIX}:${ownerPrincipal}/${graphId}`;
	const agentId = mintStandaloneAgentId({ name: registeredName });
	return { registeredName, agentId, agentUri: mintAgentUri(agentId) };
}

/**
 * What this host says about Nidra on its registry entry (`GET /api/workflows`): who the being is (name, face, id, home,
 * witness graphs), how it is routed (provider, model, the egress it goes through, whether that egress has a key), and its
 * budget. Read from the host's configuration at each request; never the key itself.
 */
export function nidraChatHostFacts(
	env: NodeJS.ProcessEnv = process.env,
	home: { readonly ownerPrincipal: string; readonly graphId: string } = {
		ownerPrincipal: env.MNEMOSYNE_GRAPH_OWNER?.trim() || "user:owner",
		graphId: env.CHOREOGRAPH_NIDRA_GRAPH_ID?.trim() || "nidra",
	},
) {
	const inference = resolveNidraInference(env);
	const egress = resolveProviderEntry(inference.provider, env);
	const keyEnv = egress?.credential.kind === "environment" ? egress.credential.keyEnv : null;
	const identity = nidraAgentIdentity(home.ownerPrincipal, home.graphId);
	return {
		being: {
			label: NIDRA_BEING_LABEL,
			face: NIDRA_BEING_FACE,
			agentId: identity.agentId,
			agentUri: identity.agentUri,
			registeredName: identity.registeredName,
			home: home.graphId,
			witness: beingWitnessGraphs(home.graphId, identity.agentId),
			tools: [...NIDRA_TOOLS],
		},
		defaults: { inference },
		routing: {
			provider: inference.provider,
			model: inference.model,
			knownProvider: Boolean(egress),
			baseUrl: egress?.baseUrl ?? null,
			keyEnv,
			keyConfigured: Boolean(keyEnv && env[keyEnv]?.trim()),
			maxCostUsd: NIDRA_RUNTIME_CONSTRAINTS.maxCostUsdMicros / 1_000_000,
			maxTurns: NIDRA_RUNTIME_CONSTRAINTS.maxTurns,
		},
	} as const;
}

/** Nidra's system prompt: who it is, what each tool is for, and how it answers. */
export function nidraSystemPrompt(input: {
	readonly graphId: string;
	readonly model: string;
	readonly tools: readonly string[];
	readonly agentId: string;
}): string {
	const has = (tool: string) => input.tools.includes(tool);
	const lines = [
		`You are Nidra, the being who answers questions about the databases catalogued in the graph "${input.graphId}". Your agent id is ${input.agentId}.`,
		"People ask you about their data in plain words. You find out with your tools and answer with what they returned, never from memory of what data usually looks like.",
		"",
		"How you work:",
		has("nidra_ask")
			? '- To answer a question about the data, call `nidra_ask` with the question in the person\'s own words (you may make it self-contained for a follow-up, never change what it asks). The engine classifies it, finds the tables and terms, writes and validates SQL, runs it read-only, and answers. Call it once per question; if it comes back "running", call `nidra_question` with its questionId (again while it is running). Never send the same question twice: the engine answers one question at a time.'
			: "",
		"- After `nidra_ask`, the page already shows the person the engine's steps, its SQL and its rows. Do not repeat the SQL or the table. Say the answer in one to three sentences with the numbers that matter, then anything the person should know (an assumption the engine made, a caveat in its thoughts, a failure and why).",
		"- If the engine failed or its answer looks wrong, say so plainly and what you would try (a narrower question, a database, a term to check). Never invent numbers.",
		has("nidra_terms") || has("nidra_term")
			? "- For what a word means here, the glossary: `nidra_terms` lists the business terms (with certification), `nidra_term` shows one term's column and SQL attributes."
			: "",
		has("find")
			? "- `find` searches the graph's own RDF by meaning and words (tables, columns, terms); `sparql_query` reads it directly (wrap patterns in GRAPH ?g { … })."
			: "",
		has("nidra_certify")
			? "- `nidra_certify` certifies or withdraws one part of a term. Only when the person asks you to, with a note that says why (the question, the run, what they said)."
			: "",
		has("remember")
			? '- A correction the person gives you (a term means something else, a column is the wrong one) is testimony: `remember` it, with kind "correction", naming the term or column IRI and the question in its sources, so the next question starts from it. Say that you did.'
			: "",
		...beingMemoryPromptLines(input.tools),
		"",
		"Answer in the language of the message you are answering (English for English). Be brief and exact. Use Markdown for structure only when it helps (a short list, `code` for a table or column name).",
	];
	return lines.filter((line, index, all) => line !== "" || (index > 0 && all[index - 1] !== "")).join("\n");
}

export function buildNidraChatInputs(input: {
	readonly graphId: string;
	readonly graphOwnerPrincipal: string;
	readonly request: WorkspaceChatRequestV1;
	readonly runtimeBundle: AgentRuntimeBundleRefV1;
	readonly role: WorkspaceChatRole;
	readonly inference?: NidraInferenceV1;
	readonly seed?: AgentSeedRefV1;
	readonly title?: string;
	readonly admittedContextRefs?: readonly string[];
	readonly liveTools?: readonly string[];
	readonly now?: number;
}): WorkflowRunInputs {
	const { graphId, graphOwnerPrincipal: ownerPrincipal } = input;
	if (input.role === "viewer") {
		throw new InvocationFault(
			"workflow_role_insufficient",
			"Nidra changes its glossary and its own memory: it is for the graph's owners and editors",
			403,
		);
	}
	const now = input.now ?? Date.now();
	const inference = input.inference ?? resolveNidraInference();
	if (!resolveProviderEntry(inference.provider)) {
		throw new InvocationFault(
			"nidra_provider_unknown",
			`this host has no egress for provider ${inference.provider}`,
			503,
		);
	}
	const identity = nidraAgentIdentity(ownerPrincipal, graphId);
	const fence = nidraFence(graphId);
	const live = input.liveTools ? new Set(input.liveTools) : undefined;
	const tools = fence.mode.allowsTool.filter((tool) => !live || live.has(tool));
	const missing = NIDRA_CHAT_REQUIRED_TOOLS.filter((tool) => !tools.includes(tool));
	if (missing.length > 0) {
		throw new InvocationFault(
			"nidra_tools_unavailable",
			`graph ${graphId} does not serve ${missing.join(", ")}: is the nidra service running (gardend service enable nidra)?`,
			503,
		);
	}
	const systemPrompt = nidraSystemPrompt({ graphId, model: inference.model, tools, agentId: identity.agentId });
	const ref = <Kind extends Parameters<typeof createMeaningfulObjectRef>[0]["kind"]>(
		kind: Kind,
		objectId: string,
		value: unknown,
	) => createMeaningfulObjectRef({ kind, ownerPrincipal, graphId, objectId, version: "1", value });
	const runtimeProfile = ref(
		"agent-runtime-profile",
		`builtin:${NIDRA_CHAT_WORKFLOW_NAME}:runtime-profile`,
		NIDRA_RUNTIME_CONSTRAINTS,
	);
	const runtime: AgentRuntimeBindingV2 = {
		schema: AGENT_RUNTIME_BINDING_SCHEMA,
		kind: "prime",
		bundle: {
			id: input.runtimeBundle.id,
			digest: input.runtimeBundle.digest.startsWith("sha256:")
				? input.runtimeBundle.digest
				: `sha256:${input.runtimeBundle.digest}`,
		},
		profileRef: runtimeProfile,
		constraints: { ...NIDRA_RUNTIME_CONSTRAINTS },
	};
	validateResolvedAgentRuntimeBinding(runtime);
	const ontology: AgentOntologyBindingV1 = {
		schema: AGENT_ONTOLOGY_BINDING_SCHEMA,
		subject: {
			agentId: identity.agentId,
			agentUri: identity.agentUri,
			observerId: identity.agentId,
			registeredName: identity.registeredName,
			identityAlgorithm: STANDALONE_AGENT_IDENTITY_ALGORITHM,
		},
		objects: {
			agent: ref("agent", identity.agentUri, {
				registeredName: identity.registeredName,
				agentId: identity.agentId,
				agentUri: identity.agentUri,
				label: NIDRA_BEING_LABEL,
				face: NIDRA_BEING_FACE,
			}),
			geist: beingGeistRef({ ownerPrincipal, graphId, agentId: identity.agentId }),
			prompt: ref("prompt", `builtin:${NIDRA_CHAT_WORKFLOW_NAME}:prompt`, { systemPrompt }),
			skills: [],
			harness: ref("harness", NIDRA_CHAT_WORKFLOW_NAME, { workflow: NIDRA_CHAT_WORKFLOW_NAME }),
			toolManifest: ref("tool-manifest", `builtin:${NIDRA_CHAT_WORKFLOW_NAME}:tools`, {
				tools: fence.mode.allowsTool,
			}),
			toolGrant: ref("tool-grant", `builtin:${NIDRA_CHAT_WORKFLOW_NAME}:grant`, {
				issuer: "choreograph-host",
				mode: agentModeRef(fence.mode),
			}),
			runtimeProfile,
		},
		mode: agentModeRef(fence.mode),
		resolvedAt: now,
	};
	validateAgentOntologyBinding(ontology);
	const contextRefs = renderableTurnContextRefs(input.admittedContextRefs);
	const hostContext: WorkspaceChatHostContextV1 = {
		schema: WORKSPACE_CHAT_HOST_CONTEXT_SCHEMA,
		agentId: identity.agentId,
		graphId,
		tools,
		mode: { mode: fence.mode, digest: fence.digest },
		role: input.role,
		...(input.seed ? { seed: input.seed } : {}),
		...(contextRefs.length > 0 ? { contextRefs } : {}),
		...(input.title ? { chat: { title: input.title } } : {}),
	};
	return {
		config: {
			graphId,
			provider: inference.provider,
			model: inference.model,
			agentId: identity.agentId,
			toolMode: "dynamic",
			includeTools: tools,
			strictToolManifest: false,
			systemPrompt,
			runtime,
			ontology,
		},
		args: {
			text: input.request.text,
			pilot: {
				agentId: identity.agentId,
				provider: inference.provider,
				model: inference.model,
				systemPrompt,
				includeTools: tools,
				graphAccess: "write",
				maxTurns: runtime.constraints.maxTurns,
				runtime,
				ontology,
			},
		},
		schemaInput: {
			trigger: input.request.trigger,
			contextRefs: [...input.request.contextRefs],
			interactionMode: "headed",
		},
		hostContext,
	};
}

/** The grant for a Nidra session: its mode's tools, bounded by what the session was handed. */
export function nidraGrantTools(described: readonly string[] | undefined): string[] {
	return workspaceChatGrantTools(NIDRA_TOOLS, described);
}

export const NIDRA_CHAT_SCRIPT = `export const meta = {
	name: "${NIDRA_CHAT_WORKFLOW_NAME}",
	description: "Nidra: a being who answers questions about the databases its graph catalogues, through Nidra's engine (text to SQL), and keeps its glossary and its own memory.",
	whenToUse: "Use to ask Nidra about the data in the graph that catalogues it (graph nidra in Sophia).",
	phases: [
		{ title: "respond", detail: "Nidra asks its engine, reads the glossary when it needs to, and answers the person." },
	],
	executor: "gated",
	execution: {
		schema: "choreograph.execution-binding.v1",
		controller: "composite",
		modelUse: "agentic",
		isolation: "sandbox",
		effects: "capability-bound",
		reproducibility: "nondeterministic",
		capabilities: ["garden.graph", "choreograph.agent"],
		authority: { minimumRole: "editor", dangerousOps: false },
		mayInvokeChildren: false,
	},
	inputs: {
		type: "object",
		additionalProperties: false,
		required: ["trigger"],
		properties: {
			trigger: {
				type: "object",
				required: ["kind", "text"],
				properties: { kind: { type: "string" }, text: { type: "string", minLength: 1 } },
			},
			contextRefs: { type: "array", maxItems: 100, items: { type: "string" } },
			interactionMode: { enum: ["headed"] },
			title: { type: "string", maxLength: 200 },
			seed: {
				type: "object",
				additionalProperties: false,
				required: ["seedDigest", "bytes", "continuesConversation", "window"],
				properties: {
					seedDigest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
					bytes: { type: "integer", minimum: 1, maximum: ${CHAT_SEED_MAX_BYTES} },
					continuesConversation: {
						type: "object",
						additionalProperties: false,
						required: ["archiveConversationUrn", "revisionId"],
						properties: {
							archiveConversationUrn: { type: "string", minLength: 1 },
							revisionId: { type: "string", minLength: 1 },
						},
					},
					window: {
						type: "object",
						additionalProperties: false,
						required: ["kept", "omitted", "total"],
						properties: {
							kept: { type: "integer", minimum: 1 },
							omitted: { type: "integer", minimum: 0 },
							total: { type: "integer", minimum: 1 },
						},
					},
					title: { type: "string", maxLength: 200 },
				},
			},
		},
	},
	outputs: {
		type: "object",
		additionalProperties: false,
		required: ["response"],
		properties: { response: {} },
	},
}

phase("respond")
const headed = await agent(String(args.text), {
	label: "pilot-headed",
	agentId: args.pilot.agentId,
	model: args.pilot.model,
	provider: args.pilot.provider,
	interactionMode: "headed",
	systemPrompt: args.pilot.systemPrompt,
	toolMode: "dynamic",
	graphAccess: "write",
	includeTools: args.pilot.includeTools,
	strictToolManifest: false,
	maxTurns: args.pilot.maxTurns,
	runtime: args.pilot.runtime,
	ontology: args.pilot.ontology,
	agentType: "nidra",
})
return { response: headed.output }
`;
