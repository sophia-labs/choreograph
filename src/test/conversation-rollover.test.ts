/**
 * A conversation that outlives its sessions (docs/agent-session-contract.md, sections 3, 6 and 7): the tests of
 * COMPACTION.md section 5 that packet P1 owes, by their numbers, and what its reviewer list asks. The orchestrator, the
 * body and the store are real; the model is one of Compute's scripted ones.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { compileConversationWindow, conversationSettings } from "../agent-runtime/conversation-window.js";
import { ConversationStore } from "../workflow/conversation-store.js";
import { ComputeUnderTest, sleep, textOf } from "./conversation-fixture.js";

/** The sessions are closed and no body of theirs is left. */
async function ended(compute: ComputeUnderTest, sessions: readonly string[]): Promise<void> {
	const until = Date.now() + 20_000;
	for (;;) {
		const states = await compute.rows(
			`SELECT s.session_id, s.lifecycle_state, m.state FROM agent_sessions AS s
			   JOIN agent_materializations AS m ON m.session_id = s.session_id
			  WHERE s.session_id IN (${sessions.map(() => "?").join(", ")})`,
			[...sessions],
		);
		if (
			states.length >= sessions.length &&
			states.every((row) => row.lifecycle_state === "closed" && ["cancelled", "passivated"].includes(row.state))
		) {
			return;
		}
		assert.ok(Date.now() < until, JSON.stringify(states));
		await sleep(200);
	}
}

