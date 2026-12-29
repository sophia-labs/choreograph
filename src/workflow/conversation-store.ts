/**
 * The record a conversation keeps of itself (`docs/conversation-window-contract.md`): what was said to her, what she
 * answered, the stretches that have closed, and the sessions it has had. The tables live in the runtime store's
 * database, and every entry is written in the transaction of the session event it records, so the record and the
 * stream cannot disagree. `runtime-store.ts` calls in at three places: its schema, the opening of a session, and the
 * append of a session event.
 */

import type { InStatement, ResultSet, Row } from "@libsql/client";
import { canonicalJson } from "@sophia-labs/canonical-json";
import {
	ASSUMED_CONTEXT_WINDOW,
	type ConversationEntry,
	type ConversationEntryKind,
	type ConversationModelCall,
	type ConversationOverhead,
	type ConversationRollReason,
	type ConversationStretch,
	closeOpenRun,
	conversationSettings,
	didLine,
	overheadOfCall,
	sizeOf,
} from "../agent-runtime/conversation-window.js";
import {
	type SessionThreadConversationSpecV1,
	type SessionThreadMessageKind,
	type SessionThreadTurnV1,
	sessionThreadTurnOfPayload,
} from "../agent-runtime/session-thread.js";

export type ConversationKey = SessionThreadConversationSpecV1["key"];

const KEY_COLUMNS = `graph_owner_principal TEXT NOT NULL, graph_id TEXT NOT NULL, agent_key TEXT NOT NULL,
	thread_key TEXT NOT NULL`;
const KEY = "graph_owner_principal, graph_id, agent_key, thread_key";
const WHERE_KEY = "graph_owner_principal = ? AND graph_id = ? AND agent_key = ? AND thread_key = ?";

export const CONVERSATION_SCHEMA: readonly string[] = [
	`CREATE TABLE IF NOT EXISTS conversation_sessions (
		${KEY_COLUMNS},
		session_id         TEXT PRIMARY KEY,
		opening_command_id TEXT NOT NULL,
		mode_iri           TEXT,
		context_window     INTEGER,
		roll_mark          TEXT,
		closing_at         INTEGER,
		window_size        INTEGER,
		opening_size       INTEGER,
		opened_at          INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS conversation_sessions_by_key ON conversation_sessions (${KEY})`,
	`CREATE TABLE IF NOT EXISTS conversation_entries (
		${KEY_COLUMNS},
		ordinal      INTEGER NOT NULL,
		entry_id     TEXT NOT NULL,
		kind         TEXT NOT NULL CHECK (kind IN ('said', 'context', 'did', 'answered', 'cut', 'withdrawn')),
		client_id    TEXT,
		speaker_json TEXT,
		message_kind TEXT CHECK (message_kind IN ('prompt', 'chime')),
		event_id     TEXT,
		command_id   TEXT NOT NULL,
		session_id   TEXT NOT NULL,
		text         TEXT NOT NULL,
		size         INTEGER NOT NULL,
		at           INTEGER NOT NULL,
		members_json TEXT,
		tool         TEXT,
		ok           INTEGER CHECK (ok IN (0, 1)),
		code         TEXT,
		PRIMARY KEY (${KEY}, entry_id),
		UNIQUE (${KEY}, ordinal)
	)`,
	`CREATE TABLE IF NOT EXISTS conversation_stretches (
		${KEY_COLUMNS},
		number         INTEGER NOT NULL,
		first_entry_id TEXT NOT NULL,
		first_ordinal  INTEGER NOT NULL,
		last_entry_id  TEXT NOT NULL,
		last_ordinal   INTEGER NOT NULL,
		size           INTEGER NOT NULL,
		state          TEXT NOT NULL CHECK (state IN ('due', 'written', 'quiet', 'refused')),
		tries          INTEGER NOT NULL DEFAULT 0,
		closed_at      INTEGER NOT NULL,
		PRIMARY KEY (${KEY}, first_entry_id),
		UNIQUE (${KEY}, number)
	)`,
	`CREATE TABLE IF NOT EXISTS conversation_recollections (
		${KEY_COLUMNS},
		id              TEXT NOT NULL,
		level           INTEGER NOT NULL,
		text            TEXT NOT NULL,
		first_entry_id  TEXT NOT NULL,
		last_entry_id   TEXT NOT NULL,
		source_ids_json TEXT NOT NULL,
		room            TEXT NOT NULL,
		members_json    TEXT,
		model           TEXT NOT NULL,
		request_digest  TEXT NOT NULL,
		request_json    TEXT NOT NULL,
		stop_reason     TEXT NOT NULL,
		state           TEXT NOT NULL CHECK (state IN ('kept', 'stale')),
		created_at      INTEGER NOT NULL,
		PRIMARY KEY (${KEY}, id)
	)`,
];

