/**
 * B. The built-in graph-plan-v1: a workflow whose definition is a named RDF graph, approved by its digest.
 *
 * The definition is the reference's own pinned fixture (`fixtures/graph-plan-freud-ch1.sparql.json`, copied from
 * src/test/fixtures): its digest is pinned by the reference and by Shrubbery's browser twin, and the plan digest is
 * byte-identical across implementations (design §1.5). The cases write it into the target's graph over gardend's MCP.
 *
 * A sitting answers only through `submit()`. None of the reference's scripted models calls it (src/mock-llm.ts), so
 * on the reference every sitting is recorded unfit (`wf:Unfit`), which is what the run case checks: the run, its
 * sittings, and the RDF it writes into its run graph.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defineCases } from "../case.js";
import { ENDED, expectCodedError, expectStatus, RUN_ID, waitForRun } from "../fixtures.js";
import type { Http } from "../http.js";

const GRAPH = "contract";
const DEFINITION = "urn:sophia:wf:freud-ch1:v1";
/** The digest the reference and Shrubbery pin for this definition (src/test/graph-plan.test.ts). */
export const PINNED_DIGEST = "sha256:3d3efe3add6543d7d800941ee10559f4729e29b6d69c8416ce5c00d37dcc0b33";

const FIXTURE = JSON.parse(
	readFileSync(new URL("../fixtures/graph-plan-freud-ch1.sparql.json", import.meta.url), "utf8"),
) as {
	rows: Array<{ s: string; p: string; o: string }>;
};

