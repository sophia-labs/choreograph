/**
 * Strict validation of what a sitting hands to `submit()` (design §6.5, item 1).
 *
 * pi validates tool arguments by coercing them (`42` becomes `"42"`), which is weaker than the check Choreograph makes
 * on a node's structured output (Ajv, `strict: false`, no coercion; `agent-runtime/result-validation.ts`). Ajv compiles
 * schemas with `new Function`, which a Worker refuses, so this module interprets the schema instead. It answers what Ajv
 * answers for the draft-07 vocabulary (`test/submit-schema.test.ts` runs both over the same cases):
 *
 * - types (`integer` apart from `number`), `enum`, `const` (deep equality);
 * - strings: `minLength` / `maxLength` in code points, `pattern` as a `u` regular expression;
 * - numbers: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` (numbers), `multipleOf`;
 * - arrays: `items` (a schema or a tuple), `additionalItems`, `minItems`, `maxItems`, `uniqueItems`, `contains`;
 * - objects: `properties`, `required`, `additionalProperties`, `patternProperties`, `propertyNames`, `minProperties`,
 *   `maxProperties`, `dependencies`;
 * - `allOf`, `anyOf`, `oneOf`, `not`, `if` / `then` / `else`, boolean schemas, and `$ref` to `#…` in the same schema;
 * - `format` and every other keyword Ajv does not know are ignored, as Ajv does with `strict: false`.
 *
 * Nothing is coerced, and no value is changed. A schema this module cannot honour (a `$ref` outside the schema, a type
 * name that is not one) fails closed: the value does not validate.
 */

export interface SubmitValidation {
	readonly ok: boolean;
	/** Each failure as `<instance path> <what failed>`, e.g. `/items/0/score must be integer`. */
	readonly errors: readonly string[];
}

type Schema = boolean | Record<string, unknown>;

const TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"]);
const MAX_ERRORS = 50;

export function validateSubmit(schema: unknown, value: unknown): SubmitValidation {
	const errors: string[] = [];
	if (!isSchema(schema)) return { ok: false, errors: ["the schema is not a JSON Schema"] };
	check(schema, value, "", { root: schema, errors, depth: 0 });
	return { ok: errors.length === 0, errors: errors.slice(0, MAX_ERRORS) };
}

interface Context {
	readonly root: Schema;
	readonly errors: string[];
	readonly depth: number;
}

function isSchema(value: unknown): value is Schema {
	return typeof value === "boolean" || isObject(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(ctx: Context, path: string, message: string): void {
	if (ctx.errors.length < MAX_ERRORS) ctx.errors.push(`${path || "/"} ${message}`);
}

/** Whether `value` satisfies `schema`, without recording why not (for `anyOf`, `oneOf`, `not`, `if`, `contains`). */
function passes(schema: unknown, value: unknown, ctx: Context): boolean {
	const probe: Context = { root: ctx.root, errors: [], depth: ctx.depth };
	check(schema, value, "", probe);
	return probe.errors.length === 0;
}

function hasType(value: unknown, type: string): boolean {
	switch (type) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "object":
			return isObject(value);
		case "array":
			return Array.isArray(value);
		case "number":
			return typeof value === "number";
		case "integer":
			return typeof value === "number" && !(value % 1) && !Number.isNaN(value);
		case "string":
			return typeof value === "string";
		default:
			return false;
	}
}

function codePoints(value: string): number {
	let n = 0;
	for (const _ of value) n += 1;
	return n;
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
		return typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b);
	}
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
	}
	const ak = Object.keys(a as object);
	const bk = Object.keys(b as object);
	if (ak.length !== bk.length) return false;
	return ak.every(
		(key) =>
			Object.hasOwn(b as object, key) &&
			deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
	);
}

function resolveRef(ref: string, ctx: Context): Schema | undefined {
	if (ref === "#") return ctx.root;
	if (!ref.startsWith("#/")) return undefined;
	let node: unknown = ctx.root;
	for (const raw of ref.slice(2).split("/")) {
		const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
		if (Array.isArray(node)) node = node[Number(key)];
		else if (isObject(node)) node = node[key];
		else return undefined;
	}
	return isSchema(node) ? node : undefined;
}

