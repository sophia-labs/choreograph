/**
 * The four targets of design §1.2. Only the two reference targets can run today; the other two are declared and skip
 * with the reason until lane C3 builds `sophia-compute`.
 *
 * - `reference`: Node Choreograph at `compute-contract-v1` (this checkout's `src/`), on its own loopback port, in
 *   local-native mode (bodies are plain child processes; macOS has no bubblewrap), with `x-internal-service`.
 * - `reference-gardend`: the same, through gardend's `/services/choreograph` proxy (`gardend-target.ts`).
 * - `workers-local`: the new implementation under Miniflare, behind a real gardend.
 * - `cloudflare`: staging, through the door, with a session bearer.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Need } from "./case.js";
import { startGardendTarget } from "./gardend-target.js";
import { Http, type Principal } from "./http.js";
import { openReferenceSchedulableSession, type SchedulableSession } from "./schedulable.js";

export const TARGET_NAMES = ["reference", "reference-gardend", "workers-local", "cloudflare"] as const;
export type TargetName = (typeof TARGET_NAMES)[number];

export interface TargetSession {
	/** Compute's own `/api` (on reference-gardend, through gardend's `/services/choreograph`). */
	readonly http: Http;
	/** gardend itself, where the target has one (its own routes, family M). */
	readonly gardend?: Http;
	/** Ride v2 (family L), where the target serves it. */
	readonly ride?: Http;
	/** Open a session whose runtime allows schedules (need `schedulable-session`); each implementation its own way. */
	openSchedulableSession?(runTag: string): Promise<SchedulableSession>;
	readonly provides: ReadonlySet<Need>;
	/** What ran, for the report (a commit, a version, a URL). */
	readonly describe: string;
	stop(): Promise<void>;
	/** The tail of the target's own log, for a failure's diagnosis. */
	logTail(lines?: number): string;
}

export interface TargetOptions {
	readonly repoRoot: string;
	readonly referenceTag: string;
	readonly keep: boolean;
	readonly log: (message: string) => void;
}

export type TargetStart = { session: TargetSession } | { skip: string };

export async function startTarget(name: TargetName, options: TargetOptions): Promise<TargetStart> {
	switch (name) {
		case "reference":
			return { session: await startReference(options) };
		case "reference-gardend":
			return startGardendTarget(options);
		case "workers-local":
			return remoteTarget("workers-local", options);
		case "cloudflare":
			return remoteTarget("cloudflare", options);
	}
}

export async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => resolvePort(typeof address === "object" && address ? address.port : 0));
		});
	});
}

export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The reference's environment: nothing inherited but PATH and HOME, so no key or provider of the person leaks in. */
export function referenceEnvironment(input: {
	repoRoot: string;
	port: number;
	dataDir: string;
	secret: string;
	sandboxMode: "local-native" | "bwrap";
}): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
		PORT: String(input.port),
		DATA_DIR: input.dataDir,
		CHOREOGRAPH_SANDBOX_MODE: input.sandboxMode,
		CHOREOGRAPH_BIND_HOST: "127.0.0.1",
		OTEL_SDK_DISABLED: "true",
		BILLING_FEE_BPS: "0",
		MNEMOSYNE_INTERNAL_SERVICE_SECRET: input.secret,
		WORKFLOW_DYNAMIC_SOURCE: "1",
		CHOREOGRAPH_LOCAL_AGENT_DEFAULTS: "1",
		SOPHIA_AGENT_RUNTIME_ENTRYPOINT: join(input.repoRoot, "packages/agent-body/src/main.ts"),
	};
}

/** `compute-contract-v1` at `<sha>`, or that and the files of `src/` that differ from it. */
export function describeReference(repoRoot: string, tag: string): string {
	const commit = execFileSync("git", ["rev-list", "-n", "1", tag], { cwd: repoRoot, encoding: "utf8" }).trim();
	const drift = execFileSync("git", ["diff", "--name-only", tag, "--", "src", "packages"], {
		cwd: repoRoot,
		encoding: "utf8",
	}).trim();
	return drift
		? `${tag} (${commit.slice(0, 7)}) MODIFIED: ${drift.split("\n").length} file(s) of src/ or packages/ differ from the tag`
		: `${tag} (${commit.slice(0, 7)})`;
}

/**
 * `COMPUTE_CONTRACT_SANDBOX_MODE=bwrap` runs the reference with isolated bodies (Linux with bubblewrap and delegated
 * cgroups: inside `pnpm dev:vm` on a Mac); the default is local-native, which every host can run.
 */
function referenceSandboxMode(): "local-native" | "bwrap" {
	return process.env.COMPUTE_CONTRACT_SANDBOX_MODE?.trim() === "bwrap" ? "bwrap" : "local-native";
}

