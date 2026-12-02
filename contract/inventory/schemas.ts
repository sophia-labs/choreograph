/**
 * The reference's schema ids, classified: the source of `contract/schemas.json`.
 *
 * Every distinct quoted `choreograph.*.vN` / `sophia.*.vN` id in the reference's `src/` is read (172 at
 * `compute-contract-v1`), with where it is defined (the first non-test file that declares it, else its first
 * appearance). Each id is classified by the first rule below that matches it; an id no rule matches fails the build,
 * so a new schema id in the reference cannot go unclassified.
 *
 * The rules follow the design's §1.1 "Schemas": the wire-visible ids are class 1; the prime, checkpoint,
 * materialization, capsule and overlay families are class 3; the ids of a class-2 surface are class 2 with it.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ContractClass, Family } from "./routes.js";

export interface SchemaRule {
	readonly test: RegExp;
	readonly class: ContractClass;
	readonly family: Family;
	readonly why: string;
}

/** First match wins: the specific rules come before the family-wide ones. */
export const SCHEMA_RULES: readonly SchemaRule[] = [
	// Test-only ids: fixtures and receipts of the reference's own test arcs.
	{
		test: /^(choreograph\.arc-f4-live-receipt|sophia\.arc-f6-phanes-driver-receipt|sophia\.pricing-host-test)\.v\d+$/,
		class: 3,
		family: "N",
		why: "a test arc's own receipt or fixture; no route carries it",
	},
	// Class 3 by the design's rule: prime, checkpoint, materialization, capsule, overlay.
	{
		test: /(^|[.-])(prime|checkpoint|materialization|capsule|overlay)([.-]|$)/,
		class: 3,
		family: "N",
		why: "the prime, checkpoint, materialization, capsule and overlay families are internal (design §1.1, §1.5 'free to change')",
	},
	// A. Workflows and runs.
	{
		test: /^choreograph\.(invocation-envelope|invocation-receipt|execution-binding|workflow-beat-decision)\.v\d+$/,
		class: 1,
		family: "A",
		why: "the invocation envelope, receipt, execution binding and beat decision are the run contract (design §1.5)",
	},
	{
		test: /^sophia\.graph-plan\.v\d+$/,
		class: 1,
		family: "B",
		why: "the graph-plan grammar and digest are byte-identical across implementations (design §1.5)",
	},
	// C. Agent sessions (the body→host inference request is the body wire, class 3).
	{
		test: /^choreograph\.agent-session-inference-request\.v\d+$/,
		class: 3,
		family: "N",
		why: "the body's inference request to its host: the body wire protocol",
	},
	{
		test: /^choreograph\.agent-session-[a-z-]+\.v\d+$/,
		class: 1,
		family: "C",
		why: "the agent-session family (lifecycle, document, collab, control, goal, budget, schedule, child, command, event, outcome) is on the wire of family C",
	},
	{
		test: /^sophia\.agent-session-semantic-event\.v\d+$/,
		class: 1,
		family: "C",
		why: "a session's events mirrored into the graph: RDF a session writes",
	},
	// D. Notebooks.
	{
		test: /^(sophia\.notebook|sophia\.hosted-notebook-run|choreograph\.notebook-projection)\.v\d+$/,
		class: 1,
		family: "D",
		why: "the notebook, the hosted run and the projection are what the notebook MCP tools answer",
	},
	// F. Account.
	{
		test: /^(choreograph\.chat-models|sophia\.credit-history|sophia\.usage-explorer|sophia\.rate-card)\.v\d+$/,
		class: 1,
		family: "F",
		why: "account reads: chat models, credit history, usage explorer, rate cards",
	},
	{
		test: /^sophia\.chat-seed\.v\d+$/,
		class: 2,
		family: "F",
		why: "chat seeds are class 2 (deprecate, superseded by ride's `continues`)",
	},
	{
		test: /^sophia\.(credit-adjustment-batch|credit-adjustment-plan|credit-lift-plan|credit-lift)\.v\d+$/,
		class: 3,
		family: "N",
		why: "the operator's billing CLI (src/billing-adjust-cli.ts): plans and batches it signs, no route serves them",
	},
	{
		test: /^(choreograph\.openrouter-api-key|choreograph\.provider-credential\.owner|choreograph\.openrouter-model-endpoints|choreograph\.chat-model-health)\.v\d+$/,
		class: 3,
		family: "N",
		why: "stored records and snapshots behind the account routes (a stored key, a hash domain, catalogue and health snapshots)",
	},
	// J. Effects: the mechanism is class 1, the five house lanes class 2.
	{
		test: /^sophia\.(proposed-effect|effect-receipt|effect-receipt-batch)\.v\d+$/,
		class: 1,
		family: "J",
		why: "the effect-lane mechanism: proposed effect, receipt (design §1.1 J)",
	},
	{
		test: /^sophia\.((build|github|site|scratch|platform-release)-effect-completion|build-receipt|scratch-cell-receipt|platform-realization|platform-realization-receipt|choreograph\.release-artifact)\.v\d+$/,
		class: 2,
		family: "J",
		why: "the five house effect lanes (site, build, GitHub, platform release, scratch) are class 2, deprecate",
	},
	// Grants, toolbelts, meaningful objects and agent bindings.
	{
		test: /^sophia\.(agent-toolbelt-grant|granted-toolbelt)\.v\d+$/,
		class: 1,
		family: "C",
		why: "the toolbelt grant a person gives a being (design §1.1 'the toolbelt grant')",
	},
	{
		test: /^sophia\.meaningful-object-(ref|collection|testimony)\.v\d+$/,
		class: 1,
		family: "C",
		why: "meaningful-object refs are wire-visible (design §1.1, §1.5)",
	},
	{
		test: /^sophia\.(agent-ontology-binding|agent-prompt-binding|agent-prompt-snapshot)\.v\d+$/,
		class: 1,
		family: "C",
		why: "the agent bindings: the same plan step mints the same being everywhere (design §1.5)",
	},
	// B. Built-in workflows' inputs and outputs.
	{
		test: /^sophia\.(domain-agent-definition|domain-agent-host-context|domain-verdict|domain-result-effect-binding|domain-source-turn|domain-trigger-consent|domain-agent-activity-failure|workspace-chat-host-context)\.v\d+$/,
		class: 1,
		family: "B",
		why: "inputs and outputs of the class-1 built-ins domain-agent-activity-loop-v1 and workspace-chat-v1",
	},
	{
		test: /^sophia\.(hoja\.[a-z-]+|browser-evidence-beat|evaluation\.visual-verdict)\.v\d+$/,
		class: 2,
		family: "B",
		why: "the hoja swarm with its /evidence is class 2, deprecate",
	},
	// I. The evolution plane.
	{
		test: /^sophia\.(agent-embodiment|embodiment-activation|embodiment-candidate|evolution-proposal|promotion-decision|rollback-decision|agent-evaluation-policy|extension-evaluation-suite|extension-verification-run|harness-[a-z-]+|candidate-workspace-[a-z]+|change-set|patch-set|source-snapshot|source-composition|code-workspace|final-worker-prompt-receipt)\.v\d+$/,
		class: 2,
		family: "I",
		why: "the evolution plane (embodiments, candidates, promotion, rollback, the harness and its workspaces) is class 2, deprecate",
	},
	{
		test: /^choreograph\.git-workspace-record\.v\d+$/,
		class: 2,
		family: "I",
		why: "the evolution plane's git workspaces",
	},
	// N. Phanes (goes with the Phanes decision) and the remaining internals.
	{
		test: /^sophia\.(phanes-domain-trigger|discord-capability-call|discord-capability-scope|privacy-bound-discord-message|privacy-epoch-retirement-receipt|privacy-epoch-retirement-request|privacy-runtime-run-binding|dataset-epoch)\.v\d+$/,
		class: 3,
		family: "N",
		why: "Phanes's Unix-socket API and its privacy epochs (design §1.1 N)",
	},
	{
		test: /^(choreograph\.(canonical-json|compute-cell|agent-runtime-binding)|sophia\.(content-ref|content-authority-binding|agent-tool-manifest|effective-toolbelt|agent-world-toolbelt|service\.battery-result|service\.scenario|deletion-receipt))\.v\d+$/,
		class: 3,
		family: "N",
		why: "host internals: canonical JSON, compute cells, runtime bindings, the content store, tool manifests, the service battery, tool-target receipts",
	},
];

