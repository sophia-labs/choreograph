/**
 * One reader for gardend's `sparql_query` answer: W3C SPARQL 1.1 Query Results JSON
 * (`{resultType:"solutions", head:{vars}, results:{bindings:[{var:{type,value,datatype?,"xml:lang"?}}]}}`),
 * possibly wrapped as an MCP CallToolResult (`structuredContent`, a JSON text part, or `result`).
 * Every consumer of query rows reads terms through here; none re-parses N-Triples strings.
 */

export type SparqlTermType = "uri" | "literal" | "bnode" | "triple";

export interface SparqlTerm {
	readonly type: SparqlTermType;
	readonly value: string;
	readonly datatype?: string;
	readonly "xml:lang"?: string;
}

export type SparqlBinding = Readonly<Record<string, SparqlTerm>>;

export interface SparqlSolutions {
	readonly resultType: string | undefined;
	readonly vars: readonly string[];
	readonly bindings: readonly SparqlBinding[];
	readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True for `{type, value}` with a SPARQL term type. */
export function isSparqlTerm(value: unknown): value is SparqlTerm {
	return (
		isRecord(value) &&
		typeof value.value === "string" &&
		(value.type === "uri" || value.type === "literal" || value.type === "bnode" || value.type === "triple")
	);
}

/** The lexical value of a term (IRI, literal text, blank-node label); undefined when it is not a term. */
export function termValue(term: unknown): string | undefined {
	return isSparqlTerm(term) && term.value.length > 0 ? term.value : undefined;
}

/** The IRI of a `uri` term. */
export function termIri(term: unknown): string | undefined {
	return isSparqlTerm(term) && term.type === "uri" ? term.value : undefined;
}

/** The text of a `literal` term. */
export function termLiteral(term: unknown): string | undefined {
	return isSparqlTerm(term) && term.type === "literal" ? term.value : undefined;
}

/**
 * Find the SELECT answer inside whatever the caller holds: the answer itself, or an MCP result around it.
 * Returns undefined when it is not a solutions answer.
 */
export function sparqlSolutions(value: unknown): SparqlSolutions | undefined {
	if (!isRecord(value)) return undefined;
	const results = value.results;
	if (isRecord(results) && Array.isArray(results.bindings)) {
		const head = isRecord(value.head) ? value.head : {};
		return {
			resultType: typeof value.resultType === "string" ? value.resultType : undefined,
			vars: Array.isArray(head.vars) ? head.vars.filter((v): v is string => typeof v === "string") : [],
			bindings: results.bindings.filter(isRecord) as SparqlBinding[],
			warnings: Array.isArray(value.warnings)
				? value.warnings.filter((w): w is string => typeof w === "string")
				: [],
		};
	}
	for (const key of ["structuredContent", "result"] as const) {
		if (value[key] !== undefined) {
			const inner = sparqlSolutions(value[key]);
			if (inner) return inner;
		}
	}
	if (Array.isArray(value.content)) {
		for (const part of value.content) {
			if (!isRecord(part) || typeof part.text !== "string") continue;
			try {
				const inner = sparqlSolutions(JSON.parse(part.text) as unknown);
				if (inner) return inner;
			} catch {
				// not JSON; keep looking
			}
		}
	}
	return undefined;
}
