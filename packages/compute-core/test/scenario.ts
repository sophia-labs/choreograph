/**
 * One graph-plan run on an in-memory host, the same code in Node and in workerd (`workerd/worker.ts`): the fixture
 * plan compiled and digested, each step bound to a being, the interpreter run over a host whose sittings are scripted
 * answers checked by the strict `submit` validation, and every phase and sitting journaled.
 *
 * The scripted answers: the Reader first submits a score as the string "2" (what pi's coercion would let through),
 * which strict validation refuses, so it is asked again and submits integers. Clerk #2 first answers in words without
 * submitting and is asked again. The Censor passes even scores. Nothing here is a mock of the interpreter: it is the
 * interpreter, on a host whose models are scripts.
 */

import {
	compileGraphPlan,
	type GraphPlanInterpreterHost,
	type GraphPlanOutput,
	type GraphPlanSitting,
	type GraphPlanSittingAnswer,
	graphPlanDigest,
	graphPlanDigestAsync,
	graphPlanStepSystemPrompt,
	interpretGraphPlan,
	isWorkflowSafeName,
	MemoryRunJournal,
	mintStandaloneAgentId,
	projectJournalEvent,
	type RunEvent,
	type RunnableGraphPlan,
	stepOutputSchema,
	type TelemetryEvent,
	type Triple,
	validateSubmit,
} from "../src/index.js";

export interface ScenarioResult {
	readonly digest: string;
	readonly digestAsync: string;
	readonly output: GraphPlanOutput;
	readonly sittings: readonly { key: string; eventType: string; label: string; attempt: number; prompt: string }[];
	readonly refusedSubmits: readonly string[];
	readonly maxInFlight: number;
	readonly events: readonly RunEvent[];
	readonly telemetry: readonly (TelemetryEvent | null)[];
}

const RUN_ID = "wfr-scenario-1";

export function runnablePlan(triples: readonly Triple[]): RunnableGraphPlan {
	const plan = compileGraphPlan(triples);
	return {
		...plan,
		phases: plan.phases.map((phase) => ({
			...phase,
			steps: phase.steps.map((step) => ({
				...step,
				outputSchema: stepOutputSchema(step),
				agent: {
					agentId: mintStandaloneAgentId({ name: `graph-plan-v1:owner/graph/${plan.name}/${step.id}` }),
					model: "faux",
					systemPrompt: graphPlanStepSystemPrompt(plan, step, ["read_blocks", "recall"]),
					graphAccess: "read" as const,
					includeTools: ["read_blocks", "recall"],
					maxTurns: 16,
				},
			})),
		})),
	};
}

/** What each scripted sitting does: hand something to `submit()`, or answer in words. */
function script(sitting: GraphPlanSitting): { submit?: unknown; words?: string } {
	const role = sitting.options.label.split(" ")[1];
	if (role === "Reader") {
		return sitting.attempt === 1
			? {
					submit: {
						items: [
							{ text: "p1", score: 1 },
							{ text: "p2", score: "2" },
						],
					},
				}
			: {
					submit: {
						items: [
							{ text: "p1", score: 1 },
							{ text: "p2", score: 2 },
							{ text: "p3", score: 3 },
						],
					},
				};
	}
	const item = JSON.parse(sitting.prompt.split("\n").slice(1).join("\n").split("\n\nYour last attempt")[0]) as {
		text: string;
		score: number;
	};
	if (role === "Clerk") {
		if (sitting.item === 1 && sitting.attempt === 1) return { words: "I read it; it is about a dream." };
		return { submit: { items: [{ text: `report of ${item.text}`, score: item.score * 3 }] } };
	}
	return { submit: { ok: item.score % 2 === 0, ...(item.score % 2 === 0 ? {} : { reason: "odd" }) } };
}

