/**
 * Vehicle-facing workflow runtime API projections.
 *
 * The runtime store is the durable source of truth. This module owns the stable
 * HTTP wire shapes that thin clients such as Vehicle attach to: workflow
 * instance summary, run agent-session index, and collaborative session document
 * reads. Keep these projections small, camelCase, and CRDT-document friendly.
 *
 * Moved from Choreograph's `src/workflow/runtime-api.ts` (lane C2, 2026-12-02), which keeps only its Node SSE writer
 * and re-exports these. The one change: a listed chat's facts are a type parameter (`Chat`), so this module does not
 * reach into Choreograph's chat catalogue; Choreograph instantiates it with its chat facts type.
 */

import type {
	AgentSessionBudgetSnapshot,
	AgentSessionBudgetVectorV1,
	AgentSessionControlMutationResult,
	AgentSessionDocumentOp,
	AgentSessionEvent,
	AgentSessionRecord,
	WorkflowInstanceRecord,
} from "./run-records.js";

export interface WorkflowRuntimeRunProjection {
	runId: string;
	workflowName: string;
	graphId: string;
	ownerUserId: string;
	status: string;
	sourceSha256: string | null;
	resumeFromRunId: string | null;
	frontier: unknown;
	pauseRequestedAt: number | null;
	pauseReason: string | null;
	/** A stop: when it was asked for, by whom (the owner's user id), and their words if they gave any. */
	stopRequestedAt: number | null;
	stoppedBy: string | null;
	stopReason: string | null;
	startedAt: number;
	updatedAt: number;
	endedAt: number | null;
	payload: unknown;
}

export interface WorkflowRuntimeAgentProjection<Chat = never> {
	sessionId: string;
	runId: string;
	workflowName: string;
	graphId: string;
	nodeKey: string;
	label: string;
	phaseIndex: number;
	agentId: string | null;
	sandboxId: string | null;
	model: string;
	status: string;
	frontier: unknown;
	result: unknown;
	runtimeKind: string | null;
	runtimeBinding: unknown;
	runtimeBindingDigest: string | null;
	agentOntologyBinding: unknown;
	agentOntologyBindingDigest: string | null;
	sandboxGeneration: number;
	agentCheckpoint: unknown;
	meaningfulObjects: unknown;
	createdAt: number;
	updatedAt: number;
	completedAt: number | null;
	attach: {
		kind: "agent-session";
		sessionId: string;
		runId: string;
		nodeKey: string;
		objectRef: unknown;
	};
	/** Present for a listed chat: title, resolved model and provider, `createdAt`, `lastActivityAt`. */
	chat?: Chat;
}

export interface WorkflowRuntimeAgentEventProjection {
	sessionId: string;
	seq: number;
	ts: number;
	type: string;
	/** The command the event belongs to, or null (docs/agent-session-contract.md, section 7). */
	commandId: string | null;
	payload: unknown;
}

export interface WorkflowRuntimeDocumentOpProjection {
	sessionId: string;
	revision: number;
	changeId: string;
	ts: number;
	actor: string;
	kind: string;
	patch: unknown;
}

export interface WorkflowRuntimeDocumentBackendProjection {
	schema: unknown;
	backend: unknown;
	crdt: unknown;
	roomId: unknown;
	revision: number;
	changeId: string | null;
}

export interface WorkflowRuntimeAgentControlProjection<Chat = never> {
	session: WorkflowRuntimeAgentProjection<Chat>;
	document: unknown;
	events: WorkflowRuntimeAgentEventProjection[];
	documentOp?: WorkflowRuntimeDocumentOpProjection;
	applied: boolean;
	driver: string | null;
	reason?: string;
}

export function projectRuntimeInstance(instance: WorkflowInstanceRecord): WorkflowRuntimeRunProjection {
	return {
		runId: instance.run_id,
		workflowName: instance.workflow_name,
		graphId: instance.graph_id,
		ownerUserId: instance.owner_user_id,
		status: instance.status,
		sourceSha256: instance.source_sha256,
		resumeFromRunId: instance.resume_from_run_id,
		frontier: parseMaybeJson(instance.frontier_json),
		pauseRequestedAt: instance.pause_requested_at,
		pauseReason: instance.pause_reason,
		stopRequestedAt: instance.stop_requested_at,
		stoppedBy: instance.stop_requested_by,
		stopReason: instance.stop_reason,
		startedAt: instance.started_at,
		updatedAt: instance.updated_at,
		endedAt: instance.ended_at,
		payload: parseMaybeJson(instance.payload_json),
	};
}

export function projectAgentSession<Chat = never>(
	session: AgentSessionRecord,
	chat?: Chat,
): WorkflowRuntimeAgentProjection<Chat> {
	const document = asRecord(parseMaybeJson(session.document_json));
	const source = asRecord(document.source);
	const runtime = asRecord(document.runtime);
	const meaningfulObjects = asRecord(document.meaningfulObjects);
	return {
		sessionId: session.session_id,
		runId: session.run_id,
		workflowName: session.workflow_name,
		graphId: session.graph_id,
		nodeKey: session.node_key,
		label: session.label,
		phaseIndex: session.phase_index,
		agentId: session.agent_id,
		sandboxId: session.sandbox_id,
		model: session.model,
		status: session.status,
		frontier: parseMaybeJson(session.frontier_json),
		result: parseMaybeJson(session.result_json),
		runtimeKind: typeof runtime.kind === "string" ? runtime.kind : null,
		runtimeBinding: source.runtimeBinding,
		runtimeBindingDigest: typeof source.runtimeBindingDigest === "string" ? source.runtimeBindingDigest : null,
		agentOntologyBinding: source.agentOntologyBinding,
		agentOntologyBindingDigest:
			typeof source.agentOntologyBindingDigest === "string" ? source.agentOntologyBindingDigest : null,
		sandboxGeneration: typeof runtime.sandboxGeneration === "number" ? runtime.sandboxGeneration : 0,
		agentCheckpoint: runtime.checkpoint,
		meaningfulObjects,
		createdAt: session.created_at,
		updatedAt: session.updated_at,
		completedAt: session.completed_at,
		attach: {
			kind: "agent-session",
			sessionId: session.session_id,
			runId: session.run_id,
			nodeKey: session.node_key,
			objectRef: meaningfulObjects.agentSession,
		},
		...(chat ? { chat } : {}),
	};
}

