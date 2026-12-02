/**
 * `pnpm contract:mutants` — every check seen failing in the failing direction.
 *
 * Each mutant breaks one behaviour of the reference (a one-line edit of its source), runs the cases that guard that
 * behaviour against the broken reference, and expects each of them to fail; then it restores the file. One more
 * mutant adds a false `open` entry to a copy of known.json and expects the runner to call the pass unexpected. A mutant
 * whose cases still pass is a hole in the suite, and fails this command.
 *
 * It edits `src/` of this checkout in place (and restores it, also on error); it refuses to start if `src/` has
 * uncommitted changes. Run it alone: no other suite run may share the checkout meanwhile. `--only <words>` runs the
 * mutants whose name contains them (and the known.json check).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_DIR, REPO_ROOT } from "../inventory/build.js";

interface Mutant {
	readonly name: string;
	/** Whose source it edits: the reference (default), or the Vehicle checkout of COMPUTE_CONTRACT_VEHICLE (ride, L). */
	readonly repo?: "reference" | "vehicle";
	/** The target the cases run on (default `reference`). */
	readonly target?: "reference" | "reference-gardend";
	readonly file: string;
	readonly from: string;
	readonly to: string;
	/** The cases that must fail against it. */
	readonly cases: readonly string[];
}

const O = "src/orchestrator.ts";

