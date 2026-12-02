/**
 * Workflows and helpers the cases share. The workflows are composite scripts with no agent step (no model, no body):
 * they exercise the run machinery — journal, events, journey beats, driver, amendments, pause, stop — on any target
 * that admits `workflow_source`.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Http, Principal, Reply } from "./http.js";

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export const HEX64 = /^[0-9a-f]{64}$/;
export const RUN_ID = /^wfr-[A-Za-z0-9-]+$/;

/** The execution binding of a workflow with no model and no effect. */
const PURE_EXECUTION =
	'{ schema: "choreograph.execution-binding.v1", controller: "composite", modelUse: "none", isolation: "sandbox", effects: "pure", reproducibility: "pure" }';

/** Doubles `args.n`; validates `{n: number}`. */
export function quickSource(name: string): string {
	return `export const meta = {
	name: ${JSON.stringify(name)},
	description: "Doubles a number; no agents.",
	phases: [{ title: "double" }],
	execution: ${PURE_EXECUTION},
	inputs: { type: "object", required: ["n"], properties: { n: { type: "number" } } },
}
phase("double")
log("doubling " + args.n)
return { doubled: args.n * 2 }
`;
}

/** Throws: the run fails. */
export function failingSource(name: string): string {
	return `export const meta = {
	name: ${JSON.stringify(name)},
	description: "Fails on purpose.",
	phases: [{ title: "fail" }],
	execution: ${PURE_EXECUTION},
	inputs: { type: "object" },
}
phase("fail")
throw new Error("contract: failing on purpose")
`;
}

/**
 * A journey of `beats` (ids b1…bN), each waiting `args.ms` and logging `beat <id> n=<n>`; amendments and pause act at
 * the beat boundaries. Returns the ids it ran and each beat's parameters as the host decided them.
 */
export function journeySource(name: string, beats: number): string {
	const items = Array.from({ length: beats }, (_, index) => `{ id: "b${index + 1}", n: ${index + 1} }`).join(", ");
	return `export const meta = {
	name: ${JSON.stringify(name)},
	description: "A journey of timed beats; no agents.",
	phases: [{ title: "walk" }],
	execution: ${PURE_EXECUTION},
	inputs: { type: "object", properties: { ms: { type: "number" } } },
}
phase("walk")
const ran = await journey([${items}], async (item, decision) => {
	await new Promise((resolve) => setTimeout(resolve, args.ms ?? 1000))
	log("beat " + item.id + " n=" + decision.parameters.n)
	return { id: item.id, n: decision.parameters.n, directives: decision.directives }
})
return { ran }
`;
}

export interface StartedRun {
	readonly runId: string;
	readonly reply: Reply;
}

/** `POST /api/workflows/run` with a supplied source; expects 202 and a run id. */
export async function startRun(
	http: Http,
	source: string,
	args: unknown,
	options: { graphId?: string; as?: Principal; workflowName?: string } = {},
): Promise<StartedRun> {
	const name = options.workflowName ?? /name: "([^"]+)"/.exec(source)?.[1];
	const reply = await http.post(
		"/api/workflows/run",
		{
			workflow_name: name,
			workflow_source: source,
			workflow_args: args,
			graph_id: options.graphId ?? "contract",
			graph_owner: "user:owner",
		},
		{ as: options.as },
	);
	assert.equal(reply.status, 202, `POST /api/workflows/run: ${reply.text}`);
	const body = reply.json();
	assert.match(body.runId, RUN_ID);
	return { runId: body.runId, reply };
}

export const ENDED = new Set(["completed", "failed", "stopped", "paused"]);

/** Poll `GET /api/workflows/runs/{id}` until its header's status is one of `statuses`. */
export async function waitForRun(
	http: Http,
	runId: string,
	statuses: ReadonlySet<string> = ENDED,
	timeoutMs = 30_000,
): Promise<{ header: any; events: any[] }> {
	const deadline = Date.now() + timeoutMs;
	let last = "";
	for (;;) {
		const reply = await http.get(`/api/workflows/runs/${encodeURIComponent(runId)}`);
		if (reply.status === 200) {
			const body = reply.json();
			last = body.header?.status;
			if (statuses.has(last)) return body;
		} else {
			last = `${reply.status} ${reply.text.slice(0, 200)}`;
		}
		if (Date.now() > deadline)
			throw new Error(`run ${runId} never reached ${[...statuses].join("|")}; last: ${last}`);
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
}

/** Wait until the run's journal has a `log` event whose message matches. */
export async function waitForLog(http: Http, runId: string, pattern: RegExp, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const body = (await http.get(`/api/workflows/runs/${encodeURIComponent(runId)}`)).json();
		if (body.events?.some((event: any) => event.type === "log" && pattern.test(String(event.payload?.msg)))) return;
		if (Date.now() > deadline) throw new Error(`run ${runId} never logged ${pattern}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

export const logs = (events: readonly any[]) =>
	events.filter((event) => event.type === "log").map((event) => String(event.payload?.msg));

/** Assert the status and a JSON body, with the body in the message when it differs. */
export function expectStatus(reply: Reply, status: number): any {
	assert.equal(
		reply.status,
		status,
		`${reply.method} ${reply.path}: expected ${status}, got ${reply.status}: ${reply.text.slice(0, 600)}`,
	);
	assert.match(
		reply.headers.get("content-type") ?? "",
		/^application\/json/,
		`${reply.method} ${reply.path}: content-type`,
	);
	return reply.json();
}

/** `{error: "<message>"}` — the flat error of the older routes. */
export function expectFlatError(reply: Reply, status: number, message?: string | RegExp): void {
	const body = expectStatus(reply, status);
	assert.equal(typeof body.error, "string", `${reply.method} ${reply.path}: a flat {error: string}: ${reply.text}`);
	if (typeof message === "string") assert.equal(body.error, message);
	else if (message) assert.match(body.error, message);
}

/** `{error: {code, message, details?}}` — the coded error. */
export function expectCodedError(reply: Reply, status: number, code: string): any {
	const body = expectStatus(reply, status);
	assert.equal(
		typeof body.error,
		"object",
		`${reply.method} ${reply.path}: a coded {error: {code, message}}: ${reply.text}`,
	);
	assert.equal(body.error.code, code, `${reply.method} ${reply.path}: error code: ${reply.text}`);
	assert.equal(typeof body.error.message, "string");
	return body.error;
}

/**
 * The 401 an owner route answers without credentials. `owner` routes say so with a `WWW-Authenticate` challenge;
 * `owner-or-token` routes (the reads an EventSource may make, with `?token=`) name the query parameter instead.
 */
export function expectUnauthenticated(reply: Reply, auth: "owner" | "owner-or-token" = "owner"): void {
	if (auth === "owner") {
		expectFlatError(
			reply,
			401,
			"Sandbox access requires Authorization: Bearer <token> or internal-service auth headers",
		);
		assert.equal(reply.headers.get("www-authenticate"), 'Bearer realm="choreograph"');
	} else {
		expectFlatError(reply, 401, "Authorization required (Authorization: Bearer header or ?token= query param)");
	}
}

/** The keys of an object, sorted, for shape assertions. */
export const keys = (value: object) => Object.keys(value).sort();
