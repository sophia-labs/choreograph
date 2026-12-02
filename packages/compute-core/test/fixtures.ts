/**
 * A small graph plan for the package's tests (and the workerd test's worker): a Reader that cuts passages (once), a
 * Clerk that makes reports from each passage (per item), and a Censor that checks each report. Its step ids are plain;
 * `oddStepIds` gives the same plan with step IRIs whose local names are long and not Workflow-safe.
 */
import { type Term, type Triple, WF } from "../src/graph-plan.js";

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const TITLE = "http://purl.org/dc/terms/title";

export const W = "urn:sophia:wf:test-plan";

const iri = (value: string): Term => ({ kind: "iri", value });
const lit = (value: string): Term => ({ kind: "literal", value });

export function planTriples(options: { stepName?: (step: string) => string } = {}): Triple[] {
	const step = (s: string) => `${W}#${options.stepName ? options.stepName(s) : s}`;
	const t = (s: string, p: string, o: Term): Triple => ({ s, p, o });
	const itemSchema = JSON.stringify({
		type: "object",
		additionalProperties: false,
		required: ["text", "score"],
		properties: { text: { type: "string" }, score: { type: "integer", minimum: 0 } },
	});
	return [
		t(W, RDF_TYPE, iri(`${WF}Workflow`)),
		t(W, `${WF}name`, lit("test-plan")),
		t(W, TITLE, lit("A test plan")),
		...[1, 2, 3].flatMap((n) => [
			t(`${W}#p${n}`, RDF_TYPE, iri(`${WF}Phase`)),
			t(`${W}#p${n}`, `${WF}partOfWorkflow`, iri(W)),
			t(`${W}#p${n}`, `${WF}order`, lit(String(n))),
			t(`${W}#p${n}`, TITLE, lit(["Cutting", "Reporting", "Checking"][n - 1])),
		]),
		t(step("reader"), RDF_TYPE, iri(`${WF}AgentNode`)),
		t(step("reader"), `${WF}inPhase`, iri(`${W}#p1`)),
		t(step("reader"), `${WF}label`, lit("the Reader")),
		t(step("reader"), `${WF}instructions`, lit("Cut the text into passages.")),
		t(step("reader"), `${WF}produces`, iri(`${W}#passages`)),
		t(step("reader"), `${WF}itemSchema`, lit(itemSchema)),
		t(step("clerk"), RDF_TYPE, iri(`${WF}AgentNode`)),
		t(step("clerk"), `${WF}inPhase`, iri(`${W}#p2`)),
		t(step("clerk"), `${WF}label`, lit("the Clerk")),
		t(step("clerk"), `${WF}instructions`, lit("Report on the passage.")),
		t(step("clerk"), `${WF}mode`, lit("perItem")),
		t(step("clerk"), `${WF}over`, iri(`${W}#passages`)),
		t(step("clerk"), `${WF}produces`, iri(`${W}#reports`)),
		t(step("clerk"), `${WF}itemSchema`, lit(itemSchema)),
		t(step("censor"), RDF_TYPE, iri(`${WF}AgentNode`)),
		t(step("censor"), `${WF}inPhase`, iri(`${W}#p3`)),
		t(step("censor"), `${WF}label`, lit("the Censor")),
		t(step("censor"), `${WF}instructions`, lit("Pass a report only if its score is even.")),
		t(step("censor"), `${WF}checks`, iri(`${W}#reports`)),
		t(step("censor"), `${WF}produces`, iri(`${W}#verified`)),
	];
}

/** Step local names a Workflow would refuse as event types: long, with characters outside its alphabet. */
export function oddStepIds(): Triple[] {
	return planTriples({ stepName: (s) => `${s}-étape-${"x".repeat(90)}` });
}
