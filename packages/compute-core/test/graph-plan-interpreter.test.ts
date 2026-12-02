import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	GRAPH_PLAN_AGAIN_WORDS,
	graphPlanSittingKey,
	interpretGraphPlan,
	isWorkflowSafeName,
	type RunnableGraphPlan,
} from "../src/index.js";
import { oddStepIds, planTriples, W } from "./fixtures.js";
import { runnablePlan, runScenario } from "./scenario.js";

describe("interpretGraphPlan on an in-memory host", () => {
	it("runs the phases in order, retries an answer without submit once, checks each item, and folds the output", async () => {
		const result = await runScenario(planTriples());
		assert.deepEqual(result.output.collections, {
			[`${W}#passages`]: [
				{ text: "p1", score: 1 },
				{ text: "p2", score: 2 },
				{ text: "p3", score: 3 },
			],
			[`${W}#reports`]: [
				{ text: "report of p1", score: 3 },
				{ text: "report of p2", score: 6 },
				{ text: "report of p3", score: 9 },
			],
			[`${W}#verified`]: [{ text: "report of p2", score: 6 }],
		});
		assert.deepEqual(
			result.output.sittings[`${W}#verified`],
			["the Clerk #2"],
			"an item keeps its sitting, not the retry's label",
		);
		assert.deepEqual(result.output.unfit, []);
		assert.deepEqual(
			result.output.refused.map((r) => (r.verdict as { reason?: string }).reason),
			["odd", "odd"],
		);
		assert.deepEqual(
			result.output.steps.map((s) => [s.step.split("#")[1], s.runs, s.produced, s.refused]),
			[
				["reader", 1, 3, undefined],
				["clerk", 3, 3, undefined],
				["censor", 3, 1, 2],
			],
		);
		// The Reader's "2" was refused by strict submit validation, so it was asked again, told why.
		assert.equal(result.refusedSubmits.length, 1);
		assert.match(result.refusedSubmits[0], /^the Reader: \/items\/1\/score must be integer/);
		const again = result.sittings.filter((s) => s.attempt === 2);
		assert.deepEqual(
			again.map((s) => s.label),
			["the Reader again", "the Clerk #2 again"],
		);
		for (const s of again) assert.ok(s.prompt.endsWith(GRAPH_PLAN_AGAIN_WORDS));
		// The journal: run, three phases, two events per sitting, the end; seq without gaps.
		assert.deepEqual(
			result.events.map((e) => e.seq),
			result.events.map((_, i) => i),
		);
		assert.equal(result.events.filter((e) => e.type === "phase_entered").length, 3);
		assert.equal(result.events.filter((e) => e.type === "node_started").length, result.sittings.length);
		assert.equal(result.telemetry.filter((t) => t?.type === "phase.entered").length, 3);
	});

	it("records an agent that never handed back an answer that fit, and gives a stopped sitting no second chance", async () => {
		const plan = runnablePlan(planTriples());
		const asked: string[] = [];
		const output = await interpretGraphPlan(
			{
				enterPhase() {},
				async sit(sitting) {
					asked.push(sitting.options.label);
					if (sitting.options.label === "the Reader") {
						return {
							structured: {
								items: [
									{ text: "a", score: 2 },
									{ text: "b", score: 4 },
								],
							},
						};
					}
					if (sitting.options.label.startsWith("the Clerk #1")) return { output: "  " };
					if (sitting.options.label === "the Clerk #2")
						return { stopped: "Stopped by owner.", output: "Stopped by owner." };
					return { structured: { ok: true } };
				},
			},
			{ plan, inputs: {} },
		);
		assert.deepEqual(output.unfit, [
			{ step: `${W}#clerk`, sitting: "the Clerk #1", violation: "no answer was handed back" },
			{ step: `${W}#clerk`, sitting: "the Clerk #2", violation: "Stopped by owner." },
		]);
		assert.ok(asked.includes("the Clerk #1 again"));
		assert.ok(!asked.includes("the Clerk #2 again"), "a stopped sitting is not asked again");
		assert.deepEqual(output.collections[`${W}#reports`], []);
	});

	it("bounds the sittings of a step when asked, and the output does not change", async () => {
		const unbounded = await runScenario(planTriples());
		const bounded = await runScenario(planTriples(), 1);
		assert.equal(unbounded.maxInFlight, 3);
		assert.equal(bounded.maxInFlight, 1);
		assert.deepEqual(bounded.output.collections, unbounded.output.collections);
		assert.deepEqual(bounded.output.sittings, unbounded.output.sittings);
		assert.deepEqual(bounded.output.refused, unbounded.output.refused);
		await assert.rejects(() => runScenario(planTriples(), 0), /concurrency must be a whole number/);
	});

	it("gives every sitting a key unique in the run and an event type a Workflow accepts, even for long step ids", async () => {
		const result = await runScenario(oddStepIds());
		assert.ok(result.sittings.length >= 8);
		assert.equal(new Set(result.sittings.map((s) => s.key)).size, result.sittings.length);
		assert.equal(new Set(result.sittings.map((s) => s.eventType)).size, result.sittings.length);
		for (const s of result.sittings) assert.ok(isWorkflowSafeName(s.eventType), s.eventType);
		const plain = graphPlanSittingKey({ phaseIndex: 2, stepId: "clerk", item: 0, attempt: 1 });
		assert.deepEqual(plain, { key: "2:clerk:0:1", eventType: "sit-2-0-1-clerk" });
		const long = graphPlanSittingKey({ phaseIndex: 2, stepId: "c".repeat(120), item: 0, attempt: 2 });
		assert.equal(long.eventType.length, 100);
		assert.match(long.eventType, /^sit-2-0-2-c+-[0-9a-f]{16}$/);
	});

	it("propagates what a sitting throws (a pause or a stop is the host's to handle)", async () => {
		const plan: RunnableGraphPlan = runnablePlan(planTriples());
		const paused = Object.assign(new Error("paused"), { code: "workflow_paused" });
		await assert.rejects(
			interpretGraphPlan(
				{
					enterPhase() {},
					async sit() {
						throw paused;
					},
				},
				{ plan },
			),
			(error) => error === paused,
		);
	});
});
