/**
 * The run view's routes, through the real router and a real journal: a run is its owner's to read, on `/view` and
 * `/results` as on the run's own page, and a journal read that fails while a caller waits does not end the process.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { JournalStore } from "../workflow/journal-store.js";
import { RunTelemetryEmitter } from "../workflow/run-telemetry.js";
import { withRoutes } from "./chat-runtime-fixture.js";

const RUN = "wfr-owned-1";

async function withRun(
	run: (harness: {
		journal: JournalStore;
		get: Parameters<Parameters<typeof withRoutes>[0]>[0]["get"];
	}) => Promise<void>,
) {
	const dir = mkdtempSync(join(tmpdir(), "run-view-routes-"));
	const journal = new JournalStore(join(dir, "journal.sqlite"));
	await journal.init();
	try {
		await journal.createRun({
			run_id: RUN,
			workflow_name: "graph-plan-v1",
			graph_id: "notes",
			owner_user_id: "user-a",
			status: "running",
			started_at: 1000,
		});
		await journal.appendEvent(RUN, { type: "run_started", ts: 1000, payload: { workflowName: "graph-plan-v1" } });
		await withRoutes(({ get }) => run({ journal, get }), { journal, telemetry: new RunTelemetryEmitter() });
	} finally {
		journal.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("the run view's routes", () => {
	it("give a run to its owner and refuse anyone else, as the run's own page does", async () => {
		await withRun(async ({ get }) => {
			for (const tail of ["", "/view", "/results"]) {
				const url = `/api/workflows/runs/${RUN}${tail}`;
				assert.equal((await get(url)).statusCode, 200, `owner ${tail}`);
				const other = await get(url, { "x-user-id": "user-b" });
				assert.equal(other.statusCode, 403, `another person ${tail}`);
				assert.deepEqual(other.body, { error: "Forbidden" });
				const streamed = await get(url, { "x-user-id": "user-b", accept: "text/event-stream" });
				assert.equal(streamed.statusCode, 403, `another person, streaming ${tail}`);
				assert.equal((await get(`/api/workflows/runs/wfr-none${tail}`)).statusCode, 404, `absent ${tail}`);
			}
		});
	});

	it("keep waiting when the journal cannot be read for a moment", async () => {
		await withRun(async ({ journal, get }) => {
			// The table the wait reads goes away for the wait's first looks and comes back before its end.
			const db = (journal as unknown as { db: { execute(sql: string): Promise<unknown> } }).db;
			const waiting = get(`/api/workflows/runs/${RUN}/view?since=0&wait=2600`);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await db.execute("ALTER TABLE run_events RENAME TO run_events_away");
			await new Promise((resolve) => setTimeout(resolve, 1400));
			await db.execute("ALTER TABLE run_events_away RENAME TO run_events");
			const answer = await waiting;
			assert.equal(answer.statusCode, 200);
			assert.equal((answer.body as { run: { id: string } }).run.id, RUN);
		});
	});
});