type Execute = (statement: InStatement) => Promise<{ rows: Row[] }>;
interface Tx {
	execute(statement: { sql: string; args: unknown[] }): Promise<{ rows: Row[] }>;
}

export interface ConversationSessionRow {
	readonly key: ConversationKey;
	readonly sessionId: string;
	readonly openingCommandId: string;
	readonly modeIri: string | null;
	readonly contextWindow: number;
	readonly rollMark: ConversationRollReason | null;
	/** Set in the transaction that found nothing pending: from then on the session takes no message. */
	readonly closingAt: number | null;
	/** The window it opened on, and that with its first message, note and context; null when it was adopted. */
	readonly windowSize: number | null;
	readonly openingSize: number | null;
	readonly openedAt: number;
}

/** The code of a `cut` written for a message whose session ended (a crash, a fault) without an ending for it. */
export const SESSION_ENDED_CODE = "session_ended";
/** The same when a person cancelled the session: nobody is told to send that message again. */
export const CANCELLED_CODE = "cancelled";
/** The request id a rollover cancels its spent session with; any other in that table is a person's. */
export const ROLLOVER_REQUEST_ID = "conversation-rollover";
/** `roll_mark` of a session whose opening call died before the thread was bound to it. */
const LOST = "lost";

function keyArgs(key: ConversationKey): string[] {
	return [key.graphOwnerPrincipal, key.graphId, key.agentKey, key.threadKey];
}

function rowToSession(row: Row): ConversationSessionRow {
	return {
		key: {
			graphOwnerPrincipal: String(row.graph_owner_principal),
			graphId: String(row.graph_id),
			agentKey: String(row.agent_key),
			threadKey: String(row.thread_key),
		},
		sessionId: String(row.session_id),
		openingCommandId: String(row.opening_command_id),
		modeIri: row.mode_iri == null ? null : String(row.mode_iri),
		contextWindow: row.context_window == null ? ASSUMED_CONTEXT_WINDOW : Number(row.context_window),
		rollMark: row.roll_mark == null ? null : (String(row.roll_mark) as ConversationRollReason),
		closingAt: row.closing_at == null ? null : Number(row.closing_at),
		windowSize: row.window_size == null ? null : Number(row.window_size),
		openingSize: row.opening_size == null ? null : Number(row.opening_size),
		openedAt: Number(row.opened_at),
	};
}

function rowToEntry(row: Row): ConversationEntry {
	return {
		ordinal: Number(row.ordinal),
		entryId: String(row.entry_id),
		kind: String(row.kind) as ConversationEntryKind,
		clientId: row.client_id == null ? null : String(row.client_id),
		speaker: row.speaker_json == null ? null : JSON.parse(String(row.speaker_json)),
		messageKind: row.message_kind == null ? null : (String(row.message_kind) as SessionThreadMessageKind),
		eventId: row.event_id == null ? null : String(row.event_id),
		commandId: String(row.command_id),
		sessionId: String(row.session_id),
		text: String(row.text),
		size: Number(row.size),
		at: Number(row.at),
		members: row.members_json == null ? null : JSON.parse(String(row.members_json)),
		...(row.tool == null ? {} : { tool: String(row.tool), ok: Number(row.ok) === 1 }),
		...(row.code == null ? {} : { code: String(row.code) }),
	};
}

function rowToStretch(row: Row): ConversationStretch {
	return {
		number: Number(row.number),
		firstEntryId: String(row.first_entry_id),
		firstOrdinal: Number(row.first_ordinal),
		lastEntryId: String(row.last_entry_id),
		lastOrdinal: Number(row.last_ordinal),
		size: Number(row.size),
		state: String(row.state) as ConversationStretch["state"],
		tries: Number(row.tries),
		closedAt: Number(row.closed_at),
	};
}

async function readSession(execute: Execute, sessionId: string): Promise<ConversationSessionRow | null> {
	const found = await execute({
		sql: "SELECT * FROM conversation_sessions WHERE session_id = ?",
		args: [sessionId],
	});
	return found.rows[0] ? rowToSession(found.rows[0]) : null;
}

// ── Inside the runtime store's transactions ─────────────────────────────────