describe("a conversation under a turn budget", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({});
	before(() => compute.start());
	after(() => compute.close());
	const budget = { turns: 3, tokens: 400_000 };
	const sessions: string[] = [];

	it("T1: twelve messages under a three-turn session give twelve answers and at least four sessions", async () => {
		for (let n = 1; n <= 12; n += 1) {
			const { reply, sessionId, ending } = await compute.ask("!t1", `$t1-${n}`, `message number ${n} <m${n}>`, {
				budget,
			});
			assert.equal(ending.type, "message.completed", JSON.stringify(ending));
			assert.equal(reply.body.created, n % 3 === 1, `message ${n}`);
			assert.equal(reply.body.rolled, n > 1 && n % 3 === 1, `message ${n}`);
			if (reply.body.rolled) assert.equal(reply.body.previousSessionId, sessions.at(-1));
			if (sessions.at(-1) !== sessionId) sessions.push(sessionId);
		}
		assert.equal(new Set(sessions).size, 4);
		const failures = await Promise.all(sessions.map((id) => compute.events(id)));
		assert.deepEqual(
			failures.flat().filter((event) => event.type === "turn.failed" || event.type === "budget.exhausted"),
			[],
		);
		const lookup = await compute.call("GET", "/api/agent-sessions/thread?threadKey=!t1&builtin=workspace-chat");
		assert.equal(lookup.body.sessionId, sessions.at(-1));
		assert.equal(lookup.body.conversation.sessions, 4);
		assert.equal(lookup.body.driver, "@ana:home");
	});

	it("T3 (tail): the first request after a rollover holds the tail's entries byte for byte, as real turns", async () => {
		const [first] = compute.captured(sessions[3] as string);
		assert.ok(first);
		const { messages } = first.context;
		// Nine exchanges as eighteen turns, then the new message.
		assert.deepEqual(
			messages.map((message) => message.role),
			[...Array.from({ length: 9 }, () => ["user", "assistant"]).flat(), "user"],
		);
		const entries = await compute.rows(
			"SELECT * FROM conversation_entries WHERE thread_key = '!t1' ORDER BY ordinal",
		);
		const said = entries.filter((entry) => entry.kind === "said");
		const answered = entries.filter((entry) => entry.kind === "answered");
		for (let n = 0; n < 9; n += 1) {
			assert.ok(textOf(messages[n * 2]!).endsWith(`\n${said[n]!.text}`), textOf(messages[n * 2]!));
			assert.equal(textOf(messages[n * 2 + 1]!), answered[n]!.text);
		}
		assert.match(textOf(messages[18]!), /^\[It is \d{4}-\d\d-\d\d \d\d:\d\d UTC\. You last spoke .*\]\n\n/);
		assert.ok(textOf(messages[18]!).endsWith("message number 10 <m10>"));
	});

	it("T9: in a session each request begins with the whole of the one before; after a rollover it does not", async () => {
		const requests = sessions.map((id) => compute.captured(id));
		for (const inOne of requests) {
			assert.equal(inOne.length, 3);
			for (let n = 1; n < inOne.length; n += 1) {
				const [before, now] = [inOne[n - 1]!, inOne[n]!];
				assert.equal(now.context.systemPrompt, before.context.systemPrompt);
				assert.deepEqual(now.context.messages.slice(0, before.context.messages.length), before.context.messages);
			}
		}
		const last = requests[0]!.at(-1)!.context.messages;
		const next = requests[1]![0]!.context.messages;
		assert.notDeepEqual(next.slice(0, last.length), last);
	});

	it("ends the replaced sessions for good, and their bodies", () => ended(compute, sessions.slice(0, 3)));

	it("answers a retry of the message that opened a session as it stands, also while the session opens", async () => {
		const [once, again] = await Promise.all([
			compute.say("!t1", "$t1-13", "thirteen", { budget }),
			compute.say("!t1", "$t1-13", "thirteen", { budget }),
		]);
		assert.equal(once.body.sessionId, again.body.sessionId);
		assert.deepEqual([once.body.duplicate, again.body.duplicate].sort(), [false, true]);
		assert.equal(once.body.rolled, true);
		assert.equal(again.body.rolled, true);
		const late = await compute.say("!t1", "$t1-13", "thirteen", { budget });
		assert.equal(late.body.duplicate, true);
		assert.equal(late.body.rolled, true);
		assert.equal((await compute.ending(once.body.sessionId, "$t1-13")).type, "message.completed");
	});

	it("gives two messages that race at a rollover one new session and two answers", async () => {
		for (const n of [14, 15]) await compute.ask("!t1", `$t1-${n}`, `filler ${n}`);
		const both = await Promise.all([
			compute.say("!t1", "$t1-16", "race one"),
			compute.say("!t1", "$t1-17", "race two", { clientId: "@ben:home", speaker: { name: "Ben" } }),
		]);
		assert.deepEqual(
			both.map((reply) => reply.status),
			[202, 202],
			JSON.stringify(both.map((reply) => reply.body)),
		);
		assert.equal(both[0]!.body.sessionId, both[1]!.body.sessionId);
		assert.equal(both.filter((reply) => reply.body.rolled).length, 1);
		for (const [index, id] of ["$t1-16", "$t1-17"].entries()) {
			assert.equal((await compute.ending(both[index]!.body.sessionId, id)).type, "message.completed");
		}
	});

	it("takes messages that race in turn: a session never holds more than its turns", async () => {
		for (const n of [1, 2]) await compute.ask("!race", `$r${n}`, `filler ${n}`, { budget });
		const ids = ["$r3", "$r4", "$r5"];
		const replies = await Promise.all(ids.map((id) => compute.say("!race", id, `race ${id}`)));
		for (const [index, id] of ids.entries()) {
			assert.equal(replies[index]?.status, 202, JSON.stringify(replies[index]?.body));
			assert.equal((await compute.ending(replies[index]?.body.sessionId, id)).type, "message.completed");
		}
		const held = await compute.rows(
			`SELECT COUNT(*) AS n FROM conversation_entries WHERE thread_key = '!race' AND kind = 'said'
			  GROUP BY session_id ORDER BY MIN(ordinal)`,
		);
		assert.deepEqual(
			held.map((row) => row.n),
			[3, 2],
		);
	});

	it("keeps its driver when someone else's message opens the new session", async () => {
		await compute.ask("!guest", "$g1", "mine", { budget: { turns: 1, tokens: 400_000 } });
		const { reply } = await compute.ask("!guest", "$g2", "me too", {
			clientId: "@ben:home",
			speaker: { name: "Ben" },
		});
		assert.equal(reply.body.rolled, true);
		assert.equal(reply.body.driver, "@ana:home");
		assert.equal(reply.body.command.kind, "chime");
	});

	it("gives two conversations of one graph their own windows", async () => {
		// Two beings in one room are two keys, the agent being in the key: `conversation-window.test.ts`, T18.
		for (let n = 1; n <= 4; n += 1) {
			await compute.ask("!t18/a", `$a-${n}`, `alpha-word-${n}`, { budget });
			await compute.ask("!t18/b", `$b-${n}`, `beta-word-${n}`, { budget });
		}
		const windowOf = async (threadKey: string) => {
			const [row] = await compute.rows(
				"SELECT session_id FROM conversation_sessions WHERE thread_key = ? ORDER BY opened_at DESC LIMIT 1",
				[threadKey],
			);
			return JSON.stringify(compute.captured(String(row!.session_id))[0]!.context.messages);
		};
		const [a, b] = [await windowOf("!t18/a"), await windowOf("!t18/b")];
		assert.match(a, /alpha-word-1/);
		assert.doesNotMatch(a, /beta-word/);
		assert.match(b, /beta-word-1/);
		assert.doesNotMatch(b, /alpha-word/);
	});

	it("leaves a thread that did not opt in to end at its budget", async () => {
		const plain = { budget: { turns: 1, tokens: 400_000 }, conversation: undefined };
		const { reply } = await compute.ask("!plain", "$p1", "one", plain);
		assert.equal("rolled" in reply.body, false);
		const refused = await compute.say("!plain", "$p2", "two", plain);
		assert.equal(refused.status, 409);
		assert.equal(refused.body.code, "budget_exhausted");
		assert.deepEqual(await compute.rows("SELECT * FROM conversation_entries WHERE thread_key = '!plain'"), []);
	});
});

