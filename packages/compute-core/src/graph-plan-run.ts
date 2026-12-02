/**
 * The host half of a graph-plan run that does not depend on the host: the request, the approved plan read through a
 * graph port, the prompt each step's being is given, the trusted host facts, and the run's testimony written into its
 * own named graph through a graph port.
 *
 * Moved from Choreograph's `src/workflow/script-graph-plan.ts` into `compute-core` (lane C2, 2026-12-02) unchanged but
 * for the ports: `GraphPlanReader` (one `sparqlQuery`) and `GraphPlanRecordWriter` (gardend's `workflow_run_record`
 * when the cell has it, else `sparqlUpdate`) in place of Choreograph's MCP `GraphWriter`, which satisfies both.
 * `buildGraphPlanInputs` (the agent bindings) stays in Choreograph for now; see the README.
 */

import { beingMemoryPromptLines } from "./being-geist.js";
import { CANONICAL_AGENT_ID, mintAgentUri } from "./being-ids.js";
import { InvocationFault } from "./faults.js";
import {
	assertIri,
	compileGraphPlan,
	definitionQuery,
	GraphPlanError,
	type GraphPlanSourceV1,
	type GraphPlanStepV1,
	type GraphPlanV1,
	graphPlanDigest,
	localId,
	triplesFromSparqlResult,
	WF,
} from "./graph-plan.js";

/** How a host reads a definition graph: gardend's `sparql_query`, answered in any shape `triplesFromSparqlResult` reads. */
export interface GraphPlanReader {
	sparqlQuery(graphId: string, sparql: string): Promise<unknown>;
}

/** How a host writes a run's testimony into its graph. */
export interface GraphPlanRecordWriter {
	sparqlUpdate(graphId: string, sparql: string): Promise<void>;
	/** gardend's `workflow_run_record`: the testimony as Turtle, with only document-write scope. */
	recordWorkflowRun?(
		graphId: string,
		run: { readonly documentId: string; readonly runId: string; readonly turtle: string },
	): Promise<void>;
}

/** What `finalizeGraphPlanRun` reads of a finished run. */
export interface GraphPlanFinishedRun {
	readonly runId: string;
	readonly status: string;
	readonly output?: unknown;
}

export interface GraphPlanRequestV1 {
	readonly definition: string;
	readonly digest: string;
	readonly inputs: Record<string, unknown>;
}

export function parseGraphPlanRequest(body: unknown): GraphPlanRequestV1 {
	const record = isRecord(body) ? body : {};
	const source = isRecord(record.workflow_args) ? record.workflow_args : record;
	const definition = typeof source.definition === "string" ? source.definition.trim() : "";
	const digest = typeof source.digest === "string" ? source.digest.trim() : "";
	if (!definition)
		throw new InvocationFault("graph_plan_definition_missing", "name the definition graph (definition)", 400);
	try {
		assertIri(definition, "definition");
	} catch (error) {
		throw new InvocationFault("graph_plan_definition_invalid", (error as Error).message, 400);
	}
	if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
		throw new InvocationFault(
			"graph_plan_digest_missing",
			"name the digest of the plan you approved (digest: sha256:…); a graph plan never runs unapproved",
			400,
		);
	}
	const inputs = isRecord(source.inputs) ? source.inputs : {};
	return { definition, digest, inputs };
}

/** Read and compile the definition graph; refuse unless it compiles to exactly the approved digest. */
export async function loadApprovedGraphPlan(input: {
	readonly graph: GraphPlanReader;
	readonly graphId: string;
	readonly request: GraphPlanRequestV1;
}): Promise<{ plan: GraphPlanV1; digest: string }> {
	const raw = await input.graph.sparqlQuery(input.graphId, definitionQuery(input.request.definition));
	let plan: GraphPlanV1;
	try {
		plan = compileGraphPlan(triplesFromSparqlResult(raw));
	} catch (error) {
		if (error instanceof GraphPlanError) {
			throw new InvocationFault("graph_plan_invalid", error.message, 422, { problems: error.problems });
		}
		throw error;
	}
	const digest = graphPlanDigest(plan);
	if (digest !== input.request.digest) {
		throw new InvocationFault(
			"graph_plan_digest_mismatch",
			"the definition changed since it was approved: approve the plan as it is now",
			409,
			{ approved: input.request.digest, actual: digest },
		);
	}
	return { plan, digest };
}

