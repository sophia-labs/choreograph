/** K. Health, and the contract's capabilities document (`GET /api/contract`, new in v1). */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_DIR } from "../../inventory/build.js";
import { defineCases } from "../case.js";
import { expectStatus } from "../fixtures.js";

export const K_CASES = defineCases([
	{
		id: "K.health.ok",
		title: "GET /health answers 200 {status: ok, uptime_seconds, queue, process} without credentials",
		routes: ["K.health"],
		async run({ http }) {
			const body = expectStatus(await http.get("/health", { as: "public" }), 200);
			assert.equal(body.status, "ok");
			assert.equal(typeof body.uptime_seconds, "number");
			assert.ok(body.uptime_seconds >= 0);
			for (const field of ["spawning", "available", "pending"]) {
				assert.equal(typeof body.queue?.[field], "number", `queue.${field}`);
			}
			assert.equal(typeof body.process?.rss_bytes, "number");
			assert.equal(typeof body.process?.heap_used_bytes, "number");
		},
	},
	{
		id: "K.contract.read",
		title: "GET /api/contract answers sophia.compute-contract.v1, naming every class-1 and class-2 Compute route of routes.json",
		routes: ["K.contract"],
		async run({ http }) {
			const body = expectStatus(await http.get("/api/contract"), 200);
			assert.equal(body.schema, "sophia.compute-contract.v1");
			assert.equal(typeof body.contract, "string");
			assert.ok(body.deployment === "local" || body.deployment === "hosted");
			assert.equal(typeof body.implementation?.name, "string");
			const inventory = JSON.parse(readFileSync(join(CONTRACT_DIR, "routes.json"), "utf8"));
			const offered = new Map<string, any>((body.routes as any[]).map((route) => [route.id, route]));
			for (const route of inventory.routes) {
				if (route.server !== "choreograph" || route.class === 3) continue;
				const entry = offered.get(route.id);
				assert.ok(entry, `the capabilities document does not name ${route.id} (${route.method} ${route.path})`);
				assert.equal(entry.method, route.method, `${route.id} method`);
				assert.equal(entry.path, route.path, `${route.id} path`);
				assert.equal(entry.class, route.class, `${route.id} class`);
				assert.equal(typeof entry.available, "boolean", `${route.id} available`);
			}
			const workflows = new Set((body.workflows as any[]).map((workflow) => workflow.name));
			for (const workflow of inventory.workflows) {
				if (workflow.name.startsWith("(")) continue;
				assert.ok(
					workflows.has(workflow.name),
					`the capabilities document does not name workflow ${workflow.name}`,
				);
			}
		},
	},
]);