/**
 * A Session's budget account as a caller reads it: what it may spend in all, what it has spent and holds reserved, and
 * what remains, per dimension (turns are model calls; tokens, cost in USD micros, wall time, artifact bytes). The
 * account is the Session's whole life, every generation, so a chat edge can keep a per-thread budget against it.
 */
export function projectAgentSessionBudget(snapshot: AgentSessionBudgetSnapshot | null): {
	readonly limit: AgentSessionBudgetVectorV1;
	readonly spent: AgentSessionBudgetVectorV1;
	readonly reserved: AgentSessionBudgetVectorV1;
	readonly remaining: AgentSessionBudgetVectorV1;
	readonly exhausted: boolean;
	readonly revision: number;
} | null {
	if (!snapshot) return null;
	const { account } = snapshot;
	return {
		limit: account.limit,
		spent: account.spent,
		reserved: account.reserved,
		remaining: snapshot.available,
		exhausted: account.exhausted,
		revision: account.revision,
	};
}

export function projectAgentSessionEvent(event: AgentSessionEvent): WorkflowRuntimeAgentEventProjection {
	return {
		sessionId: event.session_id,
		seq: event.seq,
		ts: event.ts,
		type: event.type,
		commandId: agentSessionEventCommandId(event),
		payload: event.payload,
	};
}

/**
 * The command an event belongs to, wherever its writer put it (the row's column, a host event's payload, a body
 * event's `payload.value`), so a chat edge attributes every event by one field. Null for lifecycle events.
 */
export function agentSessionEventCommandId(event: AgentSessionEvent): string | null {
	const row = (event as { command_id?: unknown }).command_id;
	if (typeof row === "string" && row) return row;
	const payload = asRecord(event.payload);
	if (typeof payload.commandId === "string" && payload.commandId) return payload.commandId;
	const value = asRecord(payload.value);
	return typeof value.commandId === "string" && value.commandId ? value.commandId : null;
}

export function projectAgentSessionDocumentOp(op: AgentSessionDocumentOp): WorkflowRuntimeDocumentOpProjection {
	return {
		sessionId: op.session_id,
		revision: op.rev,
		changeId: op.change_id,
		ts: op.ts,
		actor: op.actor,
		kind: op.kind,
		patch: op.patch,
	};
}

export function projectAgentSessionControlMutation(
	result: AgentSessionControlMutationResult,
): WorkflowRuntimeAgentControlProjection {
	return {
		session: projectAgentSession(result.session),
		document: result.document,
		events: result.events.map(projectAgentSessionEvent),
		documentOp: result.documentOp ? projectAgentSessionDocumentOp(result.documentOp) : undefined,
		applied: result.applied,
		driver: result.driver,
		reason: result.reason,
	};
}

export function projectAgentSessionDocumentBackend(document: unknown): WorkflowRuntimeDocumentBackendProjection {
	const record =
		document && typeof document === "object" && !Array.isArray(document) ? (document as Record<string, unknown>) : {};
	const collab =
		record.collab && typeof record.collab === "object" && !Array.isArray(record.collab)
			? (record.collab as Record<string, unknown>)
			: {};
	return {
		schema: collab.schema ?? "choreograph.agent-session-collab.v1",
		backend: collab.backend ?? "oplog",
		crdt: collab.crdt ?? "loro",
		roomId: collab.roomId,
		revision: typeof collab.revision === "number" ? collab.revision : 0,
		changeId: typeof collab.changeId === "string" ? collab.changeId : null,
	};
}

export function parseMaybeJson(value: unknown): unknown {
	if (typeof value !== "string" || value.length === 0) return undefined;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function resolveAgentSessionSinceCursor(sinceParam: string | null, lastEventId: string | undefined): number {
	const fromQuery = sinceParam != null ? Number.parseInt(sinceParam, 10) : Number.NaN;
	if (Number.isFinite(fromQuery)) {
		return fromQuery;
	}
	const fromHeader = lastEventId != null ? Number.parseInt(lastEventId, 10) : Number.NaN;
	if (Number.isFinite(fromHeader)) {
		return fromHeader;
	}
	return -1;
}

export function resolveAgentSessionRevisionCursor(sinceParam: string | null): number {
	const parsed = sinceParam != null ? Number.parseInt(sinceParam, 10) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : 0;
}

export function isTerminalAgentSessionStatus(status: string | undefined): boolean {
	return status === "completed" || status === "failed" || status === "paused" || status === "restartable";
}

/** One agent-session event as an SSE frame: `event: <type>`, `id: <seq>`, the projected event as `data`. */
export function agentSessionSseFrame(event: AgentSessionEvent): string {
	const projected = projectAgentSessionEvent(event);
	return `event: ${projected.type}\nid: ${projected.seq}\ndata: ${JSON.stringify(projected)}\n\n`;
}
