/**
 * The `graph-plan-v1` built-in: runs a workflow whose definition is a named RDF graph (`graph-plan.ts`).
 *
 * The host reads the definition graph, compiles it, and refuses unless the caller names the digest
 * of exactly that compiled plan (the person approved what they saw). Each step runs as an agent that
 * reads the graph and writes only its own memory and Song (`being-geist.ts`), with a host-bound runtime and
 * Agent Ontology, as the workspace chat's Reader does. The script
 * below is the whole interpreter; it walks data and never evaluates anything from the graph. After
 * the run, `finalizeGraphPlanRun` writes what each step produced, and what each check refused, into
 * the run's own named graph.
 *
 * Testimony with provenance (2026-10-20, plans/2026-10-20-typed-objects D5): the record names, per step, the being
 * the host cast for it (`wf:castAgent`), and per item the sitting that handed it back (`wf:sitting`, the node's
 * label). An agent that never handed back an answer that fit is recorded too (`wf:Unfit`, with the runtime's words),
 * so nothing a step was given disappears without a trace.
 *
 * Lane C2 (2026-12-02): the interpreter is `interpretGraphPlan` from `@sophia-labs/compute-core`, a plain function the
 * Cloudflare host runs too; this module hands it Choreograph's workflow context as its host (`graphPlanBody`), so the
 * script text is no longer evaluated. The text, its digest, the request, the approved-plan read, the prompts and the run
 * record are compute-core's too; what stays here binds each step to its agent (`buildGraphPlanInputs`), which reads
 * the workspace chat's Reader and this host's environment.
 */
import {
	AGENT_ONTOLOGY_BINDING_SCHEMA,
	AGENT_RUNTIME_BINDING_SCHEMA,
	type AgentOntologyBindingV1,
	type AgentRuntimeBindingV2,
	type AgentRuntimeConstraintsV2,
	agentModeRef,
	createMeaningfulObjectRef,
	GRAPH_PLAN_WORKFLOW_NAME,
	type GraphPlanInterpreterHost,
	type GraphPlanRequestV1,
	type GraphPlanRunArgs,
	type GraphPlanStepV1,
	type GraphPlanV1,
	graphPlanStepSystemPrompt,
	interpretGraphPlan,
	mintAgentUri,
	mintStandaloneAgentId,
	STANDALONE_AGENT_IDENTITY_ALGORITHM,
	stepOutputSchema,
	validateAgentOntologyBinding,
	validateResolvedAgentRuntimeBinding,
} from "@sophia-labs/compute-core";
import {
	BEING_GEIST_WRITE_TOOLS,
	beingGeistRef,
	graphPlanBeingFence,
	graphPlanBeingGraphAccess,
	graphPlanBeingTools,
} from "./being-geist.js";
import type { CompiledBody, WorkflowRunInputs } from "./harness.js";
import type { AgentOptions, WorkflowContext } from "./interpreter-primitives.js";
import { WORKSPACE_CHAT_RUNTIME_CONSTRAINTS, type WorkspaceChatInferenceV1 } from "./workspace-chat.js";

export {
	finalizeGraphPlanRun,
	GRAPH_PLAN_SCRIPT,
	GRAPH_PLAN_SCRIPT_SHA256,
	GRAPH_PLAN_WORKFLOW_NAME,
	type GraphPlanRequestV1,
	graphPlanRunGraphIri,
	loadApprovedGraphPlan,
	parseGraphPlanRequest,
	readGraphPlanHostContext,
	serializeGraphPlanRun,
	serializeGraphPlanRunTurtle,
	sourceWords,
} from "@sophia-labs/compute-core";

/**
 * The interpreter's host in Choreograph: a phase is the workflow context's `phase(title)` (the journal's
 * `phase_entered`), and a sitting is its `agent(prompt, options)`, the journaled, runtime-controlled node runner,
 * which answers the whole node result. The options are the ones the script passed, unchanged.
 */
