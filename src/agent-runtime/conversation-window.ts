/**
 * A conversation that outlives its sessions (`docs/conversation-window-contract.md`): the settings, when a session is
 * done, how a stretch closes, and the window a new session opens on. Everything here is pure: rows in, a value out.
 * The rows live in `src/workflow/conversation-store.ts`; the route (`src/session-thread-route.ts`) ends and opens.
 *
 * Sizes are counted as Compute counts a request before it is sent: one token per UTF-8 byte. That overcounts, so every
 * bound errs to the safe side. Only `rollAtTokens` is held against what the provider reported.
 */

import {
	renderSessionThreadTurn,
	type SessionThreadContextMessageV1,
	type SessionThreadMessageKind,
	type SessionThreadSpeakerV1,
} from "./session-thread.js";

// ── Settings ────────────────────────────────────────────────────────────────

export interface ConversationSettings {
	/** A session whose last settled prompt passed this is replaced before the next message. */
	readonly rollAtTokens: number;
	/** The share of the model's context window `rollAtTokens` never passes. */
	readonly rollAtContextShare: number;
	/** The first words of the conversation, always shown. */
	readonly headTokens: number;
	/** The newest words, always shown as real turns. */
	readonly tailTokens: number;
	/** An open run of entries closes as a stretch at this size. */
	readonly stretchTokens: number;
	/** A silence this long closes the open run before the message that ends it. */
	readonly stretchPauseMinutes: number;
	/** The most raw words shown for stretches older than the tail that nothing else covers. */
	readonly lateRawTokens: number;
	/** The room a session's account must still have for an answer, or it is replaced. */
	readonly outputReserveTokens: number;
	/** A session is never replaced for its size before its words have grown this far past the prompt and the tools. */
	readonly minGrowthTokens: number;
	/** How long a rollover waits for the running turn before the message goes to the old session after all. */
	readonly rollWaitMs: number;
	/** What one conversation may spend in a UTC day. Unset: no limit, and `spend_limit_reached` cannot occur. */
	readonly dailyTokens?: number;
}

/** Each setting's environment name, as the contract note lists them. */
export const CONVERSATION_SETTING_ENV = {
	rollAtTokens: "CHOREOGRAPH_CONVERSATION_ROLL_AT_TOKENS",
	rollAtContextShare: "CHOREOGRAPH_CONVERSATION_ROLL_AT_CONTEXT_SHARE",
	headTokens: "CHOREOGRAPH_CONVERSATION_HEAD_TOKENS",
	tailTokens: "CHOREOGRAPH_CONVERSATION_TAIL_TOKENS",
	stretchTokens: "CHOREOGRAPH_CONVERSATION_STRETCH_TOKENS",
	stretchPauseMinutes: "CHOREOGRAPH_CONVERSATION_STRETCH_PAUSE_MINUTES",
	lateRawTokens: "CHOREOGRAPH_CONVERSATION_LATE_RAW_TOKENS",
	outputReserveTokens: "CHOREOGRAPH_CONVERSATION_OUTPUT_RESERVE_TOKENS",
	minGrowthTokens: "CHOREOGRAPH_CONVERSATION_MIN_GROWTH_TOKENS",
	rollWaitMs: "CHOREOGRAPH_CONVERSATION_ROLL_WAIT_MS",
	dailyTokens: "CHOREOGRAPH_CONVERSATION_DAILY_TOKENS",
} as const satisfies Record<keyof ConversationSettings, string>;

export const CONVERSATION_SETTING_DEFAULTS: ConversationSettings = {
	rollAtTokens: 100_000,
	rollAtContextShare: 0.6,
	headTokens: 4_000,
	tailTokens: 30_000,
	stretchTokens: 4_000,
	stretchPauseMinutes: 30,
	lateRawTokens: 16_000,
	outputReserveTokens: 4_096,
	minGrowthTokens: 8_000,
	rollWaitMs: 20_000,
};

/** Read the settings. A value that is not a positive number is a fault of the installation, said aloud. */
export function conversationSettings(env: NodeJS.ProcessEnv = process.env): ConversationSettings {
	const read: Record<string, number> = {};
	for (const [name, variable] of Object.entries(CONVERSATION_SETTING_ENV)) {
		const raw = env[variable]?.trim();
		if (!raw) continue;
		const value = Number(raw);
		const whole = name !== "rollAtContextShare" && name !== "stretchPauseMinutes";
		if (!Number.isFinite(value) || value <= 0 || (whole && !Number.isSafeInteger(value))) {
			throw new Error(`${variable} must be a positive ${whole ? "integer" : "number"}, not ${JSON.stringify(raw)}`);
		}
		read[name] = value;
	}
	return { ...CONVERSATION_SETTING_DEFAULTS, ...read };
}

