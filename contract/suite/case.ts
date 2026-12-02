/**
 * What a case is. A case names the routes (and built-in workflows) of `routes.json` it exercises — that is what the
 * coverage gate counts — and what it needs from a target beyond plain HTTP. A target that lacks a need skips the case
 * with the reason; it never passes it.
 */

import type { Http } from "./http.js";

/**
 * What a case may need from a target.
 * - `direct`: the target is Compute's own `/api` with header authentication (not through a proxy that adds its own).
 * - `stranger`: the suite can act as a second, unrelated user (for 403s).
 * - `dynamic-source`: `workflow_source` is admitted (the reference: `WORKFLOW_DYNAMIC_SOURCE=1`).
 * - `body`: agent bodies run (the reference: local-native pi bodies with its scripted `mock:*` models).
 * - `bwrap`: an isolated (bubblewrap) body, which notebooks and kernels require.
 * - `graph`: a real gardend graph behind the target (`MNEMOSYNE_MCP_URL`).
 * - `stripe`, `evolution`, `s3-evidence`, `provider`: the named external or env-gated surface.
 */
export type Need =
	| "direct"
	| "stranger"
	| "dynamic-source"
	| "body"
	| "bwrap"
	| "graph"
	| "stripe"
	| "evolution"
	| "s3-evidence"
	| "provider";

export interface CaseContext {
	readonly http: Http;
	readonly target: string;
	/** A token unique to this suite run, for ids that must not collide across runs on a long-lived target. */
	readonly runTag: string;
	log(message: string): void;
}

export interface Case {
	/** `<family>.<route or topic>.<what>`, unique. */
	readonly id: string;
	readonly title: string;
	/** Route ids of `routes.json` this case exercises (the coverage gate counts these). */
	readonly routes: readonly string[];
	/** Workflow ids of `routes.json` (`B.*`) this case exercises. */
	readonly workflows?: readonly string[];
	readonly needs?: readonly Need[];
	/** Per-case timeout (default 60 s). */
	readonly timeoutMs?: number;
	run(context: CaseContext): Promise<void>;
}

export const defineCases = (cases: Case[]): Case[] => cases;

export class SkipCase extends Error {
	constructor(readonly reason: string) {
		super(reason);
	}
}
