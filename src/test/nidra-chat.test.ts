import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentModeDigest } from "../agent-runtime/agent-mode.js";
import { validateAgentOntologyBinding } from "../agent-runtime/ontology-binding.js";
import { validateResolvedAgentRuntimeBinding } from "../agent-runtime/profile.js";
import { mintStandaloneAgentId } from "../agent-subject/agent-ontology.js";
import { applyHostCapabilityGrantPolicy } from "../capabilities/grant-gate.js";
import type { CapabilityBackend } from "../mnemosyne.js";
import "../orchestrator.js";
import { resolveBeingGeist } from "../workflow/being-geist.js";
import { compileWorkflow } from "../workflow/harness.js";
import { InvocationFault } from "../workflow/invocation.js";
import {
	buildNidraChatInputs,
	DEFAULT_NIDRA_MODEL,
	DEFAULT_NIDRA_PROVIDER,
	NIDRA_BEING_FACE,
	NIDRA_CHAT_SCRIPT,
	NIDRA_CHAT_WORKFLOW_NAME,
	NIDRA_MODE_IRI,
	NIDRA_TOOLS,
	nidraAgentIdentity,
	nidraChatHostFacts,
	nidraFence,
	nidraMaxCostUsdMicros,
	nidraSystemPrompt,
	resolveNidraInference,
} from "../workflow/nidra-chat.js";
import { listWorkflows } from "../workflow/registry.js";
import {
	builtInModeFenceForSession,
	parseWorkspaceChatRequest,
	readWorkspaceChatHostContext,
	WORKSPACE_WRITER_MODE_IRI,
} from "../workflow/workspace-chat.js";

/**
 * Nidra (`nidra-chat-v1`): one being per home graph, with its own tools, memory and routing, riding the workspace
 * chat's session machinery. Real compile, real bindings, the real registry; no mocks.
 */

const OWNER = "user:owner";
const GRAPH = "nidra";
const BUNDLE = { id: "sophia-agent-runtime", digest: "a".repeat(64) };
const LIVE = [...NIDRA_TOOLS, "read_document", "write_document", "sparql_update", "emporium_write"];

function inputs(overrides: Partial<Parameters<typeof buildNidraChatInputs>[0]> = {}) {
	return buildNidraChatInputs({
		graphId: GRAPH,
		graphOwnerPrincipal: OWNER,
		request: parseWorkspaceChatRequest({
			trigger: { kind: "message", text: "How many tracks does each media type have?" },
		}),
		runtimeBundle: BUNDLE,
		role: "owner",
		liveTools: LIVE,
		now: 1_000,
		...overrides,
	});
}

describe("the being", () => {
	it("is one id per owner and home graph, the same in every conversation, and its own memory witness", () => {
		const identity = nidraAgentIdentity(OWNER, GRAPH);
		assert.equal(identity.agentId, mintStandaloneAgentId({ name: `nidra:${OWNER}/${GRAPH}` }));
		assert.match(identity.agentId, /^agent-[0-9a-f]{16}$/);
		assert.equal(identity.agentUri, `urn:sophia:agent:${identity.agentId}`);
		assert.notEqual(nidraAgentIdentity(OWNER, "other").agentId, identity.agentId);
		const first = inputs();
		const second = inputs({ now: 2_000 });
		assert.equal(first.config.agentId, identity.agentId);
		assert.equal(second.config.agentId, identity.agentId);
		const ontology = first.config.ontology!;
		validateAgentOntologyBinding(ontology);
		validateResolvedAgentRuntimeBinding(first.config.runtime!);
		assert.equal(ontology.subject.observerId, identity.agentId);
		const geist = resolveBeingGeist(ontology.objects.geist);
		assert.equal(geist?.memory, `urn:mnemosyne:local:graph:${GRAPH}:projection:memory:agent:${identity.agentId}`);
		assert.equal(geist?.observer, identity.agentId);
		assert.equal(ontology.objects.agent.objectId, identity.agentUri);
	});

	it("is handed exactly its tools, the live ones, and nothing that writes documents or raw RDF", () => {
		const built = inputs();
		const tools = built.config.includeTools!;
		assert.deepEqual([...tools].sort(), [...NIDRA_TOOLS].sort());
		for (const forbidden of ["write_document", "sparql_update", "emporium_write", "read_document"])
			assert.ok(!tools.includes(forbidden), forbidden);
		for (const tool of ["nidra_ask", "nidra_certify", "find", "sparql_query", "recall", "remember", "music", "sing"])
			assert.ok(tools.includes(tool), tool);
		const fewer = inputs({ liveTools: ["nidra_ask", "find"] });
		assert.deepEqual([...fewer.config.includeTools!].sort(), ["find", "nidra_ask"]);
		assert.throws(
			() => inputs({ liveTools: ["find", "sparql_query"] }),
			(error: unknown) =>
				error instanceof InvocationFault && error.code === "nidra_tools_unavailable" && error.status === 503,
		);
	});

	it("is for owners and editors: a viewer is refused before any run exists", () => {
		assert.throws(
			() => inputs({ role: "viewer" }),
			(error: unknown) => error instanceof InvocationFault && error.code === "workflow_role_insufficient",
		);
		assert.equal(inputs({ role: "editor" }).config.agentId, nidraAgentIdentity(OWNER, GRAPH).agentId);
	});

	it("says in its prompt who it is and what its tools are for, naming only tools it has", () => {
		const prompt = nidraSystemPrompt({
			graphId: GRAPH,
			model: "m",
			tools: ["nidra_ask", "recall"],
			agentId: "agent-0123456789abcdef",
		});
		assert.match(prompt, /You are Nidra/);
		assert.match(prompt, /agent-0123456789abcdef/);
		assert.match(prompt, /`nidra_ask`/);
		assert.doesNotMatch(prompt, /nidra_certify/);
		assert.doesNotMatch(prompt, /`remember` it/);
	});
});

