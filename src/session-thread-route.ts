/**
 * A chat thread as one agent session: `POST /api/agent-sessions` (create or continue) and
 * `GET /api/agent-sessions/thread` (the lookup), as `docs/agent-session-contract.md` section 3 states them.
 *
 * The route adds no second way to start or feed a Session. A new Session is the agent's own workflow invoked through
 * the invocation route, and every later message is a command through the commands route: both are dispatched in
 * process with the caller's own headers, so every check those routes make (who calls, the graph the door named, the
 * role, the credit gate) is made exactly as for a direct call. What this route owns is the thread: which Session a
 * (graph, agent, thread key) names, the idempotency of each message, the driver, and the thread's turns.
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { canonicalJson } from "@sophia-labs/canonical-json";
import {
	ASSUMED_CONTEXT_WINDOW,
	type ConversationOverhead,
	type ConversationRollReason,
	type ConversationSettings,
	compileConversationWindow,
	conversationRollReason,
	conversationSettings,
	openingNote,
	sizeOf,
	windowRoom,
} from "./agent-runtime/conversation-window.js";
import {
	isSessionThreadIdentifier,
	parseSessionThreadAgentRef,
	parseSessionThreadMessage,
	type SessionThreadAgentRefV1,
	type SessionThreadBudgetV1,
	type SessionThreadConversationSpecV1,
	SessionThreadFault,
	type SessionThreadMessageKind,
	type SessionThreadMessageRequestV1,
	sessionThreadAgentKey,
	sessionThreadCommandPayload,
	sessionThreadInvocations,
	speakerIsAgent,
} from "./agent-runtime/session-thread.js";
import { ROLLOVER_REQUEST_ID } from "./workflow/conversation-store.js";
import { getWorkflow } from "./workflow/registry.js";
import type { SessionThreadKey, SessionThreadRecord, WorkflowRuntimeStore } from "./workflow/runtime-store.js";
import { WORKSPACE_CHAT_WORKFLOW_NAME } from "./workflow/workspace-chat.js";

const DOMAIN_AGENT_WORKFLOW_NAME = "domain-agent-activity-loop-v1";
/** How long a creating call (or one waiting on another's) waits for the workflow to produce its Session. */
const SESSION_START_WAIT_MS = 30_000;
const POLL_MS = 100;

/**
 * Where a conversation's message can be held: before its spent session is closed; once it is closed, before it is
 * ended; once it has ended, before the next is opened; once the next exists, before the thread is bound to it; and
 * before a message goes on to the session there is.
 */
export type ConversationHoldPoint = "closing" | "closed" | "opening" | "binding" | "continuing";
export type ConversationHold = (point: ConversationHoldPoint, commandId: string) => Promise<void>;

export interface SessionThreadRouteDeps {
	readonly runtime: WorkflowRuntimeStore;
	/** The host's own router: the invocation and commands routes are reached through it, in process. */
	readonly dispatch: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
	/** The acting user, after authentication (the route has answered when undefined). */
	readonly ownerUserId: string;
	/** The graph the door named (`x-graph-id`, `x-graph-owner`), when it named one. */
	readonly address?: { readonly graphId: string; readonly graphOwnerPrincipal: string };
	/** Whether this request carries the owner's proof (`resolveWorkflowCallerContext` reads it as the owner). */
	readonly callerIsOwner: boolean;
	/** Whether the host can receive the owner's proof at all (`CHOREOGRAPH_GATEWAY_HUMAN_DELEGATION_SECRET` set). */
	readonly ownerProofConfigured: boolean;
	/** End the body of a session whose cancellation is recorded. */
	readonly endSessionBody: (sessionId: string, reason: string) => Promise<void>;
	/** For tests: hold one message's handling at a named point. A host never gives one. */
	readonly hold?: ConversationHold;
	readonly now?: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
}

interface Answer {
	readonly status: number;
	readonly body: Record<string, unknown>;
}

function fault(status: number, code: string, error: string, details?: Record<string, unknown>): Answer {
	return { status, body: { error, code, ...(details ?? {}) } };
}

function canonicalOwner(userId: string): string {
	return userId.startsWith("user:") ? userId : `user:${userId}`;
}

/** The thread's key: the graph the door named (or the body's graph, owned by the caller, when there is no door). */
function threadKeyOf(
	deps: SessionThreadRouteDeps,
	agent: SessionThreadAgentRefV1,
	threadKey: string,
	bodyGraphId: string | undefined,
): SessionThreadKey | Answer {
	if (deps.address && bodyGraphId !== undefined && bodyGraphId !== deps.address.graphId) {
		return fault(
			403,
			"graph_binding_mismatch",
			"graphId names another graph than the one this request was addressed through",
		);
	}
	const graphId = deps.address?.graphId ?? bodyGraphId;
	if (!graphId) return fault(400, "request_invalid", "graphId is required when the request names no graph");
	return {
		graphOwnerPrincipal: deps.address?.graphOwnerPrincipal ?? canonicalOwner(deps.ownerUserId),
		graphId,
		agentKey: sessionThreadAgentKey(agent),
		threadKey,
	};
}

