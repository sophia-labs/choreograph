/**
 * The `reference-gardend` target: the reference behind a real gardend's `/services/choreograph` proxy, as Sophia.app
 * runs it (design §1.2 target 2, §1.1 M).
 *
 * gardend supervises the reference under Choreograph's own manifest (`deploy/gardend-service-manifest.mjs`), with its
 * command swapped for the source (`node --import tsx src/orchestrator.ts` in this checkout) and started at boot — the
 * precedent is the reference's own `src/test/being-geist.test.ts`. gardend mints the service's secret, port and
 * member-scope MCP token, so this target has a real graph behind it: agent sessions and graph workflows run here.
 * The suite speaks to gardend with the profile's master key (the profile's owner), so there is no second person.
 *
 * gardend is not built here (`cargo` belongs to another lane): set COMPUTE_CONTRACT_GARDEND to a gardend binary, or
 * the target uses the validated build named below when it exists, and otherwise skips with that reason.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVICE } from "../../deploy/gardend-service-manifest.mjs";
import type { Need } from "./case.js";
import { Http, type Principal } from "./http.js";
import { openReferenceSchedulableSession } from "./schedulable.js";
import { describeReference, freePort, sleep, stopChild, type TargetOptions, type TargetStart } from "./targets.js";

/** A gardend built and validated for cloud-4 (gardend 193c238); used when COMPUTE_CONTRACT_GARDEND is unset. */
const DEFAULT_GARDEND = join(
	process.env.HOME ?? "",
	"dev/cloud4-validate-engine-20261130/src-tauri/target/validated/gardend-193c238-debug",
);

/** The graph gardend holds for the cases. */
export const CONTRACT_GRAPH = "contract";

/** The scripted model the built-in workspace chat answers with on this target (src/mock-llm.ts). */
export const WORKSPACE_CHAT_MODEL = "mock:done";

export interface GardendHandle {
	readonly base: string;
	readonly key: string;
	readonly profile: string;
	readonly child: ChildProcess;
	readonly describe: string;
	/** The Vehicle checkout whose vehicle-host gardend runs as its `vehicle` service, if any. */
	readonly vehicle?: string;
	logTail(lines?: number): string;
	stop(): Promise<void>;
}