/** An in-memory host: the journal, the scripted sittings, strict `submit`, and the checks a Workflow host would need. */
export class MemoryGraphPlanHost implements GraphPlanInterpreterHost {
	readonly sittings: { key: string; eventType: string; label: string; attempt: number; prompt: string }[] = [];
	readonly refusedSubmits: string[] = [];
	private inFlight = 0;
	maxInFlight = 0;
	private readonly keys = new Set<string>();
	private clock = 1_000;

	constructor(readonly journal: MemoryRunJournal) {}

	async enterPhase(phase: { index: number; title: string }): Promise<void> {
		await this.journal.appendEvent(RUN_ID, {
			type: "phase_entered",
			ts: ++this.clock,
			phase_index: phase.index,
			payload: { phaseIndex: phase.index, phaseTitle: phase.title },
		});
	}

	async sit(sitting: GraphPlanSitting): Promise<GraphPlanSittingAnswer> {
		if (this.keys.has(sitting.key)) throw new Error(`two sittings share the key ${sitting.key}`);
		this.keys.add(sitting.key);
		if (!isWorkflowSafeName(sitting.eventType)) throw new Error(`not a Workflow event type: ${sitting.eventType}`);
		this.sittings.push({
			key: sitting.key,
			eventType: sitting.eventType,
			label: sitting.options.label,
			attempt: sitting.attempt,
			prompt: sitting.prompt,
		});
		this.inFlight += 1;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		const label = sitting.options.label;
		const phase_index = sitting.phase.index;
		await this.journal.appendEvent(RUN_ID, { type: "node_started", ts: ++this.clock, label, phase_index });
		// Let the other sittings of the step start before this one answers, as real ones would.
		await new Promise((resolve) => setTimeout(resolve, 1));
		const answer = script(sitting);
		let structured: unknown;
		let output = answer.words ?? "";
		if (answer.submit !== undefined) {
			const checked = validateSubmit(sitting.options.schema, answer.submit);
			if (checked.ok) {
				structured = answer.submit;
				output = JSON.stringify(answer.submit);
			} else {
				this.refusedSubmits.push(`${label}: ${checked.errors.join("; ")}`);
				output = `submit refused: ${checked.errors.join("; ")}`;
			}
		}
		await this.journal.appendEvent(RUN_ID, {
			type: "node_done",
			ts: ++this.clock,
			label,
			phase_index,
			payload: { status: structured === undefined ? "failed" : "finished" },
		});
		this.inFlight -= 1;
		return structured === undefined ? { output } : { structured, output };
	}
}

export async function runScenario(triples: readonly Triple[], concurrency?: number): Promise<ScenarioResult> {
	const plan = runnablePlan(triples);
	const journal = new MemoryRunJournal(() => 0);
	await journal.createRun({
		run_id: RUN_ID,
		workflow_name: "graph-plan-v1",
		graph_id: "graph",
		owner_user_id: "owner",
		started_at: 1_000,
	});
	await journal.appendEvent(RUN_ID, { type: "run_started", ts: 1_000 });
	const host = new MemoryGraphPlanHost(journal);
	const output = await interpretGraphPlan(
		host,
		{ plan, inputs: {} },
		concurrency === undefined ? {} : { concurrency },
	);
	await journal.appendEvent(RUN_ID, { type: "run_done", ts: 9_999, payload: { status: "completed" } });
	await journal.finishRun(RUN_ID, {
		status: "completed",
		ended_at: 9_999,
		duration_ms: 8_999,
		agent_count: host.sittings.length,
		total_tokens: 0,
	});
	const { header, events } = await journal.readRun(RUN_ID);
	const meta = { runId: RUN_ID, workflowName: header?.workflow_name ?? "" };
	const compiled = compileGraphPlan(triples);
	return {
		digest: graphPlanDigest(compiled),
		digestAsync: await graphPlanDigestAsync(compiled),
		output,
		sittings: host.sittings,
		refusedSubmits: host.refusedSubmits,
		maxInFlight: host.maxInFlight,
		events,
		telemetry: events.map((event) => projectJournalEvent(meta, event)),
	};
}