/** What a message is, for its idempotency: the same commandId must always carry this same digest. */
function messageDigest(request: SessionThreadMessageRequestV1, kind: SessionThreadMessageKind): string {
	return createHash("sha256")
		.update(
			canonicalJson({
				kind,
				text: request.text,
				speaker: request.speaker ?? null,
				context: request.context ?? null,
				eventId: request.eventId ?? null,
			}),
		)
		.digest("hex");
}

/** A request the host builds itself, carrying the caller's own authentication and graph headers. */
function syntheticRequest(
	original: IncomingMessage,
	method: string,
	url: string,
	body: unknown,
	extraHeaders: Record<string, string> = {},
): IncomingMessage {
	const raw = Buffer.from(JSON.stringify(body));
	const headers: Record<string, string | string[] | undefined> = {};
	for (const [name, value] of Object.entries(original.headers)) {
		if (name === "content-length" || name === "accept" || name === "last-event-id" || name === "prefer") continue;
		headers[name] = value;
	}
	Object.assign(headers, { "content-type": "application/json", "content-length": String(raw.length) }, extraHeaders);
	return {
		method,
		url,
		headers,
		socket: original.socket,
		on() {
			return this;
		},
		once() {
			return this;
		},
		async *[Symbol.asyncIterator]() {
			yield raw;
		},
	} as unknown as IncomingMessage;
}

/** A response that keeps what the route answered. */
function capturingResponse(): ServerResponse & { readonly captured: () => Answer } {
	let statusCode = 200;
	let text = "";
	let ended = false;
	const headers = new Map<string, unknown>();
	const response = {
		get statusCode() {
			return statusCode;
		},
		set statusCode(value: number) {
			statusCode = value;
		},
		get headersSent() {
			return ended;
		},
		get writableEnded() {
			return ended;
		},
		setHeader(name: string, value: unknown) {
			headers.set(name.toLowerCase(), value);
			return response;
		},
		getHeader(name: string) {
			return headers.get(name.toLowerCase());
		},
		writeHead(status: number) {
			statusCode = status;
			return response;
		},
		write(chunk: unknown) {
			text += String(chunk);
			return true;
		},
		end(chunk?: unknown) {
			if (chunk !== undefined) text += String(chunk);
			ended = true;
			return response;
		},
		setTimeout() {
			return response;
		},
		on() {
			return response;
		},
		once() {
			return response;
		},
		captured(): Answer {
			let body: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(text || "{}") as unknown;
				body =
					parsed && typeof parsed === "object" && !Array.isArray(parsed)
						? (parsed as Record<string, unknown>)
						: {};
			} catch {
				body = { error: text };
			}
			return { status: statusCode, body };
		},
	};
	return response as unknown as ServerResponse & { readonly captured: () => Answer };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The agent and mode a Session was bound to, from its pinned ontology binding. */
function sessionIdentity(documentJson: string): { agent: unknown; mode: unknown } {
	try {
		const document = JSON.parse(documentJson) as { source?: { agentOntologyBinding?: unknown } };
		const binding = document.source?.agentOntologyBinding;
		if (!isRecord(binding)) return { agent: null, mode: null };
		const subject = isRecord(binding.subject) ? binding.subject : {};
		const mode = isRecord(binding.mode) ? { iri: binding.mode.iri, digest: binding.mode.digest } : null;
		return {
			agent: {
				agentId: typeof subject.agentId === "string" ? subject.agentId : null,
				agentUri: typeof subject.agentUri === "string" ? subject.agentUri : null,
			},
			mode,
		};
	} catch {
		return { agent: null, mode: null };
	}
}

async function budgetOf(
	runtime: WorkflowRuntimeStore,
	key: SessionThreadKey,
	thread: SessionThreadRecord,
	sessionId: string,
): Promise<Record<string, unknown>> {
	const given = thread.budget as SessionThreadBudgetV1 | undefined;
	const snapshot = await runtime.readAgentSessionBudgetSnapshot(sessionId);
	const used = await runtime.countSessionThreadTurns(key, sessionId);
	return {
		turns: { limit: given?.turns ?? null, used },
		...(snapshot
			? {
					tokens: {
						limit: snapshot.account.limit.tokens,
						spent: snapshot.account.spent.tokens,
						reserved: snapshot.account.reserved.tokens,
					},
				}
			: {}),
	};
}

async function commandStateOf(
	runtime: WorkflowRuntimeStore,
	sessionId: string,
	commandId: string,
	opening: boolean,
): Promise<string> {
	if (opening) return runtime.readSessionThreadOpeningState(sessionId, commandId);
	return (await runtime.readAgentSessionCommand(commandId))?.state ?? "queued";
}

