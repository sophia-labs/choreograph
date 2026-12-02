/**
 * The Sophia Compute API inventory: every route of the design's §1.1 (families A–N), classified.
 *
 * This table is the source of `contract/routes.json` (`pnpm contract:inventory --write`). Classes: 1 = contract,
 * served by both deployments and versioned; 2 = proposed deprecation (Vera, 2026-12-01: the dispositions below); 3 =
 * internal, not part of the offer. Every route served by the reference's own routers names its `matcher`, the exact
 * literal or regular expression its router compares; `pnpm contract:inventory` fails when the reference's source has a
 * matcher this table does not name, or this table names one the source does not have.
 *
 * Source pointers: `src/…` is the reference (choreograph at tag `compute-contract-v1`); `gd:` is gardend
 * (`sophia-labs/gardend`) `main` at 212f603; `vh:` is Vehicle (`sophia-labs/vehicle`) `main` at e7c682b.
 */

export type Family = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J" | "K" | "L" | "M" | "N";
export type ContractClass = 1 | 2 | 3;
export type Server = "choreograph" | "choreograph-unix" | "browser-service" | "gardend" | "ride-host";
export type Streaming = "none" | "sse" | "sse-or-json" | "websocket" | "mcp" | "acp-sse" | "bytes" | "proxy";
export type Auth =
	/** `x-internal-service` + `x-user-id`, or a bearer (`requireAuthenticatedOwner`). */
	| "owner"
	/** As `owner`, or `?token=` for EventSource (`requireAuthenticatedOwnerOrToken`). */
	| "owner-or-token"
	/** A Cognito bearer, or internal-service (`resolveBearerOnlyBillingCaller`). */
	| "billing-caller"
	/** The notebook gateway's headers (`notebookBinding`). */
	| "notebook-gateway"
	| "stripe-signature"
	| "none"
	/** The Unix socket's bearer (`PHANES_TRANSCRIBE_TOKEN`). */
	| "internal-token"
	/** gardend's loopback auth (a key or a minted token with a scope). */
	| "gardend"
	/** Ride v2's own principal rules (`vh:protocol/ride-v2.md` "Trust"). */
	| "ride";

/** Vera's ruling of 2026-12-01 (design §6.4 Q1) on a class-2 surface. */
export type Disposition = "deprecate" | "keep-until-bodies-then-deprecate";

export interface RouteEntry {
	readonly id: string;
	readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "WS" | "ANY";
	/** The path, with `{name}` for a segment. */
	readonly path: string;
	readonly family: Family;
	readonly class: ContractClass;
	readonly server: Server;
	/** The reference router's matcher (see `reference.ts`); absent for gardend and ride routes. */
	readonly matcher?: string;
	readonly source: string;
	readonly auth: Auth;
	readonly streaming: Streaming;
	/** Schema ids of the request body, where it has one. */
	readonly request?: readonly string[];
	/** Schema ids of the success body (or of the frames of a stream). */
	readonly response?: readonly string[];
	readonly disposition?: Disposition;
	/** What a case needs beyond the server itself. */
	readonly needs?: readonly ("body" | "bwrap" | "graph" | "stripe" | "s3-evidence" | "evolution" | "provider")[];
	/** New in the contract: the reference does not serve it (so it has no matcher there). */
	readonly new?: true;
	readonly notes?: string;
}

const O = "src/orchestrator.ts";

const re = (source: string) => `re:${source}`;

