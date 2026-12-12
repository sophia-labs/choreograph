import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { GraphWriter } from "../workflow/graph-writer.js";
import { InvocationFault } from "../workflow/invocation.js";
import { loadApprovedGraphPlan } from "../workflow/script-graph-plan.js";
import { CellRdfStore } from "./cell-rdf-store.js";

// The live path of the result envelope: script-graph-plan asks `sparql_query` for the definition and reads the
// answer (W3C bindings inside an MCP result) through the shared reader. The cell is a real Oxigraph store
// answering in gardend's shape; the definition is the one a live gardend returned on 2026-10-18.
const DEFINITION = "urn:sophia:wf:freud-ch1:v1";
const PINNED = "sha256:3d3efe3add6543d7d800941ee10559f4729e29b6d69c8416ce5c00d37dcc0b33";

interface Term {
	type: string;
	value: string;
	datatype?: string;
	"xml:lang"?: string;
}

function nt(term: Term): string {
	if (term.type === "uri") return `<${term.value}>`;
	if (term.type === "bnode") return `_:${term.value}`;
	const text = JSON.stringify(term.value);
	if (term["xml:lang"]) return `${text}@${term["xml:lang"]}`;
	return term.datatype ? `${text}^^<${term.datatype}>` : text;
}

function seededCell(): CellRdfStore {
	const fixture = JSON.parse(
		readFileSync(new URL("./fixtures/graph-plan-freud-ch1.sparql.json", import.meta.url), "utf8"),
	) as { results: { bindings: Array<Record<"s" | "p" | "o", Term>> } };
	const triples = fixture.results.bindings.map((row) => `${nt(row.s)} ${nt(row.p)} ${nt(row.o)} .`).join("\n");
	const cell = new CellRdfStore();
	cell.updateRaw(`INSERT DATA { GRAPH <${DEFINITION}> { ${triples} } }`);
	return cell;
}

function graphOver(cell: CellRdfStore): GraphWriter {
	return { sparqlQuery: async (_graphId: string, query: string) => cell.query(query) } as unknown as GraphWriter;
}

describe("script-graph-plan reads the definition through the shared sparql_query reader", () => {
	it("loads the approved plan from a W3C-bindings answer wrapped as an MCP result", async () => {
		const { plan, digest } = await loadApprovedGraphPlan({
			graph: graphOver(seededCell()),
			graphId: "freud-dreams",
			request: { definition: DEFINITION, digest: PINNED, inputs: {} },
		});
		assert.equal(digest, PINNED);
		assert.equal(plan.name, "freud-ch1");
	});

	it("refuses with graph_plan_digest_mismatch when the approved digest is not the definition's", async () => {
		await assert.rejects(
			loadApprovedGraphPlan({
				graph: graphOver(seededCell()),
				graphId: "freud-dreams",
				request: { definition: DEFINITION, digest: "sha256:0", inputs: {} },
			}),
			(error: unknown) => error instanceof InvocationFault && error.code === "graph_plan_digest_mismatch",
		);
	});

	it("refuses a definition graph that answers nothing as invalid, not as an empty plan", async () => {
		await assert.rejects(
			loadApprovedGraphPlan({
				graph: graphOver(new CellRdfStore()),
				graphId: "freud-dreams",
				request: { definition: DEFINITION, digest: PINNED, inputs: {} },
			}),
			(error: unknown) => error instanceof InvocationFault && error.code === "graph_plan_invalid",
		);
	});
});
