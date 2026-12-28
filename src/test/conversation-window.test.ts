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
	PI_COMPACTION_RESERVE_TOKENS,
	rollAt,
	sizeOf,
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

	it("tells a cut try once, leaves it out when its message is sent again, and keeps what it did", () => {
		const [first, answer, said, end] = talk(2, (n) => `word ${n}`) as [
			ConversationEntry,
			ConversationEntry,
			ConversationEntry,
			ConversationEntry,
		];
		const cut = { ...end, kind: "cut" as const, entryId: "cut:m2", text: "budget_exhausted" };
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
		const use = { mark: null, turns: { used: 1, limit: null }, account: null, contextWindow: 128_000 };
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
