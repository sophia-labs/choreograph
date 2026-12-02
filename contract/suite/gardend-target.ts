/** The `reference-gardend` target: the reference behind gardend's `/services/choreograph` proxy. */

import type { TargetOptions, TargetStart } from "./targets.js";

export async function startGardendTarget(_options: TargetOptions): Promise<TargetStart> {
	return { skip: "not wired yet" };
}
