/**
 * Whether a run's records may be filed through the consented ingest lane, decided once at the run's start.
 *
 * A local engine sets the lane (`WORKFLOW_EMPORIUM_INGEST_URL`, `WORKFLOW_EMPORIUM_INGEST_BEARER`) only while the owner
 * consents, and changes it only by restarting Compute. So consent is a property of the Compute process a run started
 * in: each process that holds a lane mints a records epoch at start, every run is stamped with the epoch it started
 * under (or with none), and only runs stamped with the current process's epoch are ever filed. A run that started
 * without the lane is never filed, not by its own finish and not by a later run's projection window; a run from an
 * earlier process (before a withdrawal, a restart, a re-consent) is never filed by this one either.
 */
import { randomUUID } from "node:crypto";

/** The stamp a run's `run_started` journal event carries. */
export interface RunRecordsLaneStampV1 {
	/** The epoch of the Compute process the run started in; null when that process held no lane. */
	readonly epoch: string | null;
}

let processEpoch: string | undefined;

/** This process's records epoch: minted once, the first time the lane is seen configured. */
export function currentRecordsEpoch(laneConfigured: boolean): string | null {
	if (!laneConfigured) return null;
	processEpoch ??= `rle-${randomUUID()}`;
	return processEpoch;
}

/** The stamp for a run starting now. */
export function recordsLaneStampAtStart(laneConfigured: boolean): RunRecordsLaneStampV1 {
	return { epoch: currentRecordsEpoch(laneConfigured) };
}

/** The stamp a run's journal events hold, if any (a run from before stamps has none, and is never eligible). */
export function recordsLaneStampOf(
	events: readonly { readonly type: string; readonly payload?: unknown }[],
): RunRecordsLaneStampV1 | undefined {
	const started = events.find((event) => event.type === "run_started");
	const payload = started?.payload as { recordsLane?: { epoch?: unknown } } | undefined;
	const epoch = payload?.recordsLane?.epoch;
	if (epoch === null) return { epoch: null };
	return typeof epoch === "string" ? { epoch } : undefined;
}

/** Whether a run's records may be filed by this process now. */
export function runRecordsEligible(stamp: RunRecordsLaneStampV1 | undefined, currentEpoch: string | null): boolean {
	return Boolean(stamp?.epoch) && currentEpoch !== null && stamp?.epoch === currentEpoch;
}
