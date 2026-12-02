/**
 * The `graph-plan-v1` interpreter as a plain function: what Choreograph ran as a script through `new Function`
 * (`GRAPH_PLAN_SCRIPT`, `graph-plan-workflow.ts`), which a Worker refuses, rewritten with the same control flow and the
 * same outputs, over a host it is handed. Both hosts run this one function:
 *
 * - Node Choreograph drives it through its workflow context: `enterPhase` is `phase(title)` (the journal's
 *   `phase_entered`), and `sit` is `agent(prompt, options)` (the journaled, runtime-controlled node runner).
 * - A Cloudflare Workflow drives it from its `run(event, step)`: `enterPhase` is a `step.do`, and `sit` is a `step.do`
 *   that starts the Sitting Durable Object (idempotent on `sitting.key`) and a `step.waitForEvent` on
 *   `sitting.eventType`. Everything the function decides comes from what `sit` returns, never from a clock or a random
 *   number, so a replay walks the same steps.
 *
 * What it does, as the script did: phases in order; the steps of a phase at once; a `once` step is one sitting given
 * the run input (or the collections it consumes); a `perItem` step is one sitting per item of `over`; a check passes
 * or refuses each item; every other step produces a collection, capped at 200 items. A sitting that ends without
 * calling `submit()` and was not stopped by the host gets one more sitting (" again"), told plainly. An agent that never
 * handed back an answer that fit is recorded unfit with the runtime's words. Nothing from the graph is evaluated.
 *
 * Errors from `sit` (a pause, a stop) propagate unchanged: the host's harness decides what they mean.
 */

import { GRAPH_PLAN_LIMITS, type GraphPlanStepV1, type GraphPlanV1 } from "./graph-plan.js";
import { workflowSafeName } from "./workflow-names.js";

/** The agent a step's sittings run as: host facts bound before the run (`buildGraphPlanInputs` in Choreograph). */
export interface GraphPlanStepAgent {
	readonly agentId: string;
	readonly model: string;
	readonly provider?: string;
	readonly systemPrompt: string;
	readonly graphAccess?: "read" | "write";
	readonly includeTools?: readonly string[];
	readonly maxTurns?: number;
	/** The pinned runtime binding (opaque to the interpreter; the host checks it). */
	readonly runtime?: unknown;
	/** The pinned Agent Ontology binding (opaque to the interpreter; the host checks it). */
	readonly ontology?: unknown;
}

export interface RunnableGraphPlanStep extends GraphPlanStepV1 {
	/** `stepOutputSchema(step)`: what `submit()` must answer. */
	readonly outputSchema: Record<string, unknown>;
	readonly agent: GraphPlanStepAgent;
}

export interface RunnableGraphPlanPhase {
	readonly iri: string;
	readonly title: string;
	readonly order: number;
	readonly steps: readonly RunnableGraphPlanStep[];
}

/** A compiled plan with each step bound to its agent. */
export interface RunnableGraphPlan extends Omit<GraphPlanV1, "phases"> {
	readonly phases: readonly RunnableGraphPlanPhase[];
}

/** The script's `args`: the runnable plan and the run input. */
export interface GraphPlanRunArgs {
	readonly plan: RunnableGraphPlan;
	readonly inputs?: Record<string, unknown>;
	readonly definition?: string;
	readonly digest?: string;
}

/**
 * The options a sitting is opened with: exactly what the reference script passed to `agent()`, so a Node host hands
 * them on unchanged.
 */
export interface GraphPlanSittingOptions {
	readonly label: string;
	readonly agentType: string;
	readonly agentId: string;
	readonly model: string;
	readonly provider: string | undefined;
	readonly systemPrompt: string;
	readonly toolMode: "dynamic";
	readonly graphAccess: "read" | "write" | undefined;
	readonly includeTools: readonly string[] | undefined;
	readonly strictToolManifest: false;
	readonly maxTurns: number | undefined;
	readonly runtime: unknown;
	readonly ontology: unknown;
	readonly schema: Record<string, unknown>;
}

/** One sitting the interpreter asks for. */
export interface GraphPlanSitting {
	/**
	 * Stable and unique within the run, the same on every replay: `<phase>:<step id>:<item or "once">:<attempt>`.
	 * A Workflow host names its steps and its Sitting Durable Object by it.
	 */
	readonly key: string;
	/** `key` as a Workflow event type (`^[a-zA-Z0-9_][a-zA-Z0-9_-]*$`, at most 100 characters): see `workflow-names.ts`. */
	readonly eventType: string;
	readonly phase: { readonly index: number; readonly title: string };
	readonly step: { readonly iri: string; readonly id: string };
	/** The item's position in the collection a `perItem` step runs over; absent for a `once` step. */
	readonly item?: number;
	/** 1, or 2 for the one sitting more after an answer without `submit()`. */
	readonly attempt: 1 | 2;
	readonly prompt: string;
	readonly options: GraphPlanSittingOptions;
}