const MUTANTS: readonly Mutant[] = [
	{
		name: "health says something else",
		file: O,
		from: 'sendJson(response, 200, {\n\t\t\tstatus: "ok",',
		to: 'sendJson(response, 200, {\n\t\t\tstatus: "fine",',
		cases: ["K.health.ok"],
	},
	{
		name: "a route moves to another method (GET /api/templates becomes POST)",
		file: O,
		from: 'if (method === "GET" && pathname === "/api/templates") {',
		to: 'if (method === "POST" && pathname === "/api/templates") {',
		cases: ["INV.routes.served", "INV.routes.methods"],
	},
	{
		name: "the registry drops a workflow's execution binding",
		file: O,
		from: "sendJson(response, 200, { workflows: listWorkflows() });",
		to: "sendJson(response, 200, { workflows: listWorkflows().map(({ execution: _e, ...rest }: any) => rest) });",
		cases: ["A.workflows.list.registry"],
	},
	{
		name: "an unknown workflow's schema is a flat 404",
		file: O,
		from: 'error: {\n\t\t\t\t\tcode: "unknown_workflow",',
		to: 'error: {\n\t\t\t\t\tcode: "not_found",',
		cases: ["A.workflows.schema.face"],
	},
	{
		name: "the envelope's digest is not checked",
		file: O,
		from: "if (envelope && envelope.target.definitionDigest !== entry.scriptSha256) {",
		to: "if (false) {",
		cases: ["A.invocations.envelope-faults"],
	},
	{
		name: "?since is exclusive",
		file: O,
		from: "since = Math.max(0, parseInt(sinceParam, 10) || 0);",
		to: "since = Math.max(0, (parseInt(sinceParam, 10) || 0) + 1);",
		cases: ["A.runs.events.json", "A.runs.events.sse-replay"],
	},
	{
		name: "Last-Event-ID resumes at itself, not + 1",
		file: O,
		from: "since = Math.max(0, Number.parseInt(lastEventId, 10) + 1);",
		to: "since = Math.max(0, Number.parseInt(lastEventId, 10));",
		cases: ["A.runs.events.sse-replay"],
	},
	{
		name: "a finished run's SSE replay never closes",
		file: O,
		from: 'if (header.status !== "running") {\n\t\t\t\tresponse.write(":eof\\n\\n");',
		to: 'if (header.status === "never") {\n\t\t\t\tresponse.write(":eof\\n\\n");',
		cases: ["A.runs.events.sse-replay"],
	},
	{
		name: "another person's run is 404, not 403",
		file: O,
		from: 'if (header.owner_user_id !== ownerUserId) {\n\t\t\tsendJson(response, 403, { error: "Forbidden" });\n\t\t\treturn;\n\t\t}\n\n\t\tsendJson(response, 200, { header, events });',
		to: 'if (header.owner_user_id !== ownerUserId) {\n\t\t\tsendJson(response, 404, { error: "Run not found" });\n\t\t\treturn;\n\t\t}\n\n\t\tsendJson(response, 200, { header, events });',
		cases: ["A.runs.get.access"],
	},
	{
		name: "the runs list miscounts",
		file: O,
		from: "sendJson(response, 200, { runs, count: runs.length });",
		to: "sendJson(response, 200, { runs, count: runs.length + 1 });",
		cases: ["A.runs.list.filters"],
	},
	{
		name: "a driver claim does not move the revision",
		file: O,
		from: "sendJson(response, result.reason ? 409 : 200, result);",
		to: "sendJson(response, result.reason ? 409 : 200, { ...result, control: { ...result.control, revision: 0 } });",
		cases: ["A.runs.control.driver", "A.runs.amendments.beats"],
	},
	{
		name: "pause answers 200",
		file: O,
		from: "sendJson(response, 202, { run: updated ? projectRuntimeInstance(updated) : null });",
		to: "sendJson(response, 200, { run: updated ? projectRuntimeInstance(updated) : null });",
		cases: ["A.runs.pause.next-beat"],
	},
	{
		name: "stop ends no sitting",
		file: O,
		from: "stoppedSittings: result.stoppedSandboxes.length,",
		to: "stoppedSittings: 0,",
		cases: ["A.runs.stop.sittings"],
	},
	{
		name: "a skip amendment is accepted but never applied",
		file: "src/workflow/interpreter-primitives.ts",
		from: 'if (decision.action !== "skip") {',
		to: 'if (decision.action !== "skip" || decision.action === "skip") {',
		cases: ["A.runs.amendments.beats"],
	},
	{
		name: "the internal service may read billing",
		file: O,
		from: 'sendJson(response, 403, { error: "billing reads are bearer-only" });',
		to: 'sendJson(response, 200, { error: "billing reads are bearer-only" });',
		cases: ["F.billing.refusals"],
	},
	{
		name: "notebooks answer an unisolated host with another word",
		file: O,
		from: 'sendJson(response, 503, { error: "Hosted notebooks require isolated sandbox mode" });',
		to: 'sendJson(response, 501, { error: "Hosted notebooks require isolated sandbox mode" });',
		cases: ["D.notebooks.unisolated"],
	},
	{
		name: "a duplicate command is answered as new",
		target: "reference-gardend",
		file: O,
		from: '!submitted.duplicate && submitted.record.state === "queued",\n\t\t\t);\n\t\t\tsendJson(response, submitted.accepted ? (submitted.duplicate ? 200 : 202) : 409, {',
		to: '!submitted.duplicate && submitted.record.state === "queued",\n\t\t\t);\n\t\t\tsendJson(response, submitted.accepted ? 202 : 409, {',
		cases: ["C.sessions.commands"],
	},
	{
		name: "cancel with nothing running reports something running",
		target: "reference-gardend",
		file: O,
		from: 'nothingRunning: true, code: "nothing_running" });',
		to: 'nothingRunning: false, code: "nothing_running" });',
		cases: ["C.sessions.commands"],
	},
	{
		name: "an unknown thread is a bare not_found",
		target: "reference-gardend",
		file: "src/session-thread-route.ts",
		from: 'return fault(404, "thread_not_found", "no session is bound to this thread");',
		to: 'return fault(404, "not_found", "no session is bound to this thread");',
		cases: ["C.sessions.thread-lookup"],
	},
	{
		name: "a created schedule answers 200",
		file: O,
		from: "sendJson(response, result.created ? 201 : 200, {",
		to: "sendJson(response, 200, {",
		cases: ["C.sessions.schedules.lifecycle"],
	},
	{
		name: "a changed graph plan is refused with another code",
		target: "reference-gardend",
		file: "src/workflow/script-graph-plan.ts",
		from: '"graph_plan_digest_mismatch",',
		to: '"graph_plan_changed",',
		cases: ["B.graph-plan.request-faults", "B.graph-plan.run-with-sittings"],
	},
	{
		name: "the run graph names an unfit sitting otherwise",
		target: "reference-gardend",
		file: "src/workflow/script-graph-plan.ts",
		from: "a wf:Unfit ; wf:partOfRun",
		to: "a wf:Refused ; wf:partOfRun",
		cases: ["B.graph-plan.run-with-sittings"],
	},
	{
		name: "a ride release by a non-holder answers another code",
		repo: "vehicle",
		target: "reference-gardend",
		file: "ts/packages/vehicle-host/src/session.ts",
		from: 'throw new RideError("lease_not_held", 409, "this client does not hold the driver lease");',
		to: 'throw new RideError("lease_held", 409, "this client does not hold the driver lease");',
		cases: ["L.ride.lease"],
	},
	{
		name: "a ride chime is submitted at once under suggest",
		repo: "vehicle",
		target: "reference-gardend",
		file: "ts/packages/vehicle-host/src/session.ts",
		from: 'return frame("chime.accepted", { disposition: "pending", chimeId: chime.chimeId, policy }, requestId);',
		to: 'return frame("chime.accepted", { disposition: "submitted", chimeId: chime.chimeId, policy }, requestId);',
		cases: ["L.ride.chimes"],
	},
];