// ── When a session is done ──────────────────────────────────────────────────

/** The model's context window when nothing names one (the body assumes the same, `host-provider.ts`). */
export const ASSUMED_CONTEXT_WINDOW = 128_000;
/** pi compacts a session by itself once its context passes `contextWindow - 16384` (pi-coding-agent 1.2.0 defaults). */
export const PI_COMPACTION_RESERVE_TOKENS = 16_384;

/** The size at which a session is replaced: always below the size at which pi would summarise it in its own words. */
export function rollAt(settings: ConversationSettings, contextWindow: number = ASSUMED_CONTEXT_WINDOW): number {
	const pi = contextWindow - PI_COMPACTION_RESERVE_TOKENS;
	return Math.max(
		1,
		Math.floor(Math.min(settings.rollAtTokens, contextWindow * settings.rollAtContextShare, pi * 0.9)),
	);
}

/** A model call: what it was estimated at (bytes), and what the provider reported (0 when it said nothing). */
export interface ConversationModelCall {
	readonly estimatedInputTokens: number;
	readonly reportedTokens: number;
}

/** What the system prompt and the tools take of every call: as Compute estimates it, and as the provider counts. */
export interface ConversationOverhead {
	readonly estimatedTokens: number;
	readonly reportedTokens: number;
}

/** A session's first call, less the words it opened on (its window, the note, its first message with its context). */
export function overheadOfCall(first: ConversationModelCall, openingSize: number): ConversationOverhead {
	const estimatedTokens = Math.max(0, first.estimatedInputTokens - openingSize);
	const share = first.estimatedInputTokens > 0 ? estimatedTokens / first.estimatedInputTokens : 0;
	return {
		estimatedTokens,
		reportedTokens: Math.ceil((first.reportedTokens || first.estimatedInputTokens) * share),
	};
}

/**
 * The size at which this session is replaced: `rollAt`, but never before the conversation in it has grown by
 * `minGrowthTokens` past the prompt and the tools. Without that floor a small model would be replaced on every message.
 */
export function rollLimit(
	settings: ConversationSettings,
	contextWindow: number,
	overhead: ConversationOverhead | null,
): number {
	return Math.max(rollAt(settings, contextWindow), (overhead?.reportedTokens ?? 0) + settings.minGrowthTokens);
}

/** With less room than this a window would be all frame: no turn is given, and the note says so. */
export const WINDOW_FLOOR_TOKENS = 1_000;

/**
 * The most a new session's window may hold, so that the session can answer: what its context and its account leave
 * after the prompt and tools, the message that opens it, and an answer. Of the account it is half of that, so that a
 * second turn has room too: the estimate counts bytes, about three times what the provider will. After a cut in an opening turn it is half the window that was cut.
 */
export function windowRoom(
	settings: ConversationSettings,
	input: {
		readonly contextWindow: number;
		readonly overhead: ConversationOverhead | null;
		/** The opening message and its context, in bytes. */
		readonly messageTokens: number;
		/** The new session's token limit; Infinity when it has none. */
		readonly accountTokens: number;
		/** The window of the session whose opening turn was just cut short. */
		readonly cutWindowSize?: number;
	},
): number {
	const context =
		rollLimit(settings, input.contextWindow, input.overhead) -
		(input.overhead?.reportedTokens ?? 0) -
		input.messageTokens;
	const spare = input.accountTokens - settings.outputReserveTokens;
	const fixed = (input.overhead?.estimatedTokens ?? 0) + input.messageTokens;
	const account = (spare - fixed) / 2;
	const room = Math.floor(Math.min(context, account, (input.cutWindowSize ?? Number.POSITIVE_INFINITY) / 2));
	return room < WINDOW_FLOOR_TOKENS ? 0 : room;
}

/** Why a session was marked to be replaced before the next message. P2 adds the mark `withdrawn`. */
export type ConversationRollMark = "cut" | "crashed" | "compacted" | "withdrawn";
export type ConversationRollReason = ConversationRollMark | "turns" | "account" | "context";