// ── A. Workflows and runs (class 1) ──────────────────────────────────────────────────────────────────────────────
const A: RouteEntry[] = [
	{
		id: "A.workflows.list",
		method: "GET",
		path: "/api/workflows",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: "/api/workflows",
		source: `${O}:2348`,
		auth: "owner",
		streaming: "none",
		notes: "the registry: {workflows: [{name, workflowUri, definitionDigest, inputs, executor, execution, …}]}",
	},
	{
		id: "A.workflows.schema",
		method: "GET",
		path: "/api/workflows/{name}/schema",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/([^/]+)\\/schema$"),
		source: `${O}:2364`,
		auth: "owner",
		streaming: "none",
		response: ["choreograph.execution-binding.v1"],
		notes: "the api:WorkflowBinding face; 404 {error: {code: unknown_workflow}}",
	},
	{
		id: "A.workflows.run",
		method: "POST",
		path: "/api/workflows/run",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: "/api/workflows/run",
		source: `${O}:3492`,
		auth: "owner",
		streaming: "none",
		request: ["choreograph.invocation-envelope.v1", "sophia.graph-plan.v1"],
		notes: "the legacy body {workflow_name, workflow_source?, workflow_args, graph_id, graph_owner} (async 202 {runId}); with `schema` it is the envelope; WORKFLOW_DYNAMIC_SOURCE=1 admits workflow_source",
	},
	{
		id: "A.invocations",
		method: "POST",
		path: "/api/invocations",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: "/api/invocations",
		source: `${O}:3492`,
		auth: "owner",
		streaming: "none",
		request: ["choreograph.invocation-envelope.v1"],
		response: ["choreograph.invocation-receipt.v1"],
		notes: "the canonical face; programs sync by default, `Prefer: respond-async` → 202",
	},
	{
		id: "A.runs.list",
		method: "GET",
		path: "/api/workflows/runs",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: "/api/workflows/runs",
		source: `${O}:4821`,
		auth: "owner",
		streaming: "none",
		notes: "{runs, count}; ?since&limit&status&graph_id; ?view=chat-sessions is the chat list (src/chat-session-routes.ts:43, 104)",
	},
	{
		id: "A.runs.get",
		method: "GET",
		path: "/api/workflows/runs/{runId}",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)$"),
		source: `${O}:2477`,
		auth: "owner-or-token",
		streaming: "none",
		notes: "the journal {header, events}",
	},
	{
		id: "A.runs.events",
		method: "GET",
		path: "/api/workflows/runs/{runId}/events",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/events$"),
		source: `${O}:2508`,
		auth: "owner-or-token",
		streaming: "sse-or-json",
		notes: "Contract A (src/workflow/run-telemetry.ts): SSE with `:ok`, dot-named events, `:eof`; JSON is a bare array with X-Next-Since; ?since=N inclusive, Last-Event-ID + 1",
	},
	{
		id: "A.runs.agents",
		method: "GET",
		path: "/api/workflows/runs/{runId}/agents",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/agents$"),
		source: `${O}:2633`,
		auth: "owner-or-token",
		streaming: "none",
		notes: "{run, agents} (src/workflow/runtime-api.ts:26-80)",
	},
	{
		id: "A.runs.control",
		method: "GET",
		path: "/api/workflows/runs/{runId}/control",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/control$"),
		source: `${O}:2664`,
		auth: "owner-or-token",
		streaming: "none",
	},
	{
		id: "A.runs.driver",
		method: "POST",
		path: "/api/workflows/runs/{runId}/driver",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/driver$"),
		source: `${O}:2685`,
		auth: "owner",
		streaming: "none",
		notes: "claim or release the run's driver lease; 409 with a reason on conflict",
	},
	{
		id: "A.runs.amendments",
		method: "POST",
		path: "/api/workflows/runs/{runId}/amendments",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/amendments$"),
		source: `${O}:2735`,
		auth: "owner",
		streaming: "none",
		response: ["choreograph.workflow-beat-decision.v1"],
		notes: "skip | reorder | reparameterize | directive; revision- and lease-fenced; 202",
	},
	{
		id: "A.runs.pause",
		method: "POST",
		path: "/api/workflows/runs/{runId}/pause",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/pause$"),
		source: `${O}:2802`,
		auth: "owner",
		streaming: "none",
		notes: "202 {run}; the run pauses at its next journey beat. The reference has no resume: a paused run stays paused (no route resumes it; resumeFromRunId is always null)",
	},
	{
		id: "A.runs.stop",
		method: "POST",
		path: "/api/workflows/runs/{runId}/stop",
		family: "A",
		class: 1,
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/stop$"),
		source: `${O}:2829`,
		auth: "owner",
		streaming: "none",
		notes: "200 when the run has ended, else 202: {run, alreadyEnded, stoppedSittings}",
	},
	{
		id: "A.runs.evidence",
		method: "GET",
		path: "/api/workflows/runs/{runId}/evidence",
		family: "A",
		class: 2,
		disposition: "deprecate",
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/evidence$"),
		source: `${O}:2394`,
		auth: "owner",
		streaming: "bytes",
		needs: ["s3-evidence"],
		notes: "goes with the hoja swarm (B, class 2); 503 without CHOREOGRAPH_EVIDENCE_S3_URL",
	},
	{
		id: "A.runs.evidence.head",
		method: "HEAD",
		path: "/api/workflows/runs/{runId}/evidence",
		family: "A",
		class: 2,
		disposition: "deprecate",
		server: "choreograph",
		matcher: re("^\\/api\\/workflows\\/runs\\/([^/]+)\\/evidence$"),
		source: `${O}:2394`,
		auth: "owner",
		streaming: "bytes",
		needs: ["s3-evidence"],
	},
];

