/**
 * `contract/known.json`: the differences recorded per target (design §1.2). A case that fails on a target where an
 * `open` difference names it is reported as `known`, not as a failure; one that passes there is news (an unexpected
 * pass, which fails the run until the entry is closed). Nothing passes silently.
 *
 * It also holds the one list of field names whose values may differ between implementations (ids, timestamps…),
 * which `normalise` replaces before a case compares two bodies.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface KnownDifference {
	readonly target: string;
	readonly case: string;
	readonly status: "open" | "closed";
	readonly date: string;
	readonly reason: string;
}

export interface KnownFile {
	readonly about: string;
	readonly normalise: { readonly keys: readonly string[]; readonly why: string };
	readonly differences: readonly KnownDifference[];
}

export function readKnown(contractDir: string, file = "known.json"): KnownFile {
	const known = JSON.parse(readFileSync(join(contractDir, file), "utf8")) as KnownFile;
	for (const difference of known.differences) {
		for (const field of ["target", "case", "status", "date", "reason"] as const) {
			if (!difference[field])
				throw new Error(`known.json: a difference lacks '${field}': ${JSON.stringify(difference)}`);
		}
	}
	return known;
}

export function openDifference(known: KnownFile, target: string, caseId: string): KnownDifference | undefined {
	return known.differences.find(
		(entry) => entry.status === "open" && entry.target === target && entry.case === caseId,
	);
}

let normaliseKeys: ReadonlySet<string> = new Set();

export function setNormaliseKeys(keys: readonly string[]): void {
	normaliseKeys = new Set(keys);
}

/** A deep copy of `value` with the value of every normalised key replaced by `"<normalised>"` (its presence is kept). */
export function normalise<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => normalise(item)) as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value)) {
			out[key] = normaliseKeys.has(key) && inner !== null && inner !== undefined ? "<normalised>" : normalise(inner);
		}
		return out as T;
	}
	return value;
}
