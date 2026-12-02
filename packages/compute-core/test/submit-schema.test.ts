import assert from "node:assert/strict";
import { describe, it } from "node:test";
import Ajv from "ajv";
import { compileGraphPlan, stepOutputSchema, validateSubmit } from "../src/index.js";
import { planTriples } from "./fixtures.js";

// The reference's own check of a node's structured output (`src/agent-runtime/result-validation.ts`).
const ajvAccepts = (schema: unknown, value: unknown): boolean =>
	new Ajv({ allErrors: true, strict: false }).compile(schema as object)(value) as boolean;

const item = {
	type: "object",
	additionalProperties: false,
	required: ["text", "score"],
	properties: { text: { type: "string", minLength: 1, maxLength: 5 }, score: { type: "integer", minimum: 0 } },
};

/** Schema, then values: each value is checked by both validators, which must agree. */
const CORPUS: [unknown, unknown[]][] = [
	[
		item,
		[
			{ text: "a", score: 1 },
			{ text: "a", score: "1" },
			{ text: "a", score: 1.5 },
			{ text: "", score: 1 },
			{ text: "ñandú", score: 0 },
			{ text: "🜁🜁🜁🜁🜁🜁", score: 0 },
			{ text: "a" },
			{ text: "a", score: 1, extra: true },
			{ text: "a", score: -1 },
			null,
			[],
			"x",
		],
	],
	[
		{ type: "array", maxItems: 2, items: { type: "number" } },
		[[], [1, 2], [1, 2, 3], [1, "2"], [1.5, Number.MAX_VALUE], {}],
	],
	[{ type: ["string", "null"], enum: ["a", null, "b"] }, ["a", null, "c", 1]],
	[{ const: { a: [1, { b: 2 }] } }, [{ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] }, { a: [1] }]],
	[{ type: "string", pattern: "^[a-z]+\\d$" }, ["abc1", "ABC1", "abc", 5]],
	[{ type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10, multipleOf: 0.5 }, [0, 0.5, 9.5, 10, 3.3, 7]],
	[{ type: "integer", multipleOf: 3 }, [9, 10, -3, 0]],
	[
		{ type: "array", uniqueItems: true },
		[
			[1, 2],
			[1, 1],
			[{ a: 1 }, { a: 1 }],
			[{ a: 1 }, { a: 2 }],
			[[1], [1]],
		],
	],
	[
		{ type: "array", items: [{ type: "string" }, { type: "number" }], additionalItems: false },
		[["a", 1], ["a", 1, 2], [1, "a"], ["a"]],
	],
	[
		{ type: "array", items: [{ type: "string" }], additionalItems: { type: "boolean" } },
		[
			["a", true, false],
			["a", 1],
		],
	],
	[{ type: "array", contains: { type: "integer", minimum: 5 } }, [[1, 6], [1, 2], []]],
	[{ type: "object", minProperties: 1, maxProperties: 2 }, [{}, { a: 1 }, { a: 1, b: 2, c: 3 }]],
	[
		{ type: "object", patternProperties: { "^x-": { type: "string" } }, additionalProperties: false },
		[{ "x-a": "s" }, { "x-a": 1 }, { y: 1 }],
	],
	[
		{ type: "object", properties: { a: {} }, additionalProperties: { type: "number" } },
		[
			{ a: "s", b: 1 },
			{ a: 1, b: "s" },
		],
	],
	[{ type: "object", propertyNames: { pattern: "^[a-z]+$" } }, [{ abc: 1 }, { aB: 1 }]],
	[
		{ type: "object", dependencies: { a: ["b"], c: { required: ["d"] } } },
		[{ a: 1, b: 2 }, { a: 1 }, { c: 1, d: 1 }, { c: 1 }, { b: 1 }],
	],
	[{ anyOf: [{ type: "string" }, { type: "integer" }] }, ["a", 1, 1.5, null]],
	[{ oneOf: [{ type: "integer" }, { type: "number" }] }, [1, 1.5, "a"]],
	[{ allOf: [{ minimum: 1 }, { maximum: 3 }] }, [0, 2, 4, "a"]],
	[{ not: { type: "string" } }, ["a", 1]],
	[
		// biome-ignore lint/suspicious/noThenProperty: `then` is a JSON Schema keyword here, not a thenable.
		{ if: { properties: { kind: { const: "a" } } }, then: { required: ["x"] }, else: { required: ["y"] } },
		[{ kind: "a", x: 1 }, { kind: "a", y: 1 }, { kind: "b", y: 1 }, { kind: "b" }],
	],
	[
		{ definitions: { pos: { type: "integer", minimum: 1 } }, type: "array", items: { $ref: "#/definitions/pos" } },
		[[1, 2], [0], ["1"]],
	],
	[{ $defs: { s: { type: "string" } }, properties: { a: { $ref: "#/$defs/s" } } }, [{ a: "x" }, { a: 1 }]],
	[
		{ type: "object", properties: { next: { $ref: "#" } }, required: ["v"] },
		[
			{ v: 1, next: { v: 2 } },
			{ v: 1, next: {} },
		],
	],
	[{ type: "string", format: "email", minLength: 2 }, ["not an email", "a"]],
	[{ type: "object", properties: { a: { type: "string" } }, unknownKeyword: 1 }, [{ a: "x" }, { a: 1 }]],
	[true, [1, "a", null]],
	[false, [1, null]],
	[{ type: "object", properties: { a: false } }, [{}, { a: 1 }]],
];