interface NewEntry {
	readonly entryId: string;
	readonly kind: ConversationEntryKind;
	readonly commandId: string;
	readonly text: string;
	readonly at: number;
	readonly clientId?: string;
	readonly speaker?: unknown;
	readonly messageKind?: SessionThreadMessageKind;
	readonly eventId?: string;
	readonly members?: readonly string[];
	readonly tool?: string;
	readonly ok?: boolean;
	readonly code?: string;
}

export async function appendEntryTx(tx: Tx, session: ConversationSessionRow, entry: NewEntry): Promise<void> {
	const key = keyArgs(session.key);
	await tx.execute({
		sql: `INSERT INTO conversation_entries
		        (${KEY}, ordinal, entry_id, kind, client_id, speaker_json, message_kind, event_id, command_id, session_id,
		         text, size, at, members_json, tool, ok, code)
		      SELECT ?, ?, ?, ?, COALESCE(MAX(ordinal), -1) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
		        FROM conversation_entries WHERE ${WHERE_KEY}
		      ON CONFLICT DO NOTHING`,
		args: [
			...key,
			entry.entryId,
			entry.kind,
			entry.clientId ?? null,
			entry.speaker === undefined ? null : canonicalJson(entry.speaker),
			entry.messageKind ?? null,
			entry.eventId ?? null,
			entry.commandId,
			session.sessionId,
			entry.text,
			sizeOf(entry.tool ? didLine(entry as Required<NewEntry>) : entry.text),
			entry.at,
			entry.members ? canonicalJson(entry.members) : null,
			entry.tool ?? null,
			entry.ok === undefined ? null : entry.ok ? 1 : 0,
			entry.code ?? null,
			...key,
		],
	});
}

/** Close the open run if it is due to close (`closeOpenRun`). A stretch, once written, is never computed again. */
async function closeOpenRunTx(
	tx: Tx,
	session: ConversationSessionRow,
	now: number,
	next?: { readonly at: number; readonly members: readonly string[] | null },
): Promise<void> {
	const key = keyArgs(session.key);
	const run = await tx.execute({
		sql: `SELECT * FROM conversation_entries
		       WHERE ${WHERE_KEY}
		         AND ordinal > COALESCE((SELECT MAX(last_ordinal) FROM conversation_stretches WHERE ${WHERE_KEY}), -1)
		       ORDER BY ordinal`,
		args: [...key, ...key],
	});
	const close = closeOpenRun(conversationSettings(), run.rows.map(rowToEntry), session.sessionId, next);
	if (!close) return;
	await tx.execute({
		sql: `INSERT INTO conversation_stretches
		        (${KEY}, number, first_entry_id, first_ordinal, last_entry_id, last_ordinal, size, state, tries, closed_at)
		      SELECT ?, ?, ?, ?, COALESCE(MAX(number), 0) + 1, ?, ?, ?, ?, ?, 'due', 0, ?
		        FROM conversation_stretches WHERE ${WHERE_KEY}
		      ON CONFLICT DO NOTHING`,
		args: [
			...key,
			close.firstEntryId,
			close.firstOrdinal,
			close.lastEntryId,
			close.lastOrdinal,
			close.size,
			now,
			...key,
		],
	});
}

async function recordSaidTx(
	tx: Tx,
	session: ConversationSessionRow,
	input: {
		readonly commandId: string;
		readonly text: string;
		readonly turn: SessionThreadTurnV1;
		readonly members?: readonly string[];
		readonly at: number;
	},
): Promise<void> {
	// The same message again, after the session that first took it was lost: the one that will answer it has it now.
	const moved = await tx.execute({
		sql: `UPDATE conversation_entries SET session_id = ?
		       WHERE ${WHERE_KEY} AND command_id = ? AND kind IN ('said', 'context', 'withdrawn')
		         AND NOT EXISTS (SELECT 1 FROM conversation_entries AS ended
		                          WHERE ended.graph_owner_principal = conversation_entries.graph_owner_principal
		                            AND ended.graph_id = conversation_entries.graph_id
		                            AND ended.agent_key = conversation_entries.agent_key
		                            AND ended.thread_key = conversation_entries.thread_key
		                            AND ended.command_id = conversation_entries.command_id
		                            AND ended.kind IN ('answered', 'cut'))
		      RETURNING entry_id`,
		args: [session.sessionId, ...keyArgs(session.key), input.commandId],
	});
	if (moved.rows.length > 0) return;
	await closeOpenRunTx(tx, session, input.at, { at: input.at, members: input.members ?? null });
	const members = input.members ? { members: input.members } : {};
	for (const context of input.turn.context ?? []) {
		await appendEntryTx(tx, session, {
			entryId: `context:${context.eventId}`,
			kind: "context",
			commandId: input.commandId,
			text: context.text,
			at: input.at,
			clientId: context.sender,
			eventId: context.eventId,
			...members,
		});
	}
	await appendEntryTx(tx, session, {
		entryId: `said:${input.commandId}`,
		kind: "said",
		commandId: input.commandId,
		text: input.text,
		at: input.at,
		clientId: input.turn.clientId,
		speaker: input.turn.speaker,
		messageKind: input.turn.kind,
		...(input.turn.eventId ? { eventId: input.turn.eventId } : {}),
		...members,
	});
}

