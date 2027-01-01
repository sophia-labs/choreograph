/**
 * Small contexts for steps (2026-12-16): a board digest on local Qwen spent most of a 32k window on tool schemas,
 * searches and re-reads, then thought for 12,000 tokens and ran out of room before it answered. So:
 *   1. the host reads a plan's sources before the run and gives each step them in full;
 *   2. a step whose sources are all given has no graph tools (submit is its only call);
 *   3. a step on a local model thinks within a budget, which the egress hands llama.cpp.
 *
 * Pure: no network, no host.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { validateResolvedAgentRuntimeBinding } from "../agent-runtime/profile.js";
import type { HostedMnemosyneProxy } from "../mnemosyne.js";
import { withLlamaReasoningBudget } from "../openrouter.js";
import {
	compileGraphPlan,
	type GraphPlanV1,
	graphPlanDigest,
	triplesFromSparqlResult,
} from "../workflow/graph-plan.js";
import { makeHostedGraphWriter } from "../workflow/graph-writer.js";
import {
	buildGraphPlanInputs,
	GRAPH_PLAN_LOCAL_REASONING_TOKENS,
	graphPlanLocalReasoningTokens,
	readGraphPlanSources,
} from "../workflow/script-graph-plan.js";

const FREUD: GraphPlanV1 = compileGraphPlan(
	triplesFromSparqlResult(
		JSON.parse(readFileSync(new URL("./fixtures/graph-plan-freud-ch1.sparql.json", import.meta.url), "utf8")),
	),
);
// The Freud plan with its first step reading a source (the fixture predates sources).
const source = { iri: `${FREUD.workflow}#chapter`, id: "chapter", label: "the chapter", documentId: "chapter-1" };
const PLAN: GraphPlanV1 = {
	...FREUD,
	sources: [source],
	phases: FREUD.phases.map((phase, i) => ({
		...phase,
		steps: phase.steps.map((step, j) => (i === 0 && j === 0 ? { ...step, reads: [source.iri] } : step)),
	})),
};
const QWEN = { provider: "llamacpp", model: "qwen3.8-27b" } as const;
const HOUSE = { provider: "openrouter", model: "google/gemini-2.5-flash" } as const;

type BuiltStep = {
	id: string;
	reads?: string[];
	agent: {
		systemPrompt: string;
		includeTools: string[];
		sourcesInline: boolean;
		runtime: { constraints: { maxReasoningTokensPerCall?: number } };
	};
};

function build(sourceTexts?: Map<string, string>, inference: { provider: string; model: string } = QWEN) {
	const built = buildGraphPlanInputs({
		graphId: "freud-dreams",
		graphOwnerPrincipal: "user:default",
		request: { definition: PLAN.workflow, digest: graphPlanDigest(PLAN), inputs: {} },
		plan: PLAN,
		digest: graphPlanDigest(PLAN),
		runtimeBundle: { id: "sophia-agent-runtime", digest: "0".repeat(64) },
		inference,
		...(sourceTexts ? { sourceTexts } : {}),
		localReasoningTokens: 2048,
		now: 0,
	});
	return (built.args as { plan: { phases: { steps: BuiltStep[] }[] } }).plan.phases.flatMap((p) => p.steps);
}

describe("graph-plan-v1: small contexts", () => {
	it("a step given its sources has them in its prompt and no graph tools", () => {
		const steps = build(new Map([[source.iri, "THE PASSAGE ITSELF"]]));
		const reader = steps.find((s) => s.reads?.length && s.reads.every((iri) => iri === source.iri));
		assert.ok(reader);
		assert.equal(reader.agent.sourcesInline, true);
		assert.deepEqual(reader.agent.includeTools, []);
		assert.match(reader.agent.systemPrompt, /THE PASSAGE ITSELF/);
		assert.doesNotMatch(reader.agent.systemPrompt, /Read it with your tools/);
	});

	it("a step whose sources were not read keeps its tools and is told to read them", () => {
		const steps = build();
		const reader = steps.find((s) => s.reads?.length);
		assert.ok(reader);
		assert.equal(reader.agent.sourcesInline, false);
		assert.ok(reader.agent.includeTools.length > 0);
		assert.match(reader.agent.systemPrompt, /Read it with your tools/);
	});

	it("a step on a local model thinks within a budget; one on a hosted model is left alone", () => {
		for (const step of build(undefined, QWEN)) {
			assert.equal(step.agent.runtime.constraints.maxReasoningTokensPerCall, 2048);
			validateResolvedAgentRuntimeBinding(step.agent.runtime as never);
			// The being's binding names the profile its runtime carries (a mismatch refuses the run).
			assert.deepEqual(
				(step.agent as unknown as { ontology: { objects: { runtimeProfile: unknown } } }).ontology.objects
					.runtimeProfile,
				(step.agent.runtime as unknown as { profileRef: unknown }).profileRef,
			);
		}
		for (const step of build(undefined, HOUSE)) {
			assert.equal(step.agent.runtime.constraints.maxReasoningTokensPerCall, undefined);
		}
	});

	it("the budget comes from the environment: 0 off, unbounded none, default otherwise", () => {
		assert.equal(graphPlanLocalReasoningTokens(undefined), GRAPH_PLAN_LOCAL_REASONING_TOKENS);
		assert.equal(graphPlanLocalReasoningTokens("0"), 0);
		assert.equal(graphPlanLocalReasoningTokens("4096"), 4096);
		assert.equal(graphPlanLocalReasoningTokens("unbounded"), undefined);
		assert.equal(graphPlanLocalReasoningTokens("lots"), GRAPH_PLAN_LOCAL_REASONING_TOKENS);
	});

	it("llama.cpp gets the budget in its own terms", () => {
		assert.deepEqual(withLlamaReasoningBudget({ model: "q", chat_template_kwargs: { x: 1 } }, 0), {
			model: "q",
			chat_template_kwargs: { x: 1, enable_thinking: false },
		});
		assert.deepEqual(withLlamaReasoningBudget({ model: "q" }, 2048), {
			model: "q",
			chat_template_kwargs: { enable_thinking: true },
			thinking_budget_tokens: 2048,
		});
	});

	it("the host reads sources within a budget, by block range, and leaves out what it cannot read", async () => {
		const blocks = [
			{ blockId: "b1", text: "one" },
			{ blockId: "b2", text: "two" },
			{ blockId: "b3", text: "three" },
		];
		const plan = {
			...PLAN,
			sources: [
				{ iri: "urn:s#whole", id: "whole", label: "whole", documentId: "d1" },
				{ iri: "urn:s#range", id: "range", label: "range", documentId: "d1", fromBlock: "b2", toBlock: "b3" },
				{ iri: "urn:s#gone", id: "gone", label: "gone", documentId: "missing" },
				{ iri: "urn:s#big", id: "big", label: "big", documentId: "big" },
			],
		} as GraphPlanV1;
		const graph = {
			async readDocument(_g: string, documentId: string) {
				if (documentId === "missing") throw new Error("no such document");
				const text = documentId === "big" ? "x".repeat(500) : "# Whole\n\none two three";
				return { graphId: "g", documentId, documentUri: "", format: "markdown" as const, text, blocks };
			},
		};
		const texts = await readGraphPlanSources(graph, "g", plan, 100);
		assert.equal(texts.get("urn:s#whole"), "# Whole\n\none two three");
		assert.equal(texts.get("urn:s#range"), "two\n\nthree");
		assert.equal(texts.has("urn:s#gone"), false);
		assert.equal(texts.has("urn:s#big"), false);
	});

	it("a refusal the cell answers as a result is not given to a step as its source", async () => {
		// The writer over a cell that answers as MCP tools may: an error result whose text says why.
		const proxy = {
			callTool: async () => ({ isError: true, content: [{ type: "text", text: "document 'chapter-1' not found" }] }),
		} as unknown as HostedMnemosyneProxy;
		const texts = await readGraphPlanSources(makeHostedGraphWriter(proxy), "g", PLAN);
		assert.equal(texts.size, 0);
	});
});