// ── C. Agent sessions (class 1) ─────────────────────────────────────────────────────────────────────────────────
const sessionRoute = (
	id: string,
	method: RouteEntry["method"],
	tail: string,
	matcher: string,
	line: number,
	extra: Partial<RouteEntry> = {},
): RouteEntry => ({
	id: `C.${id}`,
	method,
	path: `/api/agent-sessions${tail}`,
	family: "C",
	class: 1,
	server: "choreograph",
	matcher,
	source: `${O}:${line}`,
	auth: "owner",
	streaming: "none",
	...extra,
});
const SCHEDULES = re("^\\/api\\/agent-sessions\\/([^/]+)\\/schedules(?:\\/([^/]+))?(?:\\/cancel)?$");
const C: RouteEntry[] = [
	sessionRoute("sessions.create-or-continue", "POST", "", "/api/agent-sessions", 2866, {
		request: ["choreograph.agent-session-command.v1"],
		response: ["choreograph.agent-session-document.v1"],
		needs: ["body"],
		notes: "docs/agent-session-contract.md §3; src/session-thread-route.ts",
	}),
	sessionRoute("sessions.thread", "GET", "/thread", "/api/agent-sessions/thread", 2867, {
		notes: "find a thread's Session, sending nothing (contract §3)",
	}),
	sessionRoute("sessions.get", "GET", "/{sessionId}", re("^\\/api\\/agent-sessions\\/([^/]+)$"), 3448, {
		auth: "owner-or-token",
		response: ["choreograph.agent-session-document.v1", "choreograph.agent-session-collab.v1"],
	}),
	sessionRoute(
		"sessions.events",
		"GET",
		"/{sessionId}/events",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/events$"),
		3043,
		{
			auth: "owner-or-token",
			streaming: "sse-or-json",
			response: ["choreograph.agent-session-event.v1"],
			notes: "SSE or JSON with X-Next-Since; 410 resume_point_expired past retention (contract §7.1)",
		},
	),
	sessionRoute(
		"sessions.document-ops",
		"GET",
		"/{sessionId}/document-ops",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/document-ops$"),
		3084,
		{ auth: "owner-or-token" },
	),
	sessionRoute(
		"sessions.headed-close",
		"POST",
		"/{sessionId}/headed-close",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/headed-close$"),
		3103,
		{ needs: ["body"] },
	),
	sessionRoute(
		"sessions.driver",
		"POST",
		"/{sessionId}/driver",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/driver$"),
		3126,
		{
			response: ["choreograph.agent-session-control.v1"],
		},
	),
	sessionRoute(
		"sessions.steer",
		"POST",
		"/{sessionId}/steer",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/steer$"),
		3159,
		{
			needs: ["body"],
		},
	),
	sessionRoute(
		"sessions.cancel",
		"POST",
		"/{sessionId}/cancel",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/cancel$"),
		3160,
		{
			response: ["choreograph.agent-session-cancellation.v1"],
		},
	),
	sessionRoute(
		"sessions.commands.post",
		"POST",
		"/{sessionId}/commands",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/commands$"),
		3262,
		{ request: ["choreograph.agent-session-command.v1"], needs: ["body"] },
	),
	sessionRoute(
		"sessions.commands.list",
		"GET",
		"/{sessionId}/commands",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/commands$"),
		3438,
		{ auth: "owner-or-token", response: ["choreograph.agent-session-command.v1"] },
	),
	sessionRoute(
		"sessions.commands.cancel",
		"POST",
		"/{sessionId}/commands/{commandId}/cancel",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/commands\\/([^/]+)\\/cancel$"),
		3398,
	),
	sessionRoute("sessions.schedules.create", "POST", "/{sessionId}/schedules", SCHEDULES, 2924, {
		request: ["choreograph.agent-session-schedule-create.v1"],
		response: ["choreograph.agent-session-schedule-created.v1"],
		notes: "definitions {once}, {interval}, {cron, UTC} (src/workflow/runtime-store.ts:1001-1003)",
	}),
	sessionRoute("sessions.schedules.list", "GET", "/{sessionId}/schedules", SCHEDULES, 2924),
	sessionRoute("sessions.schedules.get", "GET", "/{sessionId}/schedules/{scheduleId}", SCHEDULES, 2924),
	sessionRoute("sessions.schedules.update", "PATCH", "/{sessionId}/schedules/{scheduleId}", SCHEDULES, 2924, {
		request: ["choreograph.agent-session-schedule-control.v1"],
		response: ["choreograph.agent-session-schedule-control-receipt.v1"],
	}),
	sessionRoute(
		"sessions.schedules.cancel",
		"POST",
		"/{sessionId}/schedules/{scheduleId}/cancel",
		re("^\\/api\\/agent-sessions\\/([^/]+)\\/schedules\\/([^/]+)\\/cancel$"),
		2927,
		{
			request: ["choreograph.agent-session-schedule-cancel.v1"],
			response: ["choreograph.agent-session-schedule-cancelled.v1"],
		},
	),
];

