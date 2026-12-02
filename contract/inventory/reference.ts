/**
 * The reference's route table, read from its source.
 *
 * Node Choreograph dispatches by hand: one long `routeRequest` (src/orchestrator.ts) compares `pathname` with string
 * literals and with regular expressions, one branch after another. This file collects every such path matcher (an
 * "atom") from the reference's routers, so the inventory can be checked against them: a matcher in the source that no
 * route of `routes.ts` names, or a route whose matcher is not in the source, fails `pnpm contract:inventory`.
 *
 * Methods are not read from the source (the conditions are too varied to parse honestly); the suite's live inventory
 * cases check them instead, against a running reference (`suite/cases/inventory.ts`).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A server of the reference whose routes are read from its source. */
export type SourceServer = "choreograph" | "choreograph-unix" | "browser-service";

export interface ReferenceAtom {
	readonly server: SourceServer;
	/** A literal path (`/api/workflows`) or `re:` and a regular expression's source (`re:^\/api\/workflows\/([^/]+)\/schema$`). */
	readonly matcher: string;
	/** `path:line` of its first appearance. */
	readonly at: string;
}

interface Region {
	readonly server: SourceServer;
	readonly file: string;
	/** The text that opens the region (a function header); the whole file when absent. */
	readonly from?: string;
	/** The text that closes it (searched after `from`). */
	readonly to?: string;
	/** The identifier the router compares (`pathname`, or `path` in the browser service). */
	readonly subject: string;
}

const REGIONS: readonly Region[] = [
	{
		server: "choreograph",
		file: "src/orchestrator.ts",
		from: "export async function routeRequest(",
		to: 'sendJson(response, 404, { error: "Route not found" });',
		subject: "pathname",
	},
	{
		server: "choreograph",
		file: "src/orchestrator.ts",
		from: "async function upgradePrimeTunnel(",
		to: "rejectWebSocketUpgrade(socket, 404,",
		subject: "url.pathname",
	},
	{ server: "choreograph-unix", file: "src/internal-jobs/server.ts", subject: "pathname" },
	{ server: "browser-service", file: "src/browser-service/server.ts", subject: "path" },
];

/** Every path matcher of the reference's routers, deduplicated per server. */
export function readReferenceAtoms(root: string): ReferenceAtom[] {
	const atoms = new Map<string, ReferenceAtom>();
	for (const region of REGIONS) {
		const text = readFileSync(join(root, region.file), "utf8");
		const start = region.from ? text.indexOf(region.from) : 0;
		if (start < 0) throw new Error(`${region.file}: region start not found: ${region.from}`);
		const end = region.to ? text.indexOf(region.to, start) : text.length;
		if (end < 0) throw new Error(`${region.file}: region end not found: ${region.to}`);
		const body = text.slice(start, end);
		const lineOf = (offset: number) => text.slice(0, start + offset).split("\n").length;
		const subject = region.subject.replace(".", "\\.");
		const literal = new RegExp(`(?<![\\w.])${subject}\\s*===\\s*"([^"]+)"`, "g");
		for (const match of body.matchAll(literal)) {
			add(atoms, { server: region.server, matcher: match[1], at: `${region.file}:${lineOf(match.index ?? 0)}` });
		}
		// Every regular-expression literal anchored at the root of a path: `/^\/api\/…$/` (flags allowed).
		const pattern = /\/(\^\\\/(?:[^/\n\\]|\\.|\[[^\]\n]*\])*\$)\/[a-z]*/g;
		for (const match of body.matchAll(pattern)) {
			add(atoms, {
				server: region.server,
				matcher: `re:${match[1]}`,
				at: `${region.file}:${lineOf(match.index ?? 0)}`,
			});
		}
	}
	return [...atoms.values()];
}

function add(atoms: Map<string, ReferenceAtom>, atom: ReferenceAtom): void {
	const key = `${atom.server} ${atom.matcher}`;
	if (!atoms.has(key)) atoms.set(key, atom);
}
