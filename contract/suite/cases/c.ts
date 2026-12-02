/**
 * C. Agent sessions (docs/agent-session-contract.md): a chat thread as one agent session.
 *
 * They need a graph and a body: on the reference that is `reference-gardend` (a real gardend's graph, the local pi
 * body, and the built-in workspace chat answering with the scripted `mock:done`, which ends its turn through `done`).
 * Through gardend every request acts as the profile's owner, so the 403 of another person is not shown here.
 */

import assert from "node:assert/strict";
import { defineCases } from "../case.js";
import { expectCodedError, expectStatus, keys } from "../fixtures.js";
import type { Http, Reply } from "../http.js";

const SESSION_ID = /^ags_[0-9a-f]{20}$/;
const AGENT_ID = /^agent-[0-9a-f]{16}$/;
const GRAPH = "contract";

interface Opened {
	readonly sessionId: string;
	readonly threadKey: string;
	readonly driver: string;
	readonly reply: Reply;
}

function message(threadKey: string, commandId: string, overrides: Record<string, unknown> = {}) {
	return {
		agent: { builtin: "workspace-chat" },
		threadKey,
		clientId: "ana",
		commandId,
		text: "What is in this graph?",
		speaker: { name: "Ana" },
		graphId: GRAPH,
		...overrides,
	};
}

async function open(http: Http, threadKey: string, commandId = `${threadKey}-m1`): Promise<Opened> {
	const reply = await http.post("/api/agent-sessions", message(threadKey, commandId));
	const body = expectStatus(reply, 202);
	assert.match(body.sessionId, SESSION_ID);
	return { sessionId: body.sessionId, threadKey, driver: body.driver, reply };
}

/** The coded error of the session routes: `{error: "<words>", code}`. */
function expectSessionError(reply: Reply, status: number, code: string): void {
	const body = expectStatus(reply, status);
	assert.equal(body.code, code, `${reply.method} ${reply.path}: ${reply.text.slice(0, 400)}`);
	assert.equal(typeof body.error, "string");
}

