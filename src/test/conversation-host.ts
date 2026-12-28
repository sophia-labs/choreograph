/**
 * Compute's own `main`, holding named messages at named points of a rollover: how a suite kills or races it exactly
 * there. Only this file reads the variable; a host started from `src/orchestrator.ts` has no hold to set.
 */
import { main } from "../orchestrator.js";

const holds = JSON.parse(process.env.CONVERSATION_TEST_HOLDS ?? "{}") as Record<string, number>;

main({
	conversationHold: async (point, commandId) => {
		const ms = holds[`${point} ${commandId}`];
		if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
	},
}).catch((error) => {
	console.error("[fatal]", error);
	process.exit(1);
});
