import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import JSON5 from "json5";
import {
	agentSessionSseFrame,
	bindObserver,
	GRAPH_PLAN_META,
	GRAPH_PLAN_SCRIPT,
	GRAPH_PLAN_SCRIPT_SHA256,
	isWorkflowSafeName,
	MemoryRunJournal,
	projectJournalEvent,
	workflowSafeName,
} from "../src/index.js";

describe("the graph-plan-v1 definition", () => {
	it("keeps the script text's digest and states its meta as data", () => {
		assert.equal(GRAPH_PLAN_SCRIPT_SHA256, createHash("sha256").update(GRAPH_PLAN_SCRIPT).digest("hex"));
		// The digest at compute-contract-v1 (the tag): a change to the text changes the definition digest clients pin.
		assert.equal(GRAPH_PLAN_SCRIPT_SHA256, "2de6c7d4d4783ab9c9f8a5e0208c4ca5bf9a1932a6e9e14b42f8dfe21a830d83");
		const literal = /export\s+const\s+meta\s*=\s*(\{[\s\S]*?\n\})/.exec(GRAPH_PLAN_SCRIPT)?.[1] ?? "";
		assert.deepEqual(JSON5.parse(literal), GRAPH_PLAN_META);
	});
});

describe("Workflow-safe names", () => {
	it("keeps a name that is already safe, and hashes one that is not or is too long", () => {
		assert.equal(workflowSafeName(["sit", 1, "once", 1, "reader"]), "sit-1-once-1-reader");
		const cleaned = workflowSafeName(["sit", 1, "étape:1"]);
		assert.match(cleaned, /^sit-1-_tape_1-[0-9a-f]{16}$/);
		assert.notEqual(workflowSafeName(["sit", 1, "étape:1"]), workflowSafeName(["sit", 1, "_tape_1"]));
		assert.notEqual(workflowSafeName(["a".repeat(200), 1]), workflowSafeName(["a".repeat(200), 2]));
		assert.ok(isWorkflowSafeName(workflowSafeName(["-leading", "x"])));
		assert.ok(isWorkflowSafeName(workflowSafeName(["🜁"])));
		for (const parts of [["a".repeat(300)], ["x y", "z"], [""], ["-"]]) {
			assert.ok(isWorkflowSafeName(workflowSafeName(parts)), JSON.stringify(parts));
		}
		assert.throws(() => workflowSafeName([]));
	});
});

describe("the journal and its projections", () => {
	it("assigns seq without gaps, reads since inclusively, and projects Contract A events", async () => {
		const journal = new MemoryRunJournal(() => 42);
		await journal.createRun({
			run_id: "r",
			workflow_name: "w",
			graph_id: "g",
			owner_user_id: "o",
			started_at: 1,
		});
		assert.equal(await journal.appendEvent("r", { type: "run_started" }), 0);
		assert.equal(
			await journal.appendEvent("r", { type: "phase_entered", phase_index: 1, payload: { phaseTitle: "A" } }),
			1,
		);
		assert.equal(await journal.appendEvent("r", { type: "tool_call", label: "n" }), 2);
		assert.equal(await journal.appendEvent("r", { type: "run_done", payload: { status: "stopped" } }), 3);
		const since = await journal.listEventsSince("r", 1);
		assert.deepEqual(
			since.map((e) => e.seq),
			[1, 2, 3],
		);
		const { header, events } = await journal.readRun("r");
		assert.equal(header?.status, "running");
		assert.equal(events[0].ts, 42);
		const meta = { runId: "r", workflowName: "w" };
		assert.deepEqual(projectJournalEvent(meta, events[1]), {
			type: "phase.entered",
			runId: "r",
			workflowName: "w",
			seq: 1,
			ts: 42,
			phaseIndex: 1,
			phaseTitle: "A",
			nodeId: "",
			resultRef: "r",
			payload: { phaseTitle: "A" },
		});
		assert.equal(projectJournalEvent(meta, events[2]), null, "a tool call folds into node.finished");
		assert.equal(projectJournalEvent(meta, events[3])?.status, "stopped");
	});

	it("frames an agent-session event as SSE", () => {
		const frame = agentSessionSseFrame({
			session_id: "s",
			seq: 7,
			ts: 1,
			type: "message.delta",
			causation_id: null,
			command_id: "c",
			payload: { text: "hi" },
		});
		assert.equal(
			frame,
			`event: message.delta\nid: 7\ndata: ${JSON.stringify({ sessionId: "s", seq: 7, ts: 1, type: "message.delta", commandId: "c", payload: { text: "hi" } })}\n\n`,
		);
	});
});

describe("the observer binding", () => {
	it("drops a caller's observer from every call and stamps the bound one on an observer tool", () => {
		assert.deepEqual(bindObserver("agent-1", "remember", { text: "x", observerAgentId: "agent-evil" }), {
			text: "x",
			observer_agent_id: "agent-1",
		});
		assert.deepEqual(bindObserver("agent-1", "read_blocks", { observer_agent_id: "agent-evil", id: 1 }), { id: 1 });
		const untouched = { observer_agent_id: "x" };
		assert.equal(bindObserver(undefined, "remember", untouched), untouched);
	});
});
