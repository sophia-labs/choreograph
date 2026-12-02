/**
 * A workflow being's Geist (D10, "humane agents"; `plans/2026-10-20-typed-objects/notes-geist-for-beings.md`).
 *
 * Each post of a graph plan is held by a being whose identity is the same in every run of that workflow
 * (`graph-plan-v1:{owner}/{graph}/{plan}/{step}`, `script-graph-plan.ts`). Its agent id is also its memory witness:
 * gardend keeps its memory, Song and valuations in graphs named by that id. This module decides four things: which of
 * those faculties a being is handed, the mode it wears, the ref that names its witness graphs, and the line its prompt
 * gets. The being never chooses its observer. The host binds it on every call, as it binds the graph
 * (`HostedMnemosyneProxy`'s `observerAgentId`), so a being only reads and writes its own.
 */

import {
	BEING_GEIST_READ_TOOLS,
	type BeingGeistOptions,
	beingGeistWrites,
	GRAPH_PLAN_BEING_MODE_IRI,
} from "@sophia-labs/compute-core";
import {
	type AgentModeFenceV1,
	type AgentModeV1,
	agentModeDigest,
	graphIdFromScopeIri,
	graphScopeIri,
} from "../agent-runtime/agent-mode.js";
import type { HostCapabilityGrantPolicyV1 } from "../capabilities/grant-gate.js";
import { WORKSPACE_READER_TOOLS, workspaceChatGrantTools } from "./workspace-chat.js";
import { WORKSPACE_READER_TOOLS_V1 } from "./workspace-chat-contract.js";

export {
	BEING_GEIST_READ_TOOLS,
	BEING_GEIST_WRITE_TOOLS,
	type BeingGeistOptions,
	type BeingWitnessGraphs,
	beingGeistRef,
	beingMemoryPromptLines,
	beingWitnessGraphs,
	GRAPH_PLAN_BEING_MODE_IRI,
	graphPlanBeingGraphAccess,
	resolveBeingGeist,
} from "@sophia-labs/compute-core";

function sortedUnique(tools: readonly string[]): readonly string[] {
	return Object.freeze([...new Set(tools)].sort());
}

/** The tools a plan step is handed (before the live cell's list narrows them): the frozen Reader's, and its Geist. */
export function graphPlanBeingTools(options: BeingGeistOptions = {}): readonly string[] {
	return sortedUnique([...WORKSPACE_READER_TOOLS_V1, ...BEING_GEIST_READ_TOOLS, ...beingGeistWrites(options)]);
}

/**
 * The mode. Read-only while the being has no Geist write. With one, the mode is a write mode whose exact tool list
 * admits that write and nothing else that writes.
 */
export function graphPlanBeingMode(graphId: string, options: BeingGeistOptions = {}): AgentModeV1 {
	const writes = beingGeistWrites(options);
	const scope = graphScopeIri(graphId);
	return {
		iri: GRAPH_PLAN_BEING_MODE_IRI,
		label: "Reader",
		access: writes.length > 0 ? "write" : "read",
		allowsTool: [...sortedUnique([...WORKSPACE_READER_TOOLS, ...BEING_GEIST_READ_TOOLS, ...writes])],
		graphScope: graphIdFromScopeIri(scope) === graphId ? [scope] : [],
		requiresApproval: [],
	};
}

/** The host gate's fence for a plan step. Its read tools are classified read even when a cell omits their scopes. */
export function graphPlanBeingFence(graphId: string, options: BeingGeistOptions = {}): AgentModeFenceV1 {
	const mode = graphPlanBeingMode(graphId, options);
	const writes = new Set(beingGeistWrites(options));
	return {
		mode,
		digest: agentModeDigest(mode),
		boundGraphId: graphId,
		trustedReadTools: mode.allowsTool.filter((tool) => !writes.has(tool)),
	};
}

/**
 * The host's whole authority for a plan step: no graph grant, the being's mode, and exactly the tools its spec names
 * (`includeTools`), never more than the mode allows.
 */
export function graphPlanStepGrantPolicy(
	graphId: string,
	includeTools: readonly string[] | undefined,
	options: BeingGeistOptions = {},
): HostCapabilityGrantPolicyV1 {
	const fence = graphPlanBeingFence(graphId, options);
	return { exactTools: { mnemosyne: workspaceChatGrantTools(fence.mode.allowsTool, includeTools) }, mode: fence };
}
