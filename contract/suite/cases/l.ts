/**
 * L. Ride v2 (`sophia.vehicle-ride.v2`, Vehicle's protocol/ride-v2.md): the chat and agent surface Compute's offer
 * includes. Locally it is vehicle-host under gardend (`/services/vehicle`, graph-bound routes under `/g/<graph>/`),
 * answering with pi's faux provider (`VEHICLE_TEST_FAUX=1`: every reply starts "faux: heard"); hosted, the door's
 * Conversation object; later (lane C15) sophia-compute itself. Every answer is one frame:
 * `{protocol, type, requestId?, value}` or `{protocol, type: "error", code, message, details?}`.
 */

import assert from "node:assert/strict";
import { defineCases } from "../case.js";
import type { Http, Reply } from "../http.js";

const PROTOCOL = "sophia.vehicle-ride.v2";
const GRAPH = "contract";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TAB_1 = { "x-vehicle-client-id": "contract-tab-1" };
const TAB_2 = { "x-vehicle-client-id": "contract-tab-2" };

function rideOf(context: { ride?: Http }): Http {
	if (!context.ride) throw new Error("this case needs a ride host");
	return context.ride;
}

/** A frame of `type` with `status`. */
function frame(reply: Reply, status: number, type: string): any {
	assert.equal(
		reply.status,
		status,
		`${reply.method} ${reply.path}: expected ${status}, got ${reply.status}: ${reply.text.slice(0, 500)}`,
	);
	const body = reply.json();
	assert.equal(body.protocol, PROTOCOL, `${reply.method} ${reply.path}: protocol`);
	assert.equal(body.type, type, `${reply.method} ${reply.path}: frame type: ${reply.text.slice(0, 300)}`);
	return body;
}

/** An error frame with `code`. */
function refusal(reply: Reply, status: number, code: string): any {
	const body = frame(reply, status, "error");
	assert.equal(body.code, code, `${reply.method} ${reply.path}: ${reply.text.slice(0, 300)}`);
	assert.equal(typeof body.message, "string");
	return body;
}

const sessions = (tail = "") => `/g/${GRAPH}/sessions${tail}`;

async function create(ride: Http, requestId: string, extra: Record<string, unknown> = {}): Promise<any> {
	return frame(
		await ride.post(sessions(), { requestId, title: "contract", ...extra }, { headers: TAB_1 }),
		201,
		"session.created",
	).value.session;
}

/** Long-poll the session's events until one matches; returns every event so far. */
async function watchUntil(
	ride: Http,
	sessionId: string,
	match: (event: any) => boolean,
	timeoutMs = 30_000,
): Promise<any[]> {
	const deadline = Date.now() + timeoutMs;
	const events: any[] = [];
	let since = 0;
	while (Date.now() < deadline) {
		const body = frame(
			await ride.get(sessions(`/${sessionId}/events?since=${since}&waitMs=2000`), { headers: TAB_1 }),
			200,
			"watch.completed",
		);
		for (const event of body.value.events) {
			events.push(event);
			since = Math.max(since, event.seq);
		}
		if (events.some(match)) return events;
	}
	throw new Error(`session ${sessionId} never had the event; types: ${events.map((event) => event.type).join(", ")}`);
}

