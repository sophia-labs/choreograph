/** A. Workflows and runs: registry, schema, run and invocation, the runs list, the journal, events, and run control. */

import assert from "node:assert/strict";
import { defineCases } from "../case.js";
import {
	ENDED,
	expectCodedError,
	expectFlatError,
	expectStatus,
	expectUnauthenticated,
	failingSource,
	HEX64,
	journeySource,
	keys,
	logs,
	quickSource,
	RUN_ID,
	sha256,
	startRun,
	waitForLog,
	waitForRun,
} from "../fixtures.js";
import type { Http } from "../http.js";

const BUILT_INS = ["domain-agent-activity-loop-v1", "workspace-chat-v1", "hoja-cross-modal-swarm-v1", "graph-plan-v1"];

const JOURNAL_HEADER_KEYS = [
	"agent_count",
	"duration_ms",
	"ended_at",
	"graph_id",
	"owner_user_id",
	"run_id",
	"started_at",
	"status",
	"synthesis_doc_id",
	"total_tokens",
	"workflow_name",
];
const JOURNAL_EVENT_KEYS = ["label", "payload", "phase_index", "run_id", "sandbox_id", "seq", "ts", "type"];
const TELEMETRY_KEYS = [
	"nodeId",
	"payload",
	"phaseIndex",
	"phaseTitle",
	"resultRef",
	"runId",
	"seq",
	"ts",
	"type",
	"workflowName",
];
/** The run projection (src/workflow/runtime-api.ts:26-80). */
const RUN_PROJECTION_KEYS = [
	"endedAt",
	"frontier",
	"graphId",
	"ownerUserId",
	"pauseReason",
	"pauseRequestedAt",
	"payload",
	"resumeFromRunId",
	"runId",
	"sourceSha256",
	"startedAt",
	"status",
	"stopReason",
	"stopRequestedAt",
	"stoppedBy",
	"updatedAt",
	"workflowName",
];
const CONTROL_KEYS = ["amendments", "currentBeat", "driverLease", "revision", "runId", "updatedAt"];

/** Agent steps on the target's scripted models (the reference: `mock:*`, src/mock-llm.ts). */
const AGENT_EXECUTION =
	'{ schema: "choreograph.execution-binding.v1", controller: "composite", modelUse: "agentic", isolation: "sandbox", effects: "capability-bound", reproducibility: "nondeterministic", capabilities: ["choreograph.agent"], authority: { minimumRole: "editor", dangerousOps: false }, mayInvokeChildren: false }';

/** One stalled sitting, then a phase whose sitting must never start once the run is stopped. */
function stalledThenNextSource(name: string): string {
	return `export const meta = {
	name: ${JSON.stringify(name)},
	description: "A stalled sitting, then a phase after it.",
	phases: [{ title: "first" }, { title: "second" }],
	execution: ${AGENT_EXECUTION},
	inputs: { type: "object" },
}
phase("first")
await agent("Wait.", { label: "the Sleeper", model: "mock:stall", provider: "openrouter", toolMode: "none", maxTurns: 2 })
phase("second")
await agent("Finish.", { label: "the Censor", model: "mock:done", provider: "openrouter", toolMode: "none", maxTurns: 2 })
return {}
`;
}

/** One stalled sitting and nothing after it. */
function stalledOnlySource(name: string): string {
	return `export const meta = {
	name: ${JSON.stringify(name)},
	description: "One stalled sitting.",
	phases: [{ title: "only" }],
	execution: ${AGENT_EXECUTION},
	inputs: { type: "object" },
}
phase("only")
await agent("Wait.", { label: "the Sleeper", model: "mock:stall", provider: "openrouter", toolMode: "none", maxTurns: 2 })
return {}
`;
}