// ── D. Notebooks and kernels (class 1; a body) ──────────────────────────────────────────────────────────────────
const D: RouteEntry[] = [
	{
		id: "D.notebooks.mcp",
		method: "POST",
		path: "/api/notebooks/mcp",
		family: "D",
		class: 1,
		server: "choreograph",
		matcher: "/api/notebooks/mcp",
		source: `${O}:1158`,
		auth: "notebook-gateway",
		streaming: "mcp",
		needs: ["body", "bwrap"],
		response: ["sophia.notebook.v1", "sophia.hosted-notebook-run.v1", "choreograph.notebook-projection.v1"],
		notes: "MCP over HTTP; eleven tools (src/notebooks/mcp.ts:22-120); 503 unless CHOREOGRAPH_SANDBOX_MODE=bwrap",
	},
];

// ── E. Raw bodies (class 2: kept until bodies ship, then deprecated) ──────────────────────────────────────────
const sandbox = (
	id: string,
	method: RouteEntry["method"],
	path: string,
	matcher: string,
	line: number,
	extra: Partial<RouteEntry> = {},
): RouteEntry => ({
	id: `E.${id}`,
	method,
	path,
	family: "E",
	class: 2,
	disposition: "keep-until-bodies-then-deprecate",
	server: "choreograph",
	matcher,
	source: `${O}:${line}`,
	auth: "owner",
	streaming: "none",
	needs: ["body"],
	...extra,
});
const E: RouteEntry[] = [
	sandbox("sandboxes.create", "POST", "/api/sandboxes", "/api/sandboxes", 1713, {
		notes: "non-agent sandboxes; an agent template answers 410",
	}),
	sandbox("sandboxes.list", "GET", "/api/sandboxes", "/api/sandboxes", 1834, { needs: [] }),
	sandbox("sandboxes.get", "GET", "/api/sandboxes/{id}", re("^\\/api\\/sandboxes\\/([^/]+)$"), 1854),
	sandbox(
		"sandboxes.events",
		"GET",
		"/api/sandboxes/{id}/events",
		re("^\\/api\\/sandboxes\\/([^/]+)\\/events$"),
		1872,
		{
			streaming: "sse",
		},
	),
	sandbox("sandboxes.kill", "POST", "/api/sandboxes/{id}/kill", re("^\\/api\\/sandboxes\\/([^/]+)\\/kill$"), 1899),
	sandbox("sandboxes.input", "POST", "/api/sandboxes/{id}/input", re("^\\/api\\/sandboxes\\/([^/]+)\\/input$"), 1932),
	sandbox("sandboxes.close", "POST", "/api/sandboxes/{id}/close", re("^\\/api\\/sandboxes\\/([^/]+)\\/close$"), 1974),
	sandbox(
		"sandboxes.execute",
		"POST",
		"/api/sandboxes/{id}/execute",
		re("^\\/api\\/sandboxes\\/([^/]+)\\/execute$"),
		2009,
	),
	sandbox(
		"sandboxes.interrupt",
		"POST",
		"/api/sandboxes/{id}/interrupt",
		re("^\\/api\\/sandboxes\\/([^/]+)\\/interrupt$"),
		2051,
	),
	sandbox("templates.list", "GET", "/api/templates", "/api/templates", 1609, { needs: [] }),
	sandbox("filesystems.list", "GET", "/api/filesystems", "/api/filesystems", 1616, { needs: [] }),
];

// ── F. Account (class 1, except chat seeds) ─────────────────────────────────────────────────────────────────────
const billing = (
	id: string,
	method: RouteEntry["method"],
	tail: string,
	line: number,
	extra: Partial<RouteEntry> = {},
): RouteEntry => ({
	id: `F.billing.${id}`,
	method,
	path: `/api/billing/${tail}`,
	family: "F",
	class: 1,
	server: "choreograph",
	matcher: `/api/billing/${tail}`,
	source: `${O}:${line}`,
	auth: "billing-caller",
	streaming: "none",
	...extra,
});
const F: RouteEntry[] = [
	{
		id: "F.models",
		method: "GET",
		path: "/api/models",
		family: "F",
		class: 1,
		server: "choreograph",
		matcher: "/api/models",
		source: `${O}:1623`,
		auth: "none",
		streaming: "none",
		response: ["choreograph.chat-models.v1"],
		notes: "?view=chat is choreograph.chat-models.v1 (src/chat-model-routes.ts:33); without it the OpenRouter catalogue rows",
	},
	billing("balance", "GET", "balance", 1488),
	billing("subscription", "GET", "subscription", 1488),
	billing("usage", "GET", "usage", 1488),
	billing("usage-events", "GET", "usage/events", 1488, { response: ["sophia.usage-explorer.v1"] }),
	billing("credits-history", "GET", "credits/history", 1488, { response: ["sophia.credit-history.v1"] }),
	billing("checkout", "POST", "checkout", 1549, { needs: ["stripe"] }),
	billing("portal", "POST", "portal", 1549, { needs: ["stripe"] }),
	...(["GET", "PUT", "DELETE"] as const).map(
		(method): RouteEntry => ({
			id: `F.byok.${method.toLowerCase()}`,
			method,
			path: "/api/me/provider-credentials/openrouter",
			family: "F",
			class: 1,
			server: "choreograph",
			matcher: "/api/me/provider-credentials/openrouter",
			source: `${O}:1437`,
			auth: "owner",
			streaming: "none",
			notes: "BYOK (src/openrouter-credentials.ts): {provider, configured, effectiveSource}",
		}),
	),
	{
		id: "F.stripe.webhook",
		method: "POST",
		path: "/api/stripe/webhook",
		family: "F",
		class: 1,
		server: "choreograph",
		matcher: "/api/stripe/webhook",
		source: `${O}:1451`,
		auth: "stripe-signature",
		streaming: "none",
		needs: ["stripe"],
		notes: "the caller is Stripe; the raw body's signature against STRIPE_WEBHOOK_SECRET",
	},
	{
		id: "F.chat-seeds.create",
		method: "POST",
		path: "/api/chat-seeds",
		family: "F",
		class: 2,
		disposition: "deprecate",
		server: "choreograph",
		matcher: "/api/chat-seeds",
		source: `${O}:1691`,
		auth: "owner",
		streaming: "none",
		request: ["sophia.chat-seed.v1"],
		notes: "superseded by ride's `continues`",
	},
];

