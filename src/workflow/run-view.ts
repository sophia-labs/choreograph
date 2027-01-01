/**
 * The run view (design-sophia-runs §1, 2026-12-16): one picture of a run, folded from its journal, which every
 * surface reads (the Garden pane, the Claude Code mod, gardend's run_follow) instead of each working out who is who
 * from raw events.
 *
 * Pure: a run header and its events in, a view out. A graph plan's run opens with the plan's outline in its
 * `run_started` payload (`graphPlanRunOutline`): its phases and steps, the model each step runs on and the being
 * each step is cast as. Sittings are mapped to steps through that being (`agentId`), never by parsing labels. Any
 * other workflow, or a run recorded before outlines, falls back to grouping sittings by label (`Reader #3` and
 * `Reader again` are sittings of `Reader`), so every run still draws.
 */

export const RUN_OUTLINE_SCHEMA = "sophia.run-outline.v1" as const;
export const RUN_VIEW_SCHEMA = "sophia.run-view.v1" as const;

/** What a run is meant to do, written once at its start (a graph plan's shape). */
export interface RunOutlineV1 {
	readonly schema: typeof RUN_OUTLINE_SCHEMA;
	readonly workflow: string;
	readonly title: string;
	readonly digest: string;
	readonly approvedBy?: string;
	readonly phases: readonly {
		readonly index: number;
		readonly title: string;
		readonly steps: readonly RunOutlineStepV1[];
	}[];
}

export interface RunOutlineStepV1 {
	readonly iri: string;
	readonly id: string;
	readonly label: string;
	readonly mode: "once" | "perItem";
	readonly produces?: string;
	readonly checks?: string;
	readonly model: { readonly provider: string; readonly model: string };
	/** The being every sitting of this step runs as. */
	readonly agentId: string;
}

/** The parts of a journal run header the view reads. */
export interface RunHeaderLike {
	readonly run_id: string;
	readonly workflow_name: string;
	readonly status: string;
	readonly started_at: number;
	readonly ended_at?: number | null;
}

/** The parts of a journal event the view reads. */
export interface RunEventLike {
	readonly seq: number;
	readonly ts: number;
	readonly type: string;
	readonly sandbox_id?: string | null;
	readonly label?: string | null;
	readonly phase_index?: number | null;
	readonly payload?: unknown;
}

export type StepState = "waiting" | "running" | "done" | "failed" | "not run";

export interface RunActivity {
	readonly kind: "queued" | "thinking" | "tool" | "answered" | "failed";
	readonly tool?: string;
	/** One short line: the tool and what it was pointed at, or what the sitting is doing. */
	readonly summary: string;
	readonly at: number;
}

export interface SittingCounts {
	queued: number;
	running: number;
	done: number;
	failed: number;
}

export interface RunViewStep {
	readonly key: string;
	readonly id: string | null;
	readonly iri: string | null;
	readonly label: string;
	readonly phase: number | null;
	readonly mode: "once" | "perItem" | null;
	readonly model: { readonly provider: string | null; readonly model: string } | null;
	readonly state: StepState;
	readonly sittings: SittingCounts;
	readonly produced: number;
	readonly tokens: number;
	readonly toolCalls: number;
	readonly wallMs: number | null;
	readonly activity: RunActivity | null;
	/** The newest items its sittings handed back, newest first (at most `latestItems`). */
	readonly latestItems: readonly unknown[];
	/** Why sittings failed, in the runtime's words. */
	readonly problems: readonly string[];
}

export interface RunViewV1 {
	readonly schema: typeof RUN_VIEW_SCHEMA;
	readonly run: {
		readonly id: string;
		readonly workflowName: string;
		readonly status: string;
		readonly startedAt: number;
		readonly endedAt: number | null;
		readonly approvedBy: string | null;
		readonly plan: { readonly workflow: string; readonly title: string; readonly digest: string } | null;
	};
	readonly totals: {
		readonly wallMs: number;
		readonly tokens: number;
		readonly toolCalls: number;
		readonly produced: number;
		readonly sittings: SittingCounts;
	};
	readonly phases: readonly { readonly index: number; readonly title: string; readonly state: StepState }[];
	readonly steps: readonly RunViewStep[];
	/** The last event folded in: a client resumes the stream after it. */
	readonly seq: number;
}

interface Sitting {
	sandboxId: string;
	stepKey: string;
	state: "queued" | "running" | "done" | "failed";
	queuedAt: number;
	startedAt: number | null;
	endedAt: number | null;
	tokens: number;
	toolCalls: number;
	activity: RunActivity | null;
	items: { at: number; item: unknown }[];
	model: string | null;
}

