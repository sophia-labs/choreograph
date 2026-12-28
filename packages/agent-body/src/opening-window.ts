/**
 * The window a new session of a continuing conversation opens on (`docs/conversation-window-contract.md`): the host's
 * turns, put into pi's session as the messages they were, through pi's own `appendMessage`. They cost nothing and
 * report no usage: pi estimates their size by itself.
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { OpeningWindow } from "../../../src/agent-runtime/conversation-window.js";
import { HOST_API, HOST_PROVIDER_ID } from "./host-provider.js";

export function openedOnWindow(cwd: string, window: OpeningWindow, modelId: string): SessionManager {
	if (window.schema !== "choreograph.opening-window.v1") throw new Error("the opening window has an unknown schema");
	const session = SessionManager.inMemory(cwd);
	for (const turn of window.turns) {
		if (turn.role === "user") {
			session.appendMessage({ role: "user", content: [{ type: "text", text: turn.text }], timestamp: turn.at });
			continue;
		}
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: turn.text }],
			api: HOST_API,
			provider: HOST_PROVIDER_ID,
			model: modelId,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: turn.at,
		});
	}
	return session;
}
