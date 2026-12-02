/**
 * The durable rows a run's projections read: a workflow instance, an agent session, its events, document ops, control
 * results and budget account. These are the runtime store's row shapes (snake_case, as stored); the projections in
 * `run-projections.ts` turn them into the camelCase wire shapes of the run API.
 *
 * Moved from Choreograph's `src/workflow/runtime-store.ts` (lane C2, 2026-12-02), which re-exports them and keeps the
 * store. A Cloudflare host stores the same rows in a Run Durable Object or D1 and answers with the same projections.
 */

import type { WorkflowTerminalStatus } from "./journal.js";

/** `stopping`: a stop was asked for and the run's live sittings are being ended; it becomes `stopped`. */
export type WorkflowRuntimeStatus = "running" | "pausing" | "paused" | "resuming" | "stopping" | WorkflowTerminalStatus;

/** Latest durable run outcome. Body residency/passivation is not a Session outcome. */
export type AgentSessionStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export type AgentSessionLifecycleState = "open" | "closing" | "closed" | "faulted";

export interface WorkflowInstanceRecord {
	run_id: string;
	workflow_name: string;
	graph_id: string;
	owner_user_id: string;
	status: WorkflowRuntimeStatus;
	source_sha256: string | null;
	source_text: string | null;
	inputs_json: string;
	resume_from_run_id: string | null;
	frontier_json: string | null;
	pause_requested_at: number | null;
	pause_reason: string | null;
	/** When a stop was asked for, by whom (the owner's user id), and in what words: set once, never cleared. */
	stop_requested_at: number | null;
	stop_requested_by: string | null;
	stop_reason: string | null;
	started_at: number;
	updated_at: number;
	ended_at: number | null;
	payload_json: string | null;
}

export interface AgentSessionRecord {
	session_id: string;
	run_id: string;
	owner_user_id: string;
	graph_owner_principal: string;
	graph_id: string;
	workflow_name: string;
	node_key: string;
	label: string;
	phase_index: number;
	agent_id: string | null;
	sandbox_id: string | null;
	model: string;
	family_root_session_id: string;
	status: AgentSessionStatus;
	lifecycle_state: AgentSessionLifecycleState;
	frontier_json: string | null;
	result_json: string | null;
	lifecycle_terminal_digest: string | null;
	document_json: string;
	created_at: number;
	updated_at: number;
	completed_at: number | null;
}

export interface AgentSessionEvent {
	session_id: string;
	seq: number;
	ts: number;
	type: string;
	causation_id: string | null;
	command_id: string | null;
	payload: unknown;
}

/** The five host-enforced dimensions shared by runtime bindings and child slices. */
export interface AgentSessionBudgetVectorV1 {
	readonly turns: number;
	readonly wallTimeMs: number;
	readonly tokens: number;
	readonly costUsdMicros: number;
	readonly artifactBytes: number;
}

export type AgentSessionBudgetDimension = keyof AgentSessionBudgetVectorV1;

export interface AgentSessionBudgetAccountRecord {
	readonly session_id: string;
	readonly limit: AgentSessionBudgetVectorV1;
	readonly reserved: AgentSessionBudgetVectorV1;
	readonly spent: AgentSessionBudgetVectorV1;
	readonly exhausted: boolean;
	readonly revision: number;
	readonly created_at: number;
	readonly updated_at: number;
}

export type AgentSessionBudgetLedgerEntryKind =
	| "account_opened"
	| "child_allocated"
	| "child_settled"
	| "child_released"
	| "inference_reserved"
	| "inference_settled"
	| "inference_indeterminate"
	| "inference_released";

/** Immutable accounting testimony. Every entry carries every dimension, including zero deltas. */
export interface AgentSessionBudgetLedgerEntryRecord {
	readonly entry_id: string;
	readonly session_id: string;
	readonly ordinal: number;
	readonly kind: AgentSessionBudgetLedgerEntryKind;
	readonly reference_id: string;
	readonly reserved_delta: AgentSessionBudgetVectorV1;
	readonly spent_delta: AgentSessionBudgetVectorV1;
	readonly detail: unknown;
	readonly created_at: number;
}

export interface AgentSessionBudgetSnapshot {
	readonly account: AgentSessionBudgetAccountRecord;
	readonly available: AgentSessionBudgetVectorV1;
	readonly entries: readonly AgentSessionBudgetLedgerEntryRecord[];
}

export interface AgentSessionDocumentOp {
	session_id: string;
	rev: number;
	change_id: string;
	ts: number;
	actor: string;
	kind: string;
	patch: unknown;
	document: Record<string, unknown>;
}

export interface AgentSessionControlMutationResult {
	session: AgentSessionRecord;
	document: Record<string, unknown>;
	events: AgentSessionEvent[];
	documentOp?: AgentSessionDocumentOp;
	applied: boolean;
	driver: string | null;
	reason?: "not_driver" | "stale_claim";
}
