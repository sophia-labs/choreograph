/**
 * What a case is. A case names the routes (and built-in workflows) of `routes.json` it exercises — that is what the
 * coverage gate counts — and what it needs from a target beyond plain HTTP. A target that lacks a need skips the case
 * with the reason; it never passes it.
 */

import type { Http } from "./http.js";
import type { SchedulableSession } from "./schedulable.js";

/**
 * What a case may need from a target.
 * - `direct`: the target is Compute's own `/api` with header authentication (not through a proxy that adds its own).
 * - `stranger`: the suite can act as a second, unrelated user (for 403s).
 * - `dynamic-source`: `workflow_source` is admitted (the reference: `WORKFLOW_DYNAMIC_SOURCE=1`).
 * - `body`: agent bodies run (the reference: local-native pi bodies with its scripted `mock:*` models).
 * - `bwrap` / `no-bwrap`: bodies are (or are not) isolated by bubblewrap, which notebooks and kernels require.
 * - `graph`: a real gardend graph behind the target (`MNEMOSYNE_MCP_URL`).
 * - `gardend`: a real gardend in front of the target (its own routes, family M).
 * - `ride`: a ride v2 host on the target (family L: locally vehicle-host under gardend, with pi's faux provider).
 * - `cognito-bearer`: the suite holds a person's bearer the target verifies (principal `owner-bearer`).
 * - `byok-store` / `no-byok-store`: the host has (or has no) provider-credential store configured.
 * - `schedulable-session`: the target can open a session whose runtime allows schedules (on the reference: a sitting
 *   naming a `prime` binding with `allowSchedules`, `schedulable.ts`).
 * - `stripe`, `evolution`, `s3-evidence`, `provider`: the named external or env-gated surface.
 */
export type Need =
	| "direct"
	| "stranger"
	| "dynamic-source"
	| "body"
	| "bwrap"
	| "no-bwrap"
	| "graph"
	| "gardend"
	| "ride"
	| "cognito-bearer"
	| "byok-store"
	| "no-byok-store"
	| "schedulable-session"
	| "stripe"
	| "evolution"
	| "s3-evidence"
	| "provider";

export interface CaseContext {
	readonly http: Http;
	/** gardend's own routes, on a target that has one (cases that need `gardend`). */
	readonly gardend?: Http;
	/** Ride v2: `/g/<graph>/sessions…` for graph-bound routes, `/account` and `/health` unbound (cases that need `ride`). */
	readonly ride?: Http;
	/** Open a session whose runtime allows schedules (cases that need `schedulable-session`). */
	openSchedulableSession?(): Promise<SchedulableSession>;
	readonly target: string;
	/**
	 * Whether the target provides a need. A case uses it only for a sub-check whose meaning depends on the target's
	 * shape: Compute's own 401s exist only on a `direct` target (a proxy answers with its own authentication first).
	 */
	has(need: Need): boolean;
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
