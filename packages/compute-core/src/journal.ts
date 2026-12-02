/**
 * The run journal's model: what `GET /api/workflows/runs/{id}` answers (`{header, events}`), the event vocabulary, and
 * the rule that assigns `seq`. Storage is the host's (libSQL in Node Choreograph, a Run Durable Object's SQLite on
 * Cloudflare); the shapes and the order are not.
 *
 * Moved from Choreograph's `src/workflow/journal-store.ts` (lane C2, 2026-12-02); that module re-exports the types and
 * keeps its libSQL store. `MemoryRunJournal` is the same contract in memory: the reference a Run DO is checked
 * against, and the journal of the workerd test.
 */

/** A run's terminal state as the harness records it. */
export type WorkflowTerminalStatus = "completed" | "failed" | "stopped" | "paused";

/**
 * Run-event enum (v1.1). Core 8 values are EXECUTION facts, not workflow
 * constructs — do NOT add wf: model values here. (`token_usage` is the terminal
 * SpawnResult rollup, NOT a mid-node incremental stream.)
 *
 * v1.1 additions:
 *   `phase_entered` / `phase_exited` — emitted by the interpreter's `phase()`
 *     shim; payload carries `{ phaseIndex, phaseTitle }`.
 *   `log` — emitted by the interpreter's `log()` shim; payload carries `{ msg }`.
 * These travel through the same per-run serial writer as node events and are
 * projected onto Contract A `phase.entered` / `phase.exited` / `log` on the
 * SSE wire. They do NOT affect the wf: RDF fold (provenance.ts ignores them).
 */
export type RunEventType =
	| "run_started"
	| "node_queued"
	| "node_started"
	| "tool_call"
	// 2026-10-20: a tool call's outcome, `{ gate, isError }` (never its result). Journals before this have none.
	| "tool_result"
	| "token_usage"
	| "node_done"
	| "run_done"
	| "error"
	// v1.1 — interpreter-level phase / log promotion
	| "phase_entered"
	| "phase_exited"
	| "log";

/** Every journal event type, in the order of the union above. */
export const RUN_EVENT_TYPES: readonly RunEventType[] = Object.freeze([
	"run_started",
	"node_queued",
	"node_started",
	"tool_call",
	"tool_result",
	"token_usage",
	"node_done",
	"run_done",
	"error",
	"phase_entered",
	"phase_exited",
	"log",
]);

/** Run-header status: the RunRecord union plus the in-flight `running` state. */
export type RunStatus = WorkflowTerminalStatus | "running";

export interface RunHeader {
	run_id: string;
	workflow_name: string;
	graph_id: string;
	owner_user_id: string;
	status: RunStatus;
	started_at: number;
	ended_at: number | null;
	duration_ms: number | null;
	agent_count: number | null;
	total_tokens: number | null;
	synthesis_doc_id: string | null;
	/** JSON escape valve — arbitrary header-level facts. */
	payload: unknown;
}

export interface RunEvent {
	run_id: string;
	seq: number;
	ts: number;
	type: RunEventType;
	sandbox_id: string | null;
	label: string | null;
	phase_index: number | null;
	/** JSON escape valve — the event-specific payload. */
	payload: unknown;
}

/** What a caller hands to `createRun`. */
export interface CreateRunInput {
	run_id: string;
	workflow_name: string;
	graph_id: string;
	owner_user_id: string;
	started_at: number;
	status?: RunStatus;
	payload?: unknown;
}

/** What a caller hands to `appendEvent` (seq + run_id are assigned/provided here). */
export interface AppendEventInput {
	type: RunEventType;
	ts?: number;
	sandbox_id?: string | null;
	label?: string | null;
	phase_index?: number | null;
	payload?: unknown;
}

/** What a caller hands to `finishRun`. */
export interface FinishRunInput {
	status: RunStatus;
	ended_at: number;
	duration_ms: number;
	agent_count: number;
	total_tokens: number;
	synthesis_doc_id?: string | null;
}

