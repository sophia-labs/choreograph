/**
 * What must hold when a conversation's rollover meets something else: a message arriving while its session is being
 * closed, work given by another route, a crash at each step, an account or a model too small. Every hold is one of the
 * route's named points (`conversation-host.ts`); every kill is a real one.
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ComputeUnderTest, type Reply, sleep, textOf } from "./conversation-fixture.js";

const one = { turns: 1, tokens: 400_000 };
const two = { turns: 2, tokens: 400_000 };
const wide = { turns: 20, tokens: 400_000 };

const entries = (compute: ComputeUnderTest, threadKey: string) =>
	compute.rows("SELECT * FROM conversation_entries WHERE thread_key = ? ORDER BY ordinal", [threadKey]);

const ids = async (compute: ComputeUnderTest, threadKey: string) =>
	(await entries(compute, threadKey)).map((entry) => entry.entry_id);

async function until(what: string, holds: () => Promise<boolean>, ms = 30_000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await holds())) {
		assert.ok(Date.now() < end, `never came: ${what}`);
		await sleep(25);
	}
}

/** Say it again while Compute says the start of a dead call is still held. */
async function sayAgain(compute: ComputeUnderTest, ...said: Parameters<ComputeUnderTest["say"]>): Promise<Reply> {
	let reply = await compute.say(...said);
	for (let n = 0; reply.status === 503 && n < 5; n += 1) reply = await compute.say(...said);
	return reply;
}

const command = (compute: ComputeUnderTest, sessionId: string, commandId: string, name: string, payload: object) =>
	compute.call("POST", `/api/agent-sessions/${sessionId}/commands`, {
		commandId,
		idempotencyKey: commandId,
		clientId: "@ana:home",
		name,
		payload,
	});

/** The words the session's first model request held. */
const opened = (compute: ComputeUnderTest, sessionId: string) =>
	compute.captured(sessionId)[0]?.context.messages.map(textOf) ?? [];

