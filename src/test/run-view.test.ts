/**
 * The run view (run-view.ts, 2026-12-16): one picture of a run, folded from its journal.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	changedSteps,
	RUN_OUTLINE_SCHEMA,
	type RunEventLike,
	type RunHeaderLike,
	type RunOutlineV1,
	runView,
	stepLabel,
	toolSummary,
} from "../workflow/run-view.js";

const outline: RunOutlineV1 = {
	schema: RUN_OUTLINE_SCHEMA,
	workflow: "urn:sophia:wf:doc-x",
	title: "Shop note points",
	digest: "sha256:abc",
	approvedBy: "user:owner",
	phases: [
		{
			index: 1,
			title: "Read",
			steps: [
				{
					iri: "urn:sophia:wf:doc-x#reader",
					id: "reader",
					label: "the Reader",
					mode: "once",
					produces: "urn:sophia:wf:doc-x#points",
					model: { provider: "llamacpp", model: "inkling-2-mini" },
					agentId: "agent-aaaaaaaaaaaaaaaa",
				},
			],
		},
		{
			index: 2,
			title: "Check",
			steps: [
				{
					iri: "urn:sophia:wf:doc-x#censor",
					id: "censor",
					label: "the Censor",
					mode: "perItem",
					checks: "urn:sophia:wf:doc-x#points",
					model: { provider: "anthropic", model: "claude-opus-5-5" },
					agentId: "agent-bbbbbbbbbbbbbbbb",
				},
			],
		},
	],
};

const header = (status: string, ended: number | null = null): RunHeaderLike => ({
	run_id: "wfr-1",
	workflow_name: "graph-plan-v1",
	status,
	started_at: 1000,
	ended_at: ended,
});

let seq = 0;
const ev = (type: string, ts: number, rest: Partial<RunEventLike> = {}): RunEventLike => ({
	seq: seq++,
	ts,
	type,
	...rest,
});

function midRun(): RunEventLike[] {
	seq = 0;
	return [
		ev("run_started", 1000, { payload: { workflowName: "graph-plan-v1", plan: outline } }),
		ev("phase_entered", 1001, { phase_index: 1, payload: { phaseTitle: "Read" } }),
		ev("node_queued", 1002, {
			sandbox_id: "s1",
			label: "the Reader",
			phase_index: 1,
			payload: { agentId: "agent-aaaaaaaaaaaaaaaa", model: "inkling-2-mini" },
		}),
		ev("node_started", 1003, { sandbox_id: "s1", label: "the Reader" }),
		ev("tool_call", 1500, {
			sandbox_id: "s1",
			label: "the Reader",
			payload: { gate: "read_document", args: { documentId: "note-1" } },
		}),
	];
}

describe("the run view (2026-12-16)", () => {
	it("draws a plan's steps from its outline before any sitting starts", () => {
		seq = 0;
		const view = runView(header("running"), [ev("run_started", 1000, { payload: { plan: outline } })], { now: 2000 });
		assert.equal(view.run.plan?.title, "Shop note points");
		assert.equal(view.run.approvedBy, "user:owner");
		assert.deepEqual(
			view.steps.map((s) => [s.id, s.state, s.model?.model]),
			[
				["reader", "waiting", "inkling-2-mini"],
				["censor", "waiting", "claude-opus-5-5"],
			],
		);
		assert.deepEqual(
			view.phases.map((p) => [p.title, p.state]),
			[
				["Read", "waiting"],
				["Check", "waiting"],
			],
		);
	});

	it("says what a running sitting is doing, in one line", () => {
		const view = runView(header("running"), midRun(), { now: 2000 });
		const reader = view.steps[0];
		assert.equal(reader?.state, "running");
		assert.deepEqual(reader?.sittings, { queued: 0, running: 1, done: 0, failed: 0 });
		assert.equal(reader?.activity?.summary, "read document: note-1");
		assert.equal(reader?.toolCalls, 1);
		assert.equal(view.phases[0]?.state, "running");
		assert.equal(view.totals.wallMs, 1000);
	});

	it("maps per-item sittings to their step through the being, and shows items as they land", () => {
		const events = midRun();
		events.push(
			ev("node_done", 3000, {
				sandbox_id: "s1",
				label: "the Reader",
				payload: { tokens: 900, tool_calls: 1, structured_output: { items: [{ text: "a" }, { text: "b" }] } },
			}),
			ev("phase_entered", 3001, { phase_index: 2, payload: { phaseTitle: "Check" } }),
		);
		for (const [i, sandbox] of ["c1", "c2"].entries()) {
			events.push(
				ev("node_queued", 3002 + i, {
					sandbox_id: sandbox,
					// A label says nothing the view relies on: the being does.
					label: `checker of item ${i + 1}`,
					phase_index: 2,
					payload: { agentId: "agent-bbbbbbbbbbbbbbbb" },
				}),
			);
		}
		events.push(
			ev("node_started", 3010, { sandbox_id: "c1" }),
			ev("error", 3500, { sandbox_id: "c1", payload: { error_detail: "no answer was handed back" } }),
		);
		const view = runView(header("running"), events, { now: 4000 });
		const [reader, censor] = view.steps;
		assert.equal(reader?.state, "done");
		assert.equal(reader?.produced, 2);
		assert.deepEqual(reader?.latestItems, [{ text: "a" }, { text: "b" }]);
		assert.equal(reader?.activity?.summary, "answered with 2 items");
		assert.equal(censor?.state, "running");
		assert.deepEqual(censor?.sittings, { queued: 1, running: 0, done: 0, failed: 1 });
		assert.deepEqual(censor?.problems, ["no answer was handed back"]);
		assert.equal(view.steps.length, 2, "no step invented from a label");
		assert.equal(view.totals.produced, 2);
	});

	it("a step that never ran says so once the run has ended", () => {
		const view = runView(header("stopped", 2500), midRun());
		assert.equal(view.steps[1]?.state, "not run");
		assert.equal(view.steps[0]?.state, "running", "its sitting never reported back");
		assert.equal(view.totals.wallMs, 1500);
	});

	it("a step whose sittings were still queued when the run was stopped was not run, not done", () => {
		const queuedOnly = midRun().slice(0, 3);
		assert.equal(runView(header("running"), queuedOnly, { now: 2000 }).steps[0]?.state, "running");
		assert.equal(runView(header("stopped", 2500), queuedOnly).steps[0]?.state, "not run");
	});

	it("sends only the steps that changed", () => {
		const before = runView(header("running"), midRun(), { now: 2000 });
		const events = midRun();
		events.push(
			ev("tool_call", 1600, { sandbox_id: "s1", payload: { gate: "search_blocks", args: { query: "nozzle" } } }),
		);
		const after = runView(header("running"), events, { now: 2000 });
		assert.deepEqual(
			changedSteps(before, after).map((s) => s.id),
			["reader"],
		);
		assert.equal(after.seq, events.length - 1);
	});

	it("draws a real journal recorded before outlines (Qwen, 2026-12-16) by grouping sittings by label", () => {
		const fixture = JSON.parse(
			readFileSync(new URL("./fixtures/run-view-qwen-2026-12-16.json", import.meta.url), "utf8"),
		) as { header: RunHeaderLike; events: RunEventLike[] };
		const view = runView(fixture.header, fixture.events);
		assert.equal(view.run.plan, null);
		assert.equal(view.steps.length, 1);
		const step = view.steps[0];
		assert.equal(step?.label, "the Reader");
		assert.equal(step?.state, "done");
		assert.equal(step?.model?.model, "qwen3.8-27b");
		assert.equal(step?.toolCalls, 7);
		assert.equal(step?.produced, 4);
		assert.equal(view.totals.tokens, 48711);
	});

	it("names sittings and tools plainly", () => {
		assert.equal(stepLabel("the Reader #12"), "the Reader");
		assert.equal(stepLabel("the Reader again"), "the Reader");
		assert.equal(toolSummary("mcp__sophia__search_blocks", { query: "dry box" }), "search blocks: dry box");
		assert.equal(toolSummary("get_workspace", {}), "get workspace");
	});
});

describe("a run's results (2026-12-16)", () => {
	it("gives every item, oldest first, with the sitting and model that made it", async () => {
		const { runResults } = await import("../workflow/run-view.js");
		const fixture = JSON.parse(
			readFileSync(new URL("./fixtures/run-view-qwen-2026-12-16.json", import.meta.url), "utf8"),
		) as { header: RunHeaderLike; events: RunEventLike[] };
		const results = runResults(fixture.header, fixture.events);
		assert.equal(results.total, 4);
		assert.equal(results.steps[0]?.items.length, 4);
		assert.equal(results.steps[0]?.items[0]?.model, "qwen3.8-27b");
		assert.ok(results.steps[0]?.items[0]?.sitting);
	});
});