/** Poll the session's events (JSON) until `match` finds one; returns every event read so far. */
async function waitForEvent(
	http: Http,
	sessionId: string,
	match: (event: any) => boolean,
	timeoutMs = 60_000,
): Promise<any[]> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const events = expectStatus(await http.get(`/api/agent-sessions/${sessionId}/events`), 200) as any[];
		if (events.some(match)) return events;
		if (Date.now() > deadline) {
			throw new Error(
				`session ${sessionId} never had the event; types: ${events.map((event) => event.type).join(", ")}`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
}

const terminalFor = (commandId: string | null) => (event: any) =>
	(event.type === "message.completed" || event.type === "turn.failed") &&
	(commandId === null || event.commandId === commandId || event.payload?.commandId === commandId);

export const C_CASES = defineCases([
	{
		id: "C.sessions.create-or-continue",
		title: "POST /api/agent-sessions creates the thread's session (202), a retry is 200 duplicate, a changed retry 409 command_conflict; bad bodies 400 request_invalid; modeIri for the built-in 422 mode_denied",
		routes: ["C.sessions.create-or-continue"],
		workflows: ["B.workspace-chat-v1"],
		needs: ["graph", "body"],
		timeoutMs: 120_000,
		async run({ http, runTag }) {
			const threadKey = `contract-create-${runTag}`;
			const first = message(threadKey, `${threadKey}-m1`);
			const created = expectStatus(await http.post("/api/agent-sessions", first), 202);
			assert.deepEqual(keys(created), [
				"agent",
				"budget",
				"command",
				"created",
				"driver",
				"duplicate",
				"mode",
				"previousSessionId",
				"sessionId",
				"threadKey",
			]);
			assert.match(created.sessionId, SESSION_ID);
			assert.equal(created.created, true);
			assert.equal(created.duplicate, false);
			assert.equal(created.threadKey, threadKey);
			assert.equal(created.command.commandId, `${threadKey}-m1`);
			assert.equal(created.command.kind, "prompt");
			assert.ok(["queued", "delivered", "completed"].includes(created.command.state), created.command.state);
			assert.match(created.agent.agentId, AGENT_ID);
			assert.equal(created.agent.agentUri, `urn:sophia:agent:${created.agent.agentId}`);
			assert.equal(created.mode.iri, "urn:sophia:mode:workspace-writer");
			assert.equal(created.driver, "ana");
			assert.equal(created.previousSessionId, null);
			assert.equal(created.budget.turns.used, 1);
			for (const field of ["limit", "spent", "reserved"])
				assert.ok(field in created.budget.tokens, `budget.tokens.${field}`);

			const retry = expectStatus(await http.post("/api/agent-sessions", first), 200);
			assert.equal(retry.duplicate, true);
			assert.equal(retry.sessionId, created.sessionId);
			assert.equal(retry.created, true, "created as it was");

			expectSessionError(
				await http.post("/api/agent-sessions", { ...first, text: "something else" }),
				409,
				"command_conflict",
			);
			const { text: _text, ...noText } = first;
			expectSessionError(await http.post("/api/agent-sessions", noText), 400, "request_invalid");
			expectSessionError(
				await http.post("/api/agent-sessions", { ...first, commandId: "x", surprise: true }),
				400,
				"request_invalid",
			);
			expectSessionError(
				await http.post("/api/agent-sessions", {
					...message(`${threadKey}-mode`, "m-mode"),
					modeIri: "urn:sophia:mode:x",
				}),
				422,
				"mode_denied",
			);
			await waitForEvent(http, created.sessionId, terminalFor(`${threadKey}-m1`));
		},
	},
	{
		id: "C.sessions.thread-lookup",
		title: "GET /api/agent-sessions/thread finds a thread's session without sending (state, agent, driver, lastSeq, budget); an unknown thread is 404 thread_not_found",
		routes: ["C.sessions.thread"],
		needs: ["graph", "body"],
		timeoutMs: 120_000,
		async run({ http, runTag }) {
			const threadKey = `contract-thread-${runTag}`;
			const opened = await open(http, threadKey);
			const query = (key: string) =>
				`/api/agent-sessions/thread?threadKey=${encodeURIComponent(key)}&builtin=workspace-chat&graphId=${GRAPH}`;
			const found = expectStatus(await http.get(query(threadKey)), 200);
			assert.deepEqual(keys(found), [
				"agent",
				"budget",
				"driver",
				"lastSeq",
				"mode",
				"sessionId",
				"state",
				"threadKey",
			]);
			assert.equal(found.sessionId, opened.sessionId);
			assert.ok(["live", "passivated"].includes(found.state), found.state);
			assert.equal(found.driver, "ana");
			assert.equal(typeof found.lastSeq, "number");
			expectSessionError(await http.get(query(`${threadKey}-nobody`)), 404, "thread_not_found");
			await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-m1`));
		},
	},
	{
		id: "C.sessions.read-and-events",
		title: "a turn ends in message.completed (outcome, outcomeSource); events as JSON (X-Next-Since) and SSE (`:ok`, event = type, id = seq); GET …/{id} and …/document-ops read the session",
		routes: ["C.sessions.events", "C.sessions.get", "C.sessions.document-ops"],
		needs: ["graph", "body"],
		timeoutMs: 120_000,
		async run({ http, runTag }) {
			const threadKey = `contract-events-${runTag}`;
			const opened = await open(http, threadKey);
			const events = await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-m1`));
			for (const event of events) {
				assert.deepEqual(keys(event), ["commandId", "payload", "seq", "sessionId", "ts", "type"]);
				assert.equal(event.sessionId, opened.sessionId);
			}
			const seqs = events.map((event) => event.seq);
			assert.deepEqual(
				seqs,
				[...seqs].sort((a, b) => a - b),
			);
			const done = events.find(terminalFor(`${threadKey}-m1`));
			assert.equal(done.type, "message.completed", `the turn failed: ${JSON.stringify(done.payload).slice(0, 300)}`);
			const value = done.payload.value ?? done.payload;
			assert.ok(["reply", "no_reply", "needs_person"].includes(value.outcome), `outcome ${value.outcome}`);
			assert.ok(["call", "marker"].includes(value.outcomeSource), `outcomeSource ${value.outcomeSource}`);
			assert.ok(events.some((event) => event.type === "command.accepted" || event.type === "session.queued"));

			const page = await http.get(`/api/agent-sessions/${opened.sessionId}/events?since=1`);
			const tail = expectStatus(page, 200) as any[];
			assert.equal(page.headers.get("x-next-since") !== null, true, "X-Next-Since");
			assert.ok(
				tail.every((event) => event.seq > 1),
				"since=N answers the events after N",
			);

			const stream = await http.sse(`/api/agent-sessions/${opened.sessionId}/events`, {
				until: (frame) => frame.event === "message.completed",
				timeoutMs: 20_000,
			});
			assert.equal(stream.status, 200);
			assert.equal(stream.comments[0], "ok");
			const completed = stream.frames.find((frame) => frame.event === "message.completed");
			assert.ok(
				completed,
				`the stream replays message.completed: ${stream.frames.map((frame) => frame.event).join(", ")}`,
			);
			assert.equal(JSON.parse(completed.data).seq, Number(completed.id));

			const read = expectStatus(await http.get(`/api/agent-sessions/${opened.sessionId}`), 200);
			assert.equal(read.session.sessionId, opened.sessionId);
			assert.equal(read.session.workflowName, "workspace-chat-v1");
			assert.equal(read.session.graphId, GRAPH);
			assert.ok(read.document, "the session document");
			const ops = expectStatus(await http.get(`/api/agent-sessions/${opened.sessionId}/document-ops`), 200);
			assert.ok(Array.isArray(ops), "document-ops answers a list");
			const missing = await http.get("/api/agent-sessions/ags_00000000000000000000");
			assert.equal(missing.status, 404, missing.text);
		},
	},
	{
		id: "C.sessions.commands",
		title: "POST …/commands: the driver's prompt is 202 then 200 duplicate, another's prompt 409 agent_session_command_rejected, a chime 202; GET …/commands lists them; cancel with nothing running is 200 nothing_running",
		routes: ["C.sessions.commands.post", "C.sessions.commands.list", "C.sessions.commands.cancel"],
		needs: ["graph", "body"],
		timeoutMs: 180_000,
		async run({ http, runTag }) {
			const threadKey = `contract-commands-${runTag}`;
			const opened = await open(http, threadKey);
			await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-m1`));
			const post = (body: Record<string, unknown>) =>
				http.post(`/api/agent-sessions/${opened.sessionId}/commands`, body);
			const prompt = {
				commandId: `${threadKey}-c2`,
				idempotencyKey: `${threadKey}-c2`,
				clientId: "ana",
				name: "prompt",
				payload: { text: "And what else?" },
			};
			const accepted = expectStatus(await post(prompt), 202);
			assert.deepEqual(
				keys(accepted).filter((key) => key !== "liveDelivery"),
				["command", "driver", "duplicate"],
			);
			assert.equal(accepted.duplicate, false);
			assert.equal(accepted.command.command_id, `${threadKey}-c2`);
			assert.equal(accepted.command.name, "prompt");
			const again = expectStatus(await post(prompt), 200);
			assert.equal(again.duplicate, true);
			const refused = expectStatus(
				await post({ ...prompt, commandId: `${threadKey}-c3`, idempotencyKey: `${threadKey}-c3`, clientId: "ben" }),
				409,
			);
			assert.equal(refused.code, "agent_session_command_rejected");
			await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-c2`), 90_000);
			const chime = expectStatus(
				await post({
					commandId: `${threadKey}-c4`,
					idempotencyKey: `${threadKey}-c4`,
					clientId: "ben",
					name: "chime",
					payload: { text: "Ben here.", speaker: { name: "Ben" } },
				}),
				202,
			);
			assert.equal(chime.command.name, "chime");
			await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-c4`), 90_000);
			const list = expectStatus(await http.get(`/api/agent-sessions/${opened.sessionId}/commands`), 200);
			assert.deepEqual(keys(list), ["commands"]);
			const ids = list.commands.map((command: any) => command.command_id);
			assert.ok(ids.includes(`${threadKey}-c2`) && ids.includes(`${threadKey}-c4`), ids.join(", "));
			for (const command of list.commands) {
				for (const field of ["command_id", "name", "client_id", "state", "submitted_at"]) {
					assert.ok(field in command, `a command lacks ${field}`);
				}
			}
			const cancel = expectStatus(
				await post({
					commandId: `${threadKey}-x`,
					idempotencyKey: `${threadKey}-x`,
					clientId: "ben",
					name: "cancel",
					payload: {},
				}),
				200,
			);
			assert.deepEqual(cancel, { command: null, duplicate: false, nothingRunning: true, code: "nothing_running" });
			const unknown = await http.post(`/api/agent-sessions/${opened.sessionId}/commands/no-such-command/cancel`, {
				clientId: "ana",
			});
			assert.equal(unknown.status, 404, unknown.text);
			assert.deepEqual(unknown.json(), { error: "Agent session command not found" });
			const delivered = await http.post(`/api/agent-sessions/${opened.sessionId}/commands/${threadKey}-c2/cancel`, {
				clientId: "ana",
			});
			assert.equal(delivered.status, 409, `a delivered command cannot be cancelled: ${delivered.text}`);
			assert.equal(typeof delivered.json().code, "string");
		},
	},
	{
		id: "C.sessions.driver-steer-close-cancel",
		title: "POST …/driver hands the lease over; …/steer needs clientId, text and commandId and refuses a former driver; …/headed-close closes the live body (202) or says there is none (409); …/cancel answers 202 {applied, cascade}",
		routes: ["C.sessions.driver", "C.sessions.steer", "C.sessions.headed-close", "C.sessions.cancel"],
		needs: ["graph", "body"],
		timeoutMs: 180_000,
		async run({ http, runTag }) {
			const threadKey = `contract-driver-${runTag}`;
			const opened = await open(http, threadKey);
			await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-m1`));
			const at = (tail: string) => `/api/agent-sessions/${opened.sessionId}${tail}`;
			assert.deepEqual(expectStatus(await http.post(at("/driver"), {}), 400), { error: "clientId is required" });
			const claimed = expectStatus(await http.post(at("/driver"), { clientId: "ben", action: "claim" }), 200);
			assert.equal(
				JSON.stringify(claimed).includes('"ben"'),
				true,
				`ben drives: ${JSON.stringify(claimed).slice(0, 300)}`,
			);
			assert.deepEqual(expectStatus(await http.post(at("/steer"), { text: "x" }), 400), {
				error: "clientId is required",
			});
			assert.deepEqual(expectStatus(await http.post(at("/steer"), { clientId: "ben" }), 400), {
				error: "text is required",
			});
			assert.deepEqual(expectStatus(await http.post(at("/steer"), { clientId: "ben", text: "x" }), 400), {
				error: "commandId is required",
			});
			const steer = await http.post(at("/steer"), {
				clientId: "ana",
				text: "Look again.",
				commandId: `${threadKey}-s1`,
			});
			assert.equal(steer.status, 409, `the former driver may not steer: ${steer.text}`);
			const close = await http.post(at("/headed-close"), {});
			assert.ok(close.status === 202 || close.status === 409, `headed-close: ${close.status} ${close.text}`);
			if (close.status === 202) assert.ok(close.json().sandbox, "202 names the sandbox it closed");
			else assert.deepEqual(close.json(), { error: "Agent session has no active sandbox" });
			assert.deepEqual(expectStatus(await http.post(at("/cancel"), { clientId: "ben" }), 400), {
				error: "requestId and reason are required",
			});
			const cancelled = expectStatus(
				await http.post(at("/cancel"), { requestId: `${threadKey}-cancel`, reason: "contract" }),
				202,
			);
			assert.deepEqual(keys(cancelled), ["applied", "cascade"]);
			assert.equal(cancelled.applied, true);
			assert.equal(cancelled.cascade.root_session_id, opened.sessionId);
			assert.equal(cancelled.cascade.cause, "explicit_cancel");
			assert.equal(cancelled.cascade.reason, "contract");
		},
	},
	{
		id: "C.sessions.cancel.ends-thread",
		title: "a cancelled session has ended for good: the thread lookup says `ended`, and the thread's next message creates a new session naming it as previousSessionId (contract §3.1)",
		routes: ["C.sessions.cancel", "C.sessions.thread", "C.sessions.create-or-continue"],
		needs: ["graph", "body"],
		timeoutMs: 120_000,
		async run({ http, runTag }) {
			const threadKey = `contract-cancel-${runTag}`;
			const opened = await open(http, threadKey);
			await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-m1`));
			expectStatus(
				await http.post(`/api/agent-sessions/${opened.sessionId}/cancel`, {
					requestId: `${threadKey}-x`,
					reason: "contract",
				}),
				202,
			);
			const query = `/api/agent-sessions/thread?threadKey=${encodeURIComponent(threadKey)}&builtin=workspace-chat&graphId=${GRAPH}`;
			const deadline = Date.now() + 20_000;
			let state = "";
			while (Date.now() < deadline) {
				state = expectStatus(await http.get(query), 200).state;
				if (state === "ended") break;
				await new Promise((resolve) => setTimeout(resolve, 300));
			}
			const next = expectStatus(await http.post("/api/agent-sessions", message(threadKey, `${threadKey}-m2`)), 202);
			assert.equal(
				state,
				"ended",
				`20 s after the cancel the thread's session is ${state}; the next message ${next.created ? "created" : "continued"} ${next.sessionId}`,
			);
			assert.equal(next.created, true);
			assert.equal(next.previousSessionId, opened.sessionId);
		},
	},
	{
		id: "C.sessions.schedules.refused",
		title: "a session whose runtime does not allow schedules (the workspace chat) refuses a create (400 agent_session_schedule_invalid); its list is empty; an unknown schedule is 404 to get, update and cancel",
		routes: [
			"C.sessions.schedules.create",
			"C.sessions.schedules.list",
			"C.sessions.schedules.get",
			"C.sessions.schedules.update",
			"C.sessions.schedules.cancel",
		],
		needs: ["graph", "body"],
		timeoutMs: 120_000,
		async run({ http, runTag }) {
			const threadKey = `contract-schedules-${runTag}`;
			const opened = await open(http, threadKey);
			await waitForEvent(http, opened.sessionId, terminalFor(`${threadKey}-m1`));
			const at = (tail: string) => `/api/agent-sessions/${opened.sessionId}/schedules${tail}`;
			const refused = expectStatus(
				await http.post(at(""), {
					requestId: `${threadKey}-r1`,
					scheduleId: `${threadKey}-s1`,
					definition: { kind: "once", fireAt: Date.now() + 3_600_000 },
					prompt: { text: "Check in." },
				}),
				400,
			);
			assert.equal(refused.code, "agent_session_schedule_invalid");
			assert.equal(refused.reason, "request_invalid");
			assert.deepEqual(expectStatus(await http.get(at("")), 200), { schedules: [] });
			assert.deepEqual(expectStatus(await http.get(at("/no-such-schedule")), 404), { error: "Schedule not found" });
			const update = await http.call("PATCH", at("/no-such-schedule"), {
				body: {
					schema: "choreograph.agent-session-schedule-control.v1",
					requestId: `${threadKey}-r2`,
					action: { kind: "pause" },
				},
			});
			assert.equal(update.status, 404, `update: ${update.text}`);
			const cancel = await http.post(at("/no-such-schedule/cancel"), { requestId: `${threadKey}-r3` });
			assert.equal(cancel.status, 404, `cancel: ${cancel.text}`);
		},
	},
	{
		id: "C.sessions.schedules.lifecycle",
		title: "schedules on a session that allows them: create (201; a replay 200), list, get, PATCH pause then resume (200 {schedule, receipt, applied}), cancel (202; again 200 applied false); a bad definition is 400",
		routes: [
			"C.sessions.schedules.create",
			"C.sessions.schedules.list",
			"C.sessions.schedules.get",
			"C.sessions.schedules.update",
			"C.sessions.schedules.cancel",
		],
		needs: ["body", "schedulable-session"],
		timeoutMs: 120_000,
		async run(context) {
			const { http, runTag } = context;
			assert.ok(context.openSchedulableSession);
			const session = await context.openSchedulableSession();
			try {
				const at = (tail: string) => `/api/agent-sessions/${session.sessionId}/schedules${tail}`;
				const fireAt = Date.now() + 3_600_000;
				const create = {
					requestId: `r1-${runTag}`,
					scheduleId: `s1-${runTag}`,
					definition: { kind: "once", fireAt },
					prompt: { text: "Check in." },
				};
				const created = expectStatus(await http.post(at(""), create), 201);
				assert.deepEqual(keys(created), ["created", "schedule"]);
				assert.equal(created.created, true);
				const schedule = created.schedule;
				assert.deepEqual(keys(schedule), [
					"cancel_reason",
					"cancelled_at",
					"completed_at",
					"created_at",
					"definition",
					"delivery_mode",
					"fire_count",
					"label",
					"next_fire_at",
					"prompt",
					"revision",
					"schedule_id",
					"session_id",
					"source",
					"state",
					"updated_at",
				]);
				assert.equal(schedule.session_id, session.sessionId);
				assert.deepEqual(schedule.definition, { kind: "once", fireAt });
				assert.deepEqual(schedule.prompt, { text: "Check in." });
				assert.equal(schedule.state, "active");
				assert.equal(schedule.source, "public");
				assert.equal(schedule.next_fire_at, fireAt);
				const replay = expectStatus(await http.post(at(""), create), 200);
				assert.equal(replay.created, false);
				assert.equal(replay.schedule.schedule_id, schedule.schedule_id);
				const list = expectStatus(await http.get(at("")), 200);
				assert.deepEqual(
					list.schedules.map((entry: any) => entry.schedule_id),
					[schedule.schedule_id],
				);
				assert.equal(expectStatus(await http.get(at(`/${schedule.schedule_id}`)), 200).schedule.state, "active");
				const control = (requestId: string, kind: string) =>
					http.call("PATCH", at(`/${schedule.schedule_id}`), {
						body: { schema: "choreograph.agent-session-schedule-control.v1", requestId, action: { kind } },
					});
				const paused = expectStatus(await control(`r2-${runTag}`, "pause"), 200);
				assert.deepEqual(keys(paused), ["applied", "receipt", "schedule"]);
				assert.equal(paused.applied, true);
				assert.equal(paused.schedule.state, "paused");
				const resumed = expectStatus(await control(`r3-${runTag}`, "resume"), 200);
				assert.equal(resumed.schedule.state, "active");
				const cancelled = expectStatus(
					await http.post(at(`/${schedule.schedule_id}/cancel`), { requestId: `r4-${runTag}` }),
					202,
				);
				assert.deepEqual(keys(cancelled), ["applied", "cancellation", "schedule"]);
				assert.equal(cancelled.applied, true);
				assert.equal(cancelled.schedule.state, "cancelled");
				const again = expectStatus(
					await http.post(at(`/${schedule.schedule_id}/cancel`), { requestId: `r4-${runTag}` }),
					200,
				);
				assert.equal(again.applied, false);
				const bad = expectStatus(
					await http.post(at(""), {
						...create,
						requestId: `r5-${runTag}`,
						scheduleId: `s2-${runTag}`,
						definition: { kind: "interval", firstFireAt: fireAt, intervalMs: 5 },
					}),
					400,
				);
				assert.equal(bad.code, "agent_session_schedule_invalid");
			} finally {
				await session.close();
			}
		},
	},
	{
		id: "C.sessions.definition-agent.admission",
		title: "a session for a graph-defined agent (domain-agent-activity-loop-v1) runs only with the owner's proof: without it, 403 owner_proof_required",
		routes: ["C.sessions.create-or-continue"],
		workflows: ["B.domain-agent-activity-loop-v1"],
		needs: ["graph", "body", "gardend"],
		async run({ http, runTag }) {
			const threadKey = `contract-definition-${runTag}`;
			const body = message(threadKey, `${threadKey}-m1`, { agent: { definitionDocumentId: "no-such-definition" } });
			expectSessionError(await http.post("/api/agent-sessions", body), 403, "owner_proof_required");
		},
	},
	{
		id: "C.sessions.definition-agent.not-found",
		title: "with the owner's proof (the door carries it), a definition the graph lacks is 404 domain_agent_not_provisioned, in the invocation's coded form naming the definition (the SPA's fallback keys on it; design §6.6 corrected the doc)",
		routes: ["C.sessions.create-or-continue", "M.door.sessions.create"],
		needs: ["graph", "body", "gardend"],
		async run({ gardend, runTag }) {
			assert.ok(gardend);
			const threadKey = `contract-definition-missing-${runTag}`;
			const { graphId: _graphId, ...body } = message(threadKey, `${threadKey}-m1`, {
				agent: { definitionDocumentId: "no-such-definition" },
			});
			const refused = expectCodedError(
				await gardend.post(`/g/${GRAPH}/agent-sessions`, body),
				404,
				"domain_agent_not_provisioned",
			);
			assert.deepEqual(refused.details, { definitionDocumentId: "no-such-definition" });
		},
	},
]);