describe("its mode", () => {
	it("is re-derived from code when a session wakes, and a pinned digest this host does not define is refused", () => {
		const fence = nidraFence(GRAPH);
		const found = builtInModeFenceForSession({ iri: NIDRA_MODE_IRI, digest: fence.digest }, GRAPH);
		assert.ok(found && "fence" in found);
		assert.equal(found.fence.digest, agentModeDigest(fence.mode));
		const stale = builtInModeFenceForSession({ iri: NIDRA_MODE_IRI, digest: "0".repeat(64) }, GRAPH);
		assert.deepEqual(stale, { mismatch: true });
		assert.ok(builtInModeFenceForSession({ iri: WORKSPACE_WRITER_MODE_IRI, digest: "x" }, GRAPH));
	});

	it("rides the workspace chat's host context, so the grant gate is Nidra's fence", async () => {
		const host = readWorkspaceChatHostContext(inputs().hostContext);
		assert.ok(host);
		assert.equal(host.mode.mode.iri, NIDRA_MODE_IRI);
		assert.equal(host.mode.mode.access, "write");
		assert.equal(host.mode.mode.graphScope.length, 1);
		const calls: string[] = [];
		const backend: CapabilityBackend = {
			capabilityName: "mnemosyne",
			accessLevel: "rw",
			async callTool(tool) {
				calls.push(tool);
				return { ok: true, tool };
			},
			async listTools() {
				return LIVE.map((name) => ({ name, destructive: name === "write_document" || name === "sparql_update" }));
			},
			async close() {},
		};
		const gated = applyHostCapabilityGrantPolicy(new Map([["mnemosyne", backend]]), {
			exactTools: { mnemosyne: [...host.tools] },
			mode: nidraFence(GRAPH),
		}).get("mnemosyne")!;
		assert.deepEqual((await gated.listTools()).map((tool) => tool.name).sort(), [...NIDRA_TOOLS].sort());
		await gated.callTool("nidra_ask", { question: "How many genres are there?" });
		await assert.rejects(() => gated.callTool("write_document", { document_id: "x", content: "y" }));
		await assert.rejects(() => gated.callTool("sparql_update", { update: "CLEAR ALL" }));
		assert.deepEqual(calls, ["nidra_ask"]);
	});
});

describe("its routing", () => {
	it("defaults to DeepSeek v4 Pro on the deepseek egress, and the host may name another", () => {
		assert.deepEqual(resolveNidraInference({}), { provider: DEFAULT_NIDRA_PROVIDER, model: DEFAULT_NIDRA_MODEL });
		assert.deepEqual(
			resolveNidraInference({
				CHOREOGRAPH_NIDRA_PROVIDER: "openrouter",
				CHOREOGRAPH_NIDRA_MODEL: "deepseek/deepseek-v4-pro",
			}),
			{
				provider: "openrouter",
				model: "deepseek/deepseek-v4-pro",
			},
		);
		assert.equal(inputs().config.provider, "deepseek");
		assert.throws(
			() => inputs({ inference: { provider: "nowhere", model: "x" } }),
			(error: unknown) => error instanceof InvocationFault && error.code === "nidra_provider_unknown",
		);
	});

	it("says which egress and whether its key is set, and never the key", () => {
		const secret = ["sk", "fixture", "never", "a", "real", "key"].join("-");
		const facts = nidraChatHostFacts({ DEEPSEEK_API_KEY: secret, MNEMOSYNE_GRAPH_OWNER: OWNER });
		assert.equal(facts.routing.provider, "deepseek");
		assert.equal(facts.routing.keyEnv, "DEEPSEEK_API_KEY");
		assert.equal(facts.routing.keyConfigured, true);
		assert.equal(facts.routing.baseUrl, "https://api.deepseek.com");
		assert.ok(!JSON.stringify(facts).includes(secret));
		assert.equal(nidraChatHostFacts({}).routing.keyConfigured, false);
		assert.equal(facts.being.agentId, nidraAgentIdentity(OWNER, GRAPH).agentId);
		assert.equal(facts.being.label, "Nidra");
		assert.equal(facts.being.face, NIDRA_BEING_FACE);
		assert.equal(nidraMaxCostUsdMicros(undefined), 5_000_000);
		assert.equal(nidraMaxCostUsdMicros("2.5"), 2_500_000);
	});
});

describe("the workflow", () => {
	it("compiles, is registered with its host facts, and its pilot is the headed session the chat surface resolves", () => {
		const compiled = compileWorkflow(NIDRA_CHAT_SCRIPT);
		assert.equal(compiled.meta.name, NIDRA_CHAT_WORKFLOW_NAME);
		assert.match(NIDRA_CHAT_SCRIPT, /label: "pilot-headed"/);
		const entry = listWorkflows().find((workflow) => workflow.name === NIDRA_CHAT_WORKFLOW_NAME) as
			| ({ host?: { being?: { label?: string }; routing?: { provider?: string } } } & Record<string, unknown>)
			| undefined;
		assert.ok(entry, "registered");
		assert.equal(entry.host?.being?.label, "Nidra");
		assert.equal(typeof entry.host?.routing?.provider, "string");
	});
});