/** Start a gardend on a throwaway profile, with the reference installed as its `choreograph` service. */
export async function startGardendWithReference(options: TargetOptions, binary: string): Promise<GardendHandle> {
	const profile = mkdtempSync(join(tmpdir(), "compute-contract-gardend-"));
	const services = join(profile, "contract-services");
	mkdirSync(join(services, SERVICE.serviceId), { recursive: true });
	writeFileSync(
		join(services, SERVICE.serviceId, "service.json"),
		JSON.stringify(
			{
				...SERVICE,
				displayName: "Sophia Compute (the reference, for the contract suite)",
				command: process.execPath,
				args: ["--import", "tsx", "src/orchestrator.ts"],
				workingDir: options.repoRoot,
				autostart: true,
				env: [
					...SERVICE.env.filter((entry) => entry.name !== "SOPHIA_AGENT_RUNTIME_ENTRYPOINT"),
					{
						name: "SOPHIA_AGENT_RUNTIME_ENTRYPOINT",
						value: join(options.repoRoot, "packages/agent-body/src/main.ts"),
					},
					{ name: "CHOREOGRAPH_WORKSPACE_CHAT_MODEL", value: WORKSPACE_CHAT_MODEL },
				],
			},
			null,
			"\t",
		),
	);
	const vehicle = vehicleCheckout();
	if (vehicle) {
		// Ride v2 (family L) as Sophia.app serves it locally: vehicle-host as gardend's `vehicle` service, run from a
		// Vehicle checkout's source with pi's faux provider (`VEHICLE_TEST_FAUX=1`, Vehicle's own packaged-service test
		// setting: no model is called and no key is needed). The manifest is Vehicle's own, its command swapped.
		const host = join(vehicle, "ts/packages/vehicle-host");
		const manifest = JSON.parse(readFileSync(join(host, "service/service.json"), "utf8"));
		mkdirSync(join(services, "vehicle"), { recursive: true });
		writeFileSync(
			join(services, "vehicle", "service.json"),
			JSON.stringify(
				{
					...manifest,
					displayName: "Chat (Vehicle from source, for the contract suite)",
					command: process.execPath,
					args: ["--conditions=sophia-source", join(host, "service/entry.mjs")],
					workingDir: host,
					autostart: true,
					env: [
						...(manifest.env ?? []),
						{ name: "VEHICLE_TEST_FAUX", value: "1" },
						// entry.mjs points pi at a bundle's own copy; from source it is the installed package.
						{
							name: "PI_PACKAGE_DIR",
							value: realpathSync(join(host, "node_modules/@earendil-works/pi-coding-agent")),
						},
					],
				},
				null,
				"\t",
			),
		);
	}
	const port = await freePort();
	const logPath = join(profile, "gardend.log");
	const logFd = openSync(logPath, "a");
	// Nothing of the person's environment but PATH and HOME: no key, no GARDEN_* setting.
	const child = spawn(binary, ["serve", "--profile", profile, "--port", String(port)], {
		stdio: ["ignore", logFd, logFd],
		env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GARDEN_SERVICES_DIR: services },
	});
	closeSync(logFd);
	let exited = false;
	child.on("exit", () => {
		exited = true;
	});
	const base = `http://127.0.0.1:${port}`;
	// The log carries the master key in the link gardend prints; a tail shown on failure drops that line.
	const logTail = (lines = 60) => {
		try {
			return readFileSync(logPath, "utf8")
				.split("\n")
				.filter((line) => !/#key=|selfhost-key|Bearer /i.test(line))
				.slice(-lines)
				.join("\n");
		} catch {
			return "";
		}
	};
	options.log(`gardend: pid ${child.pid}, ${base}, profile ${profile}`);
	const stop = async () => {
		await stopChild(child, () => exited);
		// gardend stops its services on SIGTERM. A service it left behind is this run's own (its command line names this
		// checkout's orchestrator, or the Vehicle checkout's entry), and only then is it ended here.
		for (const [service, marker] of [
			[SERVICE.serviceId, "src/orchestrator.ts"],
			["vehicle", "vehicle-host/service/entry.mjs"],
		] as const) {
			try {
				const record = JSON.parse(readFileSync(join(profile, "services", `${service}.supervisor.json`), "utf8"));
				const command = execFileSync("ps", ["-p", String(record.pid), "-o", "command="], { encoding: "utf8" });
				if (command.includes(marker)) process.kill(record.pid, "SIGTERM");
			} catch {
				// no record, or the process is gone
			}
		}
		if (!options.keep) rmSync(profile, { recursive: true, force: true });
		else options.log(`gardend: kept ${profile}`);
	};
	try {
		const deadline = Date.now() + 180_000;
		let key = "";
		let last = "";
		for (;;) {
			if (exited) throw new Error(`gardend exited before its Compute was healthy:\n${logTail()}`);
			if (!key && existsSync(join(profile, "selfhost-key.json"))) {
				key = JSON.parse(readFileSync(join(profile, "selfhost-key.json"), "utf8")).key ?? "";
			}
			if (key) {
				try {
					const status = await fetch(`${base}/api/choreograph/status`, {
						headers: { authorization: `Bearer ${key}` },
						signal: AbortSignal.timeout(2_000),
					});
					last = await status.text();
					const health = await fetch(`${base}/services/choreograph/health`, {
						headers: { authorization: `Bearer ${key}` },
						signal: AbortSignal.timeout(2_000),
					});
					const rideHealth = vehicle
						? await fetch(`${base}/services/vehicle/health`, {
								headers: { authorization: `Bearer ${key}` },
								signal: AbortSignal.timeout(2_000),
							})
						: undefined;
					if (health.ok && (!rideHealth || rideHealth.ok)) break;
				} catch {
					// not listening yet
				}
			}
			if (Date.now() > deadline)
				throw new Error(`gardend's Compute was not healthy within 180 s; last status ${last}\n${logTail()}`);
			await sleep(500);
		}
		// The graph the cases address, so the graph-addressed routes (the session door, operations) find it.
		const created = await fetch(`${base}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${key}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "create_graph",
					arguments: { graph_id: CONTRACT_GRAPH, title: "The contract suite's graph" },
				},
			}),
		});
		const createdText = await created.text();
		if (!created.ok || !createdText.includes(`"graph_id\\":\\"${CONTRACT_GRAPH}`)) {
			throw new Error(`create_graph ${CONTRACT_GRAPH} failed: ${created.status} ${createdText.slice(0, 300)}`);
		}
		const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim().split("\n")[0];
		return {
			base,
			key,
			profile,
			child,
			describe: `${version} (${binary}) with ${describeReference(options.repoRoot, options.referenceTag)} as its choreograph service${vehicle ? `, and vehicle-host from ${vehicle} (${execFileSync("git", ["-C", vehicle, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()}) as its vehicle service` : ""}`,
			...(vehicle ? { vehicle } : {}),
			logTail,
			stop,
		};
	} catch (error) {
		await stop();
		throw error;
	}
}

/**
 * A Vehicle checkout (`sophia-labs/vehicle`) with `ts/` installed (`pnpm --dir ts install`), named by
 * COMPUTE_CONTRACT_VEHICLE. Without one, the target has no ride host and family L's cases skip with that reason.
 */
export function vehicleCheckout(): string | undefined {
	const configured = process.env.COMPUTE_CONTRACT_VEHICLE?.trim();
	if (!configured) return undefined;
	const host = join(configured, "ts/packages/vehicle-host");
	if (
		!existsSync(join(host, "service/entry.mjs")) ||
		!existsSync(join(host, "node_modules/@earendil-works/pi-coding-agent"))
	) {
		throw new Error(`COMPUTE_CONTRACT_VEHICLE=${configured} is not a Vehicle checkout with ts/ installed`);
	}
	return configured;
}

export function gardendBinary(): string | undefined {
	const configured = process.env.COMPUTE_CONTRACT_GARDEND?.trim();
	if (configured) return existsSync(configured) ? configured : undefined;
	return existsSync(DEFAULT_GARDEND) ? DEFAULT_GARDEND : undefined;
}

export async function startGardendTarget(options: TargetOptions): Promise<TargetStart> {
	const binary = gardendBinary();
	if (!binary) {
		return {
			skip: `no gardend binary: set COMPUTE_CONTRACT_GARDEND (this lane does not run cargo; the default ${DEFAULT_GARDEND} is absent)`,
		};
	}
	const gardend = await startGardendWithReference(options, binary);
	if (!gardend.vehicle)
		options.log("gardend: no ride host (set COMPUTE_CONTRACT_VEHICLE to a Vehicle checkout); family L skips");
	const auth = (principal: Principal): Record<string, string> =>
		principal === "owner" || principal === "public" ? { authorization: `Bearer ${gardend.key}` } : {};
	const http = new Http(`${gardend.base}/services/choreograph`, auth);
	return {
		session: {
			http,
			openSchedulableSession: (runTag) => openReferenceSchedulableSession(http, options.repoRoot, runTag),
			gardend: new Http(gardend.base, auth),
			// Ride v2: graph-bound routes are under /g/<graph>/ (gardend takes the graph off the path and mints x-graph-id).
			...(gardend.vehicle ? { ride: new Http(`${gardend.base}/services/vehicle`, auth) } : {}),
			provides: new Set<Need>([
				"dynamic-source",
				"body",
				"graph",
				"gardend",
				"no-byok-store",
				"no-bwrap",
				"schedulable-session",
				...(gardend.vehicle ? (["ride"] as const) : []),
			]),
			describe: gardend.describe,
			logTail: gardend.logTail,
			stop: gardend.stop,
		},
	};
}