/** One MCP tool call on gardend's /mcp, as the owner. */
export async function mcpTool(gardend: Http, name: string, args: Record<string, unknown>): Promise<any> {
	const reply = await gardend.post(
		"/mcp",
		{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
		{ headers: { accept: "application/json, text/event-stream" } },
	);
	assert.equal(reply.status, 200, `${name}: ${reply.text.slice(0, 300)}`);
	const message = JSON.parse(/\{[\s\S]*\}/.exec(reply.text)?.[0] ?? "{}");
	assert.ok(!message.error && !message.result?.isError, `${name}: ${reply.text.slice(0, 400)}`);
	const text = message.result?.content?.[0]?.text;
	return typeof text === "string" ? JSON.parse(text) : message.result;
}

/** Write the fixture's definition into its named graph (idempotent: RDF is a set). */
async function writeDefinition(gardend: Http): Promise<void> {
	const triples = FIXTURE.rows.map((row) => `${row.s} ${row.p} ${row.o} .`).join("\n");
	await mcpTool(gardend, "sparql_update", {
		graphId: GRAPH,
		update: `INSERT DATA { GRAPH <${DEFINITION}> {\n${triples}\n} }`,
	});
}

const runBody = (args: Record<string, unknown>) => ({
	workflow_name: "graph-plan-v1",
	graph_id: GRAPH,
	graph_owner: "user:owner",
	workflow_args: args,
});

function gardendOf(context: { gardend?: Http }): Http {
	if (!context.gardend) throw new Error("this case writes the definition through gardend's MCP");
	return context.gardend;
}

export const B_CASES = defineCases([
	{
		id: "B.graph-plan.request-faults",
		title: "graph-plan-v1 refuses a run it cannot approve: no definition 400 graph_plan_definition_missing, not an IRI 400 graph_plan_definition_invalid, no digest 400 graph_plan_digest_missing, a graph that is no plan 422 graph_plan_invalid, another digest 409 graph_plan_digest_mismatch",
		routes: ["A.workflows.run"],
		workflows: ["B.graph-plan-v1"],
		needs: ["graph", "gardend"],
		async run(context) {
			const { http } = context;
			await writeDefinition(gardendOf(context));
			expectCodedError(
				await http.post("/api/workflows/run", runBody({ digest: PINNED_DIGEST })),
				400,
				"graph_plan_definition_missing",
			);
			expectCodedError(
				await http.post("/api/workflows/run", runBody({ definition: "not an iri", digest: PINNED_DIGEST })),
				400,
				"graph_plan_definition_invalid",
			);
			expectCodedError(
				await http.post("/api/workflows/run", runBody({ definition: DEFINITION })),
				400,
				"graph_plan_digest_missing",
			);
			const invalid = expectCodedError(
				await http.post(
					"/api/workflows/run",
					runBody({ definition: "urn:sophia:wf:contract-nothing:v1", digest: PINNED_DIGEST }),
				),
				422,
				"graph_plan_invalid",
			);
			assert.ok(
				Array.isArray(invalid.details?.problems) && invalid.details.problems.length > 0,
				"the problems are named",
			);
			const other = `sha256:${"0".repeat(64)}`;
			const mismatch = expectCodedError(
				await http.post("/api/workflows/run", runBody({ definition: DEFINITION, digest: other })),
				409,
				"graph_plan_digest_mismatch",
			);
			assert.deepEqual(mismatch.details, { approved: other, actual: PINNED_DIGEST });
		},
	},
	{
		id: "B.graph-plan.run-with-sittings",
		title: "a plan authored as a client authors one (workflow_plan_create, workflow_plan_compose) and approved by its digest runs on the graph: its sitting runs and, unanswered, is retried once; the run ends failed and its run graph urn:sophia:wf:<doc>:run:<runId> records each unfit sitting as wf:Unfit",
		routes: ["A.workflows.run", "A.runs.agents", "A.runs.get"],
		workflows: ["B.graph-plan-v1"],
		needs: ["graph", "body", "gardend"],
		timeoutMs: 240_000,
		async run(context) {
			const { http } = context;
			const gardend = gardendOf(context);
			const created = await mcpTool(gardend, "workflow_plan_create", {
				graphId: GRAPH,
				title: `Contract plan ${context.runTag}`,
			});
			const documentId: string = created.documentId;
			assert.equal(typeof documentId, "string");
			const composed = await mcpTool(gardend, "workflow_plan_compose", {
				graphId: GRAPH,
				documentId,
				rationale: "the contract suite's one-step plan",
				moves: [
					{ op: "upsert_phase", id: "p1", title: "Read", order: 1 },
					{
						op: "upsert_step",
						id: "reader",
						phase: "p1",
						label: "the Reader",
						agentType: "segmenter",
						instructions: "Name one thing in this workspace.",
						mode: "once",
						produces: "notes",
						itemSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
					},
				],
			});
			assert.equal(
				composed.report?.conforms,
				true,
				`the plan conforms: ${JSON.stringify(composed.report).slice(0, 300)}`,
			);
			const definition = `urn:sophia:wf:${documentId}:draft`;
			// Approve the plan as it is: the target names its digest when another is offered.
			const unapproved = expectCodedError(
				await http.post("/api/workflows/run", runBody({ definition, digest: `sha256:${"0".repeat(64)}` })),
				409,
				"graph_plan_digest_mismatch",
			);
			const digest: string = unapproved.details.actual;
			assert.match(digest, /^sha256:[0-9a-f]{64}$/);
			const started = expectStatus(
				await http.post("/api/workflows/run", runBody({ definition, digest, inputs: {} })),
				202,
			);
			assert.match(started.runId, RUN_ID);
			const runId = started.runId;
			const done = await waitForRun(http, runId, ENDED, 200_000);
			context.log(`graph plan ${runId} ended ${done.header.status}`);
			// Every sitting ended in error (none called submit()), and a run with an errored sitting ends failed
			// (src/workflow/harness.ts); the run graph is still written.
			assert.equal(
				done.header.status,
				"failed",
				`the run: ${JSON.stringify(done.events.at(-1)?.payload).slice(0, 400)}`,
			);
			assert.deepEqual(done.events.at(-1).payload, { status: "failed" });
			const queued = done.events.filter((event) => event.type === "node_queued").map((event) => event.label);
			assert.deepEqual(
				queued,
				["the Reader", "the Reader again"],
				"the sitting, and its one retry after no submit()",
			);
			const agents = expectStatus(await http.get(`/api/workflows/runs/${runId}/agents`), 200);
			assert.equal(agents.agents.length, 2, "both sittings are the run's agent sessions");
			for (const agent of agents.agents) assert.match(agent.sessionId, /^ags_[0-9a-f]{20}$/);
			const runGraph = `urn:sophia:wf:${documentId}:run:${runId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
			const rows = await mcpTool(gardend, "sparql_query", {
				graphId: GRAPH,
				query: `PREFIX wf: <http://mnemosyne.dev/workflow#> SELECT ?u ?sitting WHERE { GRAPH <${runGraph}> { ?u a wf:Unfit ; wf:sitting ?sitting } }`,
			});
			assert.ok(
				JSON.stringify(rows).includes("the Reader"),
				`${runGraph} records the unfit sitting: ${JSON.stringify(rows).slice(0, 400)}`,
			);
		},
	},
]);
