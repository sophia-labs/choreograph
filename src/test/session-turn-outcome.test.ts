/**
 * A completed turn's outcome and a failed turn's code (docs/agent-session-contract.md, section 7): what a chat edge
 * reads to decide whether to speak, and how to say a failure in plain words.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { completedOutcome } from "../../packages/agent-body/src/worker.js";
import { mirrorAgentSessionEvent, turnFailureCode } from "../agent-runtime/session-event-mirror.js";
import type { AgentNodeSpec } from "../workflow/types.js";

describe("a completed turn's outcome", () => {
	it("is a reply unless the agent says otherwise", () => {
		assert.deepEqual(completedOutcome("The roof is in spring.", undefined), {
			output: "The roof is in spring.",
			outcome: "reply",
			outcomeSource: "marker",
		});
	});

	it("reads the markers when the agent ends in text, and strips them", () => {
		assert.deepEqual(completedOutcome("  <no-reply/>  ", undefined), {
			output: "",
			outcome: "no_reply",
			outcomeSource: "marker",
		});
		assert.deepEqual(completedOutcome("", undefined), { output: "", outcome: "no_reply", outcomeSource: "marker" });
		assert.deepEqual(completedOutcome("<needs-person/> Ana should choose the date.", undefined), {
			output: "Ana should choose the date.",
			outcome: "needs_person",
			outcomeSource: "marker",
		});
	});

	it("lets the done() call's outcome win over a marker quoted from the room, which never reaches the thread", () => {
		assert.deepEqual(completedOutcome('Ben wrote "<no-reply/>" above.', "reply"), {
			output: 'Ben wrote "" above.',
			outcome: "reply",
			outcomeSource: "call",
		});
		assert.deepEqual(completedOutcome("<needs-person/> later", "no_reply"), {
			output: "",
			outcome: "no_reply",
			outcomeSource: "call",
		});
	});

	it("is carried onto message.completed, a reply when an older body names none", () => {
		const spec = { model: "mock:text", provider: "openrouter" } as AgentNodeSpec;
		const event = (inner: Record<string, unknown>) =>
			mirrorAgentSessionEvent(
				{ category: "agent", type: "event", sandbox_id: "s", ts: new Date(0).toISOString(), event: inner } as never,
				spec,
			);
		assert.deepEqual(
			(
				event({ type: "done", output: "", outcome: "no_reply", outcome_source: "call", command_id: "c1" })?.payload
					.value as Record<string, unknown>
			)?.outcome,
			"no_reply",
		);
		const older = event({ type: "done", output: "hi", command_id: "c2" })?.payload.value as Record<string, unknown>;
		assert.equal(older.outcome, "reply");
		const failed = event({ type: "error", message: "model_key_missing: no model key is set up on this host" })
			?.payload.value as Record<string, unknown>;
		assert.equal(failed.code, "model_key_missing");
		const truncated = event({ type: "truncated", output: "part", turns: 24, command_id: "c3" })?.payload
			.value as Record<string, unknown>;
		assert.equal(truncated.dimension, "message_turns");
	});
});

describe("a failed turn's code", () => {
	it("is one of the closed list, from the body's own code or the failure's words", () => {
		const cases: Array<[string | undefined, string, string]> = [
			["cancelled", "Cancelled.", "cancelled"],
			[undefined, "model_key_missing: no model key is set up on this host", "model_key_missing"],
			[undefined, "agent_session_token_budget_exhausted: 900/1000 tokens used", "budget_exhausted"],
			[undefined, "Agent Session budget cannot admit another inference request", "budget_exhausted"],
			[undefined, "session_ended: agent session ended: it was cancelled", "session_ended"],
			[undefined, "this workspace does not serve read_document, which a workspace chat needs", "tool_not_served"],
			[undefined, "The model call failed.", "model_refused"],
			[undefined, "provider returned 429", "model_refused"],
			[undefined, "something else entirely", "internal"],
			["not-a-code", "something else entirely", "internal"],
		];
		for (const [named, message, code] of cases) assert.equal(turnFailureCode(named, message), code, message);
	});
});
