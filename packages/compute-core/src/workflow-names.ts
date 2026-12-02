/**
 * Names a Cloudflare Workflow accepts for instance ids and event types: `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$`, at most 100
 * characters (design §6.5, item 8: C1 found that plan step ids, free text in the graph, cannot be used raw).
 *
 * `workflowSafeName(parts)` joins the parts with `-`. When every part is already in the alphabet and the whole fits,
 * that is the name, readable as it is. Otherwise each part's other characters become `_`, the result is cut to leave
 * room, and the sha256 of the exact parts (16 hex) is appended, so two different part lists never share a name because
 * of the cleaning or the cut. Deterministic: a replayed Workflow derives the same name.
 */

import { sha256Hex } from "./sha256.js";

export const WORKFLOW_NAME_MAX = 100;
export const WORKFLOW_NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;

const OUTSIDE = /[^A-Za-z0-9_-]/g;
const HASH_HEX = 16;

export function isWorkflowSafeName(value: string): boolean {
	return value.length <= WORKFLOW_NAME_MAX && WORKFLOW_NAME.test(value);
}

export function workflowSafeName(parts: readonly (string | number)[]): string {
	if (parts.length === 0) throw new RangeError("a Workflow name needs at least one part");
	const raw = parts.map(String);
	const plain = raw.join("-");
	if (raw.every((part) => part.length > 0 && !/[^A-Za-z0-9_-]/.test(part)) && isWorkflowSafeName(plain)) return plain;
	const digest = sha256Hex(raw.join("\u0000")).slice(0, HASH_HEX);
	const cleaned = raw
		.map((part) => part.replace(OUTSIDE, "_"))
		.join("-")
		.replace(/^-+/, "");
	const head = cleaned.slice(0, WORKFLOW_NAME_MAX - HASH_HEX - 1).replace(/-+$/, "");
	return head ? `${head}-${digest}` : digest;
}
