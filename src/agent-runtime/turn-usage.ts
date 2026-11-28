/**
 * What one answer cost: the model calls a Session made since its previous answer, summed, so each message's
 * `message.completed` (and a failed or truncated turn's event) says what that message used. A chat edge keeping a
 * per-thread budget reads it there instead of folding ledger entries it cannot attribute.
 */

export interface TurnUsageV1 {
	readonly inputTokens: number;
	readonly outputTokens: number;
	/** What the Session's budget was charged, in USD micros (the price it was reserved and settled at). */
	readonly costUsdMicros: number;
	/** Model calls folded in. */
	readonly calls: number;
}

export const ZERO_TURN_USAGE: TurnUsageV1 = Object.freeze({
	inputTokens: 0,
	outputTokens: 0,
	costUsdMicros: 0,
	calls: 0,
});

/** One sandbox's model calls since its last answer. */
export class TurnUsageMeter {
	#pending: TurnUsageV1 = ZERO_TURN_USAGE;

	/** A settled model call. */
	add(call: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsdMicros: number }): void {
		this.#pending = {
			inputTokens: this.#pending.inputTokens + nonNegative(call.inputTokens),
			outputTokens: this.#pending.outputTokens + nonNegative(call.outputTokens),
			costUsdMicros: this.#pending.costUsdMicros + nonNegative(call.costUsdMicros),
			calls: this.#pending.calls + 1,
		};
	}

	/** The usage of the answer now being given, and a fresh count for the next. */
	take(): TurnUsageV1 {
		const taken = this.#pending;
		this.#pending = ZERO_TURN_USAGE;
		return taken;
	}
}

function nonNegative(value: number): number {
	return Number.isSafeInteger(value) && value > 0 ? value : 0;
}