/** A session of a conversation opens, in the transaction that creates it: whose it is, and the message it opens with. */
export async function openConversationSessionTx(
	tx: Tx,
	sessionId: string,
	thread: {
		readonly openingCommandId: string;
		readonly turn: SessionThreadTurnV1;
		readonly conversation?: SessionThreadConversationSpecV1;
	},
	now: number,
): Promise<void> {
	const conversation = thread.conversation;
	if (!conversation) return;
	const windowSize = (conversation.window?.turns ?? []).reduce((sum, turn) => sum + sizeOf(turn.text), 0);
	const context = (thread.turn.context ?? []).reduce((sum, message) => sum + sizeOf(message.text), 0);
	await tx.execute({
		sql: `INSERT INTO conversation_sessions
		        (${KEY}, session_id, opening_command_id, mode_iri, window_size, opening_size, opened_at)
		      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
		args: [
			...keyArgs(conversation.key),
			sessionId,
			thread.openingCommandId,
			conversation.modeIri ?? null,
			windowSize,
			windowSize + sizeOf(conversation.text) + sizeOf(conversation.note ?? "") + context,
			now,
		],
	});
	const session = await readSession((s) => tx.execute(s as never), sessionId);
	if (!session) throw new Error(`conversation session ${sessionId} was not recorded`);
	await recordSaidTx(tx, session, {
		commandId: thread.openingCommandId,
		text: conversation.text,
		turn: thread.turn,
		...(conversation.members ? { members: conversation.members } : {}),
		at: now,
	});
}

const RECORDED = new Set([
	"command.accepted",
	"command.cancelled",
	"message.completed",
	"turn.failed",
	"budget.exhausted",
	"compaction.completed",
	"tool.completed",
	"tool.failed",
]);

/** The tools a turn ends with: her answer, not something she did. */
const ENDING_TOOLS = new Set(["done", "submit"]);

/**
 * One tool call of the running turn, from the session's own events (`tool.completed`, `tool.failed`). They name the tool
 * and, for a write, its targets, and carry neither the command nor the call's id nor its arguments
 * (`session-event-mirror.ts`): the command is the last `turn.started`'s, and the entry is numbered within it. A failed
 * write names its target only on its `tool.started`, taken when that tool was started once in the turn, never guessed.
 */
async function recordDidTx(
	tx: Tx,
	session: ConversationSessionRow,
	value: Record<string, unknown>,
	ok: boolean,
	at: number,
): Promise<void> {
	const tool = String(value.tool ?? "");
	if (!tool || ENDING_TOOLS.has(tool)) return;
	const turn = await tx.execute({
		sql: `SELECT seq, json_extract(payload_json, '$.value.commandId') AS command_id FROM agent_session_events
		       WHERE session_id = ? AND type = 'turn.started' ORDER BY seq DESC LIMIT 1`,
		args: [session.sessionId],
	});
	const commandId = turn.rows[0]?.command_id;
	if (typeof commandId !== "string") return;
	let targets = value.targets;
	if (!Array.isArray(targets)) {
		const started = await tx.execute({
			sql: `SELECT json_extract(payload_json, '$.value.targets') AS targets FROM agent_session_events
			       WHERE session_id = ? AND type = 'tool.started' AND seq > ? AND json_extract(payload_json, '$.value.tool') = ?`,
			args: [session.sessionId, Number(turn.rows[0]?.seq), tool],
		});
		const only = started.rows.length === 1 ? started.rows[0]?.targets : null;
		targets = typeof only === "string" ? JSON.parse(only) : [];
	}
	const [first, ...others] = targets as Array<{ id?: string; documentId?: string; title?: string }>;
	const name = first ? String(first.title ?? first.documentId ?? first.id ?? "") : "";
	const seen = await tx.execute({
		sql: `SELECT COUNT(*) AS n FROM conversation_entries WHERE ${WHERE_KEY} AND command_id = ? AND kind = 'did'`,
		args: [...keyArgs(session.key), commandId],
	});
	const more = new Set(others.map((target) => target.title ?? target.documentId ?? target.id)).size;
	await appendEntryTx(tx, session, {
		entryId: `did:${commandId}:${Number(seen.rows[0]?.n ?? 0) + 1}`,
		kind: "did",
		commandId,
		text: `${name
			.replace(/[\s[\]"]+/g, " ")
			.trim()
			.slice(0, 100)}${name && more > 1 ? ` and ${more - 1} more` : ""}`,
		at,
		tool,
		ok,
	});
}

/** The session's own account refused or overran a call; a person's empty credit balance is another matter. */
function cutByAccount(message: string): boolean {
	return (
		/budget is exhausted|budget cannot admit|budget exceeded|budget_exhausted/i.test(message) &&
		!/credit/i.test(message)
	);
}

/**
 * Record what a session event says of its conversation, in the event's own transaction, and return the event's payload
 * (a turn cut short by the account gains `rollover: true`). Every other event, and every other session, is untouched.
 */
export async function recordConversationEventTx(
	tx: Tx,
	sessionId: string,
	event: { readonly type: string; readonly ts: number; readonly payload?: unknown },
): Promise<unknown> {
	if (!RECORDED.has(event.type)) return event.payload;
	const session = await readSession((s) => tx.execute(s as never), sessionId);
	if (!session) return event.payload;
	const payload = (event.payload ?? {}) as Record<string, unknown>;
	const value = (payload.value ?? payload) as Record<string, unknown>;
	const commandId = typeof value.commandId === "string" ? value.commandId : undefined;

	if (event.type === "compaction.completed") {
		// pi summarised the session in its own words: the next window is compiled from ours, and the summary is dropped.
		if (value.aborted !== true) await markTx(tx, sessionId, "compacted");
		return event.payload;
	}
	if (event.type === "tool.completed" || event.type === "tool.failed") {
		await recordDidTx(tx, session, value, event.type === "tool.completed", event.ts);
		return event.payload;
	}
	if (!commandId) return event.payload;
	if (event.type === "command.accepted") {
		const found = await tx.execute({
			sql: "SELECT client_id, name, payload_json FROM agent_session_commands WHERE command_id = ? AND session_id = ?",
			args: [commandId, sessionId],
		});
		const row = found.rows[0];
		if (!row || (row.name !== "prompt" && row.name !== "chime")) return event.payload;
		const said = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
		const clientId = String(row.client_id);
		const members = Array.isArray(said.members) ? (said.members as string[]) : undefined;
		await recordSaidTx(tx, session, {
			commandId,
			text: String(said.text ?? ""),
			turn: sessionThreadTurnOfPayload(said, clientId, row.name) ?? { clientId, kind: row.name },
			...(members ? { members } : {}),
			at: event.ts,
		});
		return event.payload;
	}

	const answered = event.type === "message.completed";
	const cut = event.type === "turn.failed" && cutByAccount(String(value.message ?? ""));
	await appendEntryTx(tx, session, {
		entryId: `${answered ? "answered" : "cut"}:${commandId}`,
		kind: answered ? "answered" : "cut",
		commandId,
		// What she had said when a turn was cut short is kept as hers.
		text: String(value.output ?? ""),
		...(answered ? {} : { code: String(value.code ?? event.type) }),
		at: event.ts,
	});
	await closeOpenRunTx(tx, session, event.ts);
	if (!cut) return event.payload;
	await markTx(tx, sessionId, "cut");
	const marked = { ...value, rollover: true };
	return payload.value === undefined ? marked : { ...payload, value: marked };
}

/** What starts or continues work in a session: while one of these is queued or delivered, the session is not done. */
const WORK = "'prompt', 'follow_up', 'chime', 'steer', 'goal.get', 'goal.create', 'goal.complete'";

/** Whether anything this session accepted is still to be answered, whoever sent it and by whichever route. */
async function pending(execute: Execute, sessionId: string): Promise<boolean> {
	const found = await execute({
		sql: `SELECT 1 WHERE EXISTS (
		        SELECT 1 FROM conversation_entries AS said
		          LEFT JOIN agent_session_commands AS command ON command.command_id = said.command_id
		         WHERE said.session_id = ? AND said.kind IN ('said', 'withdrawn') AND said.entry_id = 'said:' || said.command_id
		           AND (command.state IS NULL OR command.state IN ('queued', 'delivered'))
		           AND NOT EXISTS (SELECT 1 FROM conversation_entries AS ended
		                            WHERE ended.graph_owner_principal = said.graph_owner_principal
		                              AND ended.graph_id = said.graph_id AND ended.agent_key = said.agent_key
		                              AND ended.thread_key = said.thread_key AND ended.command_id = said.command_id
		                              AND ended.kind IN ('answered', 'cut')))
		      OR EXISTS (SELECT 1 FROM agent_session_commands
		                  WHERE session_id = ? AND state IN ('queued', 'delivered') AND name IN (${WORK})
		                    AND (state = 'queued' OR NOT EXISTS (
		                          SELECT 1 FROM agent_materializations AS body
		                           WHERE body.session_id = agent_session_commands.session_id
		                             AND body.generation = agent_session_commands.delivery_generation
		                             AND body.state = 'faulted')))
		      OR EXISTS (SELECT 1 FROM agent_sessions WHERE session_id = ? AND status = 'running')`,
		args: [sessionId, sessionId, sessionId],
	});
	return found.rows.length > 0;
}

/** Whether a rollover has closed this session to new messages; asked where a command is admitted, in its transaction. */
export async function conversationSessionTx(
	tx: Tx,
	sessionId: string,
): Promise<{ readonly closed?: string } | undefined> {
	const session = await readSession((s) => tx.execute(s as never), sessionId);
	if (!session) return undefined;
	return session.closingAt === null
		? {}
		: { closed: "agent session ended: its conversation goes on in a new session" };
}

async function markTx(tx: Tx, sessionId: string, mark: ConversationRollReason): Promise<void> {
	await tx.execute({
		// The first reason stands, but a withdrawal is never hidden behind another.
		sql: `UPDATE conversation_sessions SET roll_mark = ?
		       WHERE session_id = ? AND (roll_mark IS NULL OR ? = 'withdrawn')`,
		args: [mark, sessionId, mark],
	});
}

/** From here on the session takes nothing more, and is due to be replaced. */
async function closeTx(tx: Tx, sessionId: string, reason: ConversationRollReason, now: number): Promise<void> {
	await markTx(tx, sessionId, reason);
	await tx.execute({
		sql: "UPDATE conversation_sessions SET closing_at = COALESCE(closing_at, ?) WHERE session_id = ?",
		args: [now, sessionId],
	});
}

// ── Outside them ────────────────────────────────────────────────────────────

export class ConversationStore {
	constructor(
		private readonly read: (statement: InStatement) => Promise<ResultSet>,
		private readonly tx: <T>(body: (tx: Tx) => Promise<T>) => Promise<T>,
	) {}

	readSession(sessionId: string): Promise<ConversationSessionRow | null> {
		return readSession(this.read, sessionId);
	}

	/** The conversation's sessions, oldest first, without those lost before they were bound. None: it never opted in. */
	async listSessions(key: ConversationKey): Promise<ConversationSessionRow[]> {
		const found = await this.read({
			sql: `SELECT * FROM conversation_sessions WHERE ${WHERE_KEY} AND roll_mark IS NOT ?
			       ORDER BY opened_at, rowid`,
			args: [...keyArgs(key), LOST],
		});
		return found.rows.map(rowToSession);
	}

	async listEntries(key: ConversationKey): Promise<ConversationEntry[]> {
		const found = await this.read({
			sql: `SELECT * FROM conversation_entries WHERE ${WHERE_KEY} ORDER BY ordinal`,
			args: keyArgs(key),
		});
		return found.rows.map(rowToEntry);
	}

	async listStretches(key: ConversationKey): Promise<ConversationStretch[]> {
		const found = await this.read({
			sql: `SELECT * FROM conversation_stretches WHERE ${WHERE_KEY} ORDER BY number`,
			args: keyArgs(key),
		});
		return found.rows.map(rowToStretch);
	}

	/**
	 * Close a session to new messages, in the one transaction that finds nothing pending in it. False: something is
	 * still to be answered there. A session once closed stays due, so a rollover that died here is taken up again.
	 */
	async closeForRollover(sessionId: string, reason: ConversationRollReason, now: number): Promise<boolean> {
		return this.tx(async (tx) => {
			if (await pending((s) => tx.execute(s as never), sessionId)) return false;
			await closeTx(tx, sessionId, reason, now);
			return true;
		});
	}

	/**
	 * Sessions whose opening call died before the thread was bound to them, and those once marked so that are not over
	 * yet (Compute died before it ended them; ending one twice is safe). Ask only while holding the thread's claim.
	 */
	async takeLostSessions(key: ConversationKey, now: number): Promise<string[]> {
		return this.tx(async (tx) => {
			const found = await tx.execute({
				sql: `UPDATE conversation_sessions SET roll_mark = ?
				       WHERE ${WHERE_KEY}
				         AND (roll_mark IS NOT ? OR NOT EXISTS (
				               SELECT 1 FROM agent_sessions AS session
				                WHERE session.session_id = conversation_sessions.session_id
				                  AND session.lifecycle_state IN ('closed', 'faulted')))
				         AND NOT EXISTS (SELECT 1 FROM agent_session_threads AS thread
				                          WHERE conversation_sessions.session_id IN (thread.session_id, thread.previous_session_id))
				         AND NOT EXISTS (SELECT 1 FROM agent_session_thread_commands AS command
				                          WHERE command.session_id = conversation_sessions.session_id)
				      RETURNING session_id`,
				args: [LOST, ...keyArgs(key), LOST],
			});
			for (const row of found.rows) {
				// A body that was only claimed never asked for a kernel. Without that on record its session cannot close.
				await tx.execute({
					sql: `INSERT INTO agent_session_kernel_launches
					        (session_id, generation, activation_id, state, attempt, created_at, updated_at)
					      SELECT session_id, generation, activation_id, 'not_requested', 0, ?, ?
					        FROM agent_materializations WHERE session_id = ? AND state = 'claimed'
					      ON CONFLICT DO NOTHING`,
					args: [now, now, row.session_id],
				});
			}
			return found.rows.map((row) => String(row.session_id));
		});
	}

	/**
	 * What a session took and will never answer is cut, by name: its messages without an ending once it `ended` for
	 * good, or once its body faulted in the middle of them. A faulted body could be grown again and handed the same
	 * message a second time; a conversation's session is closed here instead, and replaced before the next message. Not
	 * while other work is queued in it: that wakes it, and it answers for itself.
	 */
	async settleLostTurns(sessionId: string, ended: boolean, now: number): Promise<void> {
		await this.tx(async (tx) => {
			const session = await readSession((s) => tx.execute(s as never), sessionId);
			if (!session) return;
			if (!ended) {
				const faulted = await tx.execute({
					sql: `SELECT 1 WHERE 'faulted' = (SELECT state FROM agent_materializations
					                                   WHERE session_id = ? ORDER BY generation DESC LIMIT 1)
					        AND NOT EXISTS (SELECT 1 FROM agent_session_commands WHERE session_id = ? AND state = 'queued')`,
					args: [sessionId, sessionId],
				});
				if (!faulted.rows[0]) return;
			}
			const left = await tx.execute({
				sql: `SELECT command_id FROM conversation_entries AS said
				       WHERE ${WHERE_KEY} AND session_id = ? AND entry_id = 'said:' || command_id
				         AND NOT EXISTS (SELECT 1 FROM conversation_entries AS ended
				                          WHERE ended.graph_owner_principal = said.graph_owner_principal
				                            AND ended.graph_id = said.graph_id AND ended.agent_key = said.agent_key
				                            AND ended.thread_key = said.thread_key AND ended.command_id = said.command_id
				                            AND ended.kind IN ('answered', 'cut'))
				       ORDER BY ordinal`,
				args: [...keyArgs(session.key), sessionId],
			});
			if (left.rows.length === 0) return;
			if (!ended) await closeTx(tx, sessionId, "crashed", now);
			const stopped = await tx.execute({
				sql: "SELECT 1 FROM agent_session_cancellation_requests WHERE session_id = ? AND request_id <> ? LIMIT 1",
				args: [sessionId, ROLLOVER_REQUEST_ID],
			});
			const code = stopped.rows[0] ? CANCELLED_CODE : SESSION_ENDED_CODE;
			// What its body was handed is over too: a body grown again by other means must not be handed it once more.
			await tx.execute({
				sql: `UPDATE agent_session_commands SET state = ?, error = ?, completed_at = ?
				       WHERE session_id = ? AND state = 'delivered'`,
				args: [stopped.rows[0] ? "cancelled" : "failed", code, now, sessionId],
			});
			for (const row of left.rows) {
				const commandId = String(row.command_id);
				await appendEntryTx(tx, session, {
					entryId: `cut:${commandId}`,
					kind: "cut",
					commandId,
					text: "",
					code,
					at: now,
				});
			}
			await closeOpenRunTx(tx, session, now);
		});
	}

	/** Whether a message was lost with a session a person cancelled. */
	async wasCancelled(key: ConversationKey, commandId: string): Promise<boolean> {
		const found = await this.read({
			sql: `SELECT 1 FROM conversation_entries WHERE ${WHERE_KEY} AND entry_id = ? AND code = ?`,
			args: [...keyArgs(key), `cut:${commandId}`, CANCELLED_CODE],
		});
		return found.rows.length > 0;
	}

	/** Whether a message's turn was cut in a way that a second try in a new session can mend. */
	async mayTryAgain(key: ConversationKey, commandId: string): Promise<boolean> {
		const found = await this.read({
			sql: `SELECT 1 FROM conversation_entries AS cut
			       WHERE ${WHERE_KEY} AND entry_id = ?
			         AND (code = ? OR EXISTS (SELECT 1 FROM agent_session_events AS event
			                                   WHERE event.session_id = cut.session_id AND event.type = 'turn.failed'
			                                     AND json_extract(event.payload_json, '$.value.commandId') = cut.command_id
			                                     AND json_extract(event.payload_json, '$.value.rollover') = 1))`,
			args: [...keyArgs(key), `cut:${commandId}`, SESSION_ENDED_CODE],
		});
		return found.rows.length > 0;
	}

	/** Whether a session's opening turn was cut short by its account. */
	async openingWasCut(session: ConversationSessionRow): Promise<boolean> {
		if (session.rollMark !== "cut") return false;
		return this.mayTryAgain(session.key, session.openingCommandId);
	}

	/** The session is to be replaced before its next message. */
	async markConversationRoll(sessionId: string, mark: ConversationRollReason): Promise<void> {
		await this.tx((tx) => markTx(tx, sessionId, mark));
	}

	/** An open session joins a conversation: its thread opted in after it was created. */
	async adoptSession(key: ConversationKey, sessionId: string, openingCommandId: string, now: number): Promise<void> {
		await this.tx((tx) =>
			tx.execute({
				sql: `INSERT INTO conversation_sessions (${KEY}, session_id, opening_command_id, opened_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
				args: [...keyArgs(key), sessionId, openingCommandId, now],
			}),
		);
	}

	/** The model's context window, as the session's own model calls state it. */
	async noteContextWindow(sessionId: string, contextWindow: number): Promise<void> {
		const session = await this.readSession(sessionId);
		if (!session || session.contextWindow === contextWindow) return;
		await this.tx((tx) =>
			tx.execute({
				sql: "UPDATE conversation_sessions SET context_window = ? WHERE session_id = ?",
				args: [contextWindow, sessionId],
			}),
		);
	}

	/** Whether anything this session accepted still waits for its ending. */
	awaitsAnswer(sessionId: string): Promise<boolean> {
		return pending(this.read, sessionId);
	}

	/** The generation of a session's newest body, or null when it never had one. */
	async latestGeneration(sessionId: string): Promise<number | null> {
		const found = await this.read({
			sql: "SELECT MAX(generation) AS generation FROM agent_materializations WHERE session_id = ?",
			args: [sessionId],
		});
		const generation = found.rows[0]?.generation;
		return generation == null ? null : Number(generation);
	}

	/** A session's last settled model call, or its first. */
	async settledCall(sessionId: string, which: "first" | "last"): Promise<ConversationModelCall | null> {
		const order = which === "first" ? "ASC" : "DESC";
		const found = await this.read({
			sql: `SELECT estimated_input_tokens, usage_json FROM agent_session_inference_reservations
			       WHERE session_id = ? AND state = 'settled' ORDER BY created_at ${order}, rowid ${order} LIMIT 1`,
			args: [sessionId],
		});
		const row = found.rows[0];
		if (!row) return null;
		const usage = row.usage_json == null ? {} : (JSON.parse(String(row.usage_json)) as { tokens?: unknown });
		return {
			estimatedInputTokens: Number(row.estimated_input_tokens),
			reportedTokens: typeof usage.tokens === "number" ? usage.tokens : 0,
		};
	}

	/** What a session's prompt and tools took of its first call, beyond the words it opened on. */
	async overheadOf(session: ConversationSessionRow): Promise<ConversationOverhead | null> {
		const first = await this.settledCall(session.sessionId, "first");
		return first && overheadOfCall(first, session.openingSize ?? 0);
	}

	/** Tokens the conversation's sessions have spent since `since`, from their budget ledgers. */
	async spentTokensSince(key: ConversationKey, since: number): Promise<number> {
		const found = await this.read({
			sql: `SELECT COALESCE(SUM(entry.spent_tokens_delta), 0) AS spent
			        FROM conversation_sessions AS session
			        JOIN agent_session_budget_entries AS entry ON entry.session_id = session.session_id
			       WHERE session.graph_owner_principal = ? AND session.graph_id = ? AND session.agent_key = ?
			         AND session.thread_key = ? AND entry.created_at >= ?`,
			args: [...keyArgs(key), since],
		});
		return Number(found.rows[0]?.spent ?? 0);
	}
}