/** What a sitting came to, as the interpreter reads it. A host may return more (Node returns the whole node result). */
export interface GraphPlanSittingAnswer {
	/** What `submit()` handed back, validated by the host against `options.schema`; absent when it never did. */
	readonly structured?: unknown;
	/** The sitting's own words, or the host's words for why it ended. */
	readonly output?: string;
	/** Set when the host ended the sitting itself (its wall clock, a repeated call, the run's stop): why, in words. */
	readonly stopped?: string;
}

export interface GraphPlanPhaseEntry {
	/** 1-based, in plan order. */
	readonly index: number;
	readonly title: string;
	readonly iri: string;
}

/** What the interpreter needs from its host. */
export interface GraphPlanInterpreterHost {
	/** A phase begins. Its steps start after this returns (or resolves). */
	enterPhase(phase: GraphPlanPhaseEntry): void | Promise<void>;
	/** Start one sitting and wait for its answer. */
	sit(sitting: GraphPlanSitting): Promise<GraphPlanSittingAnswer>;
}

export interface GraphPlanInterpreterOptions {
	/**
	 * At most this many sittings of one `perItem` step at once (a Workflow's bounded pool). Unset: all at once, as the
	 * reference does (its spawner's semaphore bounds the bodies). Results keep item order either way.
	 */
	readonly concurrency?: number;
}

export interface GraphPlanRefusal {
	readonly step: string;
	readonly item: unknown;
	readonly verdict: unknown;
}

export interface GraphPlanUnfit {
	readonly step: string;
	readonly sitting: string;
	readonly violation: string;
}

export interface GraphPlanStepTally {
	readonly step: string;
	readonly runs: number;
	readonly produced: number;
	readonly refused?: number;
}

/** The run's output, as `meta.outputs` declares it. */
export interface GraphPlanOutput {
	readonly collections: Record<string, unknown[]>;
	/** Beside each collection, position by position, the label of the sitting that handed back each item. */
	readonly sittings: Record<string, string[]>;
	readonly refused: GraphPlanRefusal[];
	readonly unfit: GraphPlanUnfit[];
	/** In the order the steps finished. */
	readonly steps: GraphPlanStepTally[];
}

/** The words a sitting is given when its first attempt ended without `submit()`. */
export const GRAPH_PLAN_AGAIN_WORDS =
	"\n\nYour last attempt ended without calling submit(). Call submit() now with your answer; if there is nothing to report, submit an empty list.";

/** Why an unfit sitting is unfit when it left no words. */
export const GRAPH_PLAN_NO_ANSWER = "no answer was handed back";

/** The key and event type of one sitting. */
export function graphPlanSittingKey(input: {
	readonly phaseIndex: number;
	readonly stepId: string;
	readonly item?: number;
	readonly attempt: 1 | 2;
}): { readonly key: string; readonly eventType: string } {
	const item = input.item === undefined ? "once" : String(input.item);
	return {
		key: `${input.phaseIndex}:${input.stepId}:${item}:${input.attempt}`,
		eventType: workflowSafeName(["sit", input.phaseIndex, item, input.attempt, input.stepId]),
	};
}

// The script read results loosely (`r.structured.items || []`); `any` keeps exactly its reading of odd answers.
type Loose = any;

