/**
 * `pnpm contract:inventory` — check `contract/routes.json` and `contract/schemas.json` against the reference.
 * `pnpm contract:inventory --write` — regenerate them from `routes.ts` and `schemas.ts`.
 *
 * Checks (all of them fail the command):
 * - the reference's `src/` is the tagged reference (`git diff compute-contract-v1 -- src` is empty);
 * - every path matcher in the reference's routers is named by a route of `routes.ts`, and every matcher a route
 *   names is in the reference's source (so a route the reference serves cannot be missing from the inventory);
 * - every schema id in the reference's source is classified;
 * - route ids are unique, and each (server, method, path) appears once;
 * - the committed JSON files equal what this generates (unless `--write`).
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readReferenceAtoms } from "./reference.js";
import { ROUTES, TOOLS, WORKFLOWS } from "./routes.js";
import { classifySchemas, SCHEMA_RULES } from "./schemas.js";

export const CONTRACT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(CONTRACT_DIR, "..");
export const REFERENCE_TAG = "compute-contract-v1";

function referenceCommit(): string {
	return execFileSync("git", ["rev-list", "-n", "1", REFERENCE_TAG], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

function referenceSourceDrift(): string {
	return execFileSync("git", ["diff", "--stat", REFERENCE_TAG, "--", "src"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	}).trim();
}

export function buildRoutesDocument() {
	const counts = {
		routes: ROUTES.length,
		byClass: {} as Record<string, number>,
		byFamily: {} as Record<string, number>,
	};
	for (const route of ROUTES) {
		counts.byClass[route.class] = (counts.byClass[route.class] ?? 0) + 1;
		counts.byFamily[route.family] = (counts.byFamily[route.family] ?? 0) + 1;
	}
	return {
		schema: "sophia.compute-contract-routes.v1",
		about: "Every route of the Sophia Compute API (design: plans/2026-11-11-cloud-4/design/compute-on-cloudflare.md §1.1), generated from contract/inventory/routes.ts and checked against the reference's routers by `pnpm contract:inventory`. Class 1 = contract; 2 = proposed deprecation (disposition = Vera's ruling of 2026-12-01); 3 = internal.",
		reference: { repo: "sophia-labs/choreograph", tag: REFERENCE_TAG, commit: referenceCommit() },
		counts,
		routes: ROUTES,
		workflows: WORKFLOWS,
		tools: TOOLS,
	};
}

export function buildSchemasDocument() {
	const schemas = classifySchemas(REPO_ROOT);
	const byClass: Record<string, number> = {};
	for (const entry of schemas) byClass[entry.class] = (byClass[entry.class] ?? 0) + 1;
	return {
		schema: "sophia.compute-contract-schemas.v1",
		about: "Every distinct quoted choreograph.*.vN / sophia.*.vN id in the reference's src/, classified by contract/inventory/schemas.ts (first matching rule). Class 1 ids are wire-visible contract; a shape change mints a new id (…v2) served beside the old one through a deprecation window (design §6.2).",
		reference: { repo: "sophia-labs/choreograph", tag: REFERENCE_TAG, commit: referenceCommit() },
		counts: { ids: schemas.length, byClass },
		rules: SCHEMA_RULES.map((rule) => ({
			pattern: rule.test.source,
			class: rule.class,
			family: rule.family,
			why: rule.why,
		})),
		schemas,
	};
}

function check(): string[] {
	const problems: string[] = [];
	const drift = referenceSourceDrift();
	if (drift) problems.push(`the reference's src/ differs from ${REFERENCE_TAG}:\n${drift}`);

	const ids = new Set<string>();
	const keys = new Set<string>();
	for (const route of ROUTES) {
		if (ids.has(route.id)) problems.push(`duplicate route id ${route.id}`);
		ids.add(route.id);
		const key = `${route.server} ${route.method} ${route.path}`;
		if (keys.has(key)) problems.push(`duplicate route ${key}`);
		keys.add(key);
		const sourced =
			route.server === "choreograph" || route.server === "choreograph-unix" || route.server === "browser-service";
		if (sourced && !route.matcher && !route.new)
			problems.push(`${route.id}: a ${route.server} route needs its matcher`);
		if (route.new && route.matcher)
			problems.push(`${route.id}: a route new in the contract has no reference matcher`);
		if (route.class === 2 && !route.disposition) problems.push(`${route.id}: a class-2 route needs its disposition`);
	}

	const atoms = readReferenceAtoms(REPO_ROOT);
	const named = new Set(ROUTES.filter((route) => route.matcher).map((route) => `${route.server} ${route.matcher}`));
	for (const atom of atoms) {
		if (!named.has(`${atom.server} ${atom.matcher}`)) {
			problems.push(`the reference matches ${atom.matcher} (${atom.server}, ${atom.at}) but no route names it`);
		}
	}
	const inSource = new Set(atoms.map((atom) => `${atom.server} ${atom.matcher}`));
	for (const route of ROUTES) {
		if (route.matcher && !inSource.has(`${route.server} ${route.matcher}`)) {
			problems.push(
				`${route.id} names ${route.matcher}, which the reference's ${route.server} router does not have`,
			);
		}
	}
	return problems;
}

const stable = (value: unknown) => `${JSON.stringify(value, null, "\t")}\n`;

function main() {
	const write = process.argv.includes("--write");
	const problems = check();
	const outputs = [
		{ file: join(CONTRACT_DIR, "routes.json"), text: stable(buildRoutesDocument()) },
		{ file: join(CONTRACT_DIR, "schemas.json"), text: stable(buildSchemasDocument()) },
	];
	for (const output of outputs) {
		if (write) {
			writeFileSync(output.file, output.text);
			continue;
		}
		let committed = "";
		try {
			committed = readFileSync(output.file, "utf8");
		} catch {
			// absent: reported below
		}
		if (committed !== output.text) {
			problems.push(`${output.file} is stale or absent: run \`pnpm contract:inventory --write\``);
		}
	}
	const routes = buildRoutesDocument();
	const schemas = buildSchemasDocument();
	console.log(
		`inventory: ${routes.counts.routes} routes (class 1: ${routes.counts.byClass[1] ?? 0}, class 2: ${routes.counts.byClass[2] ?? 0}, class 3: ${routes.counts.byClass[3] ?? 0}), ${WORKFLOWS.length} workflow targets, ${schemas.counts.ids} schema ids (class 1: ${schemas.counts.byClass[1] ?? 0}, class 2: ${schemas.counts.byClass[2] ?? 0}, class 3: ${schemas.counts.byClass[3] ?? 0})`,
	);
	console.log(
		`reference: ${REFERENCE_TAG} = ${routes.reference.commit}; ${readReferenceAtoms(REPO_ROOT).length} router matchers read`,
	);
	if (problems.length > 0) {
		console.error(`\n${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
		process.exitCode = 1;
	} else {
		console.log(
			write ? "written: routes.json, schemas.json" : "ok: routes.json and schemas.json match the reference",
		);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
