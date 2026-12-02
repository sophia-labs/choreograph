/**
 * M. The gardend side of the local door (design §1.1 M): gardend's own routes in front of Compute. They run on a
 * target with a real gardend (`reference-gardend`); the stop-and-start case comes last, since it restarts Compute.
 */

import assert from "node:assert/strict";
import { defineCases } from "../case.js";
import { expectStatus, keys, quickSource, RUN_ID, sha256, startRun, waitForRun } from "../fixtures.js";
import type { Http } from "../http.js";

const GRAPH = "contract";
const STATUS_KEYS = [
	"configured",
	"healthPath",
	"lastError",
	"pid",
	"profileId",
	"proxyMount",
	"restarts",
	"serviceId",
	"startedAt",
	"state",
];

function gardendOf(context: { gardend?: Http }): Http {
	if (!context.gardend) throw new Error("this case needs gardend's own routes");
	return context.gardend;
}

async function waitForState(gardend: Http, state: string, timeoutMs = 90_000): Promise<any> {
	const deadline = Date.now() + timeoutMs;
	let last: any;
	for (;;) {
		last = expectStatus(await gardend.get("/api/choreograph/status"), 200);
		if (last.state === state && (state !== "running" || last.health?.ok === true)) return last;
		if (Date.now() > deadline) throw new Error(`choreograph never reached ${state}: ${JSON.stringify(last)}`);
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}

async function waitForSessionTerminal(gardend: Http, sessionId: string, commandId: string): Promise<any[]> {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const events = expectStatus(await gardend.get(`/g/${GRAPH}/agent-sessions/${sessionId}/events`), 200) as any[];
		if (events.some((event) => event.type === "message.completed" && event.commandId === commandId)) return events;
		if (Date.now() > deadline)
			throw new Error(`no message.completed for ${commandId}: ${events.map((event) => event.type).join(", ")}`);
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
}

export const M_CASES = defineCases([
	{
		id: "M.status.logs",
		title: "gardend's status and logs for Compute (/api/choreograph/* and /api/services/choreograph/*): running, healthy, its proxy mount; no bearer is 401",
		routes: ["M.choreograph.status", "M.services.status", "M.choreograph.logs", "M.services.logs"],
		needs: ["gardend"],
		async run(context) {
			const gardend = gardendOf(context);
			const status = expectStatus(await gardend.get("/api/choreograph/status"), 200);
			for (const field of STATUS_KEYS)
				assert.ok(field in status, `status lacks ${field}: ${keys(status).join(", ")}`);
			assert.equal(status.serviceId, "choreograph");
			assert.equal(status.state, "running");
			assert.equal(status.configured, true);
			assert.equal(status.healthPath, "/health");
			assert.equal(status.proxyMount, "/services/choreograph");
			assert.equal(status.health?.ok, true);
			const generic = expectStatus(await gardend.get("/api/services/choreograph/status"), 200);
			assert.deepEqual(keys(generic), keys(status));
			assert.equal(generic.state, "running");
			const none = await gardend.get("/api/choreograph/status", { as: "none" });
			assert.equal(none.status, 401);
			assert.deepEqual(none.json(), { ok: false, error: "missing bearer token" });
			for (const path of ["/api/choreograph/logs?tail=3", "/api/services/choreograph/logs?tail=3"]) {
				const logs = expectStatus(await gardend.get(path), 200);
				assert.equal(logs.serviceId, "choreograph");
				assert.ok(Array.isArray(logs.lines) && logs.lines.length <= 3, `${path}: ${logs.lines?.length} lines`);
				for (const line of logs.lines) assert.deepEqual(keys(line), ["line", "stream", "ts"]);
			}
		},
	},
	{
		id: "M.proxy.header-contract",
		title: "the proxy mints Compute's caller: a caller's own x-internal-service and x-user-id never pass, and an invocation's actorRef is bound to the caller",
		routes: ["M.proxy", "M.proxy.root"],
		needs: ["gardend", "dynamic-source"],
		async run(context) {
			const { http } = context;
			const gardend = gardendOf(context);
			expectStatus(await gardend.get("/services/choreograph/health"), 200);
			const root = await gardend.get("/services/choreograph");
			assert.equal(root.status, 404, "the root is Compute's own '/', which it does not serve");
			assert.deepEqual(root.json(), { error: "Route not found" });
			const forged = { "x-internal-service": "forged-secret", "x-user-id": "mallory" };
			const name = `contract-proxy-${context.runTag}`;
			const started = await http.post(
				"/api/workflows/run",
				{ workflow_name: name, workflow_source: quickSource(name), workflow_args: { n: 1 }, graph_id: GRAPH },
				{ headers: forged },
			);
			const runId = expectStatus(started, 202).runId;
			const run = await waitForRun(http, runId);
			assert.equal(
				run.header.owner_user_id,
				"owner",
				"the run is the authenticated caller's, not the forged header's",
			);
			const source = quickSource(`${name}-inv`);
			const invocation = await http.post("/api/invocations", {
				schema: "choreograph.invocation-envelope.v1",
				invocationId: `inv-${name}`,
				target: { workflowName: `${name}-inv`, definitionDigest: sha256(source) },
				input: { n: 2 },
				actorRef: "user:mallory",
				graph: { ownerPrincipal: "user:someone", graphId: GRAPH },
				cause: { kind: "http" },
				workflow_source: source,
			});
			const body = expectStatus(invocation, 200);
			assert.equal(
				body.status,
				"completed",
				"the door bound actorRef and graph owner to the caller, so Compute admitted it",
			);
			assert.deepEqual(body.result, { doubled: 4 });
		},
	},
	{
		id: "M.runs.gardend-routes",
		title: "gardend's own /workflows/runs: list ({runs, count} in camelCase), start (202 as Compute's), detail (the journal) and events (Contract A)",
		routes: ["M.runs.list", "M.runs.start", "M.runs.get", "M.runs.events"],
		needs: ["gardend", "dynamic-source"],
		async run(context) {
			const gardend = gardendOf(context);
			const name = `contract-gd-runs-${context.runTag}`;
			const started = expectStatus(
				await gardend.post("/workflows/runs", {
					workflow_name: name,
					workflow_source: quickSource(name),
					workflow_args: { n: 6 },
					graph_id: GRAPH,
				}),
				202,
			);
			assert.match(started.runId, RUN_ID);
			const runId = started.runId;
			await waitForRun(context.http, runId);
			const detail = expectStatus(await gardend.get(`/workflows/runs/${runId}`), 200);
			assert.equal(detail.header.run_id, runId);
			assert.equal(detail.header.status, "completed");
			const events = expectStatus(await gardend.get(`/workflows/runs/${runId}/events`), 200);
			assert.deepEqual(
				events.map((event: any) => event.type),
				["run.started", "phase.entered", "log", "run.finished"],
			);
			const list = expectStatus(await gardend.get(`/workflows/runs?graph_id=${GRAPH}&limit=200`), 200);
			assert.deepEqual(keys(list), ["count", "runs"]);
			const row = list.runs.find((candidate: any) => candidate.runId === runId);
			assert.ok(row, "the run is in gardend's list");
			assert.deepEqual(keys(row), [
				"agentCount",
				"durationMs",
				"endedAt",
				"graphId",
				"runId",
				"startedAt",
				"status",
				"synthesisDocId",
				"totalTokens",
				"workflowName",
			]);
			const other = await startRun(context.http, quickSource(`${name}-b`), { n: 7 });
			await waitForRun(context.http, other.runId);
		},
	},
	{
		id: "M.door.sessions",
		title: "the graph-addressed session door (/g/{graph}/agent-sessions…): create, thread, read, events, commands and command cancel, onto Compute's own session routes",
		routes: [
			"M.door.sessions.create",
			"M.door.sessions.thread",
			"M.door.sessions.get",
			"M.door.sessions.events",
			"M.door.sessions.commands.list",
			"M.door.sessions.commands.post",
			"M.door.sessions.commands.cancel",
		],
		needs: ["gardend", "graph", "body"],
		timeoutMs: 180_000,
		async run(context) {
			const gardend = gardendOf(context);
			const threadKey = `contract-door-${context.runTag}`;
			const door = (tail: string) => `/g/${GRAPH}/agent-sessions${tail}`;
			const created = expectStatus(
				await gardend.post(door(""), {
					agent: { builtin: "workspace-chat" },
					threadKey,
					clientId: "ana",
					commandId: `${threadKey}-m1`,
					text: "What is here?",
					speaker: { name: "Ana" },
				}),
				202,
			);
			assert.equal(created.created, true);
			const sessionId = created.sessionId;
			const found = expectStatus(
				await gardend.get(door(`/thread?threadKey=${encodeURIComponent(threadKey)}&builtin=workspace-chat`)),
				200,
			);
			assert.equal(found.sessionId, sessionId);
			await waitForSessionTerminal(gardend, sessionId, `${threadKey}-m1`);
			const read = expectStatus(await gardend.get(door(`/${sessionId}`)), 200);
			assert.equal(read.session.sessionId, sessionId);
			assert.equal(read.session.graphId, GRAPH);
			const posted = expectStatus(
				await gardend.post(door(`/${sessionId}/commands`), {
					commandId: `${threadKey}-c2`,
					idempotencyKey: `${threadKey}-c2`,
					clientId: "ana",
					name: "prompt",
					payload: { text: "More?" },
				}),
				202,
			);
			assert.equal(posted.command.command_id, `${threadKey}-c2`);
			await waitForSessionTerminal(gardend, sessionId, `${threadKey}-c2`);
			const list = expectStatus(await gardend.get(door(`/${sessionId}/commands`)), 200);
			assert.ok(list.commands.some((command: any) => command.command_id === `${threadKey}-c2`));
			const cancel = await gardend.post(door(`/${sessionId}/commands/${threadKey}-c2/cancel`), { clientId: "ana" });
			assert.equal(cancel.status, 409, `a delivered command cannot be cancelled: ${cancel.text}`);
			const elsewhere = await gardend.post(`/g/no-such-graph/agent-sessions`, {
				agent: { builtin: "workspace-chat" },
				threadKey,
				clientId: "ana",
				commandId: `${threadKey}-m9`,
				text: "x",
			});
			assert.equal(elsewhere.status, 404, elsewhere.text);
			assert.equal(elsewhere.json().code, "graph_not_found");
		},
	},
	{
		id: "M.operations.invoke.unknown",
		title: "POST /g/{graph}/operations/{op}/invoke answers 404 operation_not_found for an operation the graph does not hold",
		routes: ["M.operations.invoke"],
		needs: ["gardend"],
		async run(context) {
			const gardend = gardendOf(context);
			const reply = await gardend.post(`/g/${GRAPH}/operations/no-such-operation/invoke`, { input: {} });
			assert.equal(reply.status, 404, reply.text);
			assert.equal(reply.json().error?.code, "operation_not_found", reply.text);
		},
	},
	{
		id: "M.lifecycle.stop-start",
		title: "POST /api/choreograph/stop stops Compute (the proxy then refuses), POST …/start starts it again; the generic /api/services/choreograph/stop|start do the same",
		routes: ["M.choreograph.stop", "M.choreograph.start", "M.services.stop", "M.services.start"],
		needs: ["gardend"],
		timeoutMs: 300_000,
		async run(context) {
			const gardend = gardendOf(context);
			for (const prefix of ["/api/choreograph", "/api/services/choreograph"]) {
				const stopped = await gardend.post(`${prefix}/stop`, {});
				assert.ok(
					stopped.status === 200 || stopped.status === 202,
					`${prefix}/stop: ${stopped.status} ${stopped.text}`,
				);
				await waitForState(gardend, "stopped");
				const refused = await gardend.get("/services/choreograph/api/workflows");
				assert.ok(
					refused.status >= 500 || refused.status === 409,
					`a stopped service is refused: ${refused.status} ${refused.text}`,
				);
				const started = await gardend.post(`${prefix}/start`, {});
				assert.ok(
					started.status === 200 || started.status === 202,
					`${prefix}/start: ${started.status} ${started.text}`,
				);
				await waitForState(gardend, "running", 180_000);
			}
			expectStatus(await gardend.get("/services/choreograph/api/workflows"), 200);
		},
	},
]);