export interface SchemaEntry {
	readonly id: string;
	readonly class: ContractClass;
	readonly family: Family;
	/** `path:line` of its definition (a non-test file that declares it), else its first appearance. */
	readonly definedAt: string;
	/** Every file that names it, relative to the repository root. */
	readonly files: number;
	/** Only the reference's tests name it. */
	readonly testOnly: boolean;
	readonly why: string;
}

const ID = /["']((?:choreograph|sophia)\.[a-z0-9][a-z0-9.-]*\.v[0-9]+)["']/g;

export function readSchemaIds(root: string): Map<string, { at: string[]; definedAt?: string }> {
	const found = new Map<string, { at: string[]; definedAt?: string }>();
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) {
				if (name !== "node_modules") walk(path);
				continue;
			}
			const text = readFileSync(path, "utf8");
			const lines = text.split("\n");
			lines.forEach((line, index) => {
				for (const match of line.matchAll(ID)) {
					const id = match[1];
					const where = `${relative(root, path)}:${index + 1}`;
					const entry = found.get(id) ?? { at: [] };
					entry.at.push(where);
					const declares = /\b(const|export const)\s+[A-Z0-9_]+\s*=/.test(line) || /schema:\s*["'`]/.test(line);
					if (!entry.definedAt && declares && !where.startsWith("src/test/")) entry.definedAt = where;
					found.set(id, entry);
				}
			});
		}
	};
	walk(join(root, "src"));
	return found;
}

export function classifySchemas(root: string): SchemaEntry[] {
	const entries: SchemaEntry[] = [];
	const unclassified: string[] = [];
	for (const [id, seen] of [...readSchemaIds(root)].sort(([a], [b]) => a.localeCompare(b))) {
		const rule = SCHEMA_RULES.find((candidate) => candidate.test.test(id));
		if (!rule) {
			unclassified.push(id);
			continue;
		}
		const nonTest = seen.at.filter((where) => !where.startsWith("src/test/"));
		entries.push({
			id,
			class: rule.class,
			family: rule.family,
			definedAt: seen.definedAt ?? nonTest[0] ?? seen.at[0],
			files: new Set(seen.at.map((where) => where.slice(0, where.lastIndexOf(":")))).size,
			testOnly: nonTest.length === 0,
			why: rule.why,
		});
	}
	if (unclassified.length > 0) {
		throw new Error(
			`schema ids no rule classifies (add a rule in contract/inventory/schemas.ts):\n  ${unclassified.join("\n  ")}`,
		);
	}
	return entries;
}