function regex(pattern: unknown): RegExp | undefined {
	if (typeof pattern !== "string") return undefined;
	try {
		return new RegExp(pattern, "u");
	} catch {
		return undefined;
	}
}

function check(schema: unknown, value: unknown, path: string, ctx: Context): void {
	if (ctx.depth > 64) {
		fail(ctx, path, "is nested beyond what the validator follows");
		return;
	}
	if (schema === true) return;
	if (schema === false) {
		fail(ctx, path, "is not allowed here (false schema)");
		return;
	}
	if (!isObject(schema)) {
		fail(ctx, path, "has a schema that is not a JSON Schema");
		return;
	}
	const s = schema;
	const deeper: Context = { root: ctx.root, errors: ctx.errors, depth: ctx.depth + 1 };

	if (s.$ref !== undefined) {
		// draft-07: `$ref` takes the place of its siblings.
		const target = typeof s.$ref === "string" ? resolveRef(s.$ref, ctx) : undefined;
		if (target === undefined) fail(ctx, path, `has a $ref this validator cannot follow: ${String(s.$ref)}`);
		else check(target, value, path, deeper);
		return;
	}

	if (s.type !== undefined) {
		const types = Array.isArray(s.type) ? s.type : [s.type];
		if (types.some((t) => typeof t !== "string" || !TYPES.has(t))) {
			fail(ctx, path, `has an unknown type in its schema: ${JSON.stringify(s.type)}`);
			return;
		}
		if (!types.some((t) => hasType(value, t as string))) {
			fail(ctx, path, `must be ${types.join(",")}`);
			return;
		}
	}
	if (Array.isArray(s.enum) && !s.enum.some((option) => deepEqual(option, value))) {
		fail(ctx, path, "must be equal to one of the allowed values");
	}
	if ("const" in s && !deepEqual(s.const, value)) fail(ctx, path, "must be equal to constant");

	if (typeof value === "string") {
		if (typeof s.minLength === "number" && codePoints(value) < s.minLength) {
			fail(ctx, path, `must NOT have fewer than ${s.minLength} characters`);
		}
		if (typeof s.maxLength === "number" && codePoints(value) > s.maxLength) {
			fail(ctx, path, `must NOT have more than ${s.maxLength} characters`);
		}
		if (s.pattern !== undefined) {
			const re = regex(s.pattern);
			if (!re) fail(ctx, path, `has a pattern this validator cannot compile: ${String(s.pattern)}`);
			else if (!re.test(value)) fail(ctx, path, `must match pattern "${s.pattern}"`);
		}
	}

	if (typeof value === "number") {
		if (typeof s.minimum === "number" && value < s.minimum) fail(ctx, path, `must be >= ${s.minimum}`);
		if (typeof s.maximum === "number" && value > s.maximum) fail(ctx, path, `must be <= ${s.maximum}`);
		if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) {
			fail(ctx, path, `must be > ${s.exclusiveMinimum}`);
		}
		if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) {
			fail(ctx, path, `must be < ${s.exclusiveMaximum}`);
		}
		if (typeof s.multipleOf === "number") {
			const division = value / s.multipleOf;
			if (s.multipleOf === 0 || division !== Number.parseInt(String(division), 10)) {
				fail(ctx, path, `must be multiple of ${s.multipleOf}`);
			}
		}
	}

	if (Array.isArray(value)) {
		if (typeof s.minItems === "number" && value.length < s.minItems) {
			fail(ctx, path, `must NOT have fewer than ${s.minItems} items`);
		}
		if (typeof s.maxItems === "number" && value.length > s.maxItems) {
			fail(ctx, path, `must NOT have more than ${s.maxItems} items`);
		}
		if (s.uniqueItems === true) {
			outer: for (let i = 0; i < value.length; i++) {
				for (let j = i + 1; j < value.length; j++) {
					if (deepEqual(value[i], value[j])) {
						fail(ctx, path, `must NOT have duplicate items (items ## ${j} and ${i} are identical)`);
						break outer;
					}
				}
			}
		}
		if (Array.isArray(s.items)) {
			const tuple = s.items;
			value.forEach((item, i) => {
				if (i < tuple.length) check(tuple[i], item, `${path}/${i}`, deeper);
				else if (s.additionalItems !== undefined) check(s.additionalItems, item, `${path}/${i}`, deeper);
			});
		} else if (s.items !== undefined) {
			value.forEach((item, i) => {
				check(s.items, item, `${path}/${i}`, deeper);
			});
		}
		if (s.contains !== undefined && !value.some((item) => passes(s.contains, item, deeper))) {
			fail(ctx, path, "must contain at least 1 valid item(s)");
		}
	}

	if (isObject(value)) {
		const keys = Object.keys(value);
		if (typeof s.minProperties === "number" && keys.length < s.minProperties) {
			fail(ctx, path, `must NOT have fewer than ${s.minProperties} properties`);
		}
		if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) {
			fail(ctx, path, `must NOT have more than ${s.maxProperties} properties`);
		}
		if (Array.isArray(s.required)) {
			for (const key of s.required) {
				if (typeof key === "string" && value[key] === undefined) {
					fail(ctx, path, `must have required property '${key}'`);
				}
			}
		}
		const properties = isObject(s.properties) ? s.properties : {};
		for (const [key, sub] of Object.entries(properties)) {
			if (value[key] !== undefined) check(sub, value[key], `${path}/${pointer(key)}`, deeper);
		}
		const patterns = isObject(s.patternProperties)
			? Object.entries(s.patternProperties).map(([source, sub]) => ({ re: regex(source), source, sub }))
			: [];
		for (const p of patterns) {
			if (!p.re) {
				fail(ctx, path, `has a patternProperties key this validator cannot compile: ${p.source}`);
				continue;
			}
			for (const key of keys) if (p.re.test(key)) check(p.sub, value[key], `${path}/${pointer(key)}`, deeper);
		}
		if (s.additionalProperties !== undefined) {
			for (const key of keys) {
				if (Object.hasOwn(properties, key) || patterns.some((p) => p.re?.test(key))) continue;
				if (s.additionalProperties === false) fail(ctx, path, `must NOT have additional properties ('${key}')`);
				else check(s.additionalProperties, value[key], `${path}/${pointer(key)}`, deeper);
			}
		}
		if (s.propertyNames !== undefined) {
			for (const key of keys) {
				if (!passes(s.propertyNames, key, deeper)) fail(ctx, path, `property name '${key}' is invalid`);
			}
		}
		if (isObject(s.dependencies)) {
			for (const [key, dependency] of Object.entries(s.dependencies)) {
				if (value[key] === undefined) continue;
				if (Array.isArray(dependency)) {
					for (const needed of dependency) {
						if (typeof needed === "string" && value[needed] === undefined) {
							fail(ctx, path, `must have property ${needed} when property ${key} is present`);
						}
					}
				} else check(dependency, value, path, deeper);
			}
		}
	}

	if (Array.isArray(s.allOf)) for (const sub of s.allOf) check(sub, value, path, deeper);
	if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => passes(sub, value, deeper))) {
		fail(ctx, path, "must match a schema in anyOf");
	}
	if (Array.isArray(s.oneOf)) {
		const matching = s.oneOf.filter((sub) => passes(sub, value, deeper)).length;
		if (matching !== 1) fail(ctx, path, "must match exactly one schema in oneOf");
	}
	if (s.not !== undefined && passes(s.not, value, deeper)) fail(ctx, path, "must NOT be valid");
	if (s.if !== undefined) {
		const branch = passes(s.if, value, deeper) ? s.then : s.else;
		if (branch !== undefined) check(branch, value, path, deeper);
	}
}

function pointer(key: string): string {
	return key.replace(/~/g, "~0").replace(/\//g, "~1");
}