async function answerFor(
	deps: SessionThreadRouteDeps,
	key: SessionThreadKey,
	input: {
		readonly commandId: string;
		readonly kind: SessionThreadMessageKind;
		readonly sessionId: string;
		readonly opening: boolean;
		readonly duplicate: boolean;
	},
): Promise<Answer> {
	const thread = await deps.runtime.readSessionThread(key);
	const session = await deps.runtime.readAgentSession(input.sessionId);
	if (!thread || !session) return fault(500, "internal", "the thread lost its session");
	const identity = sessionIdentity(session.document_json);
	// A conversation says whether this message opened a session in place of an earlier one, and which.
	const sessions = await deps.runtime.conversations.listSessions(key);
	const at = sessions.findIndex((candidate) => candidate.sessionId === input.sessionId);
	const replaced = input.opening && at > 0 ? sessions[at - 1]?.sessionId : undefined;
	// Its turn was cut short, by the account or by a crash: a second try is answered in a new session.
	const again = at >= 0 && (await deps.runtime.conversations.mayTryAgain(key, input.commandId));
	const stopped = at >= 0 && !again && (await deps.runtime.conversations.wasCancelled(key, input.commandId));
	return {
		status: input.duplicate ? 200 : 202,
		body: {
			sessionId: input.sessionId,
			created: input.opening,
			...(at >= 0 ? { rolled: replaced !== undefined } : {}),
			duplicate: input.duplicate,
			threadKey: key.threadKey,
			command: {
				commandId: input.commandId,
				kind: input.kind,
				state: again
					? "failed"
					: stopped
						? "cancelled"
						: await commandStateOf(deps.runtime, input.sessionId, input.commandId, input.opening),
				...(again ? { rollover: true } : {}),
			},
			agent: identity.agent,
			mode: identity.mode,
			driver: await deps.runtime.readAgentSessionDriver(input.sessionId),
			previousSessionId: replaced ?? (input.opening ? thread.previous_session_id : null),
			budget: await budgetOf(deps.runtime, key, thread, input.sessionId),
		},
	};
}

async function waitFor<T>(deps: SessionThreadRouteDeps, read: () => Promise<T | undefined>): Promise<T | undefined> {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const until = now() + SESSION_START_WAIT_MS;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		if (now() >= until) return undefined;
		await sleep(POLL_MS);
	}
}

/** One message at a time per conversation: a rollover and the message that races it are never decided side by side. */
const conversationTails = new Map<string, Promise<unknown>>();

async function inTurn<T>(key: SessionThreadKey, work: () => Promise<T>): Promise<T> {
	const name = canonicalJson(key);
	const before = conversationTails.get(name) ?? Promise.resolve();
	const mine = before.then(work, work);
	const settled = mine.catch(() => undefined);
	conversationTails.set(name, settled);
	try {
		return await mine;
	} finally {
		if (conversationTails.get(name) === settled) conversationTails.delete(name);
	}
}

/** `POST /api/agent-sessions`. */
export async function handleSessionThreadMessage(
	request: IncomingMessage,
	body: unknown,
	deps: SessionThreadRouteDeps,
): Promise<Answer> {
	let message: SessionThreadMessageRequestV1;
	try {
		message = parseSessionThreadMessage(body);
	} catch (error) {
		if (error instanceof SessionThreadFault) return fault(error.status, error.code, error.message, error.details);
		throw error;
	}
	const keyOrFault = threadKeyOf(deps, message.agent, message.threadKey, message.graphId);
	if ("status" in keyOrFault) return keyOrFault;
	const key = keyOrFault;
	if (speakerIsAgent(message.speaker) && message.kind === "prompt") {
		return fault(
			409,
			"not_driver",
			"an Agent's message is a chime: only the person who started the thread drives it",
		);
	}
	if ("builtin" in message.agent && message.modeIri !== undefined) {
		return fault(
			422,
			"mode_denied",
			"the built-in workspace chat binds its mode from the caller's role and takes no modeIri",
		);
	}
	// A thread that never asked to continue is handled exactly as before (docs/agent-session-contract.md, section 6).
	if (!message.conversation && (await deps.runtime.conversations.listSessions(key)).length === 0) {
		return settleThreadMessage(request, deps, key, message);
	}
	let settings: ConversationSettings;
	try {
		settings = conversationSettings();
	} catch (error) {
		return fault(503, "conversation_settings_invalid", error instanceof Error ? error.message : String(error));
	}
	return inTurn(key, () => settleThreadMessage(request, deps, key, message, settings));
}

