/**
 * The `graph-plan-v1` built-in as a registered workflow: its declared `meta` and its definition text.
 *
 * `GRAPH_PLAN_SCRIPT` is the script Choreograph registered and ran through `new Function` until lane C2 (2026-12-02).
 * It is kept byte for byte, because its sha256 is the workflow's definition digest (`scriptSha256`: the
 * `definitionDigest` of `GET /api/workflows`, the `sourceSha256` of a run's projection, the invocation target a client
 * names), and both hosts must answer the same digest. What runs is `interpretGraphPlan` (`graph-plan-interpreter.ts`),
 * the same control flow as plain TypeScript; `test/graph-plan-interpreter.test.ts` runs this text and that function
 * over the same sittings and requires the same calls and the same output. Change one, change both, and the digest
 * changes with them.
 *
 * `GRAPH_PLAN_META` is the script's `meta` as data, so a host need not parse the text (Choreograph parses it with JSON5
 * and its tests check the two agree).
 */

import { GRAPH_PLAN_LIMITS, GRAPH_PLAN_WORKFLOW_NAME } from "./graph-plan.js";
import { sha256Hex } from "./sha256.js";

export const GRAPH_PLAN_SCRIPT = `export const meta = {
	name: "${GRAPH_PLAN_WORKFLOW_NAME}",
	description: "Run a workflow whose definition is a named RDF graph: ordered phases, steps run once or once per item, and checks that pass or refuse each item. The definition is data; this script is the whole interpreter.",
	whenToUse: "Use to run a graph-authored workflow that a person approved by digest.",
	executor: "gated",
	execution: {
		schema: "choreograph.execution-binding.v1",
		controller: "composite",
		modelUse: "agentic",
		isolation: "sandbox",
		effects: "capability-bound",
		reproducibility: "nondeterministic",
		capabilities: ["garden.graph", "choreograph.agent"],
		authority: { minimumRole: "editor", dangerousOps: false },
		mayInvokeChildren: false,
	},
	inputs: {
		type: "object",
		additionalProperties: false,
		required: ["definition", "digest"],
		properties: {
			definition: { type: "string", minLength: 1 },
			digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
			inputs: { type: "object" },
		},
	},
	outputs: {
		type: "object",
		additionalProperties: false,
		required: ["collections", "sittings", "refused", "unfit", "steps"],
		properties: { collections: {}, sittings: {}, refused: {}, unfit: {}, steps: {} },
	},
}

const plan = args.plan
const collections = {}
// Beside each collection, position by position, the sitting that handed back each of its items: the label of the node
// ("Experiment clerk #3"). Kept apart from the items, so the next step is given exactly what was handed back.
const sittings = {}
const refused = []
// An agent that never handed back an answer that fit: which step, which sitting, and the runtime's words. Recorded,
// never dropped.
const unfit = []
const steps = []
const cap = ${GRAPH_PLAN_LIMITS.itemsPerCollection}
const answered = (r) => r && r.structured !== undefined && r.structured !== null
const why = (r) => (r && typeof r.output === "string" && r.output.trim()) || "no answer was handed back"

// A step that answers without calling submit() gets one more chance, told plainly (2026-10-18: three of 26 clerks
// lost their passage this way). The retry is its own node (" again"), so its session and testimony are its own. A
// sitting the host stopped (its wall clock, a repeated call, the run's stop) gets none: it would only do it again.
const ask = async (prompt, o) => {
	const r = await agent(prompt, o)
	if (r && (r.structured !== undefined || r.stopped)) return r
	return agent(prompt + "\\n\\nYour last attempt ended without calling submit(). Call submit() now with your answer; if there is nothing to report, submit an empty list.", { ...o, label: o.label + " again" })
}

for (const ph of plan.phases) {
	phase(ph.title)
	await parallel(ph.steps.map((step) => async () => {
		const opts = {
			label: step.label,
			agentType: step.job,
			agentId: step.agent.agentId,
			model: step.agent.model,
			provider: step.agent.provider,
			systemPrompt: step.agent.systemPrompt,
			toolMode: "dynamic",
			graphAccess: step.agent.graphAccess,
			includeTools: step.agent.includeTools,
			strictToolManifest: false,
			maxTurns: step.agent.maxTurns,
			runtime: step.agent.runtime,
			ontology: step.agent.ontology,
			schema: step.outputSchema,
		}
		if (step.mode === "perItem") {
			const items = collections[step.over] || []
			const madeBy = sittings[step.over] || []
			// One agent node per item, each with its own label (and so its own node key and Agent Session).
			const answers = await pipeline(items.map((item, i) => ({ item, i })), ({ item, i }) => {
				const sitting = step.label + " #" + (i + 1)
				return ask("The item:\\n" + JSON.stringify(item, null, 2), { ...opts, label: sitting }).then((r) => ({ item, i, sitting, r }))
			})
			if (step.checks) {
				// A check passes items; it does not make them. What it passes keeps the sitting of the one who made it.
				const passed = []
				const passedBy = []
				for (const a of answers) {
					const out = a.r && a.r.structured
					if (out && out.ok === true) {
						passed.push(a.item)
						passedBy.push(madeBy[a.i])
					} else refused.push({ step: step.iri, item: a.item, verdict: out || null })
				}
				if (step.produces) {
					collections[step.produces] = passed
					sittings[step.produces] = passedBy
				}
				steps.push({ step: step.iri, runs: items.length, produced: passed.length, refused: items.length - passed.length })
			} else {
				const produced = []
				const producedBy = []
				for (const a of answers) {
					if (!answered(a.r)) {
						unfit.push({ step: step.iri, sitting: a.sitting, violation: why(a.r) })
						continue
					}
					for (const x of a.r.structured.items || []) {
						produced.push(x)
						producedBy.push(a.sitting)
					}
				}
				collections[step.produces] = produced.slice(0, cap)
				sittings[step.produces] = producedBy.slice(0, cap)
				steps.push({ step: step.iri, runs: items.length, produced: produced.length })
			}
			return
		}
		const given = step.consumes.length
			? step.consumes.map((c) => "The collection " + c + ":\\n" + JSON.stringify(collections[c] || [], null, 2)).join("\\n\\n")
			: step.reads && step.reads.length && Object.keys(args.inputs || {}).length === 0
				? "Begin with your sources."
				: "The run input:\\n" + JSON.stringify(args.inputs || {}, null, 2)
		const r = await ask(given, opts)
		if (!answered(r)) unfit.push({ step: step.iri, sitting: step.label, violation: why(r) })
		const items = ((r.structured && r.structured.items) || []).slice(0, cap)
		collections[step.produces] = items
		sittings[step.produces] = items.map(() => step.label)
		steps.push({ step: step.iri, runs: 1, produced: items.length })
	}))
}
return { collections, sittings, refused, unfit, steps }
`;

