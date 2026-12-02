import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.js";

export { canonicalJson, type JsonValue } from "./canonical.js";

/** SHA-256 hex over canonicalJson(value), without an algorithm prefix. */
export function canonicalDigest(value: unknown): string {
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