/** Answer one message of a thread; `settings` are given when the thread is a conversation that outlives its sessions. */
async function settleThreadMessage(
	request: IncomingMessage,
	deps: SessionThreadRouteDeps,
	key: SessionThreadKey,
	message: SessionThreadMessageRequestV1,
	settings?: ConversationSettings,
): Promise<Answer> {
	const definitionAgent = "definitionDocumentId" in message.agent;
	const now = deps.now ?? Date.now;
	const pause = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	let refusedSince: number | undefined;

	for (let attempt = 0; attempt < 600; attempt += 1) {
		// Rule 2: a commandId the thread already holds is a retry, answered as it stands.
		const known = await deps.runtime.readSessionThreadCommand(key, message.commandId);
		if (known) {
			if (known.digest !== messageDigest(message, known.kind)) {
				return fault(409, "command_conflict", "this commandId already names a different message in this thread");
			}
			if (settings && !known.session_id) {
				// Its creating call died (a kill during a rollover) and its claim ran out: put the thread back, begin again.
				const row = await deps.runtime.readSessionThread(key);
				const claimed = row?.state === "starting" && row.opening_command_id === message.commandId;
				if (!claimed || (row.claim_expires_at ?? 0) < now()) {
					await deps.runtime.abandonSessionThreadStart(key, message.commandId, now());
					continue;
				}
			}
			const sessionId =
				known.session_id ??
				(await waitFor(deps, async () => {
					const row = await deps.runtime.readSessionThreadCommand(key, message.commandId);
					if (!row) return null;
					return row.session_id ?? undefined;
				}));
			if (!sessionId) {
				return fault(503, "session_start_failed", "the creating message's session did not start");
			}
			if (settings) {
				// Whatever its session will never answer, the record says is cut, and so does this answer.
				await settleLostTurns(deps, await deps.runtime.readSessionThread(key), sessionId, message);
			}
			return answerFor(deps, key, {
				commandId: message.commandId,
				kind: known.kind,
				sessionId,
				opening: known.opening,
				duplicate: true,
			});
		}

		const thread = await deps.runtime.readSessionThread(key);
		const liveness = thread?.session_id ? await deps.runtime.readAgentSessionLiveness(thread.session_id) : null;
		const startExpired = thread?.state === "starting" && (thread.claim_expires_at ?? 0) < now();
		if (thread?.state === "starting" && !startExpired) {
			// Rule 1: another call is creating this thread's session; wait for it, then continue it.
			await pause(POLL_MS);
			continue;
		}
		if (settings) {
			const refused = await spendLimitRefusal(deps, key, settings);
			if (refused) return refused;
		}
		const ended = !thread || startExpired || liveness === "ended" || liveness === null;
		if (settings && thread?.session_id) await settleLostTurns(deps, thread, thread.session_id, message);
		let roll: ConversationRollReason | null = null;
		if (settings && !ended) {
			const due = await rolloverDue(deps, key, thread, message, settings);
			if (due && "status" in due) return due;
			roll = due?.reason ?? null;
		}
		if (ended || roll) {
			if (definitionAgent && !deps.ownerProofConfigured) {
				return fault(
					503,
					"owner_proof_unavailable",
					"this host is not set up to receive the owner's proof (CHOREOGRAPH_GATEWAY_HUMAN_DELEGATION_SECRET is unset), so it starts no session for a graph's agent",
				);
			}
			if (definitionAgent && !deps.callerIsOwner) {
				return fault(403, "owner_proof_required", "a graph's agent runs only with the owner's proof");
			}
			// The person who started the thread drives it; an Agent never does (an Agent's mention starts a session whose
			// driver is the person named, and its message is a chime).
			// A conversation keeps its driver across its sessions, whoever speaks first in the new one and whomever the
			// message names.
			const inherited = settings && thread ? await driverOf(deps, thread) : undefined;
			const driver = inherited ?? message.driver ?? message.clientId;
			if (inherited && message.kind === "prompt" && driver !== message.clientId) {
				return fault(409, "not_driver", "only the person who drives this conversation sends it a prompt");
			}
			if (speakerIsAgent(message.speaker) && driver === message.clientId) {
				return fault(
					400,
					"request_invalid",
					"a thread an Agent speaks in first must name its driver, the person who started it",
				);
			}
			const openingKind = inherited && message.kind === "chime" ? message.kind : openingKindOf(message, driver);
			const budget =
				message.budget ?? (settings ? (thread?.budget as SessionThreadBudgetV1 | undefined) : undefined);
			if (roll) {
				await deps.hold?.("closing", message.commandId);
				// From here the old session takes nothing more. Something reached it since it was seen idle: look again.
				const closed = await deps.runtime.conversations.closeForRollover(thread?.session_id as string, roll, now());
				if (!closed) continue;
				await deps.hold?.("closed", message.commandId);
			}
			const claimed = await deps.runtime.claimSessionThreadStart(key, {
				ownerUserId: deps.ownerUserId,
				clientId: driver,
				commandId: message.commandId,
				digest: messageDigest(message, openingKind),
				kind: openingKind,
				...(budget ? { budget } : {}),
				expectedUpdatedAt: thread?.updated_at ?? null,
				now: now(),
				leaseMs: SESSION_START_WAIT_MS * 2,
			});
			if (!claimed) continue;
			const continued = settings
				? { settings, previous: thread?.session_id ?? thread?.previous_session_id ?? null, reason: roll }
				: undefined;
			return createThreadSession(
				request,
				deps,
				key,
				budget ? { ...message, budget } : message,
				driver,
				openingKind,
				continued,
			);
		}
		if (settings && !(await deps.runtime.conversations.readSession(thread.session_id as string))) {
			// The thread opted in after this session was opened: its record begins with this message.
			await deps.runtime.conversations.adoptSession(
				key,
				thread.session_id as string,
				thread.opening_command_id,
				now(),
			);
		}
		if (settings) await deps.hold?.("continuing", message.commandId);
		const answer = await continueThreadSession(request, deps, key, thread, message, settings !== undefined);
		if (settings && answer.body.code === "session_ended") {
			// The session ended, or closed for a rollover, after it was looked at: this message is its successor's.
			// One who may not open that successor is told so at once: whoever may is waiting behind this message.
			if (!mayReplace(deps, thread, message)) return answer;
			refusedSince ??= now();
			if (now() - refusedSince < SESSION_START_WAIT_MS) {
				await pause(POLL_MS);
				continue;
			}
		}
		return answer;
	}
	return fault(503, "session_start_failed", "the thread's session did not settle");
}

