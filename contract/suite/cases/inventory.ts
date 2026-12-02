/**
 * INV. The inventory against a live target's router: the static check (`pnpm contract:inventory`) proves every path
 * matcher of the reference's source is in routes.json; these cases prove the methods.
 *
 * - `INV.routes.served`: every route of routes.json that Compute itself serves (server `choreograph`) answers
 *   something other than the router's `404 {error: "Route not found"}` (unauthenticated, so nothing acts);
 * - `INV.routes.methods`: on each of those paths, every method routes.json does not list for it does answer
 *   `Route not found` — so a method the router serves cannot be missing from the inventory.
 *
 * They count for no route in the coverage gate: they prove presence, not behaviour.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONTRACT_DIR } from "../../inventory/build.js";
import { defineCases } from "../case.js";
import type { InventoryRoute } from "../coverage.js";
import type { Reply } from "../http.js";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** A concrete path for a template: `{runId}` → `probe-runId`. */
export const samplePath = (template: string) => template.replace(/\{([^}]+)\}/g, (_, name) => `probe-${name}`);

function computeRoutes(): InventoryRoute[] {
	const inventory = JSON.parse(readFileSync(join(CONTRACT_DIR, "routes.json"), "utf8"));
	return (inventory.routes as Array<InventoryRoute & { new?: boolean }>).filter(
		(route) => route.server === "choreograph" && !route.new,
	);
}

/** The router's own refusal: 404 `Route not found`, or 405 from a branch that takes a path for every method. */
const isNotServed = (reply: Reply) => reply.status === 405 || isRouteNotFound(reply);

const isRouteNotFound = (reply: Reply) => {
	if (reply.status !== 404) return false;
	try {
		return reply.json().error === "Route not found";
	} catch {
		return false;
	}
};

/**
 * Router branches that match a path for more methods than they serve, answering before they dispatch: the evolution
 * plane's candidate branch takes GET and POST on all three of its paths and answers `agent_evolution_not_enabled`
 * (404) for any of them while evolution is off (src/orchestrator.ts:1253-1262).
 */
const BRANCH_WIDER_THAN_ROUTES: ReadonlyMap<string, readonly string[]> = new Map([
	["/api/candidates/probe-candidateId", ["POST"]],
	["/api/candidates/probe-candidateId/promotion-decisions", ["GET"]],
	["/api/candidates/probe-candidateId/canary", ["GET"]],
]);

export const INVENTORY_CASES = defineCases([
	{
		id: "INV.routes.served",
		title: "every Compute route of routes.json is served (unauthenticated: anything but the router's Route not found)",
		routes: [],
		needs: ["direct"],
		async run({ http }) {
			const missing: string[] = [];
			for (const route of computeRoutes()) {
				const path = samplePath(route.path);
				if (route.method === "WS") {
					const status = await http.upgradeStatus(path, { as: "none" });
					if (status === 404) missing.push(`${route.id}: WS ${path} answered 404`);
					continue;
				}
				if (route.method === "ANY") continue;
				const reply = await http.call(route.method, path, {
					as: "none",
					...(route.method === "GET" || route.method === "HEAD" ? {} : { rawBody: "{}" }),
				});
				const notFound = route.method === "HEAD" ? reply.status === 404 : isRouteNotFound(reply);
				if (notFound) missing.push(`${route.id}: ${route.method} ${path} answered Route not found`);
			}
			assert.deepEqual(missing, [], `routes of routes.json the target does not serve:\n${missing.join("\n")}`);
		},
	},
	{
		id: "INV.routes.methods",
		title: "on every Compute path, each method routes.json does not list answers Route not found (or 405)",
		routes: [],
		needs: ["direct"],
		async run({ http }) {
			const declared = new Map<string, Set<string>>();
			for (const route of computeRoutes()) {
				if (route.method === "WS" || route.method === "ANY") continue;
				const path = samplePath(route.path);
				declared.set(path, new Set([...(declared.get(path) ?? []), route.method]));
			}
			const extra: string[] = [];
			for (const [path, methods] of declared) {
				const wider = new Set(BRANCH_WIDER_THAN_ROUTES.get(path) ?? []);
				for (const method of METHODS) {
					if (methods.has(method) || wider.has(method)) continue;
					const reply = await http.call(method, path, {
						as: "none",
						...(method === "GET" ? {} : { rawBody: "{}" }),
					});
					if (!isNotServed(reply))
						extra.push(
							`${method} ${path} answered ${reply.status} ${reply.text.slice(0, 120).replace(/\s+/g, " ")}`,
						);
				}
			}
			assert.deepEqual(extra, [], `methods the target serves that routes.json does not list:\n${extra.join("\n")}`);
		},
	},
]);