export const L_CASES = defineCases([
	{
		id: "L.ride.health",
		title: "GET /health answers {protocol, ok: true}",
		routes: ["L.health"],
		needs: ["ride"],
		async run(context) {
			const reply = await rideOf(context).get("/health", { as: "public" });
			assert.equal(reply.status, 200);
			assert.deepEqual(reply.json(), { protocol: PROTOCOL, ok: true });
		},
	},
	{
		id: "L.ride.create-list-inspect",
		title: "POST /g/<graph>/sessions creates a chat session held by the creating client (201 session.created; a replay 200 replayed; another graph 400 graph_mismatch); GET lists and inspects it; an unknown id is 404 not_found",
		routes: ["L.sessions.create", "L.sessions.list", "L.sessions.inspect"],
		needs: ["ride"],
		async run(context) {
			const ride = rideOf(context);
			const requestId = `create-${context.runTag}`;
			const created = frame(
				await ride.post(sessions(), { requestId, title: "contract" }, { headers: TAB_1 }),
				201,
				"session.created",
			);
			assert.equal(created.requestId, requestId);
			const session = created.value.session;
			assert.match(session.sessionId, UUID);
			assert.equal(session.graphId, GRAPH);
			assert.equal(session.profile, "chat");
			assert.equal(session.access, "write");
			assert.equal(session.title, "contract");
			assert.equal(session.lease.clientId, TAB_1["x-vehicle-client-id"]);
			for (const field of ["model", "status", "cursor", "budget", "createdAt", "updatedAt", "roomPolicy"]) {
				assert.ok(field in session, `the summary lacks ${field}`);
			}
			const replay = frame(
				await ride.post(sessions(), { requestId, title: "contract" }, { headers: TAB_1 }),
				200,
				"session.created",
			);
			assert.equal(replay.value.replayed, true);
			assert.equal(replay.value.session.sessionId, session.sessionId);
			refusal(
				await ride.post(sessions(), { requestId: `${requestId}-g`, graphId: "elsewhere" }, { headers: TAB_1 }),
				400,
				"graph_mismatch",
			);
			const list = frame(await ride.get(sessions(), { headers: TAB_1 }), 200, "session.list");
			assert.ok(
				list.value.sessions.some((entry: any) => entry.sessionId === session.sessionId),
				"the session is listed",
			);
			const snapshot = frame(
				await ride.get(sessions(`/${session.sessionId}`), { headers: TAB_1 }),
				200,
				"session.snapshot",
			);
			assert.equal(snapshot.value.session.sessionId, session.sessionId);
			for (const field of ["cursor", "commands", "queue", "chimes", "transcript"]) {
				assert.ok(field in snapshot.value, `the snapshot lacks ${field}`);
			}
			refusal(
				await ride.get(sessions("/00000000-0000-4000-8000-000000000000"), { headers: TAB_1 }),
				404,
				"not_found",
			);
		},
	},
	{
		id: "L.ride.prompt-and-watch",
		title: "the holder's prompt is accepted (command.accepted) and answered; watch long-polls the events (watch.completed) and streams them as SSE (id = seq, event = type); a replay is 200 replayed, the same requestId with another body 409 request_id_conflict",
		routes: ["L.sessions.commands", "L.sessions.events", "L.sessions.inspect"],
		needs: ["ride"],
		timeoutMs: 90_000,
		async run(context) {
			const ride = rideOf(context);
			const session = await create(ride, `prompt-${context.runTag}`);
			const prompt = { requestId: `p-${context.runTag}`, op: "prompt", text: "hello there" };
			const accepted = frame(
				await ride.post(sessions(`/${session.sessionId}/commands`), prompt, { headers: TAB_1 }),
				200,
				"command.accepted",
			);
			assert.equal(accepted.value.command.op, "prompt");
			assert.equal(accepted.value.command.requestId, prompt.requestId);
			const events = await watchUntil(ride, session.sessionId, (event) => event.type === "run.settled");
			const seqs = events.map((event) => event.seq);
			assert.deepEqual(
				seqs,
				[...seqs].sort((a, b) => a - b),
			);
			for (const event of events)
				for (const field of ["seq", "ts", "type", "payload"]) assert.ok(field in event, `an event lacks ${field}`);
			assert.ok(events.some((event) => event.type === "command.accepted"));
			const replay = frame(
				await ride.post(sessions(`/${session.sessionId}/commands`), prompt, { headers: TAB_1 }),
				200,
				"command.accepted",
			);
			assert.equal(replay.replayed, true);
			refusal(
				await ride.post(
					sessions(`/${session.sessionId}/commands`),
					{ ...prompt, text: "something else" },
					{ headers: TAB_1 },
				),
				409,
				"request_id_conflict",
			);
			const snapshot = frame(
				await ride.get(sessions(`/${session.sessionId}`), { headers: TAB_1 }),
				200,
				"session.snapshot",
			);
			const assistant = snapshot.value.transcript.filter((item: any) => item.role === "assistant");
			assert.ok(assistant.length >= 1, "the transcript holds the answer");
			const stream = await ride.sse(sessions(`/${session.sessionId}/events?since=0`), {
				headers: TAB_1,
				until: (sse) => sse.event === "run.settled",
				timeoutMs: 15_000,
			});
			assert.equal(stream.status, 200);
			const settled = stream.frames.find((sse) => sse.event === "run.settled");
			assert.ok(settled, `the stream replays run.settled: ${stream.frames.map((sse) => sse.event).join(", ")}`);
			assert.equal(Number(settled.id) > 0, true, "id is the seq");
		},
	},
	{
		id: "L.ride.lease",
		title: "the lease: another client of the same person is refused (409 lease_held, canTakeOver), takes it over with takeover: true (driver.claimed, tookOverFrom), the former holder is then refused; release by a non-holder is 409 lease_not_held",
		routes: ["L.sessions.claim", "L.sessions.release", "L.sessions.commands"],
		needs: ["ride"],
		async run(context) {
			const ride = rideOf(context);
			const session = await create(ride, `lease-${context.runTag}`);
			const at = (tail: string) => sessions(`/${session.sessionId}${tail}`);
			const held = refusal(
				await ride.post(at("/commands"), { requestId: "x-1", op: "steer", text: "x" }, { headers: TAB_2 }),
				409,
				"lease_held",
			);
			assert.equal(held.details.holder.clientId, TAB_1["x-vehicle-client-id"]);
			assert.equal(held.details.canTakeOver, true);
			refusal(await ride.post(at("/claim"), { requestId: "c-2" }, { headers: TAB_2 }), 409, "lease_held");
			const taken = frame(
				await ride.post(at("/claim"), { requestId: "c-3", takeover: true }, { headers: TAB_2 }),
				200,
				"driver.claimed",
			);
			assert.equal(taken.value.lease.clientId, TAB_2["x-vehicle-client-id"]);
			assert.ok(taken.value.tookOverFrom, "the frame names whom it took over from");
			refusal(
				await ride.post(at("/commands"), { requestId: "x-2", op: "steer", text: "x" }, { headers: TAB_1 }),
				409,
				"lease_held",
			);
			refusal(await ride.post(at("/release"), { requestId: "r-1" }, { headers: TAB_1 }), 409, "lease_not_held");
			frame(await ride.post(at("/release"), { requestId: "r-2" }, { headers: TAB_2 }), 200, "driver.released");
			const unheld = await create(ride, `unheld-${context.runTag}`, { claim: false });
			refusal(
				await ride.post(
					sessions(`/${unheld.sessionId}/commands`),
					{ requestId: "x-3", op: "steer", text: "x" },
					{ headers: TAB_1 },
				),
				409,
				"lease_required",
			);
		},
	},
	{
		id: "L.ride.chimes",
		title: "a collaborator's chime under the default room policy (suggest) is accepted as pending (chime.accepted); the snapshot lists it",
		routes: ["L.sessions.chimes", "L.sessions.inspect"],
		needs: ["ride"],
		async run(context) {
			const ride = rideOf(context);
			const session = await create(ride, `chime-${context.runTag}`);
			const chime = frame(
				await ride.post(
					sessions(`/${session.sessionId}/chimes`),
					{ requestId: `ch-${context.runTag}`, author: "Codex", text: "a thought" },
					{ headers: TAB_2 },
				),
				200,
				"chime.accepted",
			);
			assert.equal(chime.value.disposition, "pending");
			assert.equal(chime.value.policy, "suggest");
			assert.equal(typeof chime.value.chimeId, "string");
			const snapshot = frame(
				await ride.get(sessions(`/${session.sessionId}`), { headers: TAB_1 }),
				200,
				"session.snapshot",
			);
			assert.equal(snapshot.value.chimes.length, 1, "the chime is pending");
		},
	},
	{
		id: "L.ride.rename-capsule-delete",
		title: "rename normalises the title (session.renamed); the capsule is sophia.vehicle-session-capsule.v2 with no authority; delete moves the session to the trash (session.deleted), after which it is not_found",
		routes: ["L.sessions.rename", "L.sessions.capsule", "L.sessions.delete"],
		needs: ["ride"],
		async run(context) {
			const ride = rideOf(context);
			const session = await create(ride, `rename-${context.runTag}`);
			const at = (tail = "") => sessions(`/${session.sessionId}${tail}`);
			const renamed = frame(
				await ride.call("PATCH", at(), { body: { title: "  a   new\tname  " }, headers: TAB_1 }),
				200,
				"session.renamed",
			);
			assert.equal(renamed.value.session.title, "a new name", "whitespace runs become one space, then trimmed");
			const capsule = frame(await ride.get(at("/capsule"), { headers: TAB_1 }), 200, "session.capsule");
			assert.equal(capsule.value.schema, "sophia.vehicle-session-capsule.v2");
			assert.equal(capsule.value.sessionId, session.sessionId);
			const deleted = frame(await ride.call("DELETE", at(), { headers: TAB_1 }), 200, "session.deleted");
			assert.equal(deleted.value.sessionId, session.sessionId);
			assert.equal(typeof deleted.value.trashedAs, "string");
			refusal(await ride.get(at(), { headers: TAB_1 }), 404, "not_found");
			refusal(await ride.call("DELETE", at(), { headers: TAB_1 }), 404, "not_found");
		},
	},
	{
		id: "L.ride.account",
		title: "GET /account answers the caller's account (the owner: a member); POST /account/grants credits an account once per idempotencyKey (account.granted)",
		routes: ["L.account", "L.account.grants"],
		needs: ["ride"],
		async run(context) {
			const ride = rideOf(context);
			const account = frame(await ride.get("/account", { headers: TAB_1 }), 200, "account");
			assert.equal(account.value.principal, "owner");
			assert.equal(account.value.role, "owner");
			assert.equal(account.value.kind, "member");
			const body = {
				principal: "cognito:contract-account",
				amountUsd: 1,
				source: "operator",
				idempotencyKey: `grant-${context.runTag}`,
			};
			const granted = frame(await ride.post("/account/grants", body, { headers: TAB_1 }), 200, "account.granted");
			assert.deepEqual(granted.value, { principal: body.principal, created: true, balanceUsd: 1 });
			const again = frame(await ride.post("/account/grants", body, { headers: TAB_1 }), 200, "account.granted");
			assert.equal(again.value.created, false, "idempotent by its key");
			assert.equal(again.value.balanceUsd, 1);
		},
	},
]);