const marks = (compute: ComputeUnderTest, threadKey: string) =>
	compute.rows("SELECT session_id, roll_mark FROM conversation_sessions WHERE thread_key = ? ORDER BY opened_at", [
		threadKey,
	]);

describe("a conversation under a token budget", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:metered:60000" });
	before(() => compute.start());
	after(() => compute.close());

	it("T2: the token account alone brings the rollover, twelve answers and no failure", async () => {
		const sessions = new Set<string>();
		for (let n = 1; n <= 12; n += 1) {
			const { sessionId, ending } = await compute.ask("!t2", `$t2-${n}`, `message ${n}`, {
				budget: { turns: 40, tokens: 200_000 },
			});
			assert.equal(ending.type, "message.completed", JSON.stringify(ending));
			sessions.add(sessionId);
		}
		assert.ok(sessions.size >= 4, String(sessions.size));
		const replaced = (await marks(compute, "!t2")).slice(0, -1);
		assert.deepEqual([...new Set(replaced.map((row) => row.roll_mark))], ["account"]);
	});
});

describe("a conversation whose turn is cut short, and one pi compacts", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:metered:10-120000" });
	before(() => compute.start());
	after(() => compute.close());

	it("says rollover on the cut turn, and answers its second try in a new session", async () => {
		const budget = { turns: 40, tokens: 110_000 };
		await compute.ask("!cut", "$c1", "first words", { budget });
		const cut = await compute.ask("!cut", "$c2", "second words", { budget });
		assert.equal(cut.ending.type, "turn.failed");
		assert.equal(cut.ending.payload.value.rollover, true, JSON.stringify(cut.ending.payload.value));
		const again = await compute.ask("!cut", "$c2~2", "second words", { budget });
		assert.equal(again.reply.body.rolled, true);
		assert.equal(again.ending.type, "message.completed");
		const sent = compute.captured(again.sessionId)[0]?.context.messages.map(textOf) ?? [];
		assert.equal(sent.length, 3);
		assert.equal(sent.filter((words) => words.includes("second words")).length, 1);
		assert.deepEqual(
			(await marks(compute, "!cut")).map((row) => row.roll_mark),
			["cut", null],
		);
	});

	it("replaces a session pi has summarised, and does not carry the summary on", async () => {
		const budget = { turns: 40, tokens: 500_000 };
		const long = (n: number) =>
			Array.from({ length: 27 }, (_, i) => ({
				sender: "@ben:home",
				eventId: `$ctx-${n}-${i}`,
				text: `${n}w `.repeat(1_300),
			}));
		await compute.ask("!pi", "$p1", "first question", { budget, context: long(1) });
		const second = await compute.ask("!pi", "$p2", "second question", { context: long(2) });
		const events = (await compute.events(second.sessionId)).map((event) => event.type);
		assert.ok(events.includes("compaction.completed"), JSON.stringify(events));
		const asked = compute.captured(second.sessionId);
		assert.equal(asked.length, 3, "two answers and pi's own summarising call");
		const third = await compute.ask("!pi", "$p3", "third question");
		assert.equal(third.reply.body.rolled, true);
		assert.deepEqual(
			(await marks(compute, "!pi")).map((row) => row.roll_mark),
			["compacted", null],
		);
		const opened = compute.captured(third.sessionId)[0]?.context.messages.map(textOf) ?? [];
		assert.ok(opened.some((words) => words.includes("second question")));
		// The summarising call was the body's third: its answer is in pi's transcript only.
		assert.ok(!opened.some((words) => words.includes("Mock metered response 3") || /summary/i.test(words)));
	});
});