async function driverOf(deps: SessionThreadRouteDeps, thread: SessionThreadRecord): Promise<string> {
	const held = thread.session_id ? await deps.runtime.readAgentSessionDriver(thread.session_id) : null;
	return held ?? thread.driver_client_id;
}

/** The configured limit of a conversation's day (UTC). Unset, there is none and this never refuses. */
async function spendLimitRefusal(
	deps: SessionThreadRouteDeps,
	key: SessionThreadKey,
	settings: ConversationSettings,
): Promise<Answer | undefined> {
	if (settings.dailyTokens === undefined) return undefined;
	const DAY_MS = 86_400_000;
	const since = Math.floor((deps.now ?? Date.now)() / DAY_MS) * DAY_MS;
	const spent = await deps.runtime.conversations.spentTokensSince(key, since);
	if (spent < settings.dailyTokens) return undefined;
	return fault(409, "spend_limit_reached", "this conversation has spent what it may spend today", {
		limit: settings.dailyTokens,
		spent,
		resetsAt: new Date(since + DAY_MS).toISOString(),
	});
}

/** Whether this caller may end the conversation's session and open its next. */
function mayReplace(
	deps: SessionThreadRouteDeps,
	thread: SessionThreadRecord,
	message: SessionThreadMessageRequestV1,
): boolean {
	if (thread.owner_user_id !== deps.ownerUserId) return false;
	return !("definitionDocumentId" in message.agent) || (deps.ownerProofConfigured && deps.callerIsOwner);
}

async function settleLostTurns(
	deps: SessionThreadRouteDeps,
	thread: SessionThreadRecord | null,
	sessionId: string,
	message: SessionThreadMessageRequestV1,
): Promise<void> {
	const ended = (await deps.runtime.readAgentSessionLiveness(sessionId)) === "ended";
	// One who cannot open the next session leaves a faulted one as it is, to be grown again.
	if (!ended && !(thread?.session_id === sessionId && mayReplace(deps, thread, message))) return;
	await deps.runtime.conversations.settleLostTurns(sessionId, ended, (deps.now ?? Date.now)());
}

/**
 * Whether the bound session is done, once nothing runs in it: an answer on its way is never cut off by a rollover. A
 * turn that outlasts the wait keeps its session, and the message goes there (it would have waited behind that turn
 * anyway); only a withdrawal insists, since that session still holds the withdrawn words.
 */
async function rolloverDue(
	deps: SessionThreadRouteDeps,
	key: SessionThreadKey,
	thread: SessionThreadRecord,
	message: SessionThreadMessageRequestV1,
	settings: ConversationSettings,
): Promise<{ readonly reason: ConversationRollReason } | Answer | null> {
	const { runtime } = deps;
	const sessionId = thread.session_id as string;
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const messageTokens = sizeOfMessage(message);
	const until = now() + settings.rollWaitMs;
	for (;;) {
		const session = await runtime.conversations.readSession(sessionId);
		// Only the session's owner may end it and open the next; anyone else is answered by the session there is.
		if (!session || !mayReplace(deps, thread, message)) return null;
		const account = (await runtime.readAgentSessionBudgetSnapshot(sessionId))?.account;
		const dimensions = ["turns", "wallTimeMs", "tokens", "costUsdMicros"] as const;
		const reason = conversationRollReason(
			settings,
			{
				mark: session.rollMark,
				turns: {
					used: await runtime.countSessionThreadTurns(key, sessionId),
					limit: (thread.budget as SessionThreadBudgetV1 | undefined)?.turns ?? null,
				},
				account: account
					? {
							exhausted: dimensions.some((name) => account.spent[name] >= account.limit[name]),
							remainingTokens: account.limit.tokens - account.spent.tokens - account.reserved.tokens,
						}
					: null,
				lastCall: await runtime.conversations.settledCall(sessionId, "last"),
				overhead: await runtime.conversations.overheadOf(session),
				contextWindow: session.contextWindow,
			},
			messageTokens,
		);
		if (!reason) return null;
		// It ended while it was waited for: the message is refused there and comes round again.
		if ((await runtime.readAgentSessionLiveness(sessionId)) === "ended") return null;
		if (!(await runtime.conversations.awaitsAnswer(sessionId))) return { reason };
		if (now() >= until) {
			return reason === "withdrawn"
				? fault(
						503,
						"conversation_busy",
						"a turn is still running in a session that must be replaced; send this again",
					)
				: null;
		}
		await sleep(POLL_MS);
	}
}