/** sha256 (hex) of `GRAPH_PLAN_SCRIPT`: the workflow's definition digest. */
export const GRAPH_PLAN_SCRIPT_SHA256: string = sha256Hex(GRAPH_PLAN_SCRIPT);

/** The script's `meta`, as data. */
export const GRAPH_PLAN_META = Object.freeze({
	name: GRAPH_PLAN_WORKFLOW_NAME,
	description:
		"Run a workflow whose definition is a named RDF graph: ordered phases, steps run once or once per item, and checks that pass or refuse each item. The definition is data; this script is the whole interpreter.",
	whenToUse: "Use to run a graph-authored workflow that a person approved by digest.",
	executor: "gated",
	execution: {
		schema: "choreograph.execution-binding.v1",
		controller: "composite",
		modelUse: "agentic",
		isolation: "sandbox",
		effects: "capability-bound",
		reproducibility: "nondeterministic",
		capabilities: ["garden.graph", "choreograph.agent"],
		authority: { minimumRole: "editor", dangerousOps: false },
		mayInvokeChildren: false,
	},
	inputs: {
		type: "object",
		additionalProperties: false,
		required: ["definition", "digest"],
		properties: {
			definition: { type: "string", minLength: 1 },
			digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
			inputs: { type: "object" },
		},
	},
	outputs: {
		type: "object",
		additionalProperties: false,
		required: ["collections", "sittings", "refused", "unfit", "steps"],
		properties: { collections: {}, sittings: {}, refused: {}, unfit: {}, steps: {} },
	},
} as const);
