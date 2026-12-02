/**
 * Vehicle-facing workflow runtime API projections.
 *
 * The runtime store is the durable source of truth. This module owns the stable
 * HTTP wire shapes that thin clients such as Vehicle attach to: workflow
 * instance summary, run agent-session index, and collaborative session document
 * reads. Keep these projections small, camelCase, and CRDT-document friendly.
 *
 * The projections themselves live in `@sophia-labs/compute-core` (lane C2, 2026-12-02), shared with the Cloudflare
 * host; this module instantiates them with Choreograph's chat facts and keeps the Node SSE stream.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
	agentSessionSseFrame,
	type WorkflowRuntimeAgentControlProjection as CoreAgentControlProjection,
	type WorkflowRuntimeAgentProjection as CoreAgentProjection,
} from "@sophia-labs/compute-core";
import type { ChatSessionFactsV1 } from "../chat-catalogue.js";
import type { AgentSessionEvent, WorkflowRuntimeStore } from "./runtime-store.js";

export {
	agentSessionEventCommandId,
	isTerminalAgentSessionStatus,
	parseMaybeJson,
	projectAgentSession,
	projectAgentSessionBudget,
	projectAgentSessionControlMutation,
	projectAgentSessionDocumentBackend,
	projectAgentSessionDocumentOp,
	projectAgentSessionEvent,
	projectRuntimeInstance,
	resolveAgentSessionRevisionCursor,
	resolveAgentSessionSinceCursor,
	type WorkflowRuntimeAgentEventProjection,
	type WorkflowRuntimeDocumentBackendProjection,
	type WorkflowRuntimeDocumentOpProjection,
	type WorkflowRuntimeRunProjection,
} from "@sophia-labs/compute-core";

export type WorkflowRuntimeAgentProjection = CoreAgentProjection<ChatSessionFactsV1>;
export type WorkflowRuntimeAgentControlProjection = CoreAgentControlProjection<ChatSessionFactsV1>;

const AGENT_SESSION_SSE_POLL_INTERVAL_MS = 500;
const AGENT_SESSION_SSE_HEARTBEAT_INTERVAL_MS = 15_000;

export function writeAgentSessionSseEvent(response: ServerResponse, event: AgentSessionEvent): void {
	response.write(agentSessionSseFrame(event));
}

export function startAgentSessionSseStream(
	request: IncomingMessage,
	response: ServerResponse,
	runtime: WorkflowRuntimeStore,
	sessionId: string,
	since: number,
): void {
	response.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache, no-transform",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	response.write(":ok\n\n");

	let closed = false;
	let cursor = since;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let draining = false;

	const heartbeat = setInterval(() => {
		if (!closed) {
			response.write(":keepalive\n\n");
		}
	}, AGENT_SESSION_SSE_HEARTBEAT_INTERVAL_MS);

	function cleanup(): void {
		if (closed) return;
		closed = true;
		clearInterval(heartbeat);
		if (pollTimer) clearTimeout(pollTimer);
	}

	request.on("close", cleanup);

	function scheduleNext(): void {
		if (closed) return;
		pollTimer = setTimeout(() => {
			void tick();
		}, AGENT_SESSION_SSE_POLL_INTERVAL_MS);
	}

	async function tick(): Promise<void> {
		if (closed || draining) return;
		draining = true;
		try {
			if (response.writableNeedDrain) {
				return;
			}

			const events = await runtime.listAgentSessionEventsAfter(sessionId, cursor);
			for (const event of events) {
				if (closed) return;
				writeAgentSessionSseEvent(response, event);
				cursor = event.seq;
			}

			// A headed session reads `completed` after its first answer and goes on answering: the stream stays open
			// until the session has ended for good (it can never answer again).
			const liveness = await runtime.readAgentSessionLiveness(sessionId);
			if (liveness !== "live" && liveness !== "passivated") {
				const tail = await runtime.listAgentSessionEventsAfter(sessionId, cursor);
				for (const event of tail) {
					if (closed) return;
					writeAgentSessionSseEvent(response, event);
					cursor = event.seq;
				}
				response.end();
				cleanup();
				return;
			}
		} catch (err) {
			if (!closed) {
				response.write(
					`event: error\ndata: ${JSON.stringify({
						error: err instanceof Error ? err.message : String(err),
					})}\n\n`,
				);
				response.end();
				cleanup();
			}
			return;
		} finally {
			draining = false;
		}
		scheduleNext();
	}

	void tick();
}
