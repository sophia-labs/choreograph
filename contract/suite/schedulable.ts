/**
 * Opening a session that may hold schedules, on the reference.
 *
 * Only a `prime` runtime profile allows schedules (src/agent-runtime/profile.ts). The workspace chat and the local
 * agent defaults both say `allowSchedules: false`, but local defaults bind only an `agent()` step that names no
 * runtime (src/workflow/registry.ts): a step may name its own. So the reference opens one the way a workflow author
 * can: an agent step naming the local `prime` binding with `allowSchedules: true` (and the ontology binding that names
 * the same profile), on the scripted `mock:stall`, which keeps the sitting open. Nothing of the reference changes.
 *
 * Runtime bindings are class 3 (design §1.5, "free to change"), so this is the reference targets' own hook; another
 * implementation provides `schedulable-session` its own way (lane C6).
 */

import { join } from "node:path";
import type { Http } from "./http.js";

export interface SchedulableSession {
	readonly sessionId: string;
	readonly runId: string;
	close(): Promise<void>;
}

const AGENT_EXECUTION =
	'{ schema: "choreograph.execution-binding.v1", controller: "composite", modelUse: "agentic", isolation: "sandbox", effects: "capability-bound", reproducibility: "nondeterministic", capabilities: ["choreograph.agent"], authority: { minimumRole: "editor", dangerousOps: false }, mayInvokeChildren: false }';

/** The local binding of the reference at `repoRoot`, with schedules allowed. Computed with the reference's own code. */
async function schedulableBinding(repoRoot: string, workflowName: string, graphId: string) {
	const saved = {
		mode: process.env.CHOREOGRAPH_SANDBOX_MODE,
		entry: process.env.SOPHIA_AGENT_RUNTIME_ENTRYPOINT,
	};
	// The bundle digest is the local body's source digest, resolved as the reference resolves it.
	process.env.CHOREOGRAPH_SANDBOX_MODE = "local-native";
	process.env.SOPHIA_AGENT_RUNTIME_ENTRYPOINT = join(repoRoot, "packages/agent-body/src/main.ts");
	try {
		const { localAgentDefaults } = await import(join(repoRoot, "src/workflow/local-agent-defaults.ts"));
		const { createMeaningfulObjectRef } = await import(join(repoRoot, "src/agent-runtime/meaningful-object.ts"));
		const ownerPrincipal = "user:owner";
		const defaults = localAgentDefaults({ workflowName, graphId, ownerPrincipal });
		const constraints = { ...defaults.runtime.constraints, allowSchedules: true };
		const profileRef = createMeaningfulObjectRef({
			kind: "agent-runtime-profile",
			ownerPrincipal,
			graphId,
			objectId: `workflow-${workflowName}-schedulable-profile`,
			version: "1",
			value: { kind: "prime", constraints },
		});
		return {
			runtime: { ...defaults.runtime, profileRef, constraints },
			ontology: { ...defaults.ontology, objects: { ...defaults.ontology.objects, runtimeProfile: profileRef } },
		};
	} finally {
		for (const [name, value] of [
			["CHOREOGRAPH_SANDBOX_MODE", saved.mode],
			["SOPHIA_AGENT_RUNTIME_ENTRYPOINT", saved.entry],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

export async function openReferenceSchedulableSession(
	http: Http,
	repoRoot: string,
	runTag: string,
	graphId = "contract",
): Promise<SchedulableSession> {
	const name = `contract-schedulable-${runTag}`;
	const { runtime, ontology } = await schedulableBinding(repoRoot, name, graphId);
	const source = `export const meta = {
	name: ${JSON.stringify(name)},
	description: "A sitting whose runtime allows schedules.",
	phases: [{ title: "keep" }],
	execution: ${AGENT_EXECUTION},
	inputs: { type: "object" },
}
phase("keep")
await agent("Keep the session open.", { label: "the Keeper", model: "mock:stall", provider: "openrouter", toolMode: "none", maxTurns: 2, runtime: ${JSON.stringify(runtime)}, ontology: ${JSON.stringify(ontology)} })
return {}
`;
	const started = await http.post("/api/workflows/run", {
		workflow_name: name,
		workflow_source: source,
		workflow_args: {},
		graph_id: graphId,
		graph_owner: "user:owner",
	});
	if (started.status !== 202)
		throw new Error(`the schedulable sitting did not start: ${started.status} ${started.text}`);
	const runId = started.json().runId as string;
	const deadline = Date.now() + 60_000;
	for (;;) {
		const agents = (await http.get(`/api/workflows/runs/${runId}/agents`)).json();
		const live = agents.agents?.find((agent: { status: string }) => agent.status === "running");
		if (live) {
			return {
				sessionId: live.sessionId,
				runId,
				async close() {
					await http.post(`/api/workflows/runs/${runId}/stop`, { reason: "the contract suite is done with it" });
				},
			};
		}
		if (agents.run?.status && agents.run.status !== "running") {
			throw new Error(`the schedulable sitting's run ended ${agents.run.status}`);
		}
		if (Date.now() > deadline) throw new Error("the schedulable sitting never ran");
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}