interface StepAcc {
	key: string;
	outline: RunOutlineStepV1 | null;
	label: string;
	phase: number | null;
	sittings: Sitting[];
	problems: string[];
}

const TERMINAL_RUN = new Set(["completed", "failed", "stopped", "cancelled", "error", "timeout"]);

interface Fold {
	outline: RunOutlineV1 | null;
	steps: Map<string, StepAcc>;
	phaseTitles: Map<number, string>;
	seq: number;
}

/** Fold a run's journal into its view. */
export function runView(
	header: RunHeaderLike,
	events: readonly RunEventLike[],
	options: { readonly latestItems?: number; readonly now?: number } = {},
): RunViewV1 {
	const latestItems = options.latestItems ?? 5;
	const now = options.now ?? Date.now();
	const { outline, steps, phaseTitles, seq } = foldRun(events);
	return assembleView(header, outline, steps, phaseTitles, seq, latestItems, now);
}

function foldRun(events: readonly RunEventLike[]): Fold {
	let outline: RunOutlineV1 | null = null;
	const steps = new Map<string, StepAcc>();
	const byAgent = new Map<string, string>();
	const sittings = new Map<string, Sitting>();
	const phaseTitles = new Map<number, string>();
	let seq = 0;

	const stepFor = (key: string, init: () => Omit<StepAcc, "sittings" | "problems">): StepAcc => {
		let step = steps.get(key);
		if (!step) {
			step = { ...init(), sittings: [], problems: [] };
			steps.set(key, step);
		}
		return step;
	};

	for (const event of events) {
		seq = Math.max(seq, event.seq);
		const payload = isRecord(event.payload) ? event.payload : {};
		switch (event.type) {
			case "run_started": {
				const plan = parseOutline(payload.plan);
				if (plan) {
					outline = plan;
					for (const phase of plan.phases) {
						phaseTitles.set(phase.index, phase.title);
						for (const s of phase.steps) {
							stepFor(s.iri, () => ({ key: s.iri, outline: s, label: s.label, phase: phase.index }));
							byAgent.set(s.agentId, s.iri);
						}
					}
				}
				break;
			}
			case "phase_entered": {
				const title = typeof payload.phaseTitle === "string" ? payload.phaseTitle : event.label;
				if (typeof event.phase_index === "number" && title) phaseTitles.set(event.phase_index, title);
				break;
			}
			case "node_queued": {
				if (!event.sandbox_id) break;
				const agentId = typeof payload.agentId === "string" ? payload.agentId : undefined;
				const label = stepLabel(event.label ?? "");
				const key = (agentId && byAgent.get(agentId)) || `label:${label}`;
				const step = stepFor(key, () => ({
					key,
					outline: null,
					label,
					phase: typeof event.phase_index === "number" ? event.phase_index : null,
				}));
				const sitting: Sitting = {
					sandboxId: event.sandbox_id,
					stepKey: key,
					state: "queued",
					queuedAt: event.ts,
					startedAt: null,
					endedAt: null,
					tokens: 0,
					toolCalls: 0,
					activity: { kind: "queued", summary: "waiting for a seat", at: event.ts },
					items: [],
					model: typeof payload.model === "string" ? payload.model : null,
				};
				sittings.set(event.sandbox_id, sitting);
				step.sittings.push(sitting);
				break;
			}
			case "node_started": {
				const sitting = event.sandbox_id ? sittings.get(event.sandbox_id) : undefined;
				if (!sitting) break;
				sitting.state = "running";
				sitting.startedAt = event.ts;
				sitting.activity = { kind: "thinking", summary: "thinking", at: event.ts };
				break;
			}
			case "tool_call": {
				const sitting = event.sandbox_id ? sittings.get(event.sandbox_id) : undefined;
				if (!sitting) break;
				sitting.toolCalls += 1;
				const tool = typeof payload.gate === "string" ? payload.gate : "a tool";
				sitting.activity = { kind: "tool", tool, summary: toolSummary(tool, payload.args), at: event.ts };
				break;
			}
			case "node_done":
			case "error": {
				const sitting = event.sandbox_id ? sittings.get(event.sandbox_id) : undefined;
				if (!sitting) break;
				const failed = event.type === "error";
				sitting.state = failed ? "failed" : "done";
				sitting.endedAt = event.ts;
				if (typeof payload.tokens === "number") sitting.tokens = payload.tokens;
				if (typeof payload.tool_calls === "number")
					sitting.toolCalls = Math.max(sitting.toolCalls, payload.tool_calls);
				for (const item of itemsOf(payload.structured_output)) sitting.items.push({ at: event.ts, item });
				sitting.activity = failed
					? { kind: "failed", summary: failureWords(payload), at: event.ts }
					: { kind: "answered", summary: answeredWords(sitting.items.length), at: event.ts };
				if (failed) steps.get(sitting.stepKey)?.problems.push(failureWords(payload));
				break;
			}
		}
	}

	return { outline, steps, phaseTitles, seq };
}

