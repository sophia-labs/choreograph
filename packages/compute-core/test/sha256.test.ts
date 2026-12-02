import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { canonicalJson } from "@sophia-labs/canonical-json";
import { compileGraphPlan } from "../src/graph-plan.js";
import {
	graphPlanDigest,
	graphPlanDigestAsync,
	mintStandaloneAgentId,
	sha256Hex,
	sha256HexAsync,
} from "../src/index.js";
import { planTriples } from "./fixtures.js";

const node = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

describe("sha256 without node:crypto", () => {
	it("answers what node:crypto answers, for every length across the block boundaries", () => {
		for (let length = 0; length <= 300; length++) {
			const bytes = new Uint8Array(randomBytes(length));
			assert.equal(sha256Hex(bytes), node(bytes), `length ${length}`);
		}
	});

	it("hashes a string as its UTF-8 bytes, a lone surrogate as U+FFFD, as createHash does", () => {
		for (const text of ["", "abc", "ñandú — 夢判断 🜁", "\ud800 alone", "tail \udfff", "x".repeat(10_000)]) {
			assert.equal(sha256Hex(text), node(text), JSON.stringify(text.slice(0, 20)));
		}
		assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	});

	it("answers the same through WebCrypto, on a megabyte too", async () => {
		const big = new Uint8Array(randomBytes(1024 * 1024 + 7));
		assert.equal(await sha256HexAsync(big), node(big));
		assert.equal(sha256Hex(big), node(big));
		assert.equal(await sha256HexAsync("ñandú"), node("ñandú"));
	});

	it("keeps the digests that name things: being ids and the plan digest", async () => {
		const name = "graph-plan-v1:user:default/freud-dreams/freud-ch1/clerk";
		assert.equal(mintStandaloneAgentId({ name }), `agent-${node(`agent-name:${name}`).slice(0, 16)}`);
		const plan = compileGraphPlan(planTriples());
		const expected = `sha256:${node(canonicalJson(plan))}`;
		assert.equal(graphPlanDigest(plan), expected);
		assert.equal(await graphPlanDigestAsync(plan), expected);
	});
});
