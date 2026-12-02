/**
 * `pnpm contract` — the Sophia Compute conformance suite.
 *
 *   pnpm contract                          every target (the reference runs; the others say why they skip), whole gate
 *   pnpm contract --target reference       one target
 *   pnpm contract --families A,K           only these families' cases, and the gate narrowed to them
 *   pnpm contract --case runs.pause,K.     only cases whose id contains one of these
 *   pnpm contract --known other.json       another known.json (the mutants use this)
 *   pnpm contract --gate                   the coverage gate alone (no target is started)
 *   pnpm contract --list                   the cases, with the routes each covers
 *   pnpm contract --report out.json        also write the results as JSON
 *   pnpm contract --keep                   keep the reference's data directory (its path is printed)
 *
 * Exit status is non-zero when a case fails, a known difference passes unexpectedly, or the gate finds a class-1
 * route without a case.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CONTRACT_DIR, REFERENCE_TAG, REPO_ROOT } from "../inventory/build.js";
import { type Case, SkipCase } from "./case.js";
import { ALL_CASES } from "./cases/index.js";
import { coverageGate, type Inventory, validateCaseReferences } from "./coverage.js";
import { openDifference, readKnown, setNormaliseKeys } from "./known.js";
import { startTarget, TARGET_NAMES, type TargetName } from "./targets.js";

let schedulableCount = 0;

/** The target running now, so a signal (Ctrl-C, a timeout's SIGTERM) stops what the suite started before it exits. */
let liveSession: TargetSessionLike | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		const session = liveSession;
		liveSession = undefined;
		console.error(`\n${signal}: stopping the target the suite started`);
		void (session ? session.stop() : Promise.resolve()).finally(() => process.exit(130));
	});
}

type Outcome = "pass" | "fail" | "skip" | "known" | "unexpected-pass";

interface CaseResult {
	readonly target: string;
	readonly case: string;
	readonly outcome: Outcome;
	readonly ms: number;
	readonly detail?: string;
}

