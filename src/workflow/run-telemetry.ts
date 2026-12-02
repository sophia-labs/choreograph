/**
 * Contract A — Run Telemetry (PRODUCER SIDE)
 *
 * Defines the canonical telemetry event taxonomy and the per-process
 * `RunTelemetryEmitter` that is the single live-tail fan-out point.
 *
 * ── ONE stream, three projections ────────────────────────────────────────────
 * The journal's `appendEvent` is the write-path; after each atomic INSERT the
 * store calls `RunTelemetryEmitter.notify`. SSE consumers subscribe here and
 * replay from the journal for catch-up. The wf: RDF fold is unchanged (reads
 * the same journal rows). There is NO second code path.
 *
 * ── Event taxonomy (Contract A, v1.1) ────────────────────────────────────────
 * run.started / run.finished{status}
 * phase.entered / phase.exited
 * node.queued / node.started / node.output(deferred) / node.finished{status} / node.failed
 * log
 *
 * The journal `RunEventType` enum maps 1:1 onto these (see `toTelemetryEventType`).
 * `phase.entered`, `phase.exited`, and `log` require the v1.1 journal extensions
 * (`phase_entered`, `phase_exited`, `log`).
 *
 * ── Identity fields on every event ───────────────────────────────────────────
 * runId (raw operational run id — matches journal/URL/FE; NOT the provenance
 * URN), workflowName, phaseIndex, phaseTitle, nodeId.
 *
 * ── Transport ─────────────────────────────────────────────────────────────────
 * SSE primary (GET /api/workflows/runs/:runId/events?since=N) +
 * poll-since-seq JSON fallback. NOT WebSockets. Consumers dedupe on (runId, seq),
 * join late via ?since=N. At-least-once delivery.
 */

import { EventEmitter } from "node:events";
import {
	buildTelemetryEvent,
	type RunEvent,
	type RunMeta,
	type TelemetryEvent,
	toTelemetryEventType,
} from "@sophia-labs/compute-core";

export {
	projectJournalEvent,
	type RunMeta,
	type TelemetryEvent,
	type TelemetryEventType,
	toTelemetryEventType,
} from "@sophia-labs/compute-core";

// The Contract A taxonomy, the wire shape and the journal-row projection live in compute-core (lane C2); this module
// keeps the per-process live fan-out.

// ─── Emitter ─────────────────────────────────────────────────────────────────

const EVENT_NAME = "telemetry" as const;

/**
 * Per-process telemetry fan-out point. `JournalStore.appendEvent` calls
 * `notify()` synchronously after each atomic INSERT. SSE handlers subscribe
 * here for live events and replay-from-journal for catch-up.
 *
 * This is NOT per-run — one emitter serves all runs on the process. Consumers
 * filter by `runId` inside their handler.
 */
export class RunTelemetryEmitter {
	private readonly ee = new EventEmitter();

	constructor() {
		// Unbounded listeners: one per SSE connection is fine since connections
		// are bounded by MAX_CONNECTIONS (256). Raise to suppress the Node warning.
		this.ee.setMaxListeners(512);
	}

	/**
	 * Called by `JournalStore.appendEvent` after the atomic INSERT. Converts the
	 * journal row + run metadata into a Contract A `TelemetryEvent` and fans out
	 * to all SSE subscribers. Synchronous.
	 */
	notify(meta: RunMeta, event: RunEvent): void {
		const type = toTelemetryEventType(event.type);
		if (type === null) {
			// tool_call / token_usage: not a top-level telemetry event.
			return;
		}
		this.ee.emit(EVENT_NAME, buildTelemetryEvent(type, meta, event));
	}

	/**
	 * Subscribe to live telemetry events. Returns an unsubscribe function.
	 * The handler is called synchronously on the emit path — keep it non-blocking.
	 */
	subscribe(handler: (event: TelemetryEvent) => void): () => void {
		this.ee.on(EVENT_NAME, handler);
		return () => {
			this.ee.off(EVENT_NAME, handler);
		};
	}
}