/** End a conversation's session for good, through the cancel route: its intent is durable once this returns. */
async function endSession(
	request: IncomingMessage,
	deps: SessionThreadRouteDeps,
	sessionId: string,
	reason: ConversationRollReason | null,
): Promise<Answer | undefined> {
	const liveness = await deps.runtime.readAgentSessionLiveness(sessionId);
	if (liveness === null || liveness === "ended") return undefined;
	if (reason) await deps.runtime.conversations.markConversationRoll(sessionId, reason);
	const cancel = syntheticRequest(request, "POST", `/api/agent-sessions/${encodeURIComponent(sessionId)}/cancel`, {
		requestId: ROLLOVER_REQUEST_ID,
		reason: "the conversation goes on in a new session",
	});
	const response = capturingResponse();
	await deps.dispatch(cancel, response);
	const answer = response.captured();
	// 409: it is ending already, by another cause.
	if (answer.status >= 400 && answer.status !== 409) return answer;
	// The person does not wait for the old body to go: the intent above is durable, and a restart leaves no body.
	void deps.endSessionBody(sessionId, "the conversation goes on in a new session").catch((error) => {
		console.error(`[conversation] the body of replaced session ${sessionId} did not end: ${String(error)}`);
	});
	return undefined;
}

function sizeOfMessage(message: SessionThreadMessageRequestV1): number {
	return sizeOf(message.text) + sizeOf(JSON.stringify(message.context ?? []));
}

/** What a conversation's new session opens on, compiled from Compute's own rows. */
async function conversationSpec(
	deps: SessionThreadRouteDeps,
	key: SessionThreadKey,
	message: SessionThreadMessageRequestV1,
	settings: ConversationSettings,
): Promise<SessionThreadConversationSpecV1> {
	const { conversations } = deps.runtime;
	const sessions = await conversations.listSessions(key);
	const last = sessions.at(-1);
	// The prompt and tools of the newest session that made a call; none did in one that was cut at its first.
	let overhead: ConversationOverhead | null = null;
	for (const session of [...sessions].reverse()) {
		overhead = await conversations.overheadOf(session);
		if (overhead) break;
	}
	// The conversation's very first session opened on no window, so a smaller one mends nothing of its cut.
	const cut = last && sessions.length > 1 && (await conversations.openingWasCut(last)) ? last.windowSize : null;
	const limit = last
		? (await deps.runtime.readAgentSessionBudgetSnapshot(last.sessionId))?.account.limit.tokens
		: undefined;
	const account = Math.min(message.budget?.tokens ?? Number.POSITIVE_INFINITY, limit ?? Number.POSITIVE_INFINITY);
	const compiled = compileConversationWindow({
		entries: await conversations.listEntries(key),
		stretches: await conversations.listStretches(key),
		settings,
		openingCommandId: message.commandId,
		// Never so large that the new session is itself due at once, or cannot admit its first call.
		maxTokens: windowRoom(settings, {
			contextWindow: last?.contextWindow ?? ASSUMED_CONTEXT_WINDOW,
			overhead,
			messageTokens: sizeOfMessage(message),
			accountTokens: account,
			...(cut === null ? {} : { cutWindowSize: cut }),
		}),
	});
	const modeIri = message.modeIri ?? last?.modeIri ?? undefined;
	return {
		key,
		text: message.text,
		...(message.conversation?.members ? { members: message.conversation.members } : {}),
		...(modeIri ? { modeIri } : {}),
		...(compiled.window.turns.length > 0 ? { window: compiled.window } : {}),
		...(compiled.window.turns.length > 0 || compiled.lateEntryIds.length > 0
			? {
					note: openingNote((deps.now ?? Date.now)(), compiled.lastAnsweredAt, compiled.window.turns.length === 0),
				}
			: {}),
	};
}

/** The opening message is the driver's prompt, or a chime when an Agent or someone else says it. */
function openingKindOf(message: SessionThreadMessageRequestV1, driver: string): SessionThreadMessageKind {
	return message.clientId === driver && !speakerIsAgent(message.speaker) ? "prompt" : "chime";
}

