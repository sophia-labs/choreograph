/**
 * A chat thread as one agent session (docs/agent-session-contract.md, section 3): create or continue, both
 * idempotencies, the driver and chimes, who said each message and the thread around it, the thread's budget, and the
 * lookup. The whole invocation path is real (router, workflow, stores, spawner); the body is a scripted Prime worker
 * that stays resident and echoes what the model would read, so the test sees exactly what reaches the agent.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { useInvocationHarness } from "./chat-runtime-fixture.js";

const CANONICAL_JSON = new URL("../../packages/canonical-json/dist/index.js", import.meta.url).href;

/** A resident Prime worker: answers its first message and every later prompt by echoing the text it was given. */
const RESIDENT_WORKER = `
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { canonicalJson } from ${JSON.stringify(CANONICAL_JSON)};

let context;
let sequence = 0;
let messages = 0;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const envelope = (commandId) => ({
	protocol: "choreograph.prime-host-bridge.v1",
	messageId: "worker:" + context.sandboxId + ":" + context.generation + ":" + messages++,
	sessionId: context.sessionId,
	sandboxId: context.sandboxId,
	generation: context.generation,
	correlationId: commandId ?? context.correlationId,
	...(commandId ? { commandId } : {}),
	direction: "worker_to_host",
});
const event = (name, payload, commandId) =>
	send({ ...envelope(commandId), kind: "event", workerSequence: sequence++, name, payload });
const answer = (text, commandId) => {
	const output = "heard: " + text;
	event("turn.started", { turn: 1 }, commandId);
	event("turn.completed", { turn: 1 }, commandId);
	event("message.completed", { output }, commandId);
	return output;
};
const resultOf = (output) => {
	const r = context.request;
	return {
		spawn_id: r.spawn_id,
		status: "terminated",
		output,
		turns: 1,
		tokens: 0,
		tool_calls: 0,
		session_id: r.session_id,
		runtime_binding_digest: r.runtime_binding_digest,
		agent_ontology_binding_digest: r.agent_ontology_binding_digest,
		...(r.embodiment_binding_digest ? { embodiment_digest: r.embodiment_binding_digest } : {}),
	};
};

function first() {
	const r = context.request;
	const output = answer(r.intent, r.initial_command_id);
	const unsigned = {
		schema: "sophia.prime-runtime-state.v2",
		sessionId: r.session_id,
		sandboxId: r.spawn_id,
		generation: r.generation,
		runtimeBindingDigest: r.runtime_binding_digest,
		ontologyBindingDigest: r.agent_ontology_binding_digest,
		sessionHeader: { type: "session" },
		...(r.embodiment_binding_digest ? { embodimentDigest: r.embodiment_binding_digest } : {}),
		entries: [],
		goal: null,
		autonomous: null,
		workerSequence: sequence,
		createdAt: new Date().toISOString(),
	};
	const prime_state = { ...unsigned, digest: "sha256:" + createHash("sha256").update(canonicalJson(unsigned)).digest("hex") };
	send({ ...envelope(), kind: "result", workerSequence: sequence++, name: "runtime.result", payload: { result: { ...resultOf(output), prime_state } } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.kind !== "command") return;
	if (message.name === "runtime.initialize" || message.name === "runtime.restore") {
		context = {
			sessionId: message.sessionId,
			sandboxId: message.sandboxId,
			generation: message.generation,
			correlationId: message.correlationId,
			request: message.payload.request,
		};
		first();
		return;
	}
	if (message.name === "input.prompt" || message.name === "input.follow_up") {
		const output = answer(message.payload.text, message.commandId);
		send({
			...envelope(message.commandId),
			kind: "result",
			workerSequence: sequence++,
			name: "command.result",
			payload: { commandId: message.commandId, commandName: message.name, status: "completed", result: resultOf(output) },
		});
	}
}).on("close", () => process.exit(0));
`;

const AS_OWNER = { "x-graph-id": "angels", "x-graph-owner": "user:owner-1", "x-sophia-graph-role": "owner" };