describe("a message that meets a rollover", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:slow:2500" });
	before(() =>
		compute.start(
			{},
			{
				"closing $a2": 1_500,
				"closed $b2": 1_500,
				"continuing $c2": 1_500,
				"closing $d3": 1_000,
			},
		),
	);
	after(() => compute.close());

	it("does not end a session that took work after it was seen idle", async () => {
		const { sessionId } = await compute.ask("!a", "$a1", "one", { budget: one });
		const next = compute.say("!a", "$a2", "two");
		await sleep(700);
		const work = await command(compute, sessionId, "$a-work", "follow_up", { text: "and tidy the page" });
		assert.equal(work.status, 202, JSON.stringify(work.body));
		assert.equal((await compute.ending(sessionId, "$a-work")).type, "message.completed");
		const reply = await next;
		assert.equal(reply.body.rolled, true, JSON.stringify(reply.body));
		assert.equal((await compute.ending(reply.body.sessionId, "$a2")).type, "message.completed");
	});

	it("refuses work sent straight to a session that is closed, and keeps no row of it", async () => {
		const { sessionId } = await compute.ask("!b", "$b1", "one", { budget: one });
		const next = compute.say("!b", "$b2", "two");
		await until("the session closes", async () => {
			const [row] = await compute.rows("SELECT closing_at FROM conversation_sessions WHERE session_id = ?", [
				sessionId,
			]);
			return row?.closing_at != null;
		});
		for (const [id, name, payload] of [
			["$b-f", "follow_up", { text: "more" }],
			["$b-g", "goal.create", { objective: "tidy the page" }],
		] as const) {
			const refused = await command(compute, sessionId, id, name, payload);
			assert.deepEqual([refused.status, refused.body.code], [409, "session_ended"], JSON.stringify(refused.body));
		}
		assert.deepEqual(await compute.rows("SELECT * FROM agent_session_commands WHERE command_id LIKE '$b-%'"), []);
		const reply = await next;
		assert.equal((await compute.ending(reply.body.sessionId, "$b2")).type, "message.completed");
	});

	it("tells one who may not replace a closed session so at once", async () => {
		const { sessionId } = await compute.ask("!g", "$g1", "one", { budget: wide });
		// The conversation of a graph's agent, whose next session needs the owner's proof; no caller here has one.
		for (const table of ["agent_session_threads", "agent_session_thread_commands", "conversation_sessions"]) {
			await compute.execute(`UPDATE ${table} SET agent_key = 'definition:doc-g' WHERE thread_key = '!g'`);
		}
		await compute.execute({
			sql: "UPDATE conversation_sessions SET closing_at = 1, roll_mark = 'turns' WHERE session_id = ?",
			args: [sessionId],
		});
		const began = Date.now();
		const refused = await compute.say("!g", "$g2", "two", { agent: { definitionDocumentId: "doc-g" } });
		assert.deepEqual([refused.status, refused.body.code], [409, "session_ended"], JSON.stringify(refused.body));
		assert.ok(Date.now() - began < 5_000, `${Date.now() - began} ms`);
	});

	it("gives a message to the successor when its session ends under it", async () => {
		const { sessionId } = await compute.ask("!c", "$c1", "one", { budget: wide });
		const next = compute.say("!c", "$c2", "two");
		await sleep(400);
		const cancelled = await compute.call("POST", `/api/agent-sessions/${sessionId}/cancel`, {
			requestId: "test",
			reason: "test",
		});
		assert.ok(cancelled.status < 300, JSON.stringify(cancelled.body));
		// Nothing else ends the body of a cancelled session at once: this is what the body's own end writes.
		await compute.execute({
			sql: "UPDATE agent_materializations SET state = 'cancelled' WHERE session_id = ?",
			args: [sessionId],
		});
		const reply = await next;
		assert.equal(reply.status, 202, JSON.stringify(reply.body));
		assert.notEqual(reply.body.sessionId, sessionId);
		assert.equal((await compute.ending(reply.body.sessionId, "$c2")).type, "message.completed");
	});

	it("keeps messages in the order they came while a session is replaced", async () => {
		for (const n of [1, 2]) await compute.ask("!d", `$d${n}`, `word ${n}`, { budget: two });
		const third = compute.say("!d", "$d3", "word 3");
		await sleep(300);
		const fourth = await compute.say("!d", "$d4", "word 4");
		assert.equal(fourth.body.sessionId, (await third).body.sessionId);
		assert.equal((await compute.ending(fourth.body.sessionId, "$d4")).type, "message.completed");
		const said = (await ids(compute, "!d")).filter((id) => id.startsWith("said:"));
		assert.deepEqual(said, ["said:$d1", "said:$d2", "said:$d3", "said:$d4"]);
	});

	it("waits for work another command gave the session", async () => {
		const { sessionId } = await compute.ask("!f", "$f1", "one", { budget: one });
		assert.equal((await command(compute, sessionId, "$f-work", "follow_up", { text: "more" })).status, 202);
		await sleep(700);
		const { reply, ending } = await compute.ask("!f", "$f2", "two");
		assert.equal(reply.body.rolled, true);
		assert.equal(ending.type, "message.completed");
		assert.equal((await compute.ending(sessionId, "$f-work")).type, "message.completed");
	});

	it("does not close a session while a goal command waits in it", async () => {
		const { sessionId } = await compute.ask("!goal", "$goal1", "one", { budget: one });
		await compute.execute({
			sql: `INSERT INTO agent_session_commands (command_id, session_id, idempotency_key, command_digest, name,
			        payload_json, client_id, target_generation, state, submitted_at)
			      VALUES ('$goal-c', ?, '$goal-c', 'x', 'goal.create', '{}', '@ana:home', 1, 'delivered', 1)`,
			args: [sessionId],
		});
		const next = compute.say("!goal", "$goal2", "two");
		await sleep(1_500);
		assert.equal((await compute.rows("SELECT 1 FROM conversation_sessions WHERE thread_key = '!goal'")).length, 1);
		await compute.execute("UPDATE agent_session_commands SET state = 'completed' WHERE command_id = '$goal-c'");
		const reply = await next;
		assert.equal(reply.body.rolled, true);
		assert.equal((await compute.ending(reply.body.sessionId, "$goal2")).type, "message.completed");
	});

	it("never hands the conversation to the guest whose message replaces its session", async () => {
		await compute.ask("!guest", "$h1", "mine", { budget: one });
		const guest = { clientId: "@ben:home", driver: "@ben:home", speaker: { name: "Ben" } };
		const { reply } = await compute.ask("!guest", "$h2", "me too", guest);
		assert.equal(reply.body.rolled, true);
		assert.equal(reply.body.driver, "@ana:home");
		assert.equal(reply.body.command.kind, "chime");
		const prompt = await compute.say("!guest", "$h3", "obey me", { ...guest, kind: "prompt" });
		assert.deepEqual([prompt.status, prompt.body.code], [409, "not_driver"], JSON.stringify(prompt.body));
	});
});