// ── G. Legacy sessions (class 2, deprecate) ────────────────────────────────────────────────────────────────────
const legacy = (
	id: string,
	method: RouteEntry["method"],
	path: string,
	matcher: string,
	line: number,
	extra: Partial<RouteEntry> = {},
): RouteEntry => ({
	id: `G.${id}`,
	method,
	path,
	family: "G",
	class: 2,
	disposition: "deprecate",
	server: "choreograph",
	matcher,
	source: `${O}:${line}`,
	auth: "owner",
	streaming: "none",
	...extra,
});
const LEGACY_ONE = re("^\\/api\\/sessions\\/([^/]+)$");
const G: RouteEntry[] = [
	legacy("sessions.create", "POST", "/api/sessions", "/api/sessions", 2088),
	legacy("sessions.list", "GET", "/api/sessions", "/api/sessions", 2115),
	legacy("sessions.get", "GET", "/api/sessions/{id}", LEGACY_ONE, 2131),
	legacy("sessions.update", "PATCH", "/api/sessions/{id}", LEGACY_ONE, 2148),
	legacy("sessions.delete", "DELETE", "/api/sessions/{id}", LEGACY_ONE, 2172),
	legacy(
		"sessions.messages",
		"GET",
		"/api/sessions/{id}/messages",
		re("^\\/api\\/sessions\\/([^/]+)\\/messages$"),
		2191,
	),
	legacy(
		"sessions.message",
		"POST",
		"/api/sessions/{id}/message",
		re("^\\/api\\/sessions\\/([^/]+)\\/message$"),
		2221,
		{
			notes: "removed legacy chat execution path: answers 410",
		},
	),
	legacy("sessions.abort", "POST", "/api/sessions/{id}/abort", re("^\\/api\\/sessions\\/([^/]+)\\/abort$"), 2309),
];

// ── H. ACP (class 2, deprecate) ─────────────────────────────────────────────────────────────────────────────────
const H: RouteEntry[] = [
	{
		id: "H.acp",
		method: "POST",
		path: "/acp",
		family: "H",
		class: 2,
		disposition: "deprecate",
		server: "choreograph",
		matcher: "/acp",
		source: `${O}:2252`,
		auth: "owner",
		streaming: "acp-sse",
		notes: "JSON-RPC over SSE (src/acp/*)",
	},
];

