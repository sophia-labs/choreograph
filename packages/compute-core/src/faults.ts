/**
 * The error classes both hosts throw and catch by class: a coded refusal (`InvocationFault`, answered as
 * `{error, code}`), and the pause and stop a run meets at its next safe point.
 *
 * Moved into this leaf module (lane C2, 2026-12-02) from Choreograph's `src/workflow/invocation.ts` (which imports Ajv)
 * and `src/workflow/runtime-control.ts` (whose imports drag in the runtime store, ~33,000 lines with libSQL,
 * `child_process` and `fs`). Both re-export these, so `instanceof` holds across the two hosts' code.
 */

export interface InvocationErrorEnvelope {
	readonly code: string;
	readonly message: string;
	readonly details?: unknown;
}

export class InvocationFault extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status: number,
		readonly details?: unknown,
	) {
		super(message);
		this.name = "InvocationFault";
	}

	toEnvelope(): InvocationErrorEnvelope {
		return {
			code: this.code,
			message: this.message,
			...(this.details === undefined ? {} : { details: this.details }),
		};
	}
}

/** Where a run stood when it paused or stopped. */
export interface WorkflowFrontier {
	kind: "before-node" | "after-node" | "before-beat" | "after-beat" | "run-started" | "run-finished";
	nodeKey?: string;
	sessionId?: string;
	label?: string;
	phaseIndex?: number;
	beatId?: string;
	ts: number;
}

export class WorkflowPausedError extends Error {
	readonly code = "workflow_paused";

	constructor(
		readonly runId: string,
		readonly frontier: WorkflowFrontier,
	) {
		super(`workflow ${runId} paused at ${frontier.kind}${frontier.nodeKey ? `:${frontier.nodeKey}` : ""}`);
		this.name = "WorkflowPausedError";
	}
}

/**
 * A run its owner stopped: thrown at the next safe point instead of starting a sitting, and caught by the harness,
 * which marks the run `stopped` (never resumable, unlike a pause).
 */
export class WorkflowStoppedError extends Error {
	readonly code = "workflow_stopped";

	constructor(
		readonly runId: string,
		readonly frontier: WorkflowFrontier,
		readonly stoppedBy: string | null,
	) {
		super(stoppedSittingWords(stoppedBy));
		this.name = "WorkflowStoppedError";
	}
}

export function isWorkflowStoppedError(err: unknown): err is WorkflowStoppedError {
	return (
		err instanceof WorkflowStoppedError ||
		Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "workflow_stopped")
	);
}

/** What a sitting ended by its run's stop records ("Stopped by owner."). */
export function stoppedSittingWords(stoppedBy: string | null | undefined): string {
	return stoppedBy ? `Stopped by ${stoppedBy}.` : "Stopped.";
}

export function isWorkflowPausedError(err: unknown): err is WorkflowPausedError {
	return (
		err instanceof WorkflowPausedError ||
		Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "workflow_paused")
	);
}