async function startReference(options: TargetOptions): Promise<TargetSession> {
	const sandboxMode = referenceSandboxMode();
	const dataDir = mkdtempSync(join(tmpdir(), "compute-contract-reference-"));
	const port = await freePort();
	const secret = `contract-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
	const logPath = join(dataDir, "reference.log");
	const logFd = openSync(logPath, "a");
	const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/orchestrator.ts"], {
		cwd: options.repoRoot,
		stdio: ["ignore", logFd, logFd],
		env: referenceEnvironment({ repoRoot: options.repoRoot, port, dataDir, secret, sandboxMode }),
	});
	closeSync(logFd);
	const base = `http://127.0.0.1:${port}`;
	options.log(`reference: pid ${child.pid}, ${base}, data ${dataDir}`);
	const logTail = (lines = 60) => {
		try {
			return readFileSync(logPath, "utf8").split("\n").slice(-lines).join("\n");
		} catch {
			return "";
		}
	};
	let exited = false;
	child.on("exit", () => {
		exited = true;
	});
	const deadline = Date.now() + 120_000;
	for (;;) {
		if (exited) throw new Error(`the reference exited before it answered /health:\n${logTail()}`);
		try {
			if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(1_000) })).ok) break;
		} catch {
			// not listening yet
		}
		if (Date.now() > deadline) {
			child.kill("SIGKILL");
			throw new Error(`the reference never answered /health:\n${logTail()}`);
		}
		await sleep(250);
	}
	const auth = (principal: Principal): Record<string, string> =>
		principal === "owner" || principal === "stranger" ? { "x-internal-service": secret, "x-user-id": principal } : {};
	const http = new Http(base, auth);
	return {
		http,
		provides: new Set<Need>([
			"direct",
			"stranger",
			"dynamic-source",
			"body",
			"no-byok-store",
			sandboxMode === "bwrap" ? "bwrap" : "no-bwrap",
			"schedulable-session",
		]),
		openSchedulableSession: (runTag) => openReferenceSchedulableSession(http, options.repoRoot, runTag),
		describe: `${describeReference(options.repoRoot, options.referenceTag)}, ${sandboxMode}, pid ${child.pid}`,
		logTail,
		async stop() {
			await stopChild(child, () => exited);
			if (!options.keep) rmSync(dataDir, { recursive: true, force: true });
			else options.log(`reference: kept ${dataDir}`);
		},
	};
}

/** SIGTERM the one process we started; SIGKILL it if it has not exited after 20 s (its drain is bounded, not short). */
export async function stopChild(child: ChildProcess, hasExited: () => boolean): Promise<void> {
	if (hasExited()) return;
	child.kill("SIGTERM");
	const deadline = Date.now() + 20_000;
	while (!hasExited() && Date.now() < deadline) await sleep(100);
	if (!hasExited()) child.kill("SIGKILL");
}

/**
 * `workers-local` and `cloudflare` run against a base URL the person supplies, once there is something to supply:
 * - `COMPUTE_WORKERS_LOCAL_BASE` (gardend's `…/services/choreograph` in front of sophia-compute under Miniflare) and
 *   `COMPUTE_WORKERS_LOCAL_TOKEN` (a gardend owner token);
 * - `COMPUTE_CLOUDFLARE_GRAPH_BASE` (`https://<api>/o/<owner>/g/<graph>`) and `COMPUTE_CLOUDFLARE_BEARER` (a session
 *   bearer); hosted paths are `/o/{o}/g/{g}/X` for `/api/X` (design §6.2).
 */
function remoteTarget(name: "workers-local" | "cloudflare", _options: TargetOptions): TargetStart {
	const env = name === "workers-local" ? "COMPUTE_WORKERS_LOCAL_BASE" : "COMPUTE_CLOUDFLARE_GRAPH_BASE";
	const base = process.env[env]?.trim();
	if (!base) {
		return {
			skip: `sophia-compute does not exist yet (lane C3 builds it; ${name === "workers-local" ? "C14 ships it locally" : "C3 binds it to the door"}); set ${env} to run against one`,
		};
	}
	const token = (
		name === "workers-local" ? process.env.COMPUTE_WORKERS_LOCAL_TOKEN : process.env.COMPUTE_CLOUDFLARE_BEARER
	)?.trim();
	const auth = (principal: Principal): Record<string, string> =>
		principal === "owner" && token ? { authorization: `Bearer ${token}` } : {};
	const http =
		name === "cloudflare"
			? new Http(base, auth, (path) => (path.startsWith("/api/") ? path.slice("/api".length) : path))
			: new Http(base, auth);
	return {
		session: {
			http,
			provides: new Set<Need>(["dynamic-source"]),
			describe: `${name} at ${base}`,
			logTail: () => "",
			async stop() {},
		},
	};
}