/** A small generator of schemas and values from a seed, for cases nobody thought to write. */
function generated(seed: number): [unknown, unknown][] {
	let state = seed;
	const rand = () => {
		state = (state * 1103515245 + 12345) & 0x7fffffff;
		return state / 0x7fffffff;
	};
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
	const values: unknown[] = [
		0,
		1,
		-2,
		1.5,
		"",
		"a",
		"abc",
		"12",
		true,
		false,
		null,
		[],
		[1],
		["a", "a"],
		{},
		{ a: 1 },
		{ a: "x", b: [] },
	];
	const schema = (depth: number): Record<string, unknown> => {
		const s: Record<string, unknown> = {};
		if (rand() < 0.6)
			s.type = pick(["string", "number", "integer", "boolean", "null", "array", "object", ["string", "integer"]]);
		if (rand() < 0.2) s.minLength = pick([0, 1, 2]);
		if (rand() < 0.2) s.maximum = pick([0, 1, 5]);
		if (rand() < 0.2) s.minItems = pick([0, 1, 2]);
		if (rand() < 0.2) s.required = ["a"];
		if (rand() < 0.2) {
			const [a, b] = [pick(values), pick(values)];
			s.enum = JSON.stringify(a) === JSON.stringify(b) ? [a] : [a, b];
		}
		if (depth > 0 && rand() < 0.3) s.items = schema(depth - 1);
		if (depth > 0 && rand() < 0.3) s.properties = { a: schema(depth - 1), b: schema(depth - 1) };
		if (depth > 0 && rand() < 0.2) s.additionalProperties = rand() < 0.5 ? false : schema(depth - 1);
		if (depth > 0 && rand() < 0.15) s.anyOf = [schema(depth - 1), schema(depth - 1)];
		if (depth > 0 && rand() < 0.1) s.not = schema(depth - 1);
		return s;
	};
	const out: [unknown, unknown][] = [];
	for (let i = 0; i < 400; i++) out.push([schema(2), pick(values)]);
	return out;
}

describe("strict submit validation", () => {
	it("answers what Ajv answers on the reference, keyword by keyword", () => {
		let n = 0;
		for (const [schema, values] of CORPUS) {
			for (const value of values) {
				const mine = validateSubmit(schema, value);
				assert.equal(
					mine.ok,
					ajvAccepts(schema, value),
					`${JSON.stringify(schema)} on ${JSON.stringify(value)}: ${mine.errors.join("; ")}`,
				);
				n += 1;
			}
		}
		assert.ok(n > 100);
	});

	it("answers what Ajv answers on 2,000 generated schemas and values", () => {
		for (const seed of [1, 2, 3, 4, 5]) {
			for (const [schema, value] of generated(seed)) {
				assert.equal(
					validateSubmit(schema, value).ok,
					ajvAccepts(schema, value),
					`seed ${seed}: ${JSON.stringify(schema)} on ${JSON.stringify(value)}`,
				);
			}
		}
	});

	it("refuses what pi's coercion would let through, on a step's own output schema, and says where", () => {
		const plan = compileGraphPlan(planTriples());
		const reader = plan.phases[0].steps[0];
		const schema = stepOutputSchema(reader);
		assert.equal(validateSubmit(schema, { items: [{ text: "p", score: 2 }] }).ok, true);
		const coerced = validateSubmit(schema, { items: [{ text: "p", score: "2" }] });
		assert.equal(coerced.ok, false);
		assert.deepEqual(coerced.errors, ["/items/0/score must be integer"]);
		assert.equal(validateSubmit(schema, { items: [], note: "extra" }).ok, false);
		const censor = stepOutputSchema(plan.phases[2].steps[0]);
		assert.equal(validateSubmit(censor, { ok: "true" }).ok, false);
		assert.equal(validateSubmit(censor, { ok: true, reason: "fine" }).ok, true);
	});

	it("fails closed on a schema it cannot honour", () => {
		assert.equal(validateSubmit({ $ref: "https://example.org/schema" }, 1).ok, false);
		assert.equal(validateSubmit({ type: "strng" }, "a").ok, false);
		assert.equal(validateSubmit("not a schema", 1).ok, false);
	});
});