export interface ConversationSessionUse {
	/** Any reason once written: a session being replaced stays due if its successor never came. */
	readonly mark: ConversationRollReason | null;
	readonly turns: { readonly used: number; readonly limit: number | null };
	/** The account's five dimensions, or null when the session has none. */
	readonly account: {
		readonly exhausted: boolean;
		readonly remainingTokens: number;
	} | null;
	readonly lastCall: ConversationModelCall | null;
	readonly overhead: ConversationOverhead | null;
	readonly contextWindow: number;
}

/** Why this session cannot take the next message, or null when it can. */
export function conversationRollReason(
	settings: ConversationSettings,
	use: ConversationSessionUse,
	messageTokens: number,
): ConversationRollReason | null {
	if (use.mark) return use.mark;
	if (use.turns.limit !== null && use.turns.used >= use.turns.limit) return "turns";
	if (use.account?.exhausted) return "account";
	if (use.lastCall) {
		// The next prompt holds the last one, so it is at least what the provider counted for that.
		const last = Math.max(use.lastCall.estimatedInputTokens, use.lastCall.reportedTokens);
		const next = last + messageTokens + settings.outputReserveTokens;
		if (use.account && use.account.remainingTokens < next) return "account";
		const context = use.lastCall.reportedTokens || use.lastCall.estimatedInputTokens;
		if (context > rollLimit(settings, use.contextWindow, use.overhead)) return "context";
	}
	return null;
}

// ── Entries and stretches ───────────────────────────────────────────────────

export type ConversationEntryKind = "said" | "context" | "did" | "answered" | "cut" | "withdrawn";

export interface ConversationEntry {
	readonly ordinal: number;
	/**
	 * `said:<commandId>`, `context:<eventId>`, `did:<commandId>:<n>`, `answered:<commandId>`, `cut:<commandId>`: derived,
	 * never minted.
	 */
	readonly entryId: string;
	readonly kind: ConversationEntryKind;
	readonly clientId: string | null;
	readonly speaker: SessionThreadSpeakerV1 | null;
	readonly messageKind: SessionThreadMessageKind | null;
	readonly eventId: string | null;
	readonly commandId: string;
	readonly sessionId: string;
	readonly text: string;
	readonly size: number;
	readonly at: number;
	/** Who was in the room, as the caller said; null when it did not say. */
	readonly members: readonly string[] | null;
	/** A `did`: the tool she used, and whether it succeeded. `text` is what she used it on, never what it returned. */
	readonly tool?: string | null;
	readonly ok?: boolean | null;
	/** A `cut`: why. Its `text` is what she had said by then, mostly nothing. */
	readonly code?: string | null;
}

const DEEDS: ReadonlyArray<readonly [RegExp, string]> = [
	[/^(write_document|create_document(_once)?)$/, "wrote the page"],
	[/^(edit_block_text|update_blocks|insert_blocks|delete_blocks)$/, "edited the page"],
	[/^(delete|delete_document)$/, "deleted"],
	[/^read_(document|blocks)$/, "read the page"],
	[/^(remember|remember_batch)$/, "kept a memory"],
	[/^(search_|semantic_search|recall|sparql_query|query_)/, "searched the graph"],
];

/** One thing she did, as one line of her own turn: `[you wrote the page glossary/maresia]`. Never the tool's output. */
export function didLine(entry: Pick<ConversationEntry, "tool" | "ok" | "text">): string {
	const tool = entry.tool ?? "a tool";
	const deed = DEEDS.find(([name]) => name.test(tool))?.[1] ?? `used ${tool}`;
	const on = !entry.text ? "" : deed === "searched the graph" ? ` for "${entry.text}"` : ` ${entry.text}`;
	return `[you ${deed}${on}${entry.ok === false ? ": failed" : ""}]`;
}

export type ConversationStretchState = "due" | "written" | "quiet" | "refused";

export interface ConversationStretch {
	readonly number: number;
	readonly firstEntryId: string;
	readonly firstOrdinal: number;
	readonly lastEntryId: string;
	readonly lastOrdinal: number;
	readonly size: number;
	readonly state: ConversationStretchState;
	readonly tries: number;
	readonly closedAt: number;
}

