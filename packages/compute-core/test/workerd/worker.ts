/**
 * A Worker that runs one graph-plan run end to end inside workerd: compile, digest (pure and WebCrypto), the shared
 * interpreter on the in-memory host with strict `submit`, the journal and its Contract A projection. It answers the
 * result as JSON, and says what workerd does with `new Function` (the reason the interpreter is a plain function).
 */
import { oddStepIds, planTriples } from "../fixtures.js";
import { runScenario } from "../scenario.js";

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const triples = url.searchParams.get("plan") === "odd" ? oddStepIds() : planTriples();
		const concurrency = url.searchParams.has("concurrency") ? Number(url.searchParams.get("concurrency")) : undefined;
		let newFunction: string;
		try {
			newFunction = `allowed: ${String(new Function("return 1")())}`;
		} catch (error) {
			newFunction = `refused: ${error instanceof Error ? error.message : String(error)}`;
		}
		const result = await runScenario(triples, concurrency);
		const runtime = typeof navigator === "object" ? navigator.userAgent : "unknown";
		return Response.json({ runtime, newFunction, result });
	},
};