async function waitForLiveSitting(http: Http, runId: string, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const body = (await http.get(`/api/workflows/runs/${runId}/agents`)).json();
		if (body.agents?.some((agent: any) => agent.status === "running")) return;
		if (Date.now() > deadline)
			throw new Error(`run ${runId} never had a running sitting: ${JSON.stringify(body).slice(0, 400)}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}

function envelope(source: string, overrides: Record<string, unknown> = {}) {
	const name = /name: "([^"]+)"/.exec(source)?.[1] ?? "contract";
	return {
		schema: "choreograph.invocation-envelope.v1",
		invocationId: `inv-contract-${Math.random().toString(36).slice(2, 12)}`,
		target: { workflowName: name, definitionDigest: sha256(source) },
		input: { n: 21 },
		actorRef: "user:owner",
		graph: { ownerPrincipal: "user:owner", graphId: "contract" },
		cause: { kind: "http" },
		...overrides,
		workflow_source: source,
	};
}

export const A_CASES = defineCases([
	// ── the registry and the schema face ──────────────────────────────────────────────────────────────────────────
	{
		id: "A.workflows.list.registry",
		title: "GET /api/workflows lists every registered workflow with its URI, digest, inputs and execution binding",
		routes: ["A.workflows.list"],
		async run({ http, has }) {
			if (has("direct")) expectUnauthenticated(await http.get("/api/workflows", { as: "none" }));
			const body = expectStatus(await http.get("/api/workflows"), 200);
			assert.deepEqual(keys(body), ["workflows"]);
			const names = body.workflows.map((workflow: any) => workflow.name);
			for (const name of BUILT_INS)
				assert.ok(names.includes(name), `the registry lacks ${name}: ${names.join(", ")}`);
			for (const workflow of body.workflows) {
				assert.equal(workflow.workflowUri, `urn:sophia:wf:${workflow.name}`);
				assert.match(workflow.definitionDigest, HEX64);
				assert.equal(typeof workflow.description, "string");
				assert.equal(typeof workflow.inputs, "object");
				assert.ok(workflow.executor === "gated" || workflow.executor === "dumb", `${workflow.name} executor`);
				assert.equal(workflow.execution?.schema, "choreograph.execution-binding.v1");
			}
		},
	},
	{
		id: "A.workflows.schema.face",
		title: "GET /api/workflows/{name}/schema answers the WorkflowBinding face of each built-in; an unknown name is 404 unknown_workflow",
		routes: ["A.workflows.schema"],
		workflows: ["B.graph-plan-v1"],
		async run({ http, has }) {
			const registry = expectStatus(await http.get("/api/workflows"), 200).workflows;
			for (const name of BUILT_INS) {
				const face = expectStatus(await http.get(`/api/workflows/${name}/schema`), 200);
				for (const field of [
					"name",
					"workflowUri",
					"definitionDigest",
					"executor",
					"execution",
					"inputSchema",
					"outputSchema",
				]) {
					assert.ok(field in face, `${name}/schema lacks ${field}: ${keys(face).join(", ")}`);
				}
				assert.equal(face.name, name);
				assert.equal(
					face.definitionDigest,
					registry.find((workflow: any) => workflow.name === name).definitionDigest,
				);
				assert.equal(face.execution.schema, "choreograph.execution-binding.v1");
			}
			const plan = expectStatus(await http.get("/api/workflows/graph-plan-v1/schema"), 200);
			assert.deepEqual([...plan.inputSchema.required].sort(), ["definition", "digest"]);
			const unknown = expectCodedError(
				await http.get("/api/workflows/no-such-workflow/schema"),
				404,
				"unknown_workflow",
			);
			assert.deepEqual(unknown.details, { name: "no-such-workflow" });
			if (has("direct"))
				expectUnauthenticated(await http.get("/api/workflows/graph-plan-v1/schema", { as: "none" }));
		},
	},
	// ── starting runs ─────────────────────────────────────────────────────────────────────────────────────────────
	{
		id: "A.workflows.run.async-journal",
		title: "POST /api/workflows/run answers 202 {runId, status: running, graph_id, workflowId}; the journal records the run",
		routes: ["A.workflows.run", "A.runs.get"],
		workflows: ["B.script"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const name = `contract-quick-${runTag}`;
			const { runId, reply } = await startRun(http, quickSource(name), { n: 21 });
			const started = reply.json();
			assert.deepEqual(keys(started), ["graph_id", "runId", "status", "workflowId"]);
			assert.equal(started.status, "running");
			assert.equal(started.graph_id, "contract");
			assert.equal(started.workflowId, name);
			const { header, events } = await waitForRun(http, runId);
			assert.deepEqual(keys(header), JOURNAL_HEADER_KEYS);
			assert.equal(header.run_id, runId);
			assert.equal(header.workflow_name, name);
			assert.equal(header.graph_id, "contract");
			assert.equal(header.owner_user_id, "owner");
			assert.equal(header.status, "completed");
			assert.equal(header.agent_count, 0);
			assert.ok(header.ended_at >= header.started_at);
			assert.deepEqual(
				events.map((event) => event.type),
				["run_started", "phase_entered", "log", "run_done"],
			);
			events.forEach((event, index) => {
				assert.deepEqual(keys(event), JOURNAL_EVENT_KEYS);
				assert.equal(event.seq, index, "seq is contiguous from 0");
				assert.equal(event.run_id, runId);
			});
			assert.deepEqual(events[0].payload.workflowName, name);
			assert.deepEqual(events[1].payload, { phaseIndex: 1, phaseTitle: "double" });
			assert.equal(events[1].label, "double");
			assert.deepEqual(events[2].payload, { msg: "doubling 21" });
			assert.deepEqual(events[3].payload, { status: "completed" });
		},
	},
	{
		id: "A.workflows.run.refusals",
		title: "POST /api/workflows/run refuses an unknown workflow and a missing workflow_name (400 invalid_request), and no credentials (401)",
		routes: ["A.workflows.run"],
		async run({ http, has }) {
			const unknown = expectCodedError(
				await http.post("/api/workflows/run", { workflow_name: "no-such-workflow", graph_id: "contract" }),
				400,
				"invalid_request",
			);
			assert.equal(unknown.message, "unknown workflow: no-such-workflow");
			expectCodedError(await http.post("/api/workflows/run", { graph_id: "contract" }), 400, "invalid_request");
			if (has("direct"))
				expectUnauthenticated(
					await http.post("/api/workflows/run", { workflow_name: "graph-plan-v1" }, { as: "none" }),
				);
		},
	},
	{
		id: "A.workflows.run.input-and-script-failures",
		title: "input that fails the workflow's schema, and a script that throws, are accepted (202) and end the run failed",
		routes: ["A.workflows.run", "A.runs.get"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const invalid = await startRun(http, quickSource(`contract-invalid-${runTag}`), { n: "not a number" });
			const failed = await waitForRun(http, invalid.runId);
			assert.equal(failed.header.status, "failed");
			const last = failed.events.at(-1);
			assert.equal(last.type, "run_done");
			assert.deepEqual(last.payload, {
				status: "failed",
				error: { code: "invalid_input", message: "workflow input does not satisfy its declared JSON Schema" },
			});
			assert.ok(failed.events.some((event) => event.type === "error" && event.payload?.code === "invalid_input"));
			const thrown = await startRun(http, failingSource(`contract-throws-${runTag}`), {});
			const thrownRun = await waitForRun(http, thrown.runId);
			assert.equal(thrownRun.header.status, "failed");
			assert.equal(thrownRun.events.at(-1).type, "run_done");
			assert.equal(thrownRun.events.at(-1).payload.status, "failed");
		},
	},
	{
		id: "A.invocations.sync-receipt",
		title: "POST /api/invocations runs a program synchronously: 200 {runId, status: completed, result, receipt (choreograph.invocation-receipt.v1)}",
		routes: ["A.invocations"],
		workflows: ["B.script"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const source = quickSource(`contract-invoke-${runTag}`);
			const request = envelope(source, { idempotencyKey: `idem-${runTag}` });
			const body = expectStatus(await http.post("/api/invocations", request), 200);
			assert.match(body.runId, RUN_ID);
			assert.equal(body.status, "completed");
			assert.deepEqual(body.result, { doubled: 42 });
			const receipt = body.receipt;
			assert.equal(receipt.schema, "choreograph.invocation-receipt.v1");
			assert.equal(receipt.invocationId, request.invocationId);
			assert.equal(receipt.target.workflowName, request.target.workflowName);
			assert.equal(receipt.target.definitionDigest, sha256(source), "definitionDigest is the sha256 of the source");
			assert.equal(receipt.execution.schema, "choreograph.execution-binding.v1");
			assert.equal(receipt.execution.controller, "composite");
			assert.equal(receipt.execution.modelUse, "none");
			const journal = expectStatus(await http.get(`/api/workflows/runs/${body.runId}`), 200);
			assert.equal(journal.header.status, "completed");
		},
	},
	{
		id: "A.invocations.async",
		title: "POST /api/invocations with Prefer: respond-async answers 202 {runId, invocationId, status: running, graph_id, workflowId}",
		routes: ["A.invocations"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const source = quickSource(`contract-invoke-async-${runTag}`);
			const request = envelope(source);
			const body = expectStatus(
				await http.post("/api/invocations", request, { headers: { prefer: "respond-async" } }),
				202,
			);
			assert.deepEqual(keys(body), ["graph_id", "invocationId", "runId", "status", "workflowId"]);
			assert.equal(body.invocationId, request.invocationId);
			assert.equal(body.status, "running");
			assert.equal((await waitForRun(http, body.runId)).header.status, "completed");
		},
	},
	{
		id: "A.invocations.envelope-faults",
		title: "the envelope's faults: invalid_envelope 400, actor_mismatch 403, definition_digest_mismatch 409 with details",
		routes: ["A.invocations"],
		needs: ["dynamic-source"],
		async run({ http, runTag, has }) {
			const source = quickSource(`contract-invoke-faults-${runTag}`);
			const noSchema = expectCodedError(
				await http.post("/api/invocations", { ...envelope(source), schema: undefined }),
				400,
				"invalid_envelope",
			);
			assert.equal(noSchema.message, "expected schema 'choreograph.invocation-envelope.v1'");
			expectCodedError(
				await http.post("/api/invocations", envelope(source, { invocationId: "has spaces" })),
				400,
				"invalid_envelope",
			);
			expectCodedError(
				await http.post("/api/invocations", envelope(source, { cause: { kind: "telepathy" } })),
				400,
				"invalid_envelope",
			);
			// Through a door (gardend locally, the gateway hosted) the door binds actorRef to its caller, so only a
			// direct target can be shown another actor (family M: M.proxy.binds-invocations).
			if (has("direct")) {
				const actor = expectCodedError(
					await http.post("/api/invocations", envelope(source, { actorRef: "user:someone-else" })),
					403,
					"actor_mismatch",
				);
				assert.deepEqual(actor.details, { authenticatedActorRef: "user:owner" });
			}
			const zero = "0".repeat(64);
			const digest = expectCodedError(
				await http.post(
					"/api/invocations",
					envelope(source, {
						target: { workflowName: `contract-invoke-faults-${runTag}`, definitionDigest: zero },
					}),
				),
				409,
				"definition_digest_mismatch",
			);
			assert.deepEqual(digest.details, { expected: zero, actual: sha256(source) });
			if (has("direct"))
				expectUnauthenticated(await http.post("/api/invocations", envelope(source), { as: "none" }));
		},
	},
	{
		id: "A.invocations.idempotency",
		title: "v1 addition (design §6.6): a repeat of an envelope with the same idempotencyKey answers the first run (same runId and invocationId) and starts no second run",
		routes: ["A.invocations", "A.runs.list"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const graphId = `contract-idem-${runTag}`;
			const source = quickSource(`contract-idem-${runTag}`);
			const request = {
				...envelope(source, { idempotencyKey: `idem-${runTag}` }),
				graph: { ownerPrincipal: "user:owner", graphId },
			};
			const first = await http.post("/api/invocations", request, { headers: { prefer: "respond-async" } });
			assert.ok(first.status === 202, `first: ${first.status} ${first.text.slice(0, 300)}`);
			const second = await http.post("/api/invocations", request, { headers: { prefer: "respond-async" } });
			assert.ok(
				second.status === 200 || second.status === 202,
				`repeat: ${second.status} ${second.text.slice(0, 300)}`,
			);
			assert.equal(second.json().invocationId, first.json().invocationId);
			assert.equal(second.json().runId, first.json().runId, "a repeat answers the first run");
			await waitForRun(http, first.json().runId);
			const runs = expectStatus(await http.get(`/api/workflows/runs?graph_id=${graphId}`), 200);
			assert.equal(runs.count, 1, "no second run was started");
		},
	},
	// ── the runs list ─────────────────────────────────────────────────────────────────────────────────────────────
	{
		id: "A.runs.list.filters",
		title: "GET /api/workflows/runs answers {runs, count}, scoped by graph_id, limit and status, owner-only; bad parameters are 400",
		routes: ["A.runs.list"],
		needs: ["dynamic-source", "stranger"],
		async run({ http, runTag, has }) {
			const graphId = `contract-list-${runTag}`;
			const ok = await startRun(http, quickSource(`contract-list-ok-${runTag}`), { n: 1 }, { graphId });
			const bad = await startRun(http, failingSource(`contract-list-bad-${runTag}`), {}, { graphId });
			await waitForRun(http, ok.runId);
			await waitForRun(http, bad.runId);
			const all = expectStatus(await http.get(`/api/workflows/runs?graph_id=${graphId}`), 200);
			assert.deepEqual(keys(all), ["count", "runs"]);
			assert.equal(all.count, all.runs.length);
			assert.deepEqual(new Set(all.runs.map((run: any) => run.runId ?? run.run_id)), new Set([ok.runId, bad.runId]));
			const one = expectStatus(await http.get(`/api/workflows/runs?graph_id=${graphId}&limit=1`), 200);
			assert.equal(one.count, 1);
			const failed = expectStatus(await http.get(`/api/workflows/runs?graph_id=${graphId}&status=failed`), 200);
			assert.deepEqual(
				failed.runs.map((run: any) => run.runId ?? run.run_id),
				[bad.runId],
			);
			const stranger = expectStatus(
				await http.get(`/api/workflows/runs?graph_id=${graphId}`, { as: "stranger" }),
				200,
			);
			assert.equal(stranger.count, 0, "another person sees none of the owner's runs");
			expectFlatError(await http.get("/api/workflows/runs?since=soon"), 400, "Invalid since: soon");
			expectFlatError(await http.get("/api/workflows/runs?limit=0"), 400, "Invalid limit: 0");
			expectFlatError(await http.get("/api/workflows/runs?status=sleeping"), 400, "Invalid status: sleeping");
			expectCodedError(await http.get("/api/workflows/runs?view=sideways"), 400, "invalid_view");
			if (has("direct")) expectUnauthenticated(await http.get("/api/workflows/runs", { as: "none" }));
		},
	},
	{
		id: "A.runs.list.chat-sessions-view",
		title: "GET /api/workflows/runs?view=chat-sessions answers the chat list view",
		routes: ["A.runs.list"],
		async run({ http }) {
			const body = expectStatus(await http.get("/api/workflows/runs?view=chat-sessions&graph_id=contract"), 200);
			assert.ok(
				Array.isArray(body.sessions ?? body.chats ?? body.runs),
				`a list: ${JSON.stringify(body).slice(0, 300)}`,
			);
		},
	},
	// ── the journal and its events ────────────────────────────────────────────────────────────────────────────────
	{
		id: "A.runs.get.access",
		title: "run-scoped routes answer 404 {error: Run not found} for an unknown run, 403 {error: Forbidden} to another person, 401 without credentials",
		routes: [
			"A.runs.get",
			"A.runs.events",
			"A.runs.agents",
			"A.runs.control",
			"A.runs.driver",
			"A.runs.amendments",
			"A.runs.pause",
			"A.runs.stop",
		],
		needs: ["dynamic-source", "stranger"],
		async run({ http, runTag, has }) {
			const { runId } = await startRun(http, quickSource(`contract-access-${runTag}`), { n: 2 });
			await waitForRun(http, runId);
			const reads = ["", "/events", "/agents", "/control"];
			const writes = ["/driver", "/amendments", "/pause", "/stop"];
			for (const tail of reads) {
				expectFlatError(await http.get(`/api/workflows/runs/wfr-contract-missing${tail}`), 404, "Run not found");
				expectFlatError(
					await http.get(`/api/workflows/runs/${runId}${tail}`, { as: "stranger" }),
					403,
					"Forbidden",
				);
				if (has("direct"))
					expectUnauthenticated(
						await http.get(`/api/workflows/runs/${runId}${tail}`, { as: "none" }),
						"owner-or-token",
					);
			}
			for (const tail of writes) {
				expectFlatError(
					await http.post(`/api/workflows/runs/wfr-contract-missing${tail}`, {}),
					404,
					"Run not found",
				);
				expectFlatError(
					await http.post(`/api/workflows/runs/${runId}${tail}`, {}, { as: "stranger" }),
					403,
					"Forbidden",
				);
				if (has("direct"))
					expectUnauthenticated(await http.post(`/api/workflows/runs/${runId}${tail}`, {}, { as: "none" }));
			}
		},
	},
	{
		id: "A.runs.events.json",
		title: "GET …/events (JSON) answers a bare array of Contract A events, ?since inclusive, with X-Next-Since",
		routes: ["A.runs.events"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const name = `contract-events-${runTag}`;
			const { runId } = await startRun(http, quickSource(name), { n: 3 });
			await waitForRun(http, runId);
			const all = await http.get(`/api/workflows/runs/${runId}/events`);
			const events = expectStatus(all, 200);
			assert.ok(Array.isArray(events), "a bare array");
			assert.deepEqual(
				events.map((event: any) => event.type),
				["run.started", "phase.entered", "log", "run.finished"],
			);
			for (const event of events) {
				assert.deepEqual(
					keys(event).filter((key) => key !== "status"),
					TELEMETRY_KEYS,
				);
				assert.equal(event.runId, runId);
				assert.equal(event.workflowName, name);
				assert.equal(event.resultRef, runId);
			}
			assert.equal(events.at(-1).status, "completed");
			assert.equal(events[1].phaseIndex, 1);
			assert.equal(events[1].phaseTitle, "double");
			assert.equal(events[1].nodeId, "double");
			assert.equal(all.headers.get("x-next-since"), String(events.at(-1).seq + 1));
			const tail = expectStatus(await http.get(`/api/workflows/runs/${runId}/events?since=2`), 200);
			assert.deepEqual(
				tail.map((event: any) => event.seq),
				[2, 3],
				"?since=N is inclusive",
			);
			const beyond = await http.get(`/api/workflows/runs/${runId}/events?since=99`);
			assert.deepEqual(expectStatus(beyond, 200), []);
			assert.equal(beyond.headers.get("x-next-since"), "99");
		},
	},
	{
		id: "A.runs.events.sse-replay",
		title: "GET …/events (SSE) of a finished run: `:ok`, one frame per event named by its type with id = seq, then `:eof` and close; Last-Event-ID resumes at +1",
		routes: ["A.runs.events"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const { runId } = await startRun(http, quickSource(`contract-sse-${runTag}`), { n: 4 });
			await waitForRun(http, runId);
			const stream = await http.sse(`/api/workflows/runs/${runId}/events`);
			assert.equal(stream.status, 200);
			assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);
			assert.equal(stream.headers.get("cache-control"), "no-cache, no-transform");
			assert.equal(stream.items[0]?.kind, "comment");
			assert.equal(stream.comments[0], "ok");
			assert.equal(stream.comments.at(-1), "eof");
			assert.ok(stream.closedByServer, "the stream ends after the replay of a finished run");
			assert.deepEqual(
				stream.frames.map((frame) => frame.event),
				["run.started", "phase.entered", "log", "run.finished"],
			);
			stream.frames.forEach((frame, index) => {
				assert.equal(frame.id, String(index));
				const data = JSON.parse(frame.data);
				assert.equal(data.type, frame.event);
				assert.equal(data.seq, index);
			});
			const resumed = await http.sse(`/api/workflows/runs/${runId}/events`, { headers: { "last-event-id": "1" } });
			assert.deepEqual(
				resumed.frames.map((frame) => frame.id),
				["2", "3"],
				"Last-Event-ID is the last seen: resume at +1",
			);
			const since = await http.sse(`/api/workflows/runs/${runId}/events?since=1`);
			assert.deepEqual(
				since.frames.map((frame) => frame.id),
				["1", "2", "3"],
				"?since=N is inclusive",
			);
		},
	},
	{
		id: "A.runs.events.sse-live",
		title: "GET …/events (SSE) of a running run tails it live through run.finished, then `:eof`",
		routes: ["A.runs.events"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const { runId } = await startRun(http, journeySource(`contract-sse-live-${runTag}`, 3), { ms: 600 });
			const stream = await http.sse(`/api/workflows/runs/${runId}/events`, { timeoutMs: 30_000 });
			assert.ok(stream.closedByServer, "the stream ends after run.finished");
			const names = stream.frames.map((frame) => frame.event);
			assert.equal(names[0], "run.started");
			assert.equal(names.at(-1), "run.finished");
			assert.equal(names.filter((name) => name === "log").length, 3);
			const seqs = stream.frames.map((frame) => Number(frame.id));
			assert.deepEqual(
				seqs,
				[...seqs].sort((a, b) => a - b),
				"frames arrive in seq order",
			);
			assert.equal(new Set(seqs).size, seqs.length, "no frame twice");
			assert.equal(stream.comments.at(-1), "eof");
		},
	},
	{
		id: "A.runs.agents.projection",
		title: "GET …/agents answers {run, agents}: the run projection, and one entry per sitting",
		routes: ["A.runs.agents"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const name = `contract-agents-${runTag}`;
			const source = quickSource(name);
			const { runId } = await startRun(http, source, { n: 5 });
			await waitForRun(http, runId);
			const body = expectStatus(await http.get(`/api/workflows/runs/${runId}/agents`), 200);
			assert.deepEqual(keys(body), ["agents", "run"]);
			assert.deepEqual(body.agents, []);
			assert.deepEqual(keys(body.run), RUN_PROJECTION_KEYS);
			assert.equal(body.run.runId, runId);
			assert.equal(body.run.workflowName, name);
			assert.equal(body.run.graphId, "contract");
			assert.equal(body.run.ownerUserId, "owner");
			assert.equal(body.run.status, "completed");
			assert.equal(body.run.sourceSha256, sha256(source));
			assert.equal(body.run.resumeFromRunId, null);
			assert.equal(body.run.frontier.kind, "run-finished");
		},
	},
	// ── run control: driver, amendments, pause, stop ──────────────────────────────────────────────────────────────
	{
		id: "A.runs.control.driver",
		title: "GET …/control answers {control}; POST …/driver claims (a later claim takes the lease over, epoch + 1) and releases; a non-holder's release is 409 not_driver",
		routes: ["A.runs.control", "A.runs.driver"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const { runId } = await startRun(http, journeySource(`contract-driver-${runTag}`, 3), { ms: 800 });
			await waitForLog(http, runId, /beat b1/);
			const before = expectStatus(await http.get(`/api/workflows/runs/${runId}/control`), 200);
			assert.deepEqual(keys(before), ["control"]);
			assert.deepEqual(keys(before.control), CONTROL_KEYS);
			assert.equal(before.control.runId, runId);
			assert.equal(before.control.driverLease, null);
			assert.deepEqual(before.control.amendments, []);
			expectFlatError(await http.post(`/api/workflows/runs/${runId}/driver`, {}), 400, "clientId is required");
			const a = expectStatus(await http.post(`/api/workflows/runs/${runId}/driver`, { clientId: "client-a" }), 200);
			assert.equal(a.applied, true);
			assert.equal(a.driver, "client-a");
			assert.equal(a.control.driverLease.clientId, "client-a");
			assert.equal(a.control.driverLease.holder, "client-a");
			assert.ok(a.control.revision > before.control.revision, "a claim moves the revision");
			const b = expectStatus(await http.post(`/api/workflows/runs/${runId}/driver`, { clientId: "client-b" }), 200);
			assert.equal(b.driver, "client-b");
			assert.equal(b.control.driverLease.epoch, a.control.driverLease.epoch + 1);
			const stale = await http.post(`/api/workflows/runs/${runId}/driver`, {
				clientId: "client-a",
				action: "release",
			});
			const refused = expectStatus(stale, 409);
			assert.equal(refused.applied, false);
			assert.equal(refused.reason, "not_driver");
			const released = expectStatus(
				await http.post(`/api/workflows/runs/${runId}/driver`, { clientId: "client-b", action: "release" }),
				200,
			);
			assert.equal(released.control.driverLease, null);
			await waitForRun(http, runId);
		},
	},
	{
		id: "A.runs.amendments.beats",
		title: "POST …/amendments (the driver, at the current revision and lease epoch) skips a beat and reparameterizes another (202); a non-driver is 409; bad bodies are 400",
		routes: ["A.runs.amendments", "A.runs.driver", "A.runs.control"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const { runId } = await startRun(http, journeySource(`contract-amend-${runTag}`, 4), { ms: 1200 });
			await waitForLog(http, runId, /beat b1/);
			const claim = expectStatus(
				await http.post(`/api/workflows/runs/${runId}/driver`, { clientId: "driver" }),
				200,
			);
			let control = claim.control;
			const amend = (body: Record<string, unknown>) => http.post(`/api/workflows/runs/${runId}/amendments`, body);
			const skip = await amend({
				clientId: "driver",
				amendmentId: `skip-${runTag}`,
				kind: "skip",
				targetBeatId: "b3",
				expectedRevision: control.revision,
				leaseEpoch: control.driverLease.epoch,
			});
			const skipped = expectStatus(skip, 202);
			control = skipped.control;
			const reparam = expectStatus(
				await amend({
					clientId: "driver",
					amendmentId: `reparam-${runTag}`,
					kind: "reparameterize",
					targetBeatId: "b4",
					payload: { parameters: { n: 40 } },
					expectedRevision: control.revision,
					leaseEpoch: control.driverLease.epoch,
				}),
				202,
			);
			assert.ok(reparam.control.amendments.length >= 1, "the queued amendments are on the control row");
			const notDriver = expectStatus(
				await amend({
					clientId: "someone-else",
					amendmentId: `x-${runTag}`,
					kind: "skip",
					targetBeatId: "b4",
					expectedRevision: reparam.control.revision,
					leaseEpoch: reparam.control.driverLease.epoch,
				}),
				409,
			);
			assert.equal(notDriver.reason, "not_driver");
			expectFlatError(await amend({ clientId: "driver" }), 400, "clientId and amendmentId are required");
			expectFlatError(
				await amend({
					clientId: "driver",
					amendmentId: `bad-${runTag}`,
					kind: "reparameterize",
					targetBeatId: "b4",
					payload: { n: 1 },
					expectedRevision: reparam.control.revision,
					leaseEpoch: reparam.control.driverLease.epoch,
				}),
				400,
				"reparameterize payload must contain exactly parameters",
			);
			expectFlatError(
				await amend({ clientId: "driver", amendmentId: "k", kind: "teleport" }),
				400,
				"kind must be skip, reorder, reparameterize, or directive",
			);
			expectFlatError(
				await amend({ clientId: "driver", amendmentId: "k", kind: "skip" }),
				400,
				"expectedRevision is required",
			);
			expectFlatError(
				await amend({ clientId: "driver", amendmentId: "k", kind: "skip", expectedRevision: 0 }),
				400,
				"leaseEpoch is required",
			);
			const done = await waitForRun(http, runId);
			assert.equal(done.header.status, "completed");
			assert.deepEqual(logs(done.events), ["beat b1 n=1", "beat b2 n=2", "beat b4 n=40"]);
			assert.deepEqual(done.events.find((event) => event.type === "run_done")?.payload, { status: "completed" });
		},
	},
	{
		id: "A.runs.pause.next-beat",
		title: "POST …/pause answers 202 {run: pausing}; the run stops at its next undecided beat and ends `paused`",
		routes: ["A.runs.pause", "A.runs.list"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const graphId = `contract-pause-${runTag}`;
			const { runId } = await startRun(
				http,
				journeySource(`contract-pause-${runTag}`, 5),
				{ ms: 1000 },
				{ graphId },
			);
			await waitForLog(http, runId, /beat b1/);
			const paused = expectStatus(
				await http.post(`/api/workflows/runs/${runId}/pause`, { reason: "contract pause" }),
				202,
			);
			assert.deepEqual(keys(paused), ["run"]);
			assert.deepEqual(keys(paused.run), RUN_PROJECTION_KEYS);
			assert.equal(paused.run.status, "pausing");
			assert.equal(paused.run.pauseReason, "contract pause");
			assert.equal(typeof paused.run.pauseRequestedAt, "number");
			const done = await waitForRun(http, runId, ENDED, 30_000);
			assert.equal(done.header.status, "paused");
			assert.deepEqual(done.events.at(-1).payload, { status: "paused" });
			const ran = logs(done.events);
			assert.ok(ran.length >= 1 && ran.length < 5, `a paused run runs no further beat: ${ran.join(", ")}`);
			const list = expectStatus(await http.get(`/api/workflows/runs?graph_id=${graphId}&status=paused`), 200);
			assert.equal(list.count, 1);
			const projection = expectStatus(await http.get(`/api/workflows/runs/${runId}/agents`), 200).run;
			assert.equal(projection.status, "paused");
			assert.equal(projection.resumeFromRunId, null);
			assert.equal(projection.frontier.kind, "before-beat");
		},
	},
	{
		id: "A.runs.stop.sittings",
		title: "POST …/stop ends a run's live sittings and starts no new one: {run: stopped, alreadyEnded: false, stoppedSittings: 1}; again is 200 alreadyEnded",
		routes: ["A.runs.stop", "A.runs.agents"],
		needs: ["dynamic-source", "body"],
		timeoutMs: 120_000,
		async run({ http, runTag }) {
			const { runId } = await startRun(http, stalledThenNextSource(`contract-stop-${runTag}`), {});
			await waitForLiveSitting(http, runId, 60_000);
			const stop = await http.post(`/api/workflows/runs/${runId}/stop`, { reason: "contract stop" });
			assert.ok(stop.status === 200 || stop.status === 202, `stop: ${stop.status} ${stop.text.slice(0, 300)}`);
			const body = stop.json();
			assert.deepEqual(keys(body), ["alreadyEnded", "run", "stoppedSittings"]);
			assert.equal(body.alreadyEnded, false);
			assert.equal(body.stoppedSittings, 1);
			assert.equal(body.run.stoppedBy, "owner");
			assert.equal(body.run.stopReason, "contract stop");
			const done = await waitForRun(http, runId, ENDED, 60_000);
			assert.equal(done.header.status, "stopped");
			assert.ok(logs(done.events).includes("Stopped by owner: contract stop"), "the journal says who stopped it");
			const queued = done.events.filter((event) => event.type === "node_queued").map((event) => event.label);
			assert.deepEqual(queued, ["the Sleeper"], "no sitting starts after the stop");
			const again = expectStatus(await http.post(`/api/workflows/runs/${runId}/stop`, {}), 200);
			assert.equal(again.alreadyEnded, true);
			assert.equal(again.run.status, "stopped");
		},
	},
	{
		id: "A.runs.stop.final-sitting",
		title: "a run stopped during its last sitting ends `stopped` (as the route says: 'mark the run stopped')",
		routes: ["A.runs.stop"],
		needs: ["dynamic-source", "body"],
		timeoutMs: 120_000,
		async run({ http, runTag }) {
			const { runId } = await startRun(http, stalledOnlySource(`contract-stop-last-${runTag}`), {});
			await waitForLiveSitting(http, runId, 60_000);
			const stop = await http.post(`/api/workflows/runs/${runId}/stop`, { reason: "contract stop" });
			assert.ok(stop.status === 200 || stop.status === 202, `stop: ${stop.status}`);
			const done = await waitForRun(http, runId, ENDED, 60_000);
			assert.equal(done.header.status, "stopped", `the run ended ${done.header.status}`);
		},
	},
	{
		id: "A.runs.stop.agent-free-journey",
		title: "a journey with no sittings, stopped between beats, runs no further beat and ends `stopped`",
		routes: ["A.runs.stop"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const { runId } = await startRun(http, journeySource(`contract-stop-journey-${runTag}`, 4), { ms: 1000 });
			await waitForLog(http, runId, /beat b1/);
			await http.post(`/api/workflows/runs/${runId}/stop`, { reason: "contract stop" });
			const done = await waitForRun(http, runId, ENDED, 30_000);
			const after = logs(done.events).slice(logs(done.events).indexOf("Stopped by owner: contract stop") + 1);
			assert.equal(
				done.header.status,
				"stopped",
				`the run ended ${done.header.status}; beats after the stop: ${after.join(", ")}`,
			);
		},
	},
	{
		id: "A.runs.stop.paused-and-ended",
		title: "stopping a paused run ends it `stopped` (200, alreadyEnded: false); stopping a completed run is 200 alreadyEnded: true",
		routes: ["A.runs.stop", "A.runs.pause"],
		needs: ["dynamic-source"],
		async run({ http, runTag }) {
			const quick = await startRun(http, quickSource(`contract-stop-ended-${runTag}`), { n: 1 });
			await waitForRun(http, quick.runId);
			const ended = expectStatus(await http.post(`/api/workflows/runs/${quick.runId}/stop`, {}), 200);
			assert.equal(ended.alreadyEnded, true);
			assert.equal(ended.run.status, "completed");
			assert.equal(ended.stoppedSittings, 0);
			const journey = await startRun(http, journeySource(`contract-stop-paused-${runTag}`, 4), { ms: 800 });
			await waitForLog(http, journey.runId, /beat b1/);
			expectStatus(await http.post(`/api/workflows/runs/${journey.runId}/pause`, {}), 202);
			assert.equal((await waitForRun(http, journey.runId)).header.status, "paused");
			const stopped = expectStatus(await http.post(`/api/workflows/runs/${journey.runId}/stop`, {}), 200);
			assert.equal(stopped.alreadyEnded, false);
			assert.equal(stopped.run.status, "stopped");
			assert.equal(stopped.run.stoppedBy, "owner");
		},
	},
]);