export function workflowContextGraphPlanHost(ctx: WorkflowContext): GraphPlanInterpreterHost {
	return {
		enterPhase(phase) {
			ctx.phase(phase.title);
		},
		sit(sitting) {
			return ctx.agent(sitting.prompt, sitting.options as unknown as AgentOptions);
		},
	};
}

/** The registered body of `graph-plan-v1`: the shared interpreter over this host's workflow context. */
export const graphPlanBody: CompiledBody = (ctx, args) =>
	interpretGraphPlan(workflowContextGraphPlanHost(ctx), args as GraphPlanRunArgs);

/**
 * How long one sitting of a graph plan may take, and how many turns (2026-10-21: a clerk that read the same block two
 * dozen times held its run open; one item never needs a quarter of an hour). The rest is the workspace chat's Reader
 * profile. `CHOREOGRAPH_GRAPH_PLAN_SITTING_MINUTES` sets the wall clock; a sitting that reaches it is stopped and recorded
 * unfit ("Stopped after 5 minutes without an answer."), and the phase goes on.
 */
export const GRAPH_PLAN_SITTING_MINUTES = 5;
export const GRAPH_PLAN_SITTING_MAX_TURNS = 16;

export function graphPlanRuntimeConstraints(
	raw = process.env.CHOREOGRAPH_GRAPH_PLAN_SITTING_MINUTES,
): AgentRuntimeConstraintsV2 {
	const ceiling = WORKSPACE_CHAT_RUNTIME_CONSTRAINTS.maxWallTimeMs;
	let maxWallTimeMs = GRAPH_PLAN_SITTING_MINUTES * 60_000;
	const value = raw?.trim();
	if (value) {
		const ms = /^\d+(?:\.\d+)?$/.test(value) ? Math.round(Number(value) * 60_000) : 0;
		if (!Number.isSafeInteger(ms) || ms < 1_000) {
			console.warn(
				`[graph-plan] CHOREOGRAPH_GRAPH_PLAN_SITTING_MINUTES=${JSON.stringify(value)} is not a number of minutes; keeping ${GRAPH_PLAN_SITTING_MINUTES}`,
			);
		} else if (ms > ceiling) {
			console.warn(
				`[graph-plan] CHOREOGRAPH_GRAPH_PLAN_SITTING_MINUTES=${value} is above the Reader's ${ceiling / 60_000}; holding it there`,
			);
			maxWallTimeMs = ceiling;
		} else {
			maxWallTimeMs = ms;
		}
	}
	return Object.freeze({
		...WORKSPACE_CHAT_RUNTIME_CONSTRAINTS,
		maxTurns: Math.min(GRAPH_PLAN_SITTING_MAX_TURNS, WORKSPACE_CHAT_RUNTIME_CONSTRAINTS.maxTurns),
		maxWallTimeMs,
	});
}