function assembleView(
	header: RunHeaderLike,
	outline: RunOutlineV1 | null,
	steps: Map<string, StepAcc>,
	phaseTitles: Map<number, string>,
	seq: number,
	latestItems: number,
	now: number,
): RunViewV1 {
	const runEnded = TERMINAL_RUN.has(header.status);
	const viewSteps: RunViewStep[] = [...steps.values()]
		.sort((a, b) => (a.phase ?? 0) - (b.phase ?? 0) || order(outline, a) - order(outline, b))
		.map((step) => viewStep(step, runEnded, latestItems));
	const totals = {
		wallMs: (header.ended_at ?? (runEnded ? header.started_at : now)) - header.started_at,
		tokens: viewSteps.reduce((n, s) => n + s.tokens, 0),
		toolCalls: viewSteps.reduce((n, s) => n + s.toolCalls, 0),
		produced: viewSteps.reduce((n, s) => n + s.produced, 0),
		sittings: sumCounts(viewSteps.map((s) => s.sittings)),
	};
	const phaseIndexes = [
		...new Set([...phaseTitles.keys(), ...viewSteps.flatMap((s) => (s.phase === null ? [] : [s.phase]))]),
	].sort((a, b) => a - b);
	return {
		schema: RUN_VIEW_SCHEMA,
		run: {
			id: header.run_id,
			workflowName: header.workflow_name,
			status: header.status,
			startedAt: header.started_at,
			endedAt: header.ended_at ?? null,
			approvedBy: outline?.approvedBy ?? null,
			plan: outline ? { workflow: outline.workflow, title: outline.title, digest: outline.digest } : null,
		},
		totals,
		phases: phaseIndexes.map((index) => ({
			index,
			title: phaseTitles.get(index) ?? `Phase ${index}`,
			state: combine(viewSteps.filter((s) => s.phase === index).map((s) => s.state)),
		})),
		steps: viewSteps,
		seq,
	};
}

export const RUN_RESULTS_SCHEMA = "sophia.run-results.v1" as const;

/** Everything a run's sittings handed back, by step, oldest first, each item with the sitting and model that made it. */
export interface RunResultsV1 {
	readonly schema: typeof RUN_RESULTS_SCHEMA;
	readonly run: RunViewV1["run"];
	readonly steps: readonly {
		readonly key: string;
		readonly id: string | null;
		readonly label: string;
		/** The collection the step fills (a plan step's `produces`), when it has one. */
		readonly produces: string | null;
		readonly model: RunViewStep["model"];
		readonly items: readonly {
			readonly item: unknown;
			readonly sitting: string;
			readonly model: string | null;
			readonly at: number;
		}[];
	}[];
	readonly total: number;
}

/** A run's results: every item, from the journal, as the run graph has them at the run's end, but readable while it runs. */
export function runResults(header: RunHeaderLike, events: readonly RunEventLike[]): RunResultsV1 {
	const fold = foldRun(events);
	const view = assembleView(header, fold.outline, fold.steps, fold.phaseTitles, fold.seq, 0, Date.now());
	const steps = view.steps.map((v) => {
		const acc = fold.steps.get(v.key);
		const items = (acc?.sittings ?? [])
			.flatMap((s) => s.items.map((i) => ({ item: i.item, sitting: s.sandboxId, model: s.model, at: i.at })))
			.sort((a, b) => a.at - b.at);
		return {
			key: v.key,
			id: v.id,
			label: v.label,
			produces: acc?.outline?.produces ?? null,
			model: v.model,
			items,
		};
	});
	return {
		schema: RUN_RESULTS_SCHEMA,
		run: view.run,
		steps,
		total: steps.reduce((n, s) => n + s.items.length, 0),
	};
}

/** The steps whose view differs between two views of one run: what a stream sends. */
export function changedSteps(before: RunViewV1 | null, after: RunViewV1): RunViewStep[] {
	if (!before) return [...after.steps];
	const old = new Map(before.steps.map((s) => [s.key, JSON.stringify(s)]));
	return after.steps.filter((s) => old.get(s.key) !== JSON.stringify(s));
}