/** The body of `GET /api/workflows/runs/{id}`. */
export interface RunJournalRead {
	header: RunHeader | null;
	events: RunEvent[];
}

/**
 * The journal contract: `createRun` opens a header once, `appendEvent` assigns the next `seq` (0, 1, 2, … per run, no
 * gaps), `finishRun` closes the header, `readRun` answers `{header, events}` with events in `seq` order, and
 * `listEventsSince` is inclusive (`seq >= since`, the `?since` cursor of the events route).
 *
 * One difference is deliberate: Node's libSQL store refuses a second `createRun` for a run id (a primary key), while
 * `MemoryRunJournal` keeps the first header, as a Run Durable Object must when a Workflow retries the step that opened
 * it.
 */
export interface RunJournal {
	createRun(input: CreateRunInput): Promise<void>;
	appendEvent(runId: string, input: AppendEventInput): Promise<number>;
	finishRun(runId: string, input: FinishRunInput): Promise<void>;
	readRun(runId: string): Promise<RunJournalRead>;
	listEventsSince(runId: string, since: number, limit?: number): Promise<RunEvent[]>;
}

/** A header as `createRun` writes it. */
export function openRunHeader(input: CreateRunInput): RunHeader {
	return {
		run_id: input.run_id,
		workflow_name: input.workflow_name,
		graph_id: input.graph_id,
		owner_user_id: input.owner_user_id,
		status: input.status ?? "running",
		started_at: input.started_at,
		ended_at: null,
		duration_ms: null,
		agent_count: null,
		total_tokens: null,
		synthesis_doc_id: null,
		payload: input.payload ?? null,
	};
}

/** The event `appendEvent` stores for `seq`, with the store's clock for an event that brings none. */
export function journalEvent(runId: string, seq: number, input: AppendEventInput, now: () => number): RunEvent {
	return {
		run_id: runId,
		seq,
		ts: input.ts ?? now(),
		type: input.type,
		sandbox_id: input.sandbox_id ?? null,
		label: input.label ?? null,
		phase_index: input.phase_index ?? null,
		payload: input.payload ?? null,
	};
}

/** The journal contract in memory. Payloads are stored as JSON round-trips, as a SQL store stores them. */
export class MemoryRunJournal implements RunJournal {
	private readonly headers = new Map<string, RunHeader>();
	private readonly events = new Map<string, RunEvent[]>();

	constructor(private readonly now: () => number = () => Date.now()) {}

	async createRun(input: CreateRunInput): Promise<void> {
		if (this.headers.has(input.run_id)) return;
		this.headers.set(input.run_id, roundTrip(openRunHeader(input)));
		this.events.set(input.run_id, []);
	}

	async appendEvent(runId: string, input: AppendEventInput): Promise<number> {
		const list = this.events.get(runId) ?? [];
		this.events.set(runId, list);
		const seq = list.length;
		list.push(roundTrip(journalEvent(runId, seq, input, this.now)));
		return seq;
	}

	async finishRun(runId: string, input: FinishRunInput): Promise<void> {
		const header = this.headers.get(runId);
		if (!header) return;
		this.headers.set(runId, {
			...header,
			status: input.status,
			ended_at: input.ended_at,
			duration_ms: input.duration_ms,
			agent_count: input.agent_count,
			total_tokens: input.total_tokens,
			synthesis_doc_id: input.synthesis_doc_id ?? null,
		});
	}

	async readRun(runId: string): Promise<RunJournalRead> {
		return {
			header: this.headers.get(runId) ?? null,
			events: [...(this.events.get(runId) ?? [])],
		};
	}

	async listEventsSince(runId: string, since: number, limit = Number.POSITIVE_INFINITY): Promise<RunEvent[]> {
		return (this.events.get(runId) ?? []).filter((event) => event.seq >= since).slice(0, limit);
	}
}

function roundTrip<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}