export function graphPlanStepSystemPrompt(plan: GraphPlanV1, step: GraphPlanStepV1, tools: readonly string[]): string {
	const lines = [
		`You are ${step.label} (${step.job}), one step of the workflow "${plan.title}" in this workspace.`,
		"",
		"Your instructions:",
		step.instructions,
		"",
	];
	const sources = (step.reads ?? [])
		.map((iri) => plan.sources?.find((source) => source.iri === iri))
		.filter((source): source is GraphPlanSourceV1 => source !== undefined);
	if (sources.length > 0) {
		lines.push(
			"You read:",
			...sources.map((source) => `- ${source.label}: ${sourceWords(source)}.`),
			"Read it with your tools; your instructions may call it by name.",
			"",
		);
	}
	if (step.checks) {
		lines.push(
			"You check one item at a time. Answer ok: true only if the item meets your instructions exactly; otherwise ok: false, a short reason, and, where it helps, the nearest thing that would be right.",
		);
	} else if (step.mode === "perItem") {
		lines.push(
			"You are given one item. Answer with the items you produce from it (an empty list if there are none).",
		);
	} else {
		lines.push("Answer with the items you produce.");
	}
	if (step.itemClass && !step.checks) lines.push(`Each item you hand back is ${withArticle(itemClassName(step))}.`);
	lines.push(
		"You may read and search this workspace with your tools. You do not write to it; the host records what you answer.",
		...beingMemoryPromptLines(tools),
		"When you have your answer, call submit() with it. That call is your only answer: never reply in plain text, and do not stop without calling submit().",
	);
	return lines.join("\n");
}

/**
 * What a class-bound step's items are called: the class's label when the plan carries one (its derived schema's
 * `title`), else the class IRI's fragment ("DreamReport").
 */
function itemClassName(step: GraphPlanStepV1): string {
	const title = step.itemSchema?.title;
	if (typeof title === "string" && title.trim() && title.length <= 120 && !/[\r\n]/.test(title)) return title.trim();
	const iri = step.itemClass ?? "";
	const hash = iri.lastIndexOf("#");
	return (hash >= 0 ? iri.slice(hash + 1) : "") || localId(iri);
}

function withArticle(name: string): string {
	return `${/^(?!uni|use|usu|eu|one)[aeiou]/i.test(name) ? "an" : "a"} ${name}`;
}

/** Where a source is, in the words a step is given: a document, or a run of its blocks. */
export function sourceWords(source: GraphPlanSourceV1): string {
	const range =
		source.fromBlock && source.toBlock
			? `, from block ${source.fromBlock} through block ${source.toBlock}`
			: source.fromBlock
				? `, from block ${source.fromBlock} to its end`
				: source.toBlock
					? `, from its beginning through block ${source.toBlock}`
					: "";
	return `document ${source.documentId}${range}`;
}

/** The trusted host facts of a graph-plan run (never from the script's args): its home graph and approved plan. */
export function readGraphPlanHostContext(
	value: unknown,
):
	| { readonly graphId: string; readonly definition: string; readonly digest: string; readonly workflow: string }
	| undefined {
	const host = isRecord(value) && isRecord(value.graphPlan) ? value.graphPlan : undefined;
	if (!host) return undefined;
	const { graphId, definition, digest, workflow } = host;
	if (
		typeof graphId !== "string" ||
		typeof definition !== "string" ||
		typeof digest !== "string" ||
		typeof workflow !== "string"
	) {
		return undefined;
	}
	return { graphId, definition, digest, workflow };
}

/** The run's own named graph: what each step produced and what each check refused, as testimony of this run. */
export function graphPlanRunGraphIri(workflowIri: string, runId: string): string {
	return `${workflowIri}:run:${runId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export interface GraphPlanRunTestimony {
	readonly runId: string;
	readonly status: string;
	readonly definition: string;
	readonly digest: string;
	readonly workflow: string;
	readonly output: unknown;
	/** The being the host cast for each step, by step IRI (`buildGraphPlanInputs`'s host context). */
	readonly castAgents?: Readonly<Record<string, string>>;
}

/** The run's testimony as a SPARQL update into its own named graph (for a cell that grants `sparql_update`). */
export function serializeGraphPlanRun(input: GraphPlanRunTestimony): string {
	const { runGraph, triples } = graphPlanRunTriples(input);
	return `PREFIX wf: <${WF}>\nINSERT DATA { GRAPH <${runGraph}> {\n${triples.join("\n")}\n} }`;
}

/**
 * The same testimony as Turtle, for gardend's `workflow_run_record`, which writes it into the run graph with only
 * document-write scope (a self-hosted gardend gives Compute a member token, which may not `sparql_update`).
 */
export function serializeGraphPlanRunTurtle(input: GraphPlanRunTestimony): string {
	return `@prefix wf: <${WF}> .\n${graphPlanRunTriples(input).triples.join("\n")}\n`;
}

/** An IRI that may stand between angle brackets in Turtle and SPARQL. */
const IRI = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|\\^`]+$/;