/** Run a graph plan: the whole interpreter. */
export async function interpretGraphPlan(
	host: GraphPlanInterpreterHost,
	args: GraphPlanRunArgs,
	options: GraphPlanInterpreterOptions = {},
): Promise<GraphPlanOutput> {
	const plan = args.plan;
	const collections: Record<string, unknown[]> = {};
	const sittings: Record<string, string[]> = {};
	const refused: GraphPlanRefusal[] = [];
	const unfit: GraphPlanUnfit[] = [];
	const steps: GraphPlanStepTally[] = [];
	const cap = GRAPH_PLAN_LIMITS.itemsPerCollection;
	const answered = (r: Loose) => r && r.structured !== undefined && r.structured !== null;
	const why = (r: Loose) => (r && typeof r.output === "string" && r.output.trim()) || GRAPH_PLAN_NO_ANSWER;

	for (const [index, ph] of plan.phases.entries()) {
		const phase = { index: index + 1, title: ph.title };
		const entered = host.enterPhase({ ...phase, iri: ph.iri });
		if (entered && typeof (entered as Promise<void>).then === "function") await entered;

		const sit = (step: RunnableGraphPlanStep, prompt: string, opts: GraphPlanSittingOptions, item?: number) => {
			// A sitting that answers without calling submit() gets one more chance, told plainly (2026-10-18: three of 26
			// clerks lost their passage this way). The retry is its own sitting (" again"), so its session and testimony
			// are its own. A sitting the host stopped gets none: it would only do it again.
			const once = (attempt: 1 | 2, words: string, o: GraphPlanSittingOptions) =>
				host.sit({
					...graphPlanSittingKey({ phaseIndex: phase.index, stepId: step.id, item, attempt }),
					phase,
					step: { iri: step.iri, id: step.id },
					...(item === undefined ? {} : { item }),
					attempt,
					prompt: words,
					options: o,
				});
			return once(1, prompt, opts).then((r: Loose) => {
				if (r && (r.structured !== undefined || r.stopped)) return r;
				return once(2, prompt + GRAPH_PLAN_AGAIN_WORDS, { ...opts, label: `${opts.label} again` });
			});
		};

		await Promise.all(
			ph.steps.map(async (step) => {
				const opts: GraphPlanSittingOptions = {
					label: step.label,
					agentType: step.job,
					agentId: step.agent.agentId,
					model: step.agent.model,
					provider: step.agent.provider,
					systemPrompt: step.agent.systemPrompt,
					toolMode: "dynamic",
					graphAccess: step.agent.graphAccess,
					includeTools: step.agent.includeTools,
					strictToolManifest: false,
					maxTurns: step.agent.maxTurns,
					runtime: step.agent.runtime,
					ontology: step.agent.ontology,
					schema: step.outputSchema,
				};
				if (step.mode === "perItem") {
					const items = (step.over !== undefined ? collections[step.over] : undefined) || [];
					const madeBy = (step.over !== undefined ? sittings[step.over] : undefined) || [];
					// One sitting per item, each with its own label (and so its own node key and Agent Session).
					const answers = await mapBounded(items, options.concurrency, (item, i) => {
						const sitting = `${step.label} #${i + 1}`;
						return sit(step, `The item:\n${JSON.stringify(item, null, 2)}`, { ...opts, label: sitting }, i).then(
							(r: Loose) => ({ item, i, sitting, r }),
						);
					});
					if (step.checks) {
						// A check passes items; it does not make them. What it passes keeps the sitting of the one who made it.
						const passed: unknown[] = [];
						const passedBy: string[] = [];
						for (const a of answers) {
							const out = a.r?.structured;
							if (out && out.ok === true) {
								passed.push(a.item);
								passedBy.push(madeBy[a.i]);
							} else refused.push({ step: step.iri, item: a.item, verdict: out || null });
						}
						if (step.produces) {
							collections[step.produces] = passed;
							sittings[step.produces] = passedBy;
						}
						steps.push({
							step: step.iri,
							runs: items.length,
							produced: passed.length,
							refused: items.length - passed.length,
						});
					} else {
						const produced: unknown[] = [];
						const producedBy: string[] = [];
						for (const a of answers) {
							if (!answered(a.r)) {
								unfit.push({ step: step.iri, sitting: a.sitting, violation: why(a.r) });
								continue;
							}
							for (const x of a.r.structured.items || []) {
								produced.push(x);
								producedBy.push(a.sitting);
							}
						}
						collections[step.produces as string] = produced.slice(0, cap);
						sittings[step.produces as string] = producedBy.slice(0, cap);
						steps.push({ step: step.iri, runs: items.length, produced: produced.length });
					}
					return;
				}
				const given = step.consumes.length
					? step.consumes
							.map((c) => `The collection ${c}:\n${JSON.stringify(collections[c] || [], null, 2)}`)
							.join("\n\n")
					: step.reads?.length && Object.keys(args.inputs || {}).length === 0
						? "Begin with your sources."
						: `The run input:\n${JSON.stringify(args.inputs || {}, null, 2)}`;
				const r: Loose = await sit(step, given, opts);
				if (!answered(r)) unfit.push({ step: step.iri, sitting: step.label, violation: why(r) });
				const items: Loose = (r.structured?.items || []).slice(0, cap);
				collections[step.produces as string] = items;
				sittings[step.produces as string] = items.map(() => step.label);
				steps.push({ step: step.iri, runs: 1, produced: items.length });
			}),
		);
	}
	return { collections, sittings, refused, unfit, steps };
}

/** `Promise.all(items.map(fn))`, with at most `limit` calls in flight when a limit is given; results in item order. */
async function mapBounded<T, R>(
	items: readonly T[],
	limit: number | undefined,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (limit === undefined || limit >= items.length) return Promise.all(items.map(fn));
	if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`concurrency must be a whole number ≥ 1: ${limit}`);
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i], i);
		}
	};
	await Promise.all(Array.from({ length: limit }, worker));
	return results;
}