describe("a chat thread as one agent session", { concurrency: false }, () => {
	const h = useInvocationHarness({ workerSource: RESIDENT_WORKER, durableCommands: true });

	const message = (fields: Record<string, unknown>) =>
		h.call("POST", "/api/agent-sessions", { agent: { builtin: "workspace-chat" }, ...fields }, AS_OWNER);
	const events = async (sessionId: string) =>
		(await h.get(`/api/agent-sessions/${sessionId}/events?since=-1`, AS_OWNER)).json as Array<{
			seq: number;
			type: string;
			payload: Record<string, any>;
		}>;
	const answerOf = async (sessionId: string, commandId: string) => {
		const deadline = Date.now() + 15_000;
		for (;;) {
			const found = (await events(sessionId)).find(
				(event) =>
					(event.type === "message.completed" || event.type === "turn.failed") &&
					(event.payload.value?.commandId ?? event.payload.commandId) === commandId,
			);
			if (found) return found;
			if (Date.now() > deadline) {
				const commands = (await h.get(`/api/agent-sessions/${sessionId}/commands`, AS_OWNER)).json;
				throw new Error(
					`no answer for ${commandId}: ${JSON.stringify((await events(sessionId)).map((event) => [event.type, event.payload.value ?? event.payload]))} ${JSON.stringify(commands)}`.slice(
						0,
						6000,
					),
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};

	let sessionId = "";

	it("creates the thread's session with its first message, which names its command and its speaker", async () => {
		const created = await message({
			threadKey: "!room/$root",
			clientId: "@ana:home",
			commandId: "$m1",
			text: "what did we decide about the roof?",
			speaker: { name: "Ana" },
			context: [{ sender: "@ben:home", eventId: "$e0", text: "spring, I think" }],
			budget: { turns: 4, tokens: 400_000 },
		});
		assert.equal(created.statusCode, 202, created.body);
		assert.equal(created.json.created, true);
		assert.equal(created.json.duplicate, false);
		assert.equal(created.json.driver, "@ana:home");
		assert.equal(created.json.command.kind, "prompt");
		assert.match(created.json.agent.agentUri, /^urn:sophia:agent:agent-[0-9a-f]{16}$/);
		sessionId = created.json.sessionId;
		const first = await answerOf(sessionId, "$m1");
		assert.equal(first.type, "message.completed");
		// The model read who said it and the thread around it; the words are the person's.
		const output = String(first.payload.value.output);
		assert.match(output, /Ana \(@ana:home\) says:\]\nwhat did we decide about the roof\?/);
		assert.match(output, /not addressed to you[\s\S]*- @ben:home: spring, I think/);
		const spawn = await h.waitForSpawn(sessionId);
		assert.equal((spawn as unknown as { initial_command_id?: string }).initial_command_id, "$m1");
	});

	it("answers a retry of a message as it stands, and refuses a different message under its commandId", async () => {
		const retry = await message({
			threadKey: "!room/$root",
			clientId: "@ana:home",
			commandId: "$m1",
			text: "what did we decide about the roof?",
			speaker: { name: "Ana" },
			context: [{ sender: "@ben:home", eventId: "$e0", text: "spring, I think" }],
			budget: { turns: 4, tokens: 400_000 },
		});
		assert.equal(retry.statusCode, 200, retry.body);
		assert.equal(retry.json.duplicate, true);
		assert.equal(retry.json.created, true);
		assert.equal(retry.json.sessionId, sessionId);
		assert.equal(retry.json.command.state, "completed");
		const conflict = await message({
			threadKey: "!room/$root",
			clientId: "@ana:home",
			commandId: "$m1",
			text: "other",
		});
		assert.equal(conflict.statusCode, 409);
		assert.equal(conflict.json.code, "command_conflict");
	});

	it("continues the session: the driver's message is a prompt, anyone else's a chime tagged with who spoke", async () => {
		const second = await message({
			threadKey: "!room/$root",
			clientId: "@ana:home",
			commandId: "$m2",
			text: "and the gutters?",
		});
		assert.equal(second.statusCode, 202, second.body);
		assert.equal(second.json.created, false);
		assert.equal(second.json.sessionId, sessionId);
		assert.equal(second.json.command.kind, "prompt");
		assert.match(
			String((await answerOf(sessionId, "$m2")).payload.value.output),
			/@ana:home says:\]\nand the gutters\?/,
		);

		const chime = await message({
			threadKey: "!room/$root",
			clientId: "@ben:home",
			commandId: "$m3",
			text: "me too",
		});
		assert.equal(chime.statusCode, 202, chime.body);
		assert.equal(chime.json.command.kind, "chime");
		assert.equal(chime.json.driver, "@ana:home");
		assert.match(String((await answerOf(sessionId, "$m3")).payload.value.output), /@ben:home chimes in/);

		const notDriver = await message({
			threadKey: "!room/$root",
			clientId: "@ben:home",
			commandId: "$m3b",
			text: "let me drive",
			kind: "prompt",
		});
		assert.equal(notDriver.statusCode, 409, notDriver.body);
		assert.equal(notDriver.json.code, "not_driver");
	});

	it("keeps the thread's budget: turns counted per message, the account opened from it", async () => {
		const fourth = await message({ threadKey: "!room/$root", clientId: "@ana:home", commandId: "$m4", text: "four" });
		assert.equal(fourth.statusCode, 202, fourth.body);
		assert.deepEqual(fourth.json.budget.turns, { limit: 4, used: 4 });
		const fifth = await message({ threadKey: "!room/$root", clientId: "@ana:home", commandId: "$m5", text: "five" });
		assert.equal(fifth.statusCode, 409, fifth.body);
		assert.equal(fifth.json.code, "budget_exhausted");
		const exhausted = (await events(sessionId)).find((event) => event.type === "budget.exhausted");
		assert.equal(exhausted?.payload.commandId, "$m5");
		assert.equal(exhausted?.payload.dimension, "turns");
		const read = await h.get(`/api/agent-sessions/${sessionId}`, AS_OWNER);
		// Each message may make the binding's 24 model calls; the thread's tokens are capped by the binding's own.
		assert.equal(read.json.budget.limit.turns, 4 * 24);
		assert.equal(read.json.budget.limit.tokens, 400_000);
	});

	it("finds the thread without sending anything, and gives another thread its own session", async () => {
		const lookup = await h.get("/api/agent-sessions/thread?threadKey=!room/$root&builtin=workspace-chat", AS_OWNER);
		assert.equal(lookup.statusCode, 200, lookup.body);
		assert.equal(lookup.json.sessionId, sessionId);
		assert.equal(lookup.json.state, "live");
		assert.equal(lookup.json.driver, "@ana:home");
		assert.ok(lookup.json.lastSeq > 0);
		const missing = await h.get("/api/agent-sessions/thread?threadKey=!nope&builtin=workspace-chat", AS_OWNER);
		assert.equal(missing.statusCode, 404);
		assert.equal(missing.json.code, "thread_not_found");

		const other = await message({
			threadKey: "!room/$other",
			clientId: "@ben:home",
			commandId: "$o1",
			text: "hello",
		});
		assert.equal(other.statusCode, 202, other.body);
		assert.equal(other.json.created, true);
		assert.notEqual(other.json.sessionId, sessionId);
		assert.equal(other.json.driver, "@ben:home");
	});

	it("starts no session for a graph's agent without the owner's proof, and refuses one when the host cannot take it", async () => {
		const body = {
			agent: { definitionDocumentId: "friend-1-definition" },
			threadKey: "!room/$def",
			clientId: "@ana:home",
			commandId: "$d1",
			text: "hi",
		};
		const unset = await h.call("POST", "/api/agent-sessions", body, AS_OWNER);
		assert.equal(unset.statusCode, 503, unset.body);
		assert.equal(unset.json.code, "owner_proof_unavailable");
		process.env.CHOREOGRAPH_GATEWAY_HUMAN_DELEGATION_SECRET = "a-delegation-secret";
		try {
			const unproven = await h.call("POST", "/api/agent-sessions", body, AS_OWNER);
			assert.equal(unproven.statusCode, 403, unproven.body);
			assert.equal(unproven.json.code, "owner_proof_required");
			const forged = await h.call("POST", "/api/agent-sessions", body, {
				...AS_OWNER,
				"x-sophia-human-delegation": "a-guess",
			});
			assert.equal(forged.json.code, "owner_proof_required");
		} finally {
			delete process.env.CHOREOGRAPH_GATEWAY_HUMAN_DELEGATION_SECRET;
		}
		const builtinMode = await message({
			threadKey: "!room/$mode",
			clientId: "@ana:home",
			commandId: "$x1",
			text: "hi",
			modeIri: "urn:sophia:mode:workspace-reader",
		});
		assert.equal(builtinMode.statusCode, 422);
		assert.equal(builtinMode.json.code, "mode_denied");
	});

	it("names every event's command at the top, and answers a cancel with nothing running as a no-op", async () => {
		const all = await events(sessionId);
		const answer = all.find((event) => event.type === "message.completed");
		assert.equal((answer as unknown as { commandId: string }).commandId, "$m1");
		const accepted = all.find((event) => event.type === "command.accepted");
		assert.equal((accepted as unknown as { commandId: string }).commandId, "$m2");
		const cancel = await h.call(
			"POST",
			`/api/agent-sessions/${sessionId}/commands`,
			{ commandId: "$stop", idempotencyKey: "$stop", clientId: "@ben:home", name: "cancel", payload: {} },
			AS_OWNER,
		);
		assert.equal(cancel.statusCode, 200, cancel.body);
		assert.deepEqual(cancel.json, { command: null, duplicate: false, nothingRunning: true, code: "nothing_running" });
	});

	it("makes an Agent's message a chime under the person who started the thread, never its driver", async () => {
		const agentSpeaker = { name: "Friend", kind: "agent", agentUri: "urn:sophia:agent:agent-0123456789abcdef" };
		const noDriver = await message({
			threadKey: "!room/$agent",
			clientId: "@friend:home",
			commandId: "$a0",
			text: "hi",
			speaker: agentSpeaker,
		});
		assert.equal(noDriver.statusCode, 400, noDriver.body);
		const created = await message({
			threadKey: "!room/$agent",
			clientId: "@friend:home",
			driver: "@ana:home",
			commandId: "$a1",
			text: "Ana asked me to ask you",
			speaker: agentSpeaker,
		});
		assert.equal(created.statusCode, 202, created.body);
		assert.equal(created.json.driver, "@ana:home");
		assert.equal(created.json.command.kind, "chime");
		assert.match(
			String((await answerOf(created.json.sessionId, "$a1")).payload.value.output),
			/Friend \(@friend:home\), an agent, chimes in/,
		);
		const asPrompt = await message({
			threadKey: "!room/$agent",
			clientId: "@friend:home",
			commandId: "$a2",
			text: "drive",
			speaker: agentSpeaker,
			kind: "prompt",
		});
		assert.equal(asPrompt.json.code, "not_driver");
	});

	it("answers a resume point past retention with 410 and where the stream now is", async () => {
		const before = await events(sessionId);
		const head = before.at(-1)!.seq;
		assert.ok((await h.runtime.pruneAgentSessionEvents(Date.now() + 1)) > 0);
		const expired = await h.get(`/api/agent-sessions/${sessionId}/events?since=0`, AS_OWNER);
		assert.equal(expired.statusCode, 410, expired.body);
		assert.equal(expired.json.code, "resume_point_expired");
		assert.equal(expired.json.headSeq, head);
		assert.equal(expired.json.oldestSeq, head);
		const fromHead = await h.get(`/api/agent-sessions/${sessionId}/events?since=${head}`, AS_OWNER);
		assert.equal(fromHead.statusCode, 200);
		const fromStart = await h.get(`/api/agent-sessions/${sessionId}/events?since=-1`, AS_OWNER);
		assert.equal(fromStart.statusCode, 200);
		assert.equal((fromStart.json as unknown[]).length, 1);
	});
});
