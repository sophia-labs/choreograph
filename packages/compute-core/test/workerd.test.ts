/**
 * The interpreter end to end in real workerd (Miniflare as a library, the pin the door's local stack uses), with no
 * `nodejs_compat`: the package bundled for the neutral platform, a graph-plan run on the in-memory host inside the
 * Worker, and the result compared with the same run in Node. workerd refuses `new Function` there, which is why the
 * interpreter is a function and not a script.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";
import { oddStepIds, planTriples } from "./fixtures.js";
import { runScenario, type ScenarioResult } from "./scenario.js";

const HERE = dirname(fileURLToPath(import.meta.url));

describe("compute-core in workerd", () => {
	let mf: Miniflare | undefined;

	before(async () => {
		const bundle = await build({
			absWorkingDir: join(HERE, ".."),
			entryPoints: [join(HERE, "workerd/worker.ts")],
			bundle: true,
			write: false,
			platform: "neutral",
			format: "esm",
			target: "es2022",
			mainFields: ["module", "main"],
			logLevel: "silent",
		});
		// Miniflare 5 takes its own option shape; the door's local stack and the C1 spike convert the v4 one, as here.
		const options = convertV4MiniflareOptions({
			name: "compute-core-test",
			modules: [{ type: "ESModule", path: "worker.mjs", contents: bundle.outputFiles[0].text }],
			compatibilityDate: "2026-10-01",
		});
		options.log = new Log(LogLevel.WARN);
		mf = new Miniflare(options);
		await mf.ready;
	});

	after(async () => {
		await mf?.dispose();
	});

	const inWorkerd = async (query = "") => {
		assert.ok(mf);
		const response = await mf.dispatchFetch(`http://compute-core.test/${query}`);
		assert.equal(response.status, 200, await response.clone().text());
		return (await response.json()) as { runtime: string; newFunction: string; result: ScenarioResult };
	};
	const asJson = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

	it("runs in workerd, which refuses code from a string", async () => {
		const { runtime, newFunction } = await inWorkerd();
		assert.equal(runtime, "Cloudflare-Workers");
		assert.match(newFunction, /^refused: .*Code generation from strings disallowed/);
	});

	it("runs a graph plan there exactly as in Node: digests, sittings, journal, output", async () => {
		const { result } = await inWorkerd();
		const node = await runScenario(planTriples());
		assert.equal(result.digest, node.digest);
		assert.equal(result.digestAsync, node.digest, "WebCrypto in workerd agrees with the pure digest");
		assert.deepEqual(result, asJson(node));
		assert.equal(result.output.collections["urn:sophia:wf:test-plan#verified"]?.length, 1);
		assert.equal(result.refusedSubmits.length, 1, "strict submit refused the coerced score in workerd too");
	});

	it("bounds a step's sittings there, and names every sitting a Workflow event type, long step ids too", async () => {
		const bounded = await inWorkerd("?concurrency=1");
		assert.equal(bounded.result.maxInFlight, 1);
		assert.deepEqual(bounded.result.output, asJson((await runScenario(planTriples(), 1)).output));
		const odd = await inWorkerd("?plan=odd");
		assert.deepEqual(odd.result, asJson(await runScenario(oddStepIds())));
		assert.ok(odd.result.sittings.every((s) => /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/.test(s.eventType)));
	});
});
