/**
 * Model per step (2026-12-16): `wf:inferenceProvider` + `wf:inferenceModel` on a workflow or a step, a run's own
 * `inference`, and the host's workflow default, and where each one wins. Also: the egress registry's local providers
 * (llama.cpp, LM Studio) are addressable, keyless and unpriced, and Anthropic is spoken to in its own API.
 *
 * Pure: no network, no host.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { computeCost } from "../billing-pricing.js";
import {
	isLocalProvider,
	LOCAL_PROVIDER_PLACEHOLDER_KEY,
	providerApiKey,
	providerCredentialEnvNames,
	resolveProviderEntry,
} from "../provider-registry.js";
import {
	compileGraphPlan,
	GraphPlanError,
	graphPlanDigest,
	type Triple,
	triplesFromSparqlResult,
	WF,
} from "../workflow/graph-plan.js";
import {
	buildGraphPlanInputs,
	graphPlanStepUsage,
	parseGraphPlanRequest,
	resolveWorkflowInference,
	serializeGraphPlanRunTurtle,
} from "../workflow/script-graph-plan.js";

const FIXTURE = JSON.parse(
	readFileSync(new URL("./fixtures/graph-plan-freud-ch1.sparql.json", import.meta.url), "utf8"),
) as unknown;
// The digest the live run pinned on 2026-10-18 (graph-plan.test.ts): a plan that names no model must keep it.
const PINNED = "sha256:3d3efe3add6543d7d800941ee10559f4729e29b6d69c8416ce5c00d37dcc0b33";
// The same with the workflow on Qwen and its censor on Claude (2026-12-16); Shrubbery's test pins this one too.
const PINNED_WITH_MODELS = "sha256:2b312b4cf353e4041ac3a715dea85f7b4dc917cb0427d921ba416d8464e98c7d";

const W = "urn:sophia:wf:freud-ch1";
const text = (value: string) => ({ kind: "literal" as const, value });
const base = () => triplesFromSparqlResult(FIXTURE);
const names = (s: string, provider: string, model: string): Triple[] => [
	{ s, p: `${WF}inferenceProvider`, o: text(provider) },
	{ s, p: `${WF}inferenceModel`, o: text(model) },
];
const problemsOf = (triples: readonly Triple[]): readonly string[] => {
	try {
		compileGraphPlan(triples);
	} catch (error) {
		if (error instanceof GraphPlanError) return error.problems;
		throw error;
	}
	return [];
};
const HOUSE = { provider: "openrouter", model: "google/gemini-2.5-flash" } as const;
const QWEN = { provider: "llamacpp", model: "qwen3.8-27b" } as const;
const CLAUDE = { provider: "anthropic", model: "claude-opus-5-5" } as const;

function stepAgents(triples: readonly Triple[], run = HOUSE) {
	const plan = compileGraphPlan(triples);
	const digest = graphPlanDigest(plan);
	const built = buildGraphPlanInputs({
		graphId: "freud-dreams",
		graphOwnerPrincipal: "user:default",
		request: { definition: W, digest, inputs: {} },
		plan,
		digest,
		runtimeBundle: { id: "sophia-agent-runtime", digest: "0".repeat(64) },
		inference: run,
		now: 0,
	});
	const steps = (
		built.args as { plan: { phases: { steps: { id: string; agent: { provider: string; model: string } }[] }[] } }
	).plan.phases.flatMap((p) => p.steps);
	return {
		config: built.config as { provider: string; model: string },
		byStep: Object.fromEntries(steps.map((s) => [s.id, `${s.agent.provider}/${s.agent.model}`])),
	};
}

describe("graph-plan-v1: model per step", () => {
	it("a plan that names no model compiles as it did (its digest holds)", () => {
		const plan = compileGraphPlan(base());
		assert.equal(plan.inference, undefined);
		assert.equal(graphPlanDigest(plan), PINNED);
	});

	it("a named model is part of the plan, so the digest changes with it", () => {
		const plan = compileGraphPlan([...base(), ...names(`${W}#clerk`, QWEN.provider, QWEN.model)]);
		const clerk = plan.phases.flatMap((p) => p.steps).find((s) => s.id === "clerk");
		assert.deepEqual(clerk?.inference, QWEN);
		assert.notEqual(graphPlanDigest(plan), PINNED);
	});

	it("pins the same digest as Shrubbery's compiler (cell/graph-plan.ts) for a plan that names models", () => {
		// The pane approves by this digest and Choreograph refuses any other, so the two compilers must agree on it.
		const plan = compileGraphPlan([
			...base(),
			...names(W, QWEN.provider, QWEN.model),
			...names(`${W}#censor`, CLAUDE.provider, CLAUDE.model),
		]);
		assert.equal(graphPlanDigest(plan), PINNED_WITH_MODELS);
	});

	it("a step's model wins over its workflow's, which wins over the run's", () => {
		const { byStep, config } = stepAgents([
			...base(),
			...names(W, QWEN.provider, QWEN.model),
			...names(`${W}#censor`, CLAUDE.provider, CLAUDE.model),
		]);
		assert.deepEqual(byStep, {
			reader: "llamacpp/qwen3.8-27b",
			clerk: "llamacpp/qwen3.8-27b",
			censor: "anthropic/claude-opus-5-5",
		});
		assert.deepEqual(config, { ...config, provider: "llamacpp", model: "qwen3.8-27b" });
	});

	it("with no model in the plan every step runs on the run's", () => {
		const { byStep } = stepAgents(base(), QWEN);
		assert.deepEqual(new Set(Object.values(byStep)), new Set(["llamacpp/qwen3.8-27b"]));
	});

	it("refuses half a pair, an unknown provider and a model id with spaces", () => {
		assert.match(
			problemsOf([...base(), { s: `${W}#clerk`, p: `${WF}inferenceModel`, o: text("qwen") }]).join("\n"),
			/clerk names a model but no provider/,
		);
		assert.match(
			problemsOf([...base(), ...names(W, "ollama", "qwen")]).join("\n"),
			/wf:inferenceProvider is "ollama"; use one of openrouter, deepseek, lmstudio, llamacpp, anthropic/,
		);
		assert.match(
			problemsOf([...base(), ...names(`${W}#reader`, "llamacpp", "qwen 27b")]).join("\n"),
			/wf:inferenceModel "qwen 27b" is not a model id/,
		);
	});
});

describe("graph-plan-v1: the run's model", () => {
	const request = (inference?: unknown) => ({
		workflow_args: { definition: W, digest: PINNED, ...(inference === undefined ? {} : { inference }) },
	});

	it("a run may name its model", () => {
		assert.deepEqual(parseGraphPlanRequest(request(QWEN)).inference, QWEN);
		assert.equal(parseGraphPlanRequest(request()).inference, undefined);
	});

	it("refuses a run's model the egress cannot route", () => {
		assert.throws(() => parseGraphPlanRequest(request({ provider: "ollama", model: "x" })), /inference.provider/);
		assert.throws(() => parseGraphPlanRequest(request({ provider: "llamacpp", model: "" })), /inference.model/);
	});

	it("the host's workflow default: WORKFLOW_MODEL with WORKFLOW_PROVIDER, else the house voice", () => {
		assert.deepEqual(resolveWorkflowInference(HOUSE, {}), HOUSE);
		assert.deepEqual(
			resolveWorkflowInference(HOUSE, { WORKFLOW_PROVIDER: "llamacpp", WORKFLOW_MODEL: "qwen3.8-27b" }),
			QWEN,
		);
		assert.deepEqual(
			resolveWorkflowInference(HOUSE, { AGENT_LLM_PROVIDER: "llamacpp", WORKFLOW_MODEL: "qwen3.8-27b" }),
			QWEN,
		);
		assert.deepEqual(resolveWorkflowInference(HOUSE, { WORKFLOW_MODEL: "x-ai/grok-4" }), {
			provider: "openrouter",
			model: "x-ai/grok-4",
		});
		assert.throws(() => resolveWorkflowInference(HOUSE, { WORKFLOW_PROVIDER: "ollama", WORKFLOW_MODEL: "q" }));
	});
});

describe("egress registry: local providers and Anthropic", () => {
	it("llama.cpp is local, keyless, and addressed by LLAMA_BASE_URL", () => {
		const entry = resolveProviderEntry("llamacpp", {});
		assert.ok(entry);
		assert.equal(entry.baseUrl, "http://127.0.0.1:8080/v1");
		assert.equal(entry.api, "openai-completions");
		assert.equal(
			resolveProviderEntry("llamacpp", { LLAMA_BASE_URL: "http://10.0.0.5:8081/v1/" })?.baseUrl,
			"http://10.0.0.5:8081/v1",
		);
		assert.equal(providerApiKey(entry, {}), LOCAL_PROVIDER_PLACEHOLDER_KEY);
		assert.equal(isLocalProvider("llamacpp"), true);
		assert.equal(isLocalProvider("lmstudio"), true);
		assert.equal(isLocalProvider("anthropic"), false);
		assert.equal(isLocalProvider("openrouter"), false);
	});

	it("a hosted provider's address is not the environment's to change", () => {
		assert.equal(
			resolveProviderEntry("openrouter", { LLAMA_BASE_URL: "http://evil" })?.baseUrl,
			"https://openrouter.ai/api/v1",
		);
		assert.equal(resolveProviderEntry("anthropic", {})?.baseUrl, "https://api.anthropic.com");
	});

	it("Anthropic is spoken to in its Messages API, with a Console key first", () => {
		const entry = resolveProviderEntry("anthropic", {});
		assert.ok(entry);
		assert.equal(entry.api, "anthropic-messages");
		assert.equal(providerApiKey(entry, {}), undefined);
		assert.equal(providerApiKey(entry, { ANTHROPIC_API_KEY: "k1", ANTHROPIC_OAUTH_TOKEN: "t1" }), "k1");
		assert.equal(providerApiKey(entry, { ANTHROPIC_OAUTH_TOKEN: "t1" }), "t1");
	});

	it("the sandbox scrubs every credential variable, fallbacks included", () => {
		const scrubbed = providerCredentialEnvNames();
		for (const name of ["OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"]) {
			assert.ok(scrubbed.includes(name), name);
		}
	});

	it("a local model costs nothing and is never priced at the Sonnet fallback", () => {
		const cost = computeCost(
			"qwen3.8-27b",
			{ input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 },
			"llamacpp",
		);
		assert.equal(cost.totalCostMicroUsd, 0);
		assert.equal(cost.pricedDefault, false);
		assert.equal(cost.modelPriced, "llamacpp/qwen3.8-27b");
	});
});

describe("the run record names each step's model, what it spent, and who approved the run (2026-12-16)", () => {
	const wf = "urn:sophia:wf:doc-x";
	const step = `${wf}#reader`;
	const castAgents = { [step]: "agent-0123456789abcdef" };

	it("sums a run's nodes into their steps through the being each step was cast as", () => {
		const usage = graphPlanStepUsage(
			[
				{ agentId: "agent-0123456789abcdef", tokens: 100, toolCalls: 3 },
				{ agentId: "agent-0123456789abcdef", tokens: 50, toolCalls: 1 },
				{ agentId: "agent-ffffffffffffffff", tokens: 999, toolCalls: 9 },
				{ tokens: 7, toolCalls: 7 },
			],
			castAgents,
		);
		assert.deepEqual(usage, { [step]: { sittings: 2, tokens: 150, toolCalls: 4 } });
	});

	it("writes them as triples on the run and its step runs", () => {
		const turtle = serializeGraphPlanRunTurtle({
			runId: "wfr-1",
			status: "completed",
			definition: `${wf}:draft`,
			digest: "sha256:abc",
			workflow: wf,
			output: { steps: [{ step, runs: 2, produced: 5 }] },
			castAgents,
			stepInference: { [step]: { provider: "llamacpp", model: "inkling-2-mini" } },
			stepUsage: { [step]: { sittings: 2, tokens: 150, toolCalls: 4 } },
			totalTokens: 150,
			approvedBy: "user:vera",
		});
		assert.match(turtle, /wf:approvedBy "user:vera"/);
		assert.match(turtle, /a wf:GraphPlanRun [^\n]* wf:tokens 150 \./);
		assert.match(
			turtle,
			/a wf:StepRun [^\n]*wf:inferenceProvider "llamacpp" ; wf:inferenceModel "inkling-2-mini" ; wf:tokens 150 ; wf:toolCalls 4 \./,
		);
	});

	it("writes no more than before when the host knows none of it", () => {
		const turtle = serializeGraphPlanRunTurtle({
			runId: "wfr-1",
			status: "completed",
			definition: `${wf}:draft`,
			digest: "sha256:abc",
			workflow: wf,
			output: { steps: [{ step, runs: 1, produced: 1 }] },
		});
		assert.doesNotMatch(turtle, /approvedBy|inferenceModel|wf:tokens|toolCalls/);
	});
});