export function sizeOf(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** The stretch the open run closes as, or null while it stays open. */
export interface StretchClose {
	readonly firstEntryId: string;
	readonly firstOrdinal: number;
	readonly lastEntryId: string;
	readonly lastOrdinal: number;
	readonly size: number;
}

/**
 * Whether the open run (the entries after the last closed stretch, oldest first) closes now. Asked twice: when a turn
 * settles (`next` absent), it closes by size; when a message arrives (`next`), it closes before that message, by a
 * pause or a change of who is present. It never closes while a message in it still waits for its answer in a session
 * that can give one (`currentSessionId`).
 */
export function closeOpenRun(
	settings: Pick<ConversationSettings, "stretchTokens" | "stretchPauseMinutes">,
	run: readonly ConversationEntry[],
	currentSessionId: string,
	next?: { readonly at: number; readonly members: readonly string[] | null },
): StretchClose | null {
	const first = run[0];
	const last = run.at(-1);
	if (!first || !last) return null;
	const ended = new Set(run.filter((e) => e.kind === "answered" || e.kind === "cut").map((e) => e.commandId));
	if (run.some((e) => e.kind === "said" && e.sessionId === currentSessionId && !ended.has(e.commandId))) return null;
	const size = run.reduce((sum, entry) => sum + entry.size, 0);
	const present = [...run].reverse().find((entry) => entry.members !== null)?.members ?? null;
	const closes = next
		? next.at - last.at > settings.stretchPauseMinutes * 60_000 ||
			(present !== null && next.members !== null && !sameMembers(present, next.members))
		: size >= settings.stretchTokens;
	if (!closes) return null;
	return {
		firstEntryId: first.entryId,
		firstOrdinal: first.ordinal,
		lastEntryId: last.entryId,
		lastOrdinal: last.ordinal,
		size,
	};
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
	const left = [...new Set(a)].sort();
	const right = [...new Set(b)].sort();
	return left.length === right.length && left.every((member, index) => member === right[index]);
}

// ── The window ──────────────────────────────────────────────────────────────

/** One turn a new session opens with, before its first message. */
export interface OpeningWindowTurn {
	readonly role: "user" | "assistant";
	readonly text: string;
	readonly at: number;
}

export interface OpeningWindow {
	readonly schema: "choreograph.opening-window.v1";
	/** Alternating, a person's side first, her own last. */
	readonly turns: readonly OpeningWindowTurn[];
}

/** P2's rows (docs/conversation-window-contract.md). P1 passes none. */
export interface ConversationRecollection {
	readonly id: string;
	readonly level: number;
	readonly text: string;
	readonly firstEntryId: string;
	readonly lastEntryId: string;
	readonly state: "kept" | "stale";
}

export interface CompileWindowInput {
	readonly entries: readonly ConversationEntry[];
	readonly stretches: readonly ConversationStretch[];
	/** P2: what covers an older stretch in place of its words. Ignored by P1's compiler. */
	readonly recollections?: readonly ConversationRecollection[];
	readonly settings: Pick<ConversationSettings, "headTokens" | "tailTokens" | "lateRawTokens">;
	/** The message that opens the session: its own entries, and an earlier cut try of it, are not in the window. */
	readonly openingCommandId: string;
	/** The most the whole window may hold (the new session's account and context); the three parts shrink together. */
	readonly maxTokens?: number;
}

export interface CompiledWindow {
	readonly window: OpeningWindow;
	/** When she last spoke, for the line ahead of the new message; null when she never has. */
	readonly lastAnsweredAt: number | null;
	readonly headEntryIds: readonly string[];
	/** Shown raw between head and tail. */
	readonly olderEntryIds: readonly string[];
	readonly tailEntryIds: readonly string[];
	/** Older than the tail, shown neither raw nor by a recollection: the "not yet remembered" line stands for them. */
	readonly lateEntryIds: readonly string[];
}

/** The same message sent once more after its turn was cut short (docs/agent-session-contract.md, section 6). */
export const SECOND_TRY_SUFFIX = "~2";

/** A message with the thread around it and what came of it: never split. */
interface Exchange {
	readonly commandId: string;
	readonly context: ConversationEntry[];
	readonly did: ConversationEntry[];
	said?: ConversationEntry;
	end?: ConversationEntry;
}

function exchangesOf(entries: readonly ConversationEntry[], openingCommandId: string): Exchange[] {
	const byCommand = new Map<string, Exchange>();
	for (const entry of [...entries].sort((a, b) => a.ordinal - b.ordinal)) {
		let exchange = byCommand.get(entry.commandId);
		if (!exchange) {
			exchange = { commandId: entry.commandId, context: [], did: [] };
			byCommand.set(entry.commandId, exchange);
		}
		if (entry.kind === "answered" || entry.kind === "cut") exchange.end = entry;
		else if (entry.kind === "did") exchange.did.push(entry);
		else if (entry.kind === "context" || entry.entryId.startsWith("context:")) exchange.context.push(entry);
		else exchange.said = entry;
	}
	byCommand.delete(openingCommandId);
	// What the dropped try carried with it (its context is stored once, under the first try) goes to the one told.
	for (const [commandId, exchange] of byCommand) {
		const again = byCommand.get(`${commandId}${SECOND_TRY_SUFFIX}`);
		if (!again?.said || exchange.end?.kind !== "cut" || exchange.did.length > 0) continue;
		const held = new Set(again.context.map((entry) => entry.entryId));
		again.context.unshift(...exchange.context.filter((entry) => !held.has(entry.entryId)));
	}
	return [...byCommand.values()].filter((exchange) => {
		// She went on from work the room did not give her (a follow-up, a schedule): what she said and did is still hers.
		if (!exchange.said) return Boolean(exchange.end && (exchange.end.text.trim() || exchange.did.length > 0));
		// A cut try is told once: by the try that followed it, or by the message being sent again now. One that did
		// something is kept: what it did stands.
		if (exchange.did.length > 0) return true;
		const again = `${exchange.commandId}${SECOND_TRY_SUFFIX}`;
		return !(exchange.end?.kind === "cut" && (byCommand.has(again) || again === openingCommandId));
	});
}

const UNASKED = "(No message came from the room here: you went on from other work.)";
const REMOVED = "(A message was removed here.)";
const NO_ANSWER = "(You gave no answer here: the turn was cut short.)";
const CUT_SHORT = "(Your answer was cut short here.)";

function wordsOf(entry: ConversationEntry): string {
	return entry.kind === "withdrawn" ? REMOVED : entry.text;
}

function startOf(exchange: Exchange): number {
	return (exchange.said ?? (exchange.end as ConversationEntry)).at;
}

function askedText(exchange: Exchange): string {
	const { said } = exchange;
	if (!said) return UNASKED;
	const context: SessionThreadContextMessageV1[] = exchange.context.map((entry) => ({
		sender: entry.clientId ?? "",
		eventId: entry.eventId ?? "",
		text: wordsOf(entry),
	}));
	// Exactly as her sessions read it the first time (`run-node.ts`, `spawner.ts`).
	return renderSessionThreadTurn(wordsOf(said), {
		clientId: said.clientId ?? "",
		kind: said.messageKind ?? "prompt",
		...(said.speaker ? { speaker: said.speaker } : {}),
		...(context.length > 0 ? { context } : {}),
	});
}

function answeredText(exchange: Exchange): string {
	// An answer of nothing was said as this marker (the completion contract in `worker.ts`).
	const end = exchange.end;
	const words =
		end?.kind === "answered"
			? end.text || "<no-reply/>"
			: end?.text.trim()
				? `${end.text}\n\n${CUT_SHORT}`
				: NO_ANSWER;
	return exchange.did.length > 0 ? `${exchange.did.map(didLine).join("\n")}\n\n${words}` : words;
}

/** Keep a text's two ends within `limit` bytes, and say what is missing. */
function clip(text: string, limit: number): string {
	if (sizeOf(text) <= limit) return text;
	const characters = Array.from(text);
	const take = (from: Iterable<string>, bytes: number): string[] => {
		const kept: string[] = [];
		let used = 0;
		for (const character of from) {
			used += sizeOf(character);
			if (used > bytes) break;
			kept.push(character);
		}
		return kept;
	};
	const half = Math.max(0, Math.floor((limit - 64) / 2));
	const start = take(characters, half);
	const end = take([...characters].reverse(), half).reverse();
	const missing = characters.length - start.length - end.length;
	return `${start.join("")}\n(${missing} characters are not shown here.)\n${end.join("")}`;
}

function day(at: number): string {
	return new Date(at).toISOString().slice(0, 10);
}

/**
 * Compile the window a new session of this conversation opens on: the head, the older stretches raw as far as
 * `lateRawTokens` reaches, and the tail word for word. The same rows always give the same bytes.
 */
export function compileConversationWindow(input: CompileWindowInput): CompiledWindow {
	const { headTokens, tailTokens, lateRawTokens } = input.settings;
	const noRoom = input.maxTokens !== undefined && input.maxTokens < WINDOW_FLOOR_TOKENS;
	const whole = headTokens + tailTokens + lateRawTokens;
	const scale = input.maxTokens === undefined ? 1 : Math.min(1, input.maxTokens / whole);
	const [head, tail, late] = [headTokens, tailTokens, lateRawTokens].map((n) => Math.floor(n * scale)) as [
		number,
		number,
		number,
	];
	const items = exchangesOf(input.entries, input.openingCommandId).map((exchange) => {
		const asked = askedText(exchange);
		const answered = answeredText(exchange);
		return { exchange, asked, answered, size: sizeOf(asked) + sizeOf(answered) };
	});
	type Item = (typeof items)[number];

	// The tail, newest first. The newest exchange is always in it; one larger than the whole tail keeps its two ends.
	let from = items.length;
	let used = 0;
	while (from > 0 && !noRoom) {
		const item = items[from - 1] as Item;
		if (from < items.length && used + item.size > tail) break;
		if (item.size > tail) {
			const answered = clip(item.answered, Math.max(Math.floor(tail / 2), tail - sizeOf(item.asked)));
			items[from - 1] = { ...item, answered, asked: clip(item.asked, Math.max(0, tail - sizeOf(answered))) };
			used = tail;
		} else used += item.size;
		from -= 1;
	}
	// The head, oldest first, from what the tail left. A first exchange larger than the head keeps its two ends.
	let until = 0;
	used = 0;
	while (until < from && !noRoom) {
		const item = items[until] as Item;
		if (until > 0 && used + item.size > head) break;
		if (item.size > head) {
			const answered = clip(item.answered, Math.max(Math.floor(head / 2), head - sizeOf(item.asked)));
			items[until] = { ...item, answered, asked: clip(item.asked, Math.max(0, head - sizeOf(answered))) };
			used = head;
		} else used += item.size;
		until += 1;
	}
	// Between them, raw, newest first while they fit; one line stands for the oldest that do not.
	let shown = from;
	used = 0;
	while (shown > until && !noRoom) {
		const item = items[shown - 1] as Item;
		if (used + item.size > late) break;
		used += item.size;
		shown -= 1;
	}
	const notShown = items.slice(until, shown);

	const turns: OpeningWindowTurn[] = [];
	const push = (item: Item): void => {
		turns.push({ role: "user", text: item.asked, at: startOf(item.exchange) });
		turns.push({ role: "assistant", text: item.answered, at: item.exchange.end?.at ?? startOf(item.exchange) });
	};
	items.slice(0, until).forEach(push);
	items.slice(shown).forEach((item, index) => {
		if (index === 0 && notShown.length > 0) {
			const [first, last] = [notShown[0] as Item, notShown.at(-1) as Item].map((i) => day(startOf(i.exchange)));
			const said = notShown.reduce((sum, { exchange }) => sum + 1 + exchange.context.length, 0);
			const line = `(What was said from ${first} to ${last}, ${said} messages, is not yet remembered. Its words are kept.)`;
			push({ ...item, asked: `${line}\n\n${item.asked}` });
		} else push(item);
	});
	const ids = (some: readonly Item[]): string[] =>
		some.flatMap(({ exchange }) =>
			[...exchange.context, exchange.said, ...exchange.did, exchange.end].flatMap((entry) =>
				entry ? [entry.entryId] : [],
			),
		);
	return {
		window: { schema: "choreograph.opening-window.v1", turns },
		lastAnsweredAt:
			[...items].reverse().find((item) => item.exchange.end?.kind === "answered")?.exchange.end?.at ?? null,
		headEntryIds: ids(items.slice(0, until)),
		olderEntryIds: ids(items.slice(shown, from)),
		tailEntryIds: ids(items.slice(from)),
		lateEntryIds: ids(notShown),
	};
}

/** The line ahead of the message that opens a session: the date, and how long since she last spoke. */
export function openingNote(now: number, lastAnsweredAt: number | null, noRoom = false): string {
	if (noRoom) {
		return `${openingNote(now, lastAnsweredAt)}\n(What was said before is kept, but there is no room here to show it.)`;
	}
	const date = `${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC`;
	if (lastAnsweredAt === null) return `[It is ${date}.]`;
	const minutes = Math.max(0, Math.round((now - lastAnsweredAt) / 60_000));
	const [amount, unit] =
		minutes < 60
			? [minutes, "minute"]
			: minutes < 2_880
				? [Math.round(minutes / 60), "hour"]
				: [Math.round(minutes / 1_440), "day"];
	return minutes < 1
		? `[It is ${date}. You last spoke just now.]`
		: `[It is ${date}. You last spoke ${amount} ${unit}${amount === 1 ? "" : "s"} ago.]`;
}