// ── I. Evolution plane (class 2, deprecate; off unless AGENT_EVOLUTION_REPOSITORY_PATH) ─────────────────────────
const evolution = (
	id: string,
	method: RouteEntry["method"],
	path: string,
	matcher: string,
	line: number,
): RouteEntry => ({
	id: `I.${id}`,
	method,
	path,
	family: "I",
	class: 2,
	disposition: "deprecate",
	server: "choreograph",
	matcher,
	source: `${O}:${line}`,
	auth: "owner",
	streaming: "none",
	needs: ["evolution"],
});
const AGENT_VIEW = re("^\\/api\\/agents\\/([^/]+)\\/(embodiments|activations|evolutions)$");
const CANDIDATE = re("^\\/api\\/candidates\\/([^/]+)(?:\\/(promotion-decisions|canary))?$");
const AGENT_ACT = re("^\\/api\\/agents\\/([^/]+)\\/(activations|rollbacks)$");
const I: RouteEntry[] = [
	evolution("evolutions", "GET", "/api/evolutions", "/api/evolutions", 1203),
	evolution("agent.embodiments", "GET", "/api/agents/{agentId}/embodiments", AGENT_VIEW, 1223),
	evolution("agent.activations", "GET", "/api/agents/{agentId}/activations", AGENT_VIEW, 1223),
	evolution("agent.evolutions", "GET", "/api/agents/{agentId}/evolutions", AGENT_VIEW, 1223),
	evolution("candidate.get", "GET", "/api/candidates/{candidateId}", CANDIDATE, 1253),
	evolution(
		"candidate.promotion-decisions",
		"POST",
		"/api/candidates/{candidateId}/promotion-decisions",
		CANDIDATE,
		1253,
	),
	evolution("candidate.canary", "POST", "/api/candidates/{candidateId}/canary", CANDIDATE, 1253),
	evolution(
		"patch.content",
		"GET",
		"/api/patches/{patchSetId}/content",
		re("^\\/api\\/patches\\/([^/]+)\\/content$"),
		1333,
	),
	evolution("agent.activate", "POST", "/api/agents/{agentId}/activations", AGENT_ACT, 1360),
	evolution("agent.rollback", "POST", "/api/agents/{agentId}/rollbacks", AGENT_ACT, 1360),
];

// ── J. Effect lanes: the mechanism is class 1 but has no public route; the external claim API is class 3 ──────
const unix = (
	id: string,
	family: Family,
	method: RouteEntry["method"],
	path: string,
	matcher: string,
	line: number,
	notes?: string,
): RouteEntry => ({
	id,
	method,
	path,
	family,
	class: 3,
	server: "choreograph-unix",
	matcher,
	source: `src/internal-jobs/server.ts:${line}`,
	auth: "internal-token",
	streaming: "none",
	...(notes ? { notes } : {}),
});
const EFFECT = re("^\\/internal\\/effects\\/(effect%3A|effect:)([a-f0-9]{64})(?:\\/(complete))?$");
const JOB_STAGE = re("^\\/internal\\/jobs\\/([^/]+)\\/stages\\/([^/]+)(?:\\/(retry|cancel))?$");
const J: RouteEntry[] = [
	unix(
		"J.effects.claim",
		"J",
		"POST",
		"/internal/effects/claim",
		"/internal/effects/claim",
		172,
		"Phanes's; class 1 if external effect workers return",
	),
	unix("J.effects.get", "J", "GET", "/internal/effects/{effectId}", EFFECT, 179),
	unix("J.effects.complete", "J", "POST", "/internal/effects/{effectId}/complete", EFFECT, 179),
];

// ── K. Health (class 1) ─────────────────────────────────────────────────────────────────────────────────────────
const K: RouteEntry[] = [
	{
		id: "K.health",
		method: "GET",
		path: "/health",
		family: "K",
		class: 1,
		server: "choreograph",
		matcher: "/health",
		source: `${O}:1184`,
		auth: "none",
		streaming: "none",
		notes: "{status: 'ok', uptime_seconds, queue, process}",
	},
	{
		id: "K.contract",
		method: "GET",
		path: "/api/contract",
		family: "K",
		class: 1,
		server: "choreograph",
		source: "design §6.2; contract/compute-contract.v1.schema.json",
		auth: "owner",
		streaming: "none",
		response: ["sophia.compute-contract.v1"],
		new: true,
		notes: "the capabilities document: routes, classes and availability per deployment; the reference predates it (known.json)",
	},
];

// ── L. Ride v2 (class 1; served by vehicle-host locally and the door's Conversation object hosted) ─────────────
const RIDE = "vh:protocol/ride-v2.md";
const ride = (id: string, method: RouteEntry["method"], path: string, line: number, extra: Partial<RouteEntry> = {}) =>
	({
		id: `L.${id}`,
		method,
		path,
		family: "L",
		class: 1,
		server: "ride-host",
		source: `${RIDE}:${line}`,
		auth: "ride",
		streaming: "none",
		...extra,
	}) satisfies RouteEntry;
const L: RouteEntry[] = [
	ride("sessions.create", "POST", "/sessions", 83, {
		notes: "profile chat (default) or agent; the agent profile needs a body",
	}),
	ride("sessions.list", "GET", "/sessions", 84),
	ride("sessions.inspect", "GET", "/sessions/{id}", 85),
	ride("sessions.rename", "PATCH", "/sessions/{id}", 86),
	ride("sessions.delete", "DELETE", "/sessions/{id}", 87),
	ride("sessions.claim", "POST", "/sessions/{id}/claim", 88),
	ride("sessions.release", "POST", "/sessions/{id}/release", 89),
	ride("sessions.commands", "POST", "/sessions/{id}/commands", 90),
	ride("sessions.chimes", "POST", "/sessions/{id}/chimes", 91),
	ride("sessions.events", "GET", "/sessions/{id}/events", 92, { streaming: "sse-or-json" }),
	ride("sessions.capsule", "GET", "/sessions/{id}/capsule", 93),
	ride("account", "GET", "/account", 94),
	ride("account.grants", "POST", "/account/grants", 95),
	ride("health", "GET", "/health", 96, { auth: "none" }),
];