function run(cases: readonly string[], knownPath?: string, target = "reference"): Map<string, string> {
	const dir = mkdtempSync(join(tmpdir(), "compute-contract-mutant-"));
	const report = join(dir, "report.json");
	try {
		spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				join(CONTRACT_DIR, "suite/run.ts"),
				"--target",
				target,
				"--case",
				cases.join(","),
				"--report",
				report,
				...(knownPath ? ["--known", knownPath] : []),
			],
			{ cwd: REPO_ROOT, stdio: ["ignore", "ignore", "inherit"], timeout: 600_000 },
		);
		const results = JSON.parse(readFileSync(report, "utf8")).results as Array<{ case: string; outcome: string }>;
		return new Map(results.map((result) => [result.case, result.outcome]));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function main() {
	const dirty = execFileSync("git", ["status", "--porcelain", "--", "src"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	}).trim();
	if (dirty) throw new Error(`src/ has uncommitted changes; mutants edit it in place:\n${dirty}`);
	const holes: string[] = [];
	const onlyIndex = process.argv.indexOf("--only");
	const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;
	const vehicle = process.env.COMPUTE_CONTRACT_VEHICLE?.trim();
	for (const mutant of MUTANTS.filter((candidate) => !only || candidate.name.includes(only))) {
		if (mutant.repo === "vehicle" && !vehicle) {
			holes.push(`${mutant.name}: not run (set COMPUTE_CONTRACT_VEHICLE to a Vehicle checkout)`);
			continue;
		}
		const path = join(mutant.repo === "vehicle" ? (vehicle as string) : REPO_ROOT, mutant.file);
		const original = readFileSync(path, "utf8");
		const at = original.indexOf(mutant.from);
		if (at < 0 || original.indexOf(mutant.from, at + 1) >= 0) {
			holes.push(`${mutant.name}: its 'from' text is not found exactly once in ${mutant.file}`);
			continue;
		}
		writeFileSync(path, original.replace(mutant.from, mutant.to));
		let outcomes: Map<string, string>;
		try {
			outcomes = run(mutant.cases, undefined, mutant.target);
		} finally {
			writeFileSync(path, original);
		}
		for (const id of mutant.cases) {
			const outcome = outcomes.get(id) ?? "absent";
			const ok = outcome === "fail";
			console.log(`${ok ? "caught " : "MISSED "} ${mutant.name}: ${id} → ${outcome}`);
			if (!ok) holes.push(`${mutant.name}: ${id} ${outcome}`);
		}
	}
	// known.json: an open difference for a case that passes is news.
	const dir = mkdtempSync(join(tmpdir(), "compute-contract-known-"));
	try {
		const known = JSON.parse(readFileSync(join(CONTRACT_DIR, "known.json"), "utf8"));
		known.differences.push({
			target: "reference",
			case: "K.health.ok",
			kind: "reference-bug",
			status: "open",
			date: "2026-12-01",
			reason: "a false entry: the mutants check that a pass under an open entry is reported",
		});
		const knownPath = join(dir, "known.json");
		writeFileSync(knownPath, JSON.stringify(known));
		const outcome = run(["K.health.ok"], knownPath).get("K.health.ok");
		const ok = outcome === "unexpected-pass";
		console.log(`${ok ? "caught " : "MISSED "} a false open entry in known.json: K.health.ok → ${outcome}`);
		if (!ok) holes.push(`known.json false entry: ${outcome}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const clean = execFileSync("git", ["status", "--porcelain", "--", "src"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	}).trim();
	if (clean) holes.push(`src/ was not restored:\n${clean}`);
	if (holes.length > 0) {
		console.error(`\n${holes.length} hole(s):\n- ${holes.join("\n- ")}`);
		process.exitCode = 1;
	} else {
		console.log("\nevery mutant was caught");
	}
}

main();