function argValue(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const familyOf = (testCase: Case) => testCase.id.slice(0, testCase.id.indexOf("."));

async function runCase(testCase: Case, session: TargetSessionLike, target: string, runTag: string): Promise<void> {
	const timeoutMs = testCase.timeoutMs ?? 60_000;
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			testCase.run({
				http: session.http,
				...(session.gardend ? { gardend: session.gardend } : {}),
				...(session.ride ? { ride: session.ride } : {}),
				...(session.openSchedulableSession
					? { openSchedulableSession: () => session.openSchedulableSession!(`${runTag}-${++schedulableCount}`) }
					: {}),
				target,
				runTag,
				has: (need) => session.provides.has(need),
				log: (message) => console.log(`        · ${message}`),
			}),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

type TargetSessionLike = Extract<Awaited<ReturnType<typeof startTarget>>, { session: unknown }>["session"];

async function main() {
	const inventory = JSON.parse(readFileSync(join(CONTRACT_DIR, "routes.json"), "utf8")) as Inventory;
	const knownArg = argValue("--known");
	const known = readKnown(knownArg ? dirname(knownArg) : CONTRACT_DIR, knownArg ? basename(knownArg) : undefined);
	setNormaliseKeys(known.normalise.keys);
	const familiesArg = argValue("--families");
	const families = familiesArg ? new Set(familiesArg.split(",").map((family) => family.trim())) : undefined;
	const caseFilter = argValue("--case");
	const targetArg = argValue("--target") ?? "all";
	const targets: TargetName[] = targetArg === "all" ? [...TARGET_NAMES] : (targetArg.split(",") as TargetName[]);
	for (const target of targets) {
		if (!TARGET_NAMES.includes(target))
			throw new Error(`unknown target ${target}; one of ${TARGET_NAMES.join(", ")}`);
	}

	const problems = validateCaseReferences(ALL_CASES, inventory);
	if (problems.length > 0) throw new Error(`the cases do not match routes.json:\n- ${problems.join("\n- ")}`);

	const caseFilters = caseFilter
		?.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
	const selected = ALL_CASES.filter(
		(testCase) =>
			(!families || families.has(familyOf(testCase))) &&
			(!caseFilters || caseFilters.some((part) => testCase.id.includes(part))),
	);

	if (process.argv.includes("--list")) {
		for (const testCase of selected) {
			console.log(
				`${testCase.id}\n    ${testCase.title}\n    routes: ${testCase.routes.join(", ") || "-"}${testCase.needs?.length ? `\n    needs: ${testCase.needs.join(", ")}` : ""}`,
			);
		}
		return;
	}

	const results: CaseResult[] = [];
	const targetNotes: Array<{ target: string; describe?: string; skipped?: string }> = [];
	const gateOnly = process.argv.includes("--gate");
	if (!gateOnly) {
		const runTag = Date.now().toString(36);
		for (const target of targets) {
			console.log(`\n▶ target ${target}`);
			let start: Awaited<ReturnType<typeof startTarget>>;
			try {
				start = await startTarget(target, {
					repoRoot: REPO_ROOT,
					referenceTag: REFERENCE_TAG,
					keep: process.argv.includes("--keep"),
					log: (message) => console.log(`  ${message}`),
				});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				console.log(`  FAILED TO START: ${detail}`);
				for (const testCase of selected)
					results.push({
						target,
						case: testCase.id,
						outcome: "fail",
						ms: 0,
						detail: `target did not start: ${detail.split("\n")[0]}`,
					});
				targetNotes.push({ target, skipped: `failed to start: ${detail.split("\n")[0]}` });
				continue;
			}
			if ("skip" in start) {
				console.log(`  skipped: ${start.skip}`);
				targetNotes.push({ target, skipped: start.skip });
				continue;
			}
			const { session } = start;
			liveSession = session;
			targetNotes.push({ target, describe: session.describe });
			console.log(`  ${session.describe}`);
			try {
				for (const testCase of selected) {
					const missing = (testCase.needs ?? []).filter((need) => !session.provides.has(need));
					if (missing.length > 0) {
						const detail = `needs ${missing.join(", ")}, which ${target} does not provide`;
						results.push({ target, case: testCase.id, outcome: "skip", ms: 0, detail });
						console.log(`  skip  ${testCase.id}  (${detail})`);
						continue;
					}
					const started = Date.now();
					let outcome: Outcome = "pass";
					let detail: string | undefined;
					try {
						await runCase(testCase, session, target, runTag);
					} catch (error) {
						if (error instanceof SkipCase) {
							outcome = "skip";
							detail = error.reason;
						} else {
							outcome = "fail";
							detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
						}
					}
					const difference = openDifference(known, target, testCase.id);
					if (difference && outcome === "fail") {
						outcome = "known";
						detail = `${difference.reason} [known.json, ${difference.date}] — observed: ${detail?.split("\n")[0]}`;
					} else if (difference && outcome === "pass") {
						outcome = "unexpected-pass";
						detail = `known.json says this fails on ${target} (${difference.date}); it passed: close the entry`;
					}
					const ms = Date.now() - started;
					results.push({ target, case: testCase.id, outcome, ms, detail });
					console.log(`  ${outcome.padEnd(5)} ${testCase.id}  (${(ms / 1000).toFixed(1)} s)`);
					if (outcome === "fail" || outcome === "unexpected-pass") {
						console.log(`        ${detail?.split("\n").slice(0, 8).join("\n        ")}`);
					} else if ((outcome === "known" || outcome === "skip") && detail) {
						console.log(`        ${detail.split("\n")[0]}`);
					}
				}
				if (results.some((result) => result.target === target && result.outcome === "fail")) {
					console.log(`\n  ${target}'s log, last lines:\n${session.logTail(25).replace(/^/gm, "    | ")}`);
				}
			} finally {
				if (liveSession === session) {
					liveSession = undefined;
					await session.stop();
				}
			}
		}
	}

	const gate = coverageGate(ALL_CASES, inventory, families);
	const count = (outcome: Outcome) => results.filter((result) => result.outcome === outcome).length;
	console.log("\n── summary");
	for (const note of targetNotes)
		console.log(`  ${note.target.padEnd(18)} ${note.skipped ? `skipped: ${note.skipped}` : note.describe}`);
	if (!gateOnly) {
		console.log(
			`  cases: ${count("pass")} passed, ${count("fail")} failed, ${count("known")} known, ${count("unexpected-pass")} unexpected passes, ${count("skip")} skipped`,
		);
	}
	console.log(
		`  coverage gate (${gate.scope}): ${gate.ok ? "GREEN" : "RED"}: ${gate.covered}/${gate.required} class-1 routes and workflows have a case; class 2: ${gate.class2Covered}/${gate.class2Total}`,
	);
	if (!gate.ok) {
		const byFamily = new Map<string, string[]>();
		for (const entry of gate.uncovered)
			byFamily.set(entry.family, [...(byFamily.get(entry.family) ?? []), `${entry.id}  ${entry.what}`]);
		for (const [family, entries] of [...byFamily].sort()) {
			console.log(`    ${family}: ${entries.length} without a case`);
			for (const entry of entries) console.log(`      ${entry}`);
		}
	}
	const reportPath = argValue("--report");
	if (reportPath) {
		writeFileSync(
			reportPath,
			`${JSON.stringify({ at: new Date().toISOString(), reference: inventory.reference, targets: targetNotes, results, gate }, null, "\t")}\n`,
		);
		console.log(`  report: ${reportPath}`);
	}
	if (count("fail") > 0 || count("unexpected-pass") > 0 || !gate.ok) process.exitCode = 1;
}

main().catch((error) => {
	console.error(error instanceof Error ? (error.stack ?? error.message) : error);
	process.exitCode = 2;
});