function viewStep(step: StepAcc, runEnded: boolean, latestItems: number): RunViewStep {
	const counts: SittingCounts = { queued: 0, running: 0, done: 0, failed: 0 };
	for (const s of step.sittings) counts[s.state] += 1;
	const items = step.sittings.flatMap((s) => s.items).sort((a, b) => b.at - a.at);
	const starts = step.sittings.map((s) => s.startedAt ?? s.queuedAt);
	const ends = step.sittings.map((s) => s.endedAt);
	const allEnded = ends.length > 0 && ends.every((e) => e !== null);
	const live = step.sittings.filter((s) => s.state === "running" || s.state === "queued");
	const activity =
		(live.length ? live : step.sittings)
			.map((s) => s.activity)
			.filter((a): a is RunActivity => a !== null)
			.sort((a, b) => b.at - a.at)[0] ?? null;
	const outlineModel = step.outline?.model;
	const seenModel = step.sittings.find((s) => s.model)?.model;
	return {
		key: step.key,
		id: step.outline?.id ?? null,
		iri: step.outline?.iri ?? null,
		label: step.label,
		phase: step.phase,
		mode: step.outline?.mode ?? null,
		model: outlineModel
			? { provider: outlineModel.provider, model: outlineModel.model }
			: seenModel
				? { provider: null, model: seenModel }
				: null,
		state: stepState(counts, runEnded),
		sittings: counts,
		produced: items.length,
		tokens: step.sittings.reduce((n, s) => n + s.tokens, 0),
		toolCalls: step.sittings.reduce((n, s) => n + s.toolCalls, 0),
		wallMs: starts.length && allEnded ? Math.max(...(ends as number[])) - Math.min(...starts) : null,
		activity,
		latestItems: items.slice(0, latestItems).map((i) => i.item),
		problems: step.problems,
	};
}

function stepState(c: SittingCounts, runEnded: boolean): StepState {
	if (c.running > 0 || (c.queued > 0 && !runEnded)) return "running";
	// A sitting still queued when its run ended never began: its step is not done.
	if (c.done + c.failed === 0) return runEnded ? "not run" : "waiting";
	if (c.done === 0) return "failed";
	return "done";
}

function combine(states: readonly StepState[]): StepState {
	if (states.includes("running")) return "running";
	if (states.length === 0 || states.every((s) => s === "waiting")) return "waiting";
	if (states.every((s) => s === "not run")) return "not run";
	if (states.some((s) => s === "waiting")) return "running";
	return states.every((s) => s === "failed") ? "failed" : "done";
}

function sumCounts(all: readonly SittingCounts[]): SittingCounts {
	const total: SittingCounts = { queued: 0, running: 0, done: 0, failed: 0 };
	for (const c of all) {
		total.queued += c.queued;
		total.running += c.running;
		total.done += c.done;
		total.failed += c.failed;
	}
	return total;
}

function order(outline: RunOutlineV1 | null, step: StepAcc): number {
	if (!outline || !step.outline) return Number.MAX_SAFE_INTEGER;
	const all = outline.phases.flatMap((p) => p.steps);
	return all.findIndex((s) => s.iri === step.outline?.iri);
}

/** `Reader #3` and `Reader again` are sittings of `Reader`. */
export function stepLabel(label: string): string {
	return label.replace(/ again$/, "").replace(/ #\d+$/, "");
}

/** Items a sitting handed back: `{items: [...]}`, a bare array, or one object. */
function itemsOf(structured: unknown): unknown[] {
	if (Array.isArray(structured)) return structured;
	if (isRecord(structured)) {
		if (Array.isArray(structured.items)) return structured.items;
		return [structured];
	}
	return [];
}

const ARG_KEYS = ["documentId", "document_id", "query", "title", "path", "url", "blockId", "graphId", "name"];

/** One short line: the tool and the thing it was pointed at. */
export function toolSummary(tool: string, args: unknown): string {
	const words = tool.replace(/^mcp__[^_]+__/, "").replace(/_/g, " ");
	if (!isRecord(args)) return words;
	for (const key of ARG_KEYS) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return `${words}: ${clip(value.trim(), 60)}`;
	}
	return words;
}

function failureWords(payload: Record<string, unknown>): string {
	for (const key of ["error_detail", "output"]) {
		const value = payload[key];
		if (typeof value === "string" && value.trim()) return clip(value.trim(), 200);
	}
	return "the sitting failed";
}

function answeredWords(items: number): string {
	return items === 0 ? "answered" : items === 1 ? "answered with 1 item" : `answered with ${items} items`;
}

function clip(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ");
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function parseOutline(value: unknown): RunOutlineV1 | null {
	if (!isRecord(value) || value.schema !== RUN_OUTLINE_SCHEMA || !Array.isArray(value.phases)) return null;
	return value as unknown as RunOutlineV1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