async function createThreadSession(
	request: IncomingMessage,
	deps: SessionThreadRouteDeps,
	key: SessionThreadKey,
	message: SessionThreadMessageRequestV1,
	driver: string,
	openingKind: SessionThreadMessageKind,
	continued?: {
		readonly settings: ConversationSettings;
		readonly previous: string | null;
		readonly reason: ConversationRollReason | null;
	},
): Promise<Answer> {
	const now = deps.now ?? Date.now;
	const abandon = async (answer: Answer): Promise<Answer> => {
		await deps.runtime.abandonSessionThreadStart(key, message.commandId, now());
		return answer;
	};
	const builtin = "builtin" in message.agent;
	const workflowName = builtin ? WORKSPACE_CHAT_WORKFLOW_NAME : DOMAIN_AGENT_WORKFLOW_NAME;
	const workflow = getWorkflow(workflowName);
	if (!workflow) return abandon(fault(503, "runtime_unavailable", `${workflowName} is not registered on this host`));
	let conversation: SessionThreadConversationSpecV1 | undefined;
	if (continued) {
		// The claim is held, so a kill from here on is recovered when its lease runs out.
		const refused = continued.previous
			? await endSession(request, deps, continued.previous, continued.reason)
			: undefined;
		if (refused) return abandon(refused);
		// A call that died between a session's creation and its binding left one nobody will speak to.
		for (const lost of await deps.runtime.conversations.takeLostSessions(key, now())) {
			await endSession(request, deps, lost, null);
		}
		await deps.hold?.("opening", message.commandId);
		conversation = await conversationSpec(deps, key, message, continued.settings);
	}
	const modeIri = message.modeIri ?? conversation?.modeIri;
	const invocationId = `thr-${createHash("sha256")
		.update(canonicalJson({ key, commandId: message.commandId }))
		.digest("hex")
		.slice(0, 40)}`;
	const envelope = {
		schema: "choreograph.invocation-envelope.v1",
		invocationId,
		actorRef: canonicalOwner(deps.ownerUserId),
		target: { workflowName, definitionDigest: workflow.scriptSha256 },
		graph: { graphId: key.graphId, ownerPrincipal: key.graphOwnerPrincipal },
		input: builtin
			? { trigger: { kind: "message", text: message.text }, interactionMode: "headed" }
			: {
					definitionDocumentId: (message.agent as { definitionDocumentId: string }).definitionDocumentId,
					trigger: { kind: "chat.message", text: message.text },
					contextRefs: [],
					interactionMode: "headed",
					...(modeIri ? { modeIri } : {}),
				},
	};
	const invocation = syntheticRequest(request, "POST", "/api/invocations", envelope, { prefer: "respond-async" });
	sessionThreadInvocations.set(invocation, {
		openingCommandId: message.commandId,
		turn: {
			clientId: message.clientId,
			kind: openingKind,
			speaker: message.speaker ?? { name: message.clientId.slice(0, 128) },
			...(message.context ? { context: message.context } : {}),
			...(message.eventId ? { eventId: message.eventId } : {}),
		},
		...(message.budget ? { budget: message.budget } : {}),
		...(conversation ? { conversation } : {}),
	});
	const response = capturingResponse();
	await deps.dispatch(invocation, response);
	const started = response.captured();
	const runId = typeof started.body.runId === "string" ? started.body.runId : undefined;
	if (started.status >= 400 || !runId) {
		// The workflow's own refusal, passed through unchanged (its status and code).
		return abandon(
			started.status >= 400
				? started
				: fault(503, "session_start_failed", "the agent's workflow started no run", { answer: started.body }),
		);
	}
	const session = await waitFor(deps, async () => {
		const sessions = await deps.runtime.listAgentSessionsForRun(runId, deps.ownerUserId);
		return sessions.find((candidate) => candidate.family_root_session_id === candidate.session_id);
	});
	if (!session) {
		return abandon(fault(503, "session_start_failed", `run ${runId} produced no session within 30 s`, { runId }));
	}
	if (continued) await deps.hold?.("binding", message.commandId);
	const identity = sessionIdentity(session.document_json);
	// The person who starts the thread drives it (section 5).
	await deps.runtime.claimAgentSessionDriver(session.session_id, { clientId: driver, now: now() });
	await deps.runtime.bindSessionThread(key, {
		commandId: message.commandId,
		sessionId: session.session_id,
		runId,
		agent: identity.agent,
		mode: identity.mode,
		now: now(),
	});
	return answerFor(deps, key, {
		commandId: message.commandId,
		kind: openingKind,
		sessionId: session.session_id,
		opening: true,
		duplicate: false,
	});
}