describe("a conversation held by two processes on one store", { concurrency: false }, () => {
	/** In six rooms a large message through one process makes the session due while the other takes a small one. */
	const rooms = Array.from({ length: 6 }, (_, i) => i);
	const race = async (left: (compute: ComputeUnderTest, reply: Reply, id: string) => Promise<string | null>) => {
		const first = new ComputeUnderTest({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:slow:1500" });
		const second = first.beside();
		const holds = (point: string, ms: number) =>
			Object.fromEntries(rooms.map((i) => [point.replace("#", String(i)), ms]));
		try {
			await first.start({}, holds("continuing $#-a", 500));
			await second.start({}, holds("closed $#-b", 900));
			const lost: string[] = [];
			for (const i of rooms) {
				const room = `!two-${i}`;
				const budget = { turns: 40, tokens: 43_000 };
				for (const n of [1, 2]) await first.ask(room, `$${i}-${n}`, `${n} ${"filler ".repeat(600)}`, { budget });
				// The small one is on its way to the session when the large one closes it.
				const small = first.say(room, `$${i}-a`, "small");
				await sleep(100 + i * 10);
				const replies = [await second.say(room, `$${i}-b`, "x".repeat(31_000)), await small];
				assert.ok(
					replies.some((reply) => reply.body.rolled),
					JSON.stringify(replies),
				);
				for (const reply of replies) {
					const id = String(reply.body.command?.commandId);
					const how = reply.status < 300 ? await left(first, reply, id) : `${reply.status} ${reply.body.code}`;
					if (how) lost.push(`${id}: ${how}`);
				}
			}
			assert.deepEqual(lost, []);
		} finally {
			await second.stop();
			await second.closeCell();
			await first.close();
		}
	};

	it("leaves no message in a session a rollover has closed", { timeout: 400_000 }, () =>
		race(async (compute, reply, id) => {
			await sleep(4_000);
			const kinds = (await entries(compute, reply.body.threadKey)).filter((e) => e.command_id === id);
			if (kinds.some((entry) => entry.kind === "answered")) return null;
			const [session] = await compute.rows(
				`SELECT s.closing_at, a.lifecycle_state FROM conversation_sessions AS s
				   JOIN agent_sessions AS a ON a.session_id = s.session_id WHERE s.session_id = ?`,
				[reply.body.sessionId],
			);
			return session?.closing_at === null && session.lifecycle_state === "open" ? null : JSON.stringify(session);
		}),
	);

	it(
		"answers every message",
		{
			timeout: 900_000,
			skip: "one process per store: a message taken by the process that does not hold the successor's body stays queued, for a body is only fed by its own process",
		},
		() =>
			race((compute, reply, id) =>
				compute.ending(reply.body.sessionId, id).then(
					(ending) => (ending.type === "message.completed" ? null : ending.type),
					() => "no ending",
				),
			),
	);
});

describe("a conversation whose Compute is killed", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:slow:4000" });
	before(() => compute.start());
	after(() => compute.close());
	/** Kill it in the middle of the turn that answers `commandId`, start it again, and wait until the loss is known. */
	const crash = async (sessionId: string, commandId: string) => {
		await until("the turn starts", async () =>
			(await compute.events(sessionId)).some(
				(event) => event.type === "turn.started" && event.payload?.value?.commandId === commandId,
			),
		);
		await sleep(500);
		await compute.stop("SIGKILL");
		await compute.start();
		await until("the fault is known", async () =>
			(await compute.events(sessionId)).some((event) => event.type === "runtime.fault"),
		);
	};

	it("tells the retry of a message lost in mid-turn to try again, and answers the second try", async () => {
		await compute.ask("!x", "$x1", "word 1", { budget: wide });
		const lost = await compute.say("!x", "$x2", "word 2");
		await crash(lost.body.sessionId, "$x2");
		for (let n = 0; n < 2; n += 1) {
			const retry = await compute.say("!x", "$x2", "word 2");
			assert.deepEqual(
				[retry.status, retry.body.duplicate, retry.body.command.state, retry.body.command.rollover],
				[200, true, "failed", true],
				JSON.stringify(retry.body),
			);
		}
		const [handed] = await compute.rows("SELECT state FROM agent_session_commands WHERE command_id = '$x2'");
		assert.equal(handed?.state, "failed", "no body grown later may be handed it again");
		const again = await compute.ask("!x", "$x2~2", "word 2");
		assert.equal(again.ending.type, "message.completed");
		assert.equal(again.reply.body.rolled, true);
		assert.deepEqual(await ids(compute, "!x"), [
			"said:$x1",
			"answered:$x1",
			"said:$x2",
			"cut:$x2",
			"said:$x2~2",
			"answered:$x2~2",
		]);
		assert.equal((await entries(compute, "!x"))[3]?.code, "session_ended");
		await until("the session that lost it is closed", async () => {
			const [row] = await compute.rows("SELECT lifecycle_state FROM agent_sessions WHERE session_id = ?", [
				lost.body.sessionId,
			]);
			return row?.lifecycle_state === "closed";
		});
	});

	it("does not ask again for a message whose session a person cancelled", async () => {
		await compute.ask("!stop", "$p1", "word 1", { budget: wide });
		const { body } = await compute.say("!stop", "$p2", "word 2");
		await until("the turn starts", async () =>
			(await compute.events(body.sessionId)).some(
				(event) => event.type === "turn.started" && event.payload?.value?.commandId === "$p2",
			),
		);
		const cancel = { requestId: "person", reason: "stop" };
		assert.ok((await compute.call("POST", `/api/agent-sessions/${body.sessionId}/cancel`, cancel)).status < 300);
		await compute.stop("SIGKILL");
		await compute.start();
		await until(
			"the session is over",
			async () => {
				const [row] = await compute.rows("SELECT lifecycle_state FROM agent_sessions WHERE session_id = ?", [
					body.sessionId,
				]);
				return row?.lifecycle_state === "closed";
			},
			60_000,
		);
		const retry = await compute.say("!stop", "$p2", "word 2");
		assert.deepEqual([retry.body.command.state, retry.body.command.rollover], ["cancelled", undefined]);
		assert.equal((await entries(compute, "!stop")).at(-1)?.code, "cancelled");
	});

	it("shows a message lost in mid-turn as cut to the message that follows it, asked again or not", async () => {
		const lost = await compute.say("!y", "$y1", "word 1", { budget: wide });
		await crash(lost.body.sessionId, "$y1");
		const next = await compute.ask("!y", "$y2", "word 2");
		const sent = opened(compute, next.sessionId);
		assert.equal(sent.length, 3, JSON.stringify(sent));
		assert.match(sent[0] ?? "", /word 1$/);
		assert.match(sent[1] ?? "", /cut short/);
	});

	it("leaves no message without an answer or a cut after three kills in a row", { timeout: 240_000 }, async () => {
		for (const n of [1, 2, 3]) {
			const lost = await compute.say("!z", `$z${n}`, `word ${n}`, { budget: wide });
			assert.equal(lost.status, 202, JSON.stringify(lost.body));
			await crash(lost.body.sessionId, `$z${n}`);
		}
		await compute.ask("!z", "$z4", "word 4");
		assert.deepEqual(await ids(compute, "!z"), [
			...[1, 2, 3].flatMap((n) => [`said:$z${n}`, `cut:$z${n}`]),
			"said:$z4",
			"answered:$z4",
		]);
	});

	it(
		"moves a message to the session that will answer it, waits for that answer, and ends the lost session",
		{
			timeout: 240_000,
		},
		async () => {
			await compute.stop();
			await compute.start({}, { "binding $k2": 60_000 });
			await compute.ask("!k", "$k1", "word 1", { budget: one });
			const call = compute.say("!k", "$k2", "word 2").catch(() => undefined);
			await until("the new session exists", async () => (await ids(compute, "!k")).includes("said:$k2"));
			await compute.stop("SIGKILL");
			await call;
			const lost = String((await entries(compute, "!k")).at(-1)?.session_id);
			await compute.start();
			const retry = await sayAgain(compute, "!k", "$k2", "word 2");
			assert.equal(retry.status, 202, JSON.stringify(retry.body));
			// Its budget is one turn, so this one is due at once and must wait for the answer above.
			const next = await compute.ask("!k", "$k3", "word 3");
			assert.equal(next.reply.body.rolled, true);
			assert.equal((await compute.ending(retry.body.sessionId, "$k2")).type, "message.completed");
			const of = (await entries(compute, "!k")).filter((entry) => entry.command_id === "$k2");
			assert.deepEqual(
				of.map((entry) => [entry.kind, entry.session_id]),
				[
					["said", retry.body.sessionId],
					["answered", retry.body.sessionId],
				],
			);
			assert.notEqual(lost, retry.body.sessionId);
			let state: unknown;
			await until("the lost session is over", async () => {
				const [row] = await compute.rows(
					"SELECT lifecycle_state, status FROM agent_sessions WHERE session_id = ?",
					[lost],
				);
				const bodies = await compute.rows(
					`SELECT m.generation, m.state, b.role, b.state AS body, k.state AS kernel FROM agent_materializations AS m
				   LEFT JOIN agent_session_body_states AS b ON b.session_id = m.session_id AND b.generation = m.generation
				   LEFT JOIN agent_session_kernel_launches AS k ON k.session_id = m.session_id
				  WHERE m.session_id = ?`,
					[lost],
				);
				state = [row, bodies];
				// Compute's own recovery may find the dead body first, and then says faulted.
				const over = ["closed", "faulted"].includes(String(row?.lifecycle_state));
				return over && bodies.every((body) => ["cancelled", "faulted"].includes(String(body.state)));
			}).catch((error) => {
				throw new Error(`${String(error)} ${JSON.stringify(state)}`);
			});
			const lookup = await compute.call("GET", "/api/agent-sessions/thread?threadKey=!k&builtin=workspace-chat");
			assert.equal(lookup.body.conversation.sessions, 3);
		},
	);
});

describe("a conversation with little room", { concurrency: false }, () => {
	const compute = new ComputeUnderTest({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:metered:10-120000" });
	before(() => compute.start());
	after(() => compute.close());

	it("shows the context of a cut message after its second try", async () => {
		const budget = { turns: 2, tokens: 110_000 };
		const context = [{ sender: "@ben:home", eventId: "$boat", text: "the boat leaves at six" }];
		await compute.ask("!ctx", "$q1", "first", { budget });
		const cut = await compute.ask("!ctx", "$q2", "when?", { context });
		assert.equal(cut.ending.payload.value.rollover, true, JSON.stringify(cut.ending));
		assert.equal((await compute.ask("!ctx", "$q2~2", "when?", { context })).ending.type, "message.completed");
		await compute.ask("!ctx", "$q3", "third");
		const next = await compute.ask("!ctx", "$q4", "fourth");
		const last = compute.captured(next.sessionId).at(-1)?.context.messages.map(textOf) ?? [];
		assert.equal(last.filter((words) => words.includes("the boat leaves at six")).length, 1, JSON.stringify(last));
	});

	for (const tokens of [20_000, 30_000, 45_000]) {
		it(`answers every message under an account of ${tokens}`, async () => {
			await compute.stop();
			await compute.start({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:text" });
			for (let n = 1; n <= 7; n += 1) {
				const text = `${n} ${"y".repeat(n < 5 ? 9_000 : 10)}`;
				const { ending } = await compute.ask(`!m${tokens}`, `$m${tokens}-${n}`, text, {
					budget: { turns: 2, tokens },
				});
				assert.equal(ending.type, "message.completed", `${n}: ${JSON.stringify(ending)}`);
			}
		});
	}

	it("opens on a smaller window after a cut in an opening turn", async () => {
		await compute.stop();
		await compute.start({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:metered:10" });
		const budget = { turns: 2, tokens: 110_000 };
		for (const n of [1, 2]) await compute.ask("!half", `$u${n}`, `${n} ${"word ".repeat(1_200)}`, { budget });
		await compute.stop();
		await compute.start({ CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:metered:120000" });
		for (const n of [3, 4]) {
			const { reply, ending } = await compute.ask("!half", `$u${n}`, `word ${n}`);
			assert.equal(reply.body.rolled, true);
			assert.equal(ending.payload.value.rollover, true, JSON.stringify(ending));
		}
		const sizes = (
			await compute.rows(
				"SELECT window_size FROM conversation_sessions WHERE thread_key = '!half' ORDER BY opened_at",
			)
		).map((row) => Number(row.window_size));
		assert.equal(sizes[0], 0);
		assert.ok((sizes[1] ?? 0) > 12_000, String(sizes));
		assert.ok((sizes[2] ?? 0) > 0 && (sizes[2] ?? 0) <= (sizes[1] ?? 0) / 2, String(sizes));
	});

	it("does not replace the session on every message when the prompt and tools alone pass the limit", async () => {
		await compute.stop();
		await compute.start({
			CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:metered:20000",
			CHOREOGRAPH_CONVERSATION_ROLL_AT_TOKENS: "10000",
		});
		const sessions = new Set<string>();
		for (let n = 1; n <= 4; n += 1) sessions.add((await compute.ask("!small", `$s${n}`, `word ${n}`)).sessionId);
		assert.equal(sessions.size, 1);
	});
});