function graphPlanRunTriples(input: GraphPlanRunTestimony): { runGraph: string; triples: string[] } {
	const runGraph = graphPlanRunGraphIri(input.workflow, input.runId);
	const run = `<${runGraph}#run>`;
	const out = isRecord(input.output) ? input.output : {};
	const triples: string[] = [
		`${run} a wf:GraphPlanRun ; wf:runId ${lit(input.runId)} ; wf:status ${lit(input.status)} ; wf:definition <${input.definition}> ; wf:definitionDigest ${lit(input.digest)} ; wf:workflow <${input.workflow}> .`,
	];
	const collections = isRecord(out.collections) ? out.collections : {};
	const sittings = isRecord(out.sittings) ? out.sittings : {};
	let n = 0;
	for (const [collection, items] of Object.entries(collections)) {
		if (!Array.isArray(items)) continue;
		const madeBy = sittings[collection];
		items.forEach((item, position) => {
			n += 1;
			const sitting = Array.isArray(madeBy) && typeof madeBy[position] === "string" ? madeBy[position] : undefined;
			triples.push(
				`<${runGraph}#item-${n}> a wf:Item ; wf:partOfRun ${run} ; wf:inCollection <${collection}> ; wf:position ${position} ; wf:json ${lit(JSON.stringify(item))}${sitting ? ` ; wf:sitting ${lit(sitting)}` : ""} .`,
			);
		});
	}
	const refused = Array.isArray(out.refused) ? out.refused : [];
	refused.forEach((r, i) => {
		const rec = isRecord(r) ? r : {};
		const step = typeof rec.step === "string" ? rec.step : "";
		triples.push(
			`<${runGraph}#refused-${i + 1}> a wf:Refusal ; wf:partOfRun ${run} ;${step ? ` wf:checkedBy <${step}> ;` : ""} wf:json ${lit(JSON.stringify(rec.item ?? null))} ; wf:verdict ${lit(JSON.stringify(rec.verdict ?? null))} .`,
		);
	});
	const unfit = Array.isArray(out.unfit) ? out.unfit : [];
	unfit.forEach((u, i) => {
		const rec = isRecord(u) ? u : {};
		const step = typeof rec.step === "string" && IRI.test(rec.step) ? rec.step : undefined;
		const violation =
			typeof rec.violation === "string" && rec.violation.trim() ? rec.violation : "no answer was handed back";
		triples.push(
			`<${runGraph}#unfit-${i + 1}> a wf:Unfit ; wf:partOfRun ${run}${step ? ` ; wf:step <${step}>` : ""}${typeof rec.sitting === "string" ? ` ; wf:sitting ${lit(rec.sitting)}` : ""} ; wf:violation ${lit(violation)} .`,
		);
	});
	const steps = Array.isArray(out.steps) ? out.steps : [];
	steps.forEach((s, i) => {
		const rec = isRecord(s) ? s : {};
		if (typeof rec.step !== "string") return;
		const agentId = input.castAgents?.[rec.step];
		const cast = agentId && CANONICAL_AGENT_ID.test(agentId) ? ` ; wf:castAgent <${mintAgentUri(agentId)}>` : "";
		triples.push(
			`<${runGraph}#step-${i + 1}> a wf:StepRun ; wf:partOfRun ${run} ; wf:step <${rec.step}> ; wf:runs ${Number(rec.runs) || 0} ; wf:produced ${Number(rec.produced) || 0}${rec.refused !== undefined ? ` ; wf:refused ${Number(rec.refused) || 0}` : ""}${cast} .`,
		);
	});
	return { runGraph, triples };
}

export async function finalizeGraphPlanRun(
	run: GraphPlanFinishedRun,
	ctx: { graph: GraphPlanRecordWriter; graphId: string; inputs: { readonly hostContext?: unknown } },
): Promise<void> {
	const host =
		isRecord(ctx.inputs.hostContext) && isRecord(ctx.inputs.hostContext.graphPlan)
			? ctx.inputs.hostContext.graphPlan
			: undefined;
	if (
		!host ||
		typeof host.workflow !== "string" ||
		typeof host.definition !== "string" ||
		typeof host.digest !== "string"
	)
		return;
	const castAgents = isRecord(host.castAgents)
		? Object.fromEntries(
				Object.entries(host.castAgents).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			)
		: {};
	const testimony: GraphPlanRunTestimony = {
		runId: run.runId,
		status: String(run.status),
		definition: host.definition,
		digest: host.digest,
		workflow: host.workflow,
		output: run.output,
		castAgents,
	};
	// gardend's own tool first: it needs only document-write scope, which a self-hosted Compute holds. A cell without
	// the tool (older than 2026-10-20) still takes the update, when this host may make one.
	const documentId = host.workflow.startsWith(WORKFLOW_IRI_PREFIX)
		? host.workflow.slice(WORKFLOW_IRI_PREFIX.length)
		: "";
	if (ctx.graph.recordWorkflowRun && /^[A-Za-z0-9_-]{1,128}$/.test(documentId)) {
		try {
			await ctx.graph.recordWorkflowRun(ctx.graphId, {
				documentId,
				runId: run.runId,
				turtle: serializeGraphPlanRunTurtle(testimony),
			});
			return;
		} catch (recordError) {
			try {
				await ctx.graph.sparqlUpdate(ctx.graphId, serializeGraphPlanRun(testimony));
				return;
			} catch (updateError) {
				throw new Error(
					`the run's results could not be written to its graph: workflow_run_record: ${errorText(recordError)}; sparql_update: ${errorText(updateError)}`,
				);
			}
		}
	}
	await ctx.graph.sparqlUpdate(ctx.graphId, serializeGraphPlanRun(testimony));
}

/** A workflow document's IRI is this prefix and its document id (gardend's `workflow_plan_create`). */
const WORKFLOW_IRI_PREFIX = "urn:sophia:wf:";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A SPARQL string literal: JSON's escaping is valid SPARQL ECHAR/UCHAR. */
function lit(value: string): string {
	return JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