// ── M. The gardend side of the local door (class 1) ────────────────────────────────────────────────────────────
const GD = "gd:src-tauri/src/loopback_service_routes.rs";
const DOOR = "gd:src-tauri/src/loopback_session_door.rs";
const gardend = (
	id: string,
	method: RouteEntry["method"],
	path: string,
	source: string,
	extra: Partial<RouteEntry> = {},
): RouteEntry => ({
	id: `M.${id}`,
	method,
	path,
	family: "M",
	class: 1,
	server: "gardend",
	source,
	auth: "gardend",
	streaming: "none",
	...extra,
});
const M: RouteEntry[] = [
	gardend("choreograph.status", "GET", "/api/choreograph/status", `${GD}:101`, {
		notes: "{state, configured, proxyMount}; Shrubbery's self-host client reads proxyMount",
	}),
	gardend("choreograph.start", "POST", "/api/choreograph/start", `${GD}:102`),
	gardend("choreograph.stop", "POST", "/api/choreograph/stop", `${GD}:103`),
	gardend("choreograph.logs", "GET", "/api/choreograph/logs", `${GD}:104`),
	gardend("services.status", "GET", "/api/services/choreograph/status", `${GD}:86`, {
		notes: "the generic service routes with service_id=choreograph (the `sophia` CLI's)",
	}),
	gardend("services.start", "POST", "/api/services/choreograph/start", `${GD}:90`),
	gardend("services.stop", "POST", "/api/services/choreograph/stop", `${GD}:94`),
	gardend("services.logs", "GET", "/api/services/choreograph/logs", `${GD}:98`),
	gardend("proxy.root", "ANY", "/services/choreograph", `${GD}:110`, { streaming: "proxy" }),
	gardend("proxy", "ANY", "/services/choreograph/{path}", `${GD}:114`, {
		streaming: "proxy",
		notes: "the header contract: x-internal-service, x-user-id, x-sophia-caller-role, x-graph-id, x-graph-owner, x-sophia-graph-role, x-sophia-delegated-token (:37-64, 109-116)",
	}),
	gardend("runs.list", "GET", "/workflows/runs", `${GD}:118`),
	gardend("runs.start", "POST", "/workflows/runs", `${GD}:118`, {
		notes: "not in the design's §1.1 M list (the router has .post beside .get)",
	}),
	gardend("runs.get", "GET", "/workflows/runs/{runId}", `${GD}:122`),
	gardend("runs.events", "GET", "/workflows/runs/{runId}/events", `${GD}:126`, { streaming: "sse-or-json" }),
	gardend("operations.invoke", "POST", "/g/{graphId}/operations/{operationId}/invoke", `${GD}:130`, {
		request: ["choreograph.invocation-envelope.v1"],
	}),
	gardend("door.sessions.create", "POST", "/g/{graphId}/agent-sessions", `${DOOR}:84`),
	gardend("door.sessions.thread", "GET", "/g/{graphId}/agent-sessions/thread", `${DOOR}:85`),
	gardend("door.sessions.get", "GET", "/g/{graphId}/agent-sessions/{sessionId}", `${DOOR}:86`),
	gardend("door.sessions.events", "GET", "/g/{graphId}/agent-sessions/{sessionId}/events", `${DOOR}:87`, {
		streaming: "sse-or-json",
	}),
	gardend("door.sessions.commands.list", "GET", "/g/{graphId}/agent-sessions/{sessionId}/commands", `${DOOR}:88`),
	gardend("door.sessions.commands.post", "POST", "/g/{graphId}/agent-sessions/{sessionId}/commands", `${DOOR}:88`),
	gardend(
		"door.sessions.commands.cancel",
		"POST",
		"/g/{graphId}/agent-sessions/{sessionId}/commands/{commandId}/cancel",
		`${DOOR}:92`,
	),
];

// ── N. Internal (class 3) ───────────────────────────────────────────────────────────────────────────────────────
const browser = (
	id: string,
	method: RouteEntry["method"],
	path: string,
	matcher: string,
	line: number,
	notes?: string,
) =>
	({
		id: `N.browser.${id}`,
		method,
		path,
		family: "N",
		class: 3,
		server: "browser-service",
		matcher,
		source: `src/browser-service/server.ts:${line}`,
		auth: "none",
		streaming: "none",
		...(notes ? { notes } : {}),
	}) satisfies RouteEntry;