export function buildGraphPlanInputs(input: {
	readonly graphId: string;
	readonly graphOwnerPrincipal: string;
	readonly request: GraphPlanRequestV1;
	readonly plan: GraphPlanV1;
	readonly digest: string;
	readonly runtimeBundle: { readonly id: string; readonly digest: string };
	readonly inference: WorkspaceChatInferenceV1;
	readonly liveTools?: readonly string[];
	readonly now?: number;
}): WorkflowRunInputs {
	const { graphId, graphOwnerPrincipal: ownerPrincipal, plan } = input;
	const now = input.now ?? Date.now();
	// Each step's being wears the Reader with its own memory (`being-geist.ts`).
	const fence = graphPlanBeingFence(graphId);
	const tools = graphPlanBeingTools().filter((tool) => !input.liveTools || input.liveTools.includes(tool));
	const ref = <Kind extends Parameters<typeof createMeaningfulObjectRef>[0]["kind"]>(
		kind: Kind,
		objectId: string,
		value: unknown,
	) => createMeaningfulObjectRef({ kind, ownerPrincipal, graphId, objectId, version: "1", value });
	const constraints = graphPlanRuntimeConstraints();
	const runtimeProfile = ref(
		"agent-runtime-profile",
		`builtin:${GRAPH_PLAN_WORKFLOW_NAME}:runtime-profile`,
		constraints,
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
		constraints: { ...constraints },
	};
	validateResolvedAgentRuntimeBinding(runtime);

	const agentFor = (step: GraphPlanStepV1) => {
		const registeredName = `${GRAPH_PLAN_WORKFLOW_NAME}:${ownerPrincipal}/${graphId}/${plan.name}/${step.id}`;
		const agentId = mintStandaloneAgentId({ name: registeredName });
		const agentUri = mintAgentUri(agentId);
		const systemPrompt = graphPlanStepSystemPrompt(plan, step, tools);
		const ontology: AgentOntologyBindingV1 = {
			schema: AGENT_ONTOLOGY_BINDING_SCHEMA,
			subject: {
				agentId,
				agentUri,
				observerId: agentId,
				registeredName,
				identityAlgorithm: STANDALONE_AGENT_IDENTITY_ALGORITHM,
			},
			objects: {
				agent: ref("agent", agentUri, { registeredName, agentId, agentUri }),
				geist: beingGeistRef({ ownerPrincipal, graphId, agentId }),
				prompt: ref("prompt", `builtin:${GRAPH_PLAN_WORKFLOW_NAME}:${step.id}:prompt`, { systemPrompt }),
				skills: [],
				harness: ref("harness", GRAPH_PLAN_WORKFLOW_NAME, {
					workflow: GRAPH_PLAN_WORKFLOW_NAME,
					plan: input.digest,
				}),
				toolManifest: ref("tool-manifest", `builtin:${GRAPH_PLAN_WORKFLOW_NAME}:reader-tools`, {
					tools: fence.mode.allowsTool,
				}),
				// Host-issued, like the workspace chat's Reader: the built-in mode is the whole authority, and the
				// gateway ACL and the cell's lease still govern every call.
				toolGrant: ref("tool-grant", `builtin:${GRAPH_PLAN_WORKFLOW_NAME}:reader-grant`, {
					issuer: "choreograph-host",
					mode: agentModeRef(fence.mode),
				}),
				runtimeProfile,
			},
			mode: agentModeRef(fence.mode),
			resolvedAt: now,
		};
		validateAgentOntologyBinding(ontology);
		return {
			agentId,
			provider: input.inference.provider,
			model: input.inference.model,
			systemPrompt,
			includeTools: tools,
			// A write session only when the cell serves the being a Geist write; the mode admits no other write.
			graphAccess: graphPlanBeingGraphAccess({
				writes: BEING_GEIST_WRITE_TOOLS.filter((tool) => tools.includes(tool)),
			}),
			maxTurns: runtime.constraints.maxTurns,
			runtime,
			ontology,
		};
	};

	const runnable = {
		...plan,
		phases: plan.phases.map((phase) => ({
			...phase,
			steps: phase.steps.map((step) => ({ ...step, outputSchema: stepOutputSchema(step), agent: agentFor(step) })),
		})),
	};
	// The being cast for each step, by step IRI: what the run record names as `wf:castAgent`. Host facts, never the
	// script's: every sitting of a step runs as this one being.
	const castAgents = Object.fromEntries(
		runnable.phases.flatMap((phase) => phase.steps.map((step) => [step.iri, step.agent.agentId] as const)),
	);
	const first = runnable.phases[0]?.steps[0]?.agent;
	return {
		config: {
			graphId,
			provider: input.inference.provider,
			model: input.inference.model,
			toolMode: "dynamic",
			includeTools: tools,
			strictToolManifest: false,
			...(first ? { agentId: first.agentId, runtime: first.runtime, ontology: first.ontology } : {}),
		},
		args: {
			plan: runnable,
			inputs: input.request.inputs,
			definition: input.request.definition,
			digest: input.digest,
		},
		schemaInput: { definition: input.request.definition, digest: input.digest, inputs: input.request.inputs },
		hostContext: {
			graphPlan: {
				graphId,
				definition: input.request.definition,
				digest: input.digest,
				workflow: plan.workflow,
				name: plan.name,
				castAgents,
			},
		},
	};
}