describe("a conversation across restarts, a crash and a sleep", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({
		CHOREOGRAPH_CONVERSATION_STRETCH_TOKENS: "120",
		CHOREOGRAPH_TEST_IDLE_PASSIVATE_MS: "1500",
	});
	before(() => compute.start());
	after(() => compute.close());
	const budget = { turns: 2, tokens: 400_000 };

	it("replaces a passivated session that is due", async () => {
		await compute.ask("!sleep", "$s1", "one", { budget: { turns: 1, tokens: 400_000 } });
		const [row] = await marks(compute, "!sleep");
		const until = Date.now() + 30_000;
		for (;;) {
			const [body] = await compute.rows(
				"SELECT state FROM agent_materializations WHERE session_id = ? ORDER BY generation DESC LIMIT 1",
				[row?.session_id],
			);
			if (body?.state === "passivated") break;
			assert.ok(Date.now() < until, JSON.stringify(body));
			await sleep(200);
		}
		const next = await compute.ask("!sleep", "$s2", "two");
		assert.equal(next.reply.body.rolled, true);
		assert.equal(next.ending.type, "message.completed");
		await ended(compute, [String(row?.session_id)]);
	});

	it("T6: three restarts change no row, move no boundary and compile the same window", async () => {
		for (let n = 1; n <= 7; n += 1) {
			await compute.ask("!t6", `$t6-${n}`, `message ${n} ${"word ".repeat(12)}`, { budget });
		}
		const key = {
			graphOwnerPrincipal: "user:owner-1",
			graphId: "angels",
			agentKey: "builtin:workspace-chat",
			threadKey: "!t6",
		};
		const settings = conversationSettings({});
		const state = async () => {
			const store = new ConversationStore((statement) => compute.execute(statement) as never, undefined as never);
			const entries = await store.listEntries(key);
			const stretches = await store.listStretches(key);
			const compiled = compileConversationWindow({ entries, stretches, settings, openingCommandId: "next" });
			return {
				entries,
				stretches,
				recollections: await compute.rows("SELECT * FROM conversation_recollections"),
				window: JSON.stringify(compiled),
			};
		};
		const before = await state();
		assert.ok(before.stretches.length >= 3, String(before.stretches.length));
		assert.ok(before.stretches.every((stretch) => stretch.state === "due"));
		for (let restart = 1; restart <= 3; restart += 1) {
			await compute.stop();
			await compute.start();
			await sleep(1_000);
			assert.deepEqual(await state(), before, `restart ${restart}`);
		}
		const next = await compute.ask("!t6", "$t6-8", "after the restarts");
		assert.equal(next.ending.type, "message.completed");
	});

	it("recovers from a kill between ending the old session and binding the new one", { timeout: 240_000 }, async () => {
		await compute.stop();
		await compute.start({ CHOREOGRAPH_TEST_ROLLOVER_DELAY_MS: "60000" });
		for (const n of [1, 2]) await compute.ask("!kill", `$k${n}`, `word ${n}`, { budget });
		const lost = compute.say("!kill", "$k3", "word 3").catch(() => undefined);
		const until = Date.now() + 20_000;
		for (;;) {
			const [thread] = await compute.rows("SELECT state FROM agent_session_threads WHERE thread_key = '!kill'");
			const ending = await compute.rows(
				`SELECT 1 FROM agent_session_cancellation_requests AS r JOIN conversation_sessions AS s
				   ON s.session_id = r.session_id WHERE s.thread_key = '!kill'`,
			);
			if (thread?.state === "starting" && ending.length === 1) break;
			assert.ok(Date.now() < until, JSON.stringify([thread, ending]));
			await sleep(50);
		}
		await compute.stop("SIGKILL");
		await lost;
		await compute.start();
		// The dead call's lease must run out; the edge sends the same message again until it is answered.
		let reply = await compute.say("!kill", "$k3", "word 3");
		for (let attempt = 0; reply.status === 503 && attempt < 5; attempt += 1)
			reply = await compute.say("!kill", "$k3", "word 3");
		assert.equal(reply.status, 202, JSON.stringify(reply.body));
		assert.equal(reply.body.rolled, true);
		assert.equal((await compute.ending(reply.body.sessionId, "$k3")).type, "message.completed");
		assert.equal((await marks(compute, "!kill")).length, 2);
		const opened = compute.captured(reply.body.sessionId)[0]?.context.messages.map(textOf) ?? [];
		assert.deepEqual(
			["word 1", "word 2", "word 3"].map((words) => opened.filter((text) => text.endsWith(words)).length),
			[1, 1, 1],
		);
	});
});