const N: RouteEntry[] = [
	{
		id: "N.prime-tunnel",
		method: "WS",
		path: "/api/agent-sessions/{sessionId}/prime-tunnel",
		family: "N",
		class: 3,
		server: "choreograph",
		matcher: re("^\\/api\\/agent-sessions\\/([^/]+)\\/prime-tunnel$"),
		source: `${O}:6364`,
		auth: "owner",
		streaming: "websocket",
	},
	unix(
		"N.phanes.trigger",
		"N",
		"POST",
		"/internal/domain-agents/phanes/trigger",
		"/internal/domain-agents/phanes/trigger",
		153,
	),
	unix("N.phanes.retire", "N", "POST", "/internal/privacy/phanes/retire", "/internal/privacy/phanes/retire", 159),
	unix("N.jobs.submit", "N", "POST", "/internal/jobs", "/internal/jobs", 211),
	unix("N.jobs.stage", "N", "GET", "/internal/jobs/{jobId}/stages/{stage}", JOB_STAGE, 216),
	unix("N.jobs.stage.retry", "N", "POST", "/internal/jobs/{jobId}/stages/{stage}/retry", JOB_STAGE, 216),
	unix("N.jobs.stage.cancel", "N", "POST", "/internal/jobs/{jobId}/stages/{stage}/cancel", JOB_STAGE, 216),
	browser("health", "GET", "/health", "/health", 88),
	browser("sessions.create", "POST", "/sessions", "/sessions", 94),
	browser("sessions.list", "GET", "/sessions", "/sessions", 111),
	browser("sessions.delete", "DELETE", "/sessions/{id}", re("^\\/sessions\\/([^/]+)$"), 124),
	browser(
		"sessions.action",
		"POST",
		"/sessions/{id}/{action}",
		re("^\\/sessions\\/([^/]+)\\/(.+)$"),
		134,
		"actions: navigate, read_a11y_tree, act, screenshot, probe",
	),
];

export const ROUTES: readonly RouteEntry[] = [
	...A,
	...C,
	...D,
	...E,
	...F,
	...G,
	...H,
	...I,
	...J,
	...K,
	...L,
	...M,
	...N,
];

// ── B. Built-in workflows: invocation targets, not routes ─────────────────────────────────────────────────────────
export interface WorkflowEntry {
	readonly id: string;
	readonly name: string;
	readonly family: "B";
	readonly class: ContractClass;
	readonly disposition?: Disposition;
	readonly source: string;
	readonly needs?: RouteEntry["needs"];
	readonly notes?: string;
}

export const WORKFLOWS: readonly WorkflowEntry[] = [
	{
		id: "B.domain-agent-activity-loop-v1",
		name: "domain-agent-activity-loop-v1",
		family: "B",
		class: 1,
		source: "src/workflow/script-domain-agent-activity-loop.ts:62",
		needs: ["body", "graph"],
	},
	{
		id: "B.workspace-chat-v1",
		name: "workspace-chat-v1",
		family: "B",
		class: 1,
		source: "src/workflow/workspace-chat.ts:102",
		needs: ["body", "graph"],
	},
	{
		id: "B.graph-plan-v1",
		name: "graph-plan-v1",
		family: "B",
		class: 1,
		source: "src/workflow/graph-plan.ts:42",
		notes: "request faults graph_plan_definition_missing / graph_plan_digest_missing 400, graph_plan_invalid 422, graph_plan_digest_mismatch 409 (src/workflow/script-graph-plan.ts:240-295); a sitting needs a body and a graph",
	},
	{
		id: "B.hoja-cross-modal-swarm-v1",
		name: "hoja-cross-modal-swarm-v1",
		family: "B",
		class: 2,
		disposition: "deprecate",
		source: "src/workflow/hoja-swarm.ts",
		needs: ["body", "graph"],
		notes: "needs the browser service",
	},
	{
		id: "B.script",
		name: "(graph-stored or supplied script)",
		family: "B",
		class: 1,
		source: "src/workflow/harness.ts:115",
		notes: "workflow_source with WORKFLOW_DYNAMIC_SOURCE=1; gardend resolves wf:scriptBlock + wf:scriptSha256 (gd:src-tauri/src/workflow_run_mcp.rs:63-100)",
	},
];

// ── Tool surfaces carried by a route ──────────────────────────────────────────────────────────────────────────────
export const TOOLS = [
	{
		route: "D.notebooks.mcp",
		class: 1 as ContractClass,
		source: "src/notebooks/mcp.ts:22-120",
		tools: [
			"capabilities",
			"list",
			"read",
			"edit_cell",
			"insert_cell",
			"delete_cell",
			"create",
			"import",
			"export",
			"runs",
			"execute",
		],
	},
	{
		route: "(gardend /mcp)",
		class: 1 as ContractClass,
		source: "gd:src-tauri/src/workflow_run_mcp.rs:218-370",
		tools: ["workflow_run_start", "workflow_run_monitor"],
	},
] as const;
