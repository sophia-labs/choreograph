/** The conversation's pure rules and its record in a real store: closing, compiling, settings, two beings, her deeds. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	type ConversationEntry,
	closeOpenRun,
	compileConversationWindow,
	conversationRollReason,
	conversationSettings,
	overheadOfCall,
	PI_COMPACTION_RESERVE_TOKENS,
	rollAt,
	sizeOf,
	windowRoom,
} from "../agent-runtime/conversation-window.js";
import { appendEntryTx, openConversationSessionTx, recordConversationEventTx } from "../workflow/conversation-store.js";
import { WorkflowRuntimeStore } from "../workflow/runtime-store.js";

const settings = conversationSettings({});

function talk(count: number, text: (n: number) => string): ConversationEntry[] {
	const entries: ConversationEntry[] = [];
	const add = (kind: "said" | "answered", n: number, words: string) =>
		entries.push({
			ordinal: entries.length,
			entryId: `${kind}:m${n}`,
			kind,
			clientId: kind === "said" ? "@ana:home" : null,
			speaker: null,
			messageKind: kind === "said" ? "prompt" : null,
			eventId: null,
			commandId: `m${n}`,
			sessionId: "s1",
			text: words,
			size: sizeOf(words),
			at: 1_800_000_000_000 + entries.length * 1_000,
			members: null,
		});
	for (let n = 1; n <= count; n += 1) {
		add("said", n, text(n));
		add("answered", n, `answer ${n}`);
	}
	return entries;
}

const compile = (
	entries: ConversationEntry[],
	limits: Partial<typeof settings> = {},
	more: { maxTokens?: number; openingCommandId?: string } = {},
) =>
	compileConversationWindow({
		entries,
		stretches: [],
		settings: { ...settings, ...limits },
		openingCommandId: "new",
		...more,
	});

describe("the conversation window", () => {
	it("covers every entry once: head, one line for what is not yet remembered, older words, tail", () => {
		const entries = talk(40, (n) => `<${n}> ${"x".repeat(200)}`);
		const compiled = compile(entries, { headTokens: 600, tailTokens: 1_500, lateRawTokens: 900 });
		const parts = [compiled.headEntryIds, compiled.lateEntryIds, compiled.olderEntryIds, compiled.tailEntryIds];
		assert.deepEqual(
			parts.flat(),
			entries.map((entry) => entry.entryId),
		);
		assert.ok(parts.every((part) => part.length > 0));
		const words = compiled.window.turns.map((turn) => turn.text).join("\n");
		assert.equal(words.match(/is not yet remembered\. Its words are kept\./g)?.length, 1);
		assert.ok(words.includes("<1> ") && words.includes("<40> ") && !words.includes("<8> "));
		for (const [index, turn] of compiled.window.turns.entries()) {
			assert.equal(turn.role, index % 2 ? "assistant" : "user");
		}
	});

	it("keeps the two ends of a first message larger than the head and of a last one larger than the tail", () => {
		const entries = talk(3, (n) => (n === 2 ? "middle" : `begin${n} ${"y".repeat(9_000)} end${n}`));
		const words = compile(entries, { headTokens: 1_000, tailTokens: 2_000 }).window.turns.map((turn) => turn.text);
		for (const [part, limit] of [
			[words[0] as string, 1_000],
			[words.at(-2) as string, 2_000],
		] as const) {
			assert.match(part, /begin\d y+\n\(\d+ characters are not shown here\.\)\ny+ end\d/);
			assert.ok(sizeOf(part) <= limit, String(sizeOf(part)));
		}
		assert.ok(words.includes("answer 1") && words.includes("answer 3"));
	});

	it("never passes the most the new session can hold", () => {
		const compiled = compile(
			talk(200, () => "z".repeat(1_000)),
			{},
			{ maxTokens: 20_000 },
		);
		const size = compiled.window.turns.reduce((sum, turn) => sum + sizeOf(turn.text), 0);
		assert.ok(size <= 20_200 && size > 14_000, String(size));
	});

	it("gives no window rather than one larger than its room", () => {
		const entries = talk(200, (n) => "a".repeat((n * 37) % 900));
		for (const maxTokens of [0, 100, 999, 1_000, 5_000]) {
			const compiled = compile(entries, {}, { maxTokens });
			const size = compiled.window.turns.reduce((sum, turn) => sum + sizeOf(turn.text), 0);
			assert.ok(size <= maxTokens * 1.05, `${size} of ${maxTokens}`);
			if (maxTokens < 1_000) assert.equal(compiled.lateEntryIds.length, entries.length);
		}
	});

	it("leaves the new session room for its prompt, its message and an answer", () => {
		const overhead = overheadOfCall({ estimatedInputTokens: 60_000, reportedTokens: 20_000 }, 6_000);
		assert.deepEqual(overhead, { estimatedTokens: 54_000, reportedTokens: 18_000 });
		const room = (more: Partial<Parameters<typeof windowRoom>[1]> = {}) =>
			windowRoom(settings, {
				contextWindow: 128_000,
				overhead,
				messageTokens: 1_000,
				accountTokens: Number.POSITIVE_INFINITY,
				...more,
			});
		assert.equal(room(), 76_800 - 18_000 - 1_000);
		assert.equal(room({ accountTokens: 150_000 }), Math.floor((150_000 - 4_096 - 55_000) / 2));
		for (const accountTokens of [65_000, 80_000, 110_000, 120_000]) {
			const window = room({ accountTokens });
			assert.ok(window + 55_000 + 4_096 <= accountTokens, `${window} of ${accountTokens}`);
		}
		assert.equal(room({ accountTokens: 60_000 }), 0);
		assert.equal(room({ cutWindowSize: 30_000 }), 15_000, "after a cut in an opening turn, half of it");
	});

	it("on a small model, lets a session grow past its prompt and tools before it is replaced", () => {
		const overhead = { estimatedTokens: 54_000, reportedTokens: 18_000 };
		const use = {
			mark: null,
			turns: { used: 1, limit: null },
			account: null,
			contextWindow: 32_000,
			overhead,
		};
		const at = (reportedTokens: number) =>
			conversationRollReason(settings, { ...use, lastCall: { estimatedInputTokens: 1, reportedTokens } }, 10);
		assert.ok(rollAt(settings, 32_000) < overhead.reportedTokens);
		assert.equal(at(18_500), null);
		assert.equal(at(18_000 + settings.minGrowthTokens), null);
		assert.equal(at(18_001 + settings.minGrowthTokens), "context");
	});

	it("gives a dropped try's context to the try that replaced it, and keeps what she said before a cut", () => {
		const [said, end, again, answer] = talk(2, () => "when?") as [
			ConversationEntry,
			ConversationEntry,
			ConversationEntry,
			ConversationEntry,
		];
		const boat = {
			...said,
			ordinal: -1,
			kind: "context" as const,
			entryId: "context:$b",
			text: "the boat leaves at six",
		};
		const cut = { ...end, kind: "cut" as const, entryId: "cut:m1", text: "It leaves at", code: "budget_exhausted" };
		const second = [again, answer].map((entry) => ({
			...entry,
			commandId: "m1~2",
			entryId: entry.entryId.replace("m2", "m1~2"),
		}));
		const compiled = compile([boat, said, cut, ...second]);
		assert.equal(compiled.window.turns.length, 2);
		assert.match(compiled.window.turns[0]?.text ?? "", /the boat leaves at six/);
		assert.ok(compiled.tailEntryIds.includes("context:$b"));
		assert.match(
			compile([boat, said, cut]).window.turns[1]?.text ?? "",
			/^It leaves at\n\n\(Your answer was cut short here\.\)$/,
		);
	});

	it("shows an answer to work the room did not give as her own words, and counts it", () => {
		const entries = talk(20, (n) => `question ${n} ${"x".repeat(300)}`).filter((entry) => {
			return entry.entryId !== "said:m10" && entry.entryId !== "said:m19";
		});
		const { turns } = compile(entries).window;
		assert.equal(turns.length, 40);
		const at = turns.findIndex((turn) => turn.text === "answer 19");
		assert.equal(turns[at]?.role, "assistant");
		assert.match(turns[at - 1]?.text ?? "", /^\(No message came from the room here/);
		const tight = compile(entries, { headTokens: 400, tailTokens: 1_000, lateRawTokens: 400 });
		assert.ok(tight.lateEntryIds.includes("answered:m10"));
		const exchanges = tight.lateEntryIds.filter((id) => id.startsWith("answered:")).length;
		assert.ok(tight.window.turns.some((turn) => turn.text.includes(`, ${exchanges} messages, is not yet`)));
	});

	it("counts messages, context too, in the line for what is not yet remembered", () => {
		const entries = talk(30, () => "x".repeat(400)).flatMap((entry) =>
			entry.kind === "said"
				? [{ ...entry, kind: "context" as const, entryId: `context:${entry.commandId}` }, entry]
				: [entry],
		);
		const numbered = entries.map((entry, ordinal) => ({ ...entry, ordinal }));
		const compiled = compile(numbered, { headTokens: 1_000, tailTokens: 3_000, lateRawTokens: 1_000 });
		const messages = compiled.lateEntryIds.filter((id) => !id.startsWith("answered:")).length;
		assert.ok(messages > 2);
		assert.ok(compiled.window.turns.some((turn) => turn.text.includes(`, ${messages} messages, is not yet`)));
	});

	it("tells a cut try once, leaves it out when its message is sent again, and keeps what it did", () => {
		const [first, answer, said, end] = talk(2, (n) => `word ${n}`) as [
			ConversationEntry,
			ConversationEntry,
			ConversationEntry,
			ConversationEntry,
		];
		const cut = { ...end, kind: "cut" as const, entryId: "cut:m2", text: "", code: "budget_exhausted" };
		const told = compile([first, answer, said, cut]).window.turns;
		assert.equal(told.length, 4);
		assert.match(told[3]?.text ?? "", /You gave no answer here/);
		const again = { openingCommandId: "m2~2" };
		assert.equal(compile([first, answer, said, cut], {}, again).window.turns.length, 2);
		const did = { ...end, kind: "did" as const, entryId: "did:m2:1", text: "p", tool: "write_document", ok: true };
		const kept = compile([first, answer, said, did, { ...cut, ordinal: 4 }], {}, again).window.turns;
		assert.match(kept[3]?.text ?? "", /^\[you wrote the page p\]\n\n/);
	});

	it("closes a stretch by size, by a pause and by who is present, never ahead of an answer", () => {
		const entries = talk(3, () => "w".repeat(500));
		const close = (run: ConversationEntry[], next?: Parameters<typeof closeOpenRun>[3], stretchTokens = 4_000) =>
			closeOpenRun({ stretchTokens, stretchPauseMinutes: 30 }, run, "s1", next);
		assert.equal(close(entries), null);
		assert.equal(close(entries, undefined, 1_000)?.lastEntryId, "answered:m3");
		assert.equal(close(entries.slice(0, 5), undefined, 1_000), null, "message 3 still waits for its answer");
		const at = entries.at(-1)?.at ?? 0;
		assert.equal(close(entries, { at: at + 29 * 60_000, members: null }), null);
		assert.equal(close(entries, { at: at + 31 * 60_000, members: null })?.lastEntryId, "answered:m3");
		const present = entries.map((entry) => ({ ...entry, members: ["@ana:home", "@her:home"] }));
		assert.equal(close(present, { at, members: ["@her:home", "@ana:home"] }), null);
		assert.ok(close(present, { at, members: ["@her:home", "@ana:home", "@ben:home"] }));
	});

	it("replaces a session before pi would summarise it, whatever the model's window and the setting", () => {
		assert.equal(rollAt(settings), 76_800);
		assert.equal(rollAt(settings, 1_000_000), 100_000);
		for (const window of [20_000, 32_768, 128_000, 200_000, 1_000_000]) {
			const reckless = { ...settings, rollAtTokens: 10_000_000, rollAtContextShare: 1 };
			assert.ok(rollAt(reckless, window) < window - PI_COMPACTION_RESERVE_TOKENS);
		}
		const use = {
			mark: null,
			turns: { used: 1, limit: null },
			account: null,
			contextWindow: 128_000,
			overhead: null,
		};
		const call = (reportedTokens: number) => ({ ...use, lastCall: { estimatedInputTokens: 90_000, reportedTokens } });
		assert.equal(conversationRollReason(settings, call(76_800), 10), null);
		assert.equal(conversationRollReason(settings, call(76_801), 10), "context");
		assert.equal(
			conversationRollReason(settings, call(0), 10),
			"context",
			"nothing reported: the estimate stands in",
		);
	});

	it("has no daily limit unless one is set, and refuses a setting that is not a positive number", () => {
		assert.equal(conversationSettings({}).dailyTokens, undefined);
		assert.throws(() => conversationSettings({ CHOREOGRAPH_CONVERSATION_TAIL_TOKENS: "many" }), /TAIL_TOKENS/);
	});
});

describe("the conversation's record in the store", () => {
	const directory = mkdtempSync(join(tmpdir(), "conversation-store-"));
	const store = new WorkflowRuntimeStore(join(directory, "runtime.sqlite"));
	const inTx = (body: (tx: never) => Promise<void>) =>
		(store as unknown as { tx(body: (tx: never) => Promise<void>): Promise<void> }).tx(body);
	const key = (agentKey: string) => ({ graphOwnerPrincipal: "user:o", graphId: "g", agentKey, threadKey: "!room" });
	const open = (tx: never, sessionId: string, being: string, text: string) =>
		openConversationSessionTx(
			tx,
			sessionId,
			{
				openingCommandId: "$event",
				turn: { clientId: "@ana:home", kind: "prompt", eventId: "$event" },
				conversation: { key: key(being), text },
			},
			1,
		);
	const answer = (tx: never, sessionId: string, output: string) =>
		recordConversationEventTx(tx, sessionId, {
			type: "message.completed",
			ts: 3,
			payload: { value: { commandId: "$event", output } },
		});
	before(() => store.init());
	after(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});

	it("T18: two beings in one room keep their own entries, for the same room, event and command", async () => {
		const beings = ["definition:ada", "definition:bea"] as const;
		for (const being of beings) {
			await inTx(async (tx) => {
				await open(tx, `session-${being}`, being, `hello ${being}`);
				await answer(tx, `session-${being}`, `I am ${being}`);
			});
		}
		for (const [being, other] of [beings, [beings[1], beings[0]] as const]) {
			const entries = await store.conversations.listEntries(key(being));
			assert.deepEqual(
				entries.map((entry) => entry.entryId),
				["said:$event", "answered:$event"],
			);
			const words = JSON.stringify(compile(entries).window);
			assert.ok(words.includes(`I am ${being}`) && !words.includes(other));
		}
	});

	it("has a message opened again after its first session was lost wait in the session that has it now", async () => {
		await inTx((tx) => open(tx, "lost", "definition:dora", "hello"));
		assert.equal(await store.conversations.awaitsAnswer("lost"), true);
		await inTx((tx) => open(tx, "second", "definition:dora", "hello"));
		assert.equal(await store.conversations.awaitsAnswer("lost"), false);
		assert.equal(await store.conversations.awaitsAnswer("second"), true);
		assert.equal(await store.conversations.closeForRollover("second", "turns", 2), false);
		await inTx(async (tx) => {
			await answer(tx, "second", "hi");
		});
		assert.equal(await store.conversations.closeForRollover("second", "turns", 2), true);
	});

	it("hands a lost session over again while it is not over", async () => {
		await inTx((tx) => open(tx, "forgotten", "definition:eva", "hello"));
		assert.deepEqual(await store.conversations.takeLostSessions(key("definition:eva"), 2), ["forgotten"]);
		// Compute dies here, before it ends that session; the next start asks again.
		assert.deepEqual(await store.conversations.takeLostSessions(key("definition:eva"), 3), ["forgotten"]);
	});

	it("shows what she did inside her own turn, in order, by name and target", async () => {
		await inTx(async (tx) => {
			await open(tx, "deeds", "definition:cleo", "write it down");
			const session = { key: key("definition:cleo"), sessionId: "deeds" } as never;
			const did = { kind: "did" as const, commandId: "$event", at: 2 };
			const searched = { ...did, entryId: "did:$event:1", text: "saudade", tool: "search_documents", ok: false };
			const wrote = { ...did, entryId: "did:$event:2", text: "glossary/maresia", tool: "write_document", ok: true };
			await appendEntryTx(tx, session, searched);
			await appendEntryTx(tx, session, wrote);
			await answer(tx, "deeds", "I've written it.");
		});
		const [, hers] = compile(await store.conversations.listEntries(key("definition:cleo"))).window.turns;
		assert.equal(
			hers?.text,
			'[you searched the graph for "saudade": failed]\n[you wrote the page glossary/maresia]\n\nI\'ve written it.',
		);
	});
});