async function continueThreadSession(
	request: IncomingMessage,
	deps: SessionThreadRouteDeps,
	key: SessionThreadKey,
	thread: SessionThreadRecord,
	message: SessionThreadMessageRequestV1,
	conversation = false,
): Promise<Answer> {
	const sessionId = thread.session_id as string;
	const now = deps.now ?? Date.now;
	const driver = await deps.runtime.readAgentSessionDriver(sessionId);
	const kind: SessionThreadMessageKind =
		message.kind ??
		((driver === null || driver === message.clientId) && !speakerIsAgent(message.speaker) ? "prompt" : "chime");
	// The thread's turns (section 6): a message past them is refused before it is queued, and the stream says so.
	const given = thread.budget as SessionThreadBudgetV1 | undefined;
	if (given && !conversation) {
		const used = await deps.runtime.countSessionThreadTurns(key, sessionId);
		if (used >= given.turns) {
			await deps.runtime.appendAgentSessionEvent(sessionId, {
				type: "budget.exhausted",
				commandId: message.commandId,
				payload: {
					commandId: message.commandId,
					code: "budget_exhausted",
					dimension: "turns",
					limit: given.turns,
					used,
				},
			});
			return fault(409, "budget_exhausted", `this thread's ${String(given.turns)} turns are spent`, {
				sessionId,
				dimension: "turns",
				limit: given.turns,
				used,
			});
		}
	}
	const commands = syntheticRequest(request, "POST", `/api/agent-sessions/${encodeURIComponent(sessionId)}/commands`, {
		commandId: message.commandId,
		idempotencyKey: message.commandId,
		clientId: message.clientId,
		name: kind,
		payload: sessionThreadCommandPayload(message),
	});
	const response = capturingResponse();
	await deps.dispatch(commands, response);
	const submitted = response.captured();
	const record = isRecord(submitted.body.command) ? submitted.body.command : undefined;
	if (!record) {
		// Refused before any command existed (a conflict, a credit refusal, a role): the commands route's own answer.
		const code = submitted.body.code;
		return code === "agent_session_command_conflict"
			? fault(409, "command_conflict", String(submitted.body.error ?? "command conflict"))
			: submitted;
	}
	await deps.runtime.recordSessionThreadCommand(key, {
		commandId: message.commandId,
		sessionId,
		digest: messageDigest(message, kind),
		kind,
		now: now(),
	});
	if (record.state === "rejected") {
		const reason = String(record.error ?? "");
		const code = reason.split(":")[0] || "agent_session_command_rejected";
		return fault(409, code, reason, {
			sessionId,
			command: { commandId: message.commandId, kind, state: "rejected" },
		});
	}
	return answerFor(deps, key, { commandId: message.commandId, kind, sessionId, opening: false, duplicate: false });
}

/** `GET /api/agent-sessions/thread`. */
export async function handleSessionThreadLookup(url: URL, deps: SessionThreadRouteDeps): Promise<Answer> {
	const threadKey = url.searchParams.get("threadKey");
	if (!isSessionThreadIdentifier(threadKey)) return fault(400, "request_invalid", "threadKey is required");
	const builtin = url.searchParams.get("builtin");
	const definitionDocumentId = url.searchParams.get("definitionDocumentId");
	let agent: SessionThreadAgentRefV1;
	try {
		agent = parseSessionThreadAgentRef(
			builtin !== null && definitionDocumentId === null
				? { builtin }
				: definitionDocumentId !== null && builtin === null
					? { definitionDocumentId }
					: {},
		);
	} catch (error) {
		if (error instanceof SessionThreadFault) return fault(error.status, error.code, error.message);
		throw error;
	}
	const graphId = url.searchParams.get("graphId") ?? undefined;
	const keyOrFault = threadKeyOf(deps, agent, threadKey, graphId);
	if ("status" in keyOrFault) return keyOrFault;
	const thread = await deps.runtime.readSessionThread(keyOrFault);
	if (!thread || thread.owner_user_id !== deps.ownerUserId) {
		return fault(404, "thread_not_found", "no session is bound to this thread");
	}
	if (thread.state === "starting" || !thread.session_id) {
		return {
			status: 200,
			body: {
				sessionId: null,
				state: "starting",
				threadKey,
				agent: null,
				mode: null,
				driver: thread.driver_client_id,
			},
		};
	}
	const events = await deps.runtime.listAgentSessionEventsAfter(thread.session_id, -1);
	const sessions = await deps.runtime.conversations.listSessions(keyOrFault);
	return {
		status: 200,
		body: {
			sessionId: thread.session_id,
			state: (await deps.runtime.readAgentSessionLiveness(thread.session_id)) ?? "ended",
			threadKey,
			agent: thread.agent ?? null,
			mode: thread.mode ?? null,
			driver: await deps.runtime.readAgentSessionDriver(thread.session_id),
			lastSeq: events.at(-1)?.seq ?? -1,
			budget: await budgetOf(deps.runtime, keyOrFault, thread, thread.session_id),
			...(sessions.length > 0
				? {
						conversation: {
							sessions: sessions.length,
							stretches: (await deps.runtime.conversations.listStretches(keyOrFault)).length,
						},
					}
				: {}),
		},
	};
}
