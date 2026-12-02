/**
 * compute-core must run in workerd: no Node module, no Node global, no code from a string, no storage driver. Two
 * checks, either of which fails on an offending import:
 *
 * 1. the sources, read as text, name nothing on the forbidden list;
 * 2. esbuild bundles `src/index.ts` for the neutral platform with nothing external, so any import that only Node can
 *    resolve (`node:*`, a bare built-in, a package with Node-only entry points) fails the build, and the bundle's
 *    inputs are exactly this package's sources and canonical-json's host-free module.
 *
 * (`tsconfig.json` is a third: the sources type-check with no Node types.)
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");

const NODE_BUILTINS = [
	"assert",
	"async_hooks",
	"buffer",
	"child_process",
	"cluster",
	"crypto",
	"dgram",
	"dns",
	"events",
	"fs",
	"fs/promises",
	"http",
	"http2",
	"https",
	"module",
	"net",
	"os",
	"path",
	"perf_hooks",
	"process",
	"readline",
	"sqlite",
	"stream",
	"tls",
	"url",
	"util",
	"v8",
	"vm",
	"worker_threads",
	"zlib",
];

/** What the sources may not say, with why. */
const FORBIDDEN: { re: RegExp; why: string }[] = [
	{ re: /from\s+["']node:/, why: "a node: import" },
	{ re: new RegExp(`from\\s+["'](${NODE_BUILTINS.join("|")})["']`), why: "a Node built-in import" },
	{ re: /\bimport\s*\(\s*["'](node:|fs|child_process)/, why: "a dynamic Node import" },
	{ re: /\brequire\s*\(/, why: "require()" },
	{ re: /\bnew\s+Function\b/, why: "code from a string (new Function)" },
	{ re: /\beval\s*\(/, why: "code from a string (eval)" },
	{ re: /\bprocess\s*\./, why: "the Node process global" },
	{ re: /\bBuffer\s*\./, why: "the Node Buffer global" },
	{ re: /\b__dirname\b|\b__filename\b/, why: "a CommonJS path global" },
	{ re: /["'](@libsql\/client|better-sqlite3|libsql|ajv|ws)["']/, why: "a Node-only or code-generating package" },
];

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : [],
	);
}

/** Lines that are code, not comments (a comment may name what it avoids). */
function codeLines(text: string): { n: number; line: string }[] {
	let inBlock = false;
	return text.split("\n").flatMap((raw, i) => {
		let line = raw;
		if (inBlock) {
			const end = line.indexOf("*/");
			if (end < 0) return [];
			line = line.slice(end + 2);
			inBlock = false;
		}
		line = line.replace(/\/\*.*?\*\//g, "");
		const open = line.indexOf("/*");
		if (open >= 0) {
			inBlock = true;
			line = line.slice(0, open);
		}
		line = line.replace(/(^|[^:"'`])\/\/.*$/, "$1");
		return line.trim() ? [{ n: i + 1, line }] : [];
	});
}

describe("compute-core has no Node-only dependency", () => {
	it("names no Node module, Node global, string evaluation or storage driver in its sources", () => {
		const offences: string[] = [];
		const files = sources(SRC);
		assert.ok(files.length >= 15, "the package's sources were found");
		for (const file of files) {
			for (const { n, line } of codeLines(readFileSync(file, "utf8"))) {
				for (const { re, why } of FORBIDDEN) {
					if (re.test(line)) offences.push(`${relative(ROOT, file)}:${n}: ${why}: ${line.trim()}`);
				}
			}
		}
		assert.deepEqual(offences, []);
	});

	it("bundles for the neutral platform with nothing external, from its own sources and canonical-json's host-free module", async () => {
		const result = await build({
			absWorkingDir: ROOT,
			entryPoints: [join(SRC, "index.ts")],
			bundle: true,
			write: false,
			platform: "neutral",
			format: "esm",
			target: "es2022",
			mainFields: ["module", "main"],
			metafile: true,
			logLevel: "silent",
		});
		const inputs = Object.keys(result.metafile.inputs).map((input) => input.replace(/\\/g, "/"));
		const outside = inputs.filter(
			(input) => !input.startsWith("src/") && !/canonical-json\/dist\/canonical\.js$/.test(input),
		);
		assert.deepEqual(outside, [], "every bundled module is compute-core's or canonical-json's host-free one");
		const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
		};
		assert.deepEqual(Object.keys(manifest.dependencies ?? {}), ["@sophia-labs/canonical-json"]);
	});
});