describe("a conversation with a slow answer, and one with a daily limit", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:slow:3000" });
	before(() => compute.start());
	after(() => compute.close());

	it("never cuts off an answer on its way to replace its session", async () => {
		const budget = { turns: 1, tokens: 400_000 };
		const first = await compute.say("!slow", "$l1", "one", { budget });
		const second = await compute.say("!slow", "$l2", "two", { budget });
		assert.equal(second.body.rolled, true, JSON.stringify(second.body));
		assert.equal((await compute.ending(first.body.sessionId, "$l1")).type, "message.completed");
		assert.equal((await compute.ending(second.body.sessionId, "$l2")).type, "message.completed");
	});

	it("refuses with spend_limit_reached at the configured limit, and records nothing of the refused message", async () => {
		await compute.stop();
		await compute.start({
			CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:metered:60000",
			CHOREOGRAPH_CONVERSATION_DAILY_TOKENS: "100000",
		});
		for (const n of [1, 2]) await compute.ask("!limit", `$d${n}`, `word ${n}`);
		const refused = await compute.say("!limit", "$d3", "word 3");
		assert.equal(refused.status, 409);
		assert.equal(refused.body.code, "spend_limit_reached");
		assert.deepEqual([refused.body.limit, refused.body.spent], [100_000, 120_000]);
		assert.deepEqual(await compute.rows("SELECT * FROM conversation_entries WHERE command_id = '$d3'"), []);
	});

	it("records what she did in a turn from the session's own events, and shows it after a rollover", async () => {
		await compute.stop();
		await compute.start({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:mnemosyne_search" });
		const budget = { turns: 1, tokens: 400_000 };
		await compute.ask("!did", "$w1", "look it up", { budget });
		const did = await compute.rows(
			"SELECT entry_id, tool, ok, text FROM conversation_entries WHERE thread_key = '!did' AND kind = 'did' ORDER BY ordinal",
		);
		assert.equal(did[0]?.entry_id, "did:$w1:1", JSON.stringify(did));
		assert.equal(did[0]?.tool, "search_documents");
		const next = await compute.ask("!did", "$w2", "and now?");
		const [, hers] = compute.captured(next.sessionId)[0]?.context.messages.map(textOf) ?? [];
		assert.match(hers ?? "", /^\[you searched the graph(: failed)?\]\n/);
	});
});
