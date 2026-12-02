/**
 * The observer binding: a security property both hosts keep on every graph call a being makes.
 *
 * Moved from Choreograph's `src/mnemosyne.ts` (`HOST_BOUND_OBSERVER_TOOLS`, `bindObserver`) into `compute-core` (lane
 * C2, 2026-12-02) unchanged; `HostedMnemosyneProxy` and the Worker's graph port both call it.
 */

/**
 * The Geist tools whose observer names whose memory, Song or valuations a call reads or writes (gardend reads
 * `observer_agent_id` / `observerAgentId`). The same list as the body's (`packages/agent-body/src/host-tools.ts`), so
 * an honest body sees no change.
 */
export const HOST_BOUND_OBSERVER_TOOLS: ReadonlySet<string> = new Set([
	"remember",
	"recall",
	"music",
	"sing",
	"context_bundle",
	"value",
	"revaluate",
	"get_important_blocks",
]);

/** The argument names a caller could use to name an observer; every one of them is the host's to set. */
export const OBSERVER_SELECTORS = ["observer_agent_id", "observerAgentId"] as const;

/**
 * The observer is the host's, as the graph is: a caller's observer is dropped from every call, and an observer tool
 * names the bound witness. Otherwise a body could read or write another being's memory, or, with no observer, the
 * graph's commons. gardend admits a Compute's memory writes (`memory.write.observed`) only for a call that names an
 * agent observer, and it is this binding that makes that agent the being itself
 * (`plans/2026-10-20-typed-objects/notes-geist-for-beings.md` §3).
 */
export function bindObserver(
	observer: string | undefined,
	tool: string,
	arguments_: Record<string, unknown>,
): Record<string, unknown> {
	if (observer === undefined) return arguments_;
	const bound = { ...arguments_ };
	for (const key of OBSERVER_SELECTORS) delete bound[key];
	return HOST_BOUND_OBSERVER_TOOLS.has(tool) ? { ...bound, observer_agent_id: observer } : bound;
}
