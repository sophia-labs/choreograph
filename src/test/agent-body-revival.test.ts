/**
 * Two messages sent at once to a passivated headed session (2026-11-29, seen only under load): the first wakes the
 * session, the second is queued for the generation that is starting. Neither live delivery (the generation is not
 * running yet) nor activation (it is, once started) took the second, so it waited for the next idle passivation and
 * the chat edge saw one answer. The host holds each revival a moment before its body starts
 * (`CHOREOGRAPH_TEST_ACTIVATION_DELAY_MS`), which forces the second message into that window every time.
 *
 * A real local-native orchestrator and the pi body, the host's own mock model; no network, no key.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BODY_ENTRY = join(ROOT, "packages/agent-body/src/main.ts");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => resolvePort(typeof address === "object" && address ? address.port : 0));
		});
	});
}

const SOURCE = `export const meta = {
	name: "body-revival",
	description: "One headed agent on the local pi body.",
	phases: [{ title: "answer" }],
	execution: { schema: "choreograph.execution-binding.v1", controller: "composite", modelUse: "agentic", isolation: "sandbox", effects: "capability-bound", reproducibility: "nondeterministic", capabilities: ["choreograph.agent"], authority: { minimumRole: "editor", dangerousOps: false }, mayInvokeChildren: false },
	inputs: { type: "object", additionalProperties: false, required: ["question"], properties: { question: { type: "string", minLength: 1 } } },
}
phase("answer")
const result = await agent(args.question, { label: "answerer", model: "mock:text", provider: "openrouter", toolMode: "none", interactionMode: "headed", maxTurns: 12 })
return { output: result.output, status: result.status }
`;

describe("a passivated headed session revived by two messages at once", { concurrency: false }, () => {
	let child: ChildProcess | undefined;
	let dataDir = "";
	let base = "";
	let log = "";
	const secret = `test-secret-${Math.random().toString(36).slice(2)}`;
	const headers = { "content-type": "application/json", "x-internal-service": secret, "x-user-id": "owner" };

	before(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "choreograph-body-revival-"));
		const port = await freePort();
		base = `http://127.0.0.1:${port}`;
		child = spawn(process.execPath, ["--import", "tsx", "src/orchestrator.ts"], {
			cwd: ROOT,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				PORT: String(port),
				DATA_DIR: dataDir,
				CHOREOGRAPH_SANDBOX_MODE: "local-native",
				CHOREOGRAPH_BIND_HOST: "127.0.0.1",
				OTEL_SDK_DISABLED: "true",
				BILLING_FEE_BPS: "0",
				MNEMOSYNE_INTERNAL_SERVICE_SECRET: secret,
				WORKFLOW_DYNAMIC_SOURCE: "1",
				CHOREOGRAPH_LOCAL_AGENT_DEFAULTS: "1",
				SOPHIA_AGENT_RUNTIME_ENTRYPOINT: BODY_ENTRY,
				CHOREOGRAPH_TEST_IDLE_PASSIVATE_MS: "2000",
				CHOREOGRAPH_TEST_ACTIVATION_DELAY_MS: "1500",
			},
		});
		child.stdout?.on("data", (chunk) => {
			log += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			log += chunk;
		});
		for (let attempt = 0; ; attempt += 1) {
			try {
				if ((await fetch(`${base}/health`)).ok) break;
			} catch {
				// not listening yet
			}
			if (attempt > 240) throw new Error(`the orchestrator never answered /health:\n${log.slice(-4000)}`);
			await sleep(250);
		}
	});

	after(async () => {
		child?.kill("SIGTERM");
		await sleep(500);
		rmSync(dataDir, { recursive: true, force: true });
	});

	it(
		"answers both in the revived generation, the second without waiting for another passivation",
		{ timeout: 120_000 },
		async () => {
			const get = async <T>(path: string): Promise<T> =>
				(await (await fetch(`${base}${path}`, { headers })).json()) as T;
			const post = async (path: string, body: unknown) => {
				const answer = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
				return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
			};
			const started = await post("/api/workflows/run", {
				workflow_name: "body-revival",
				workflow_source: SOURCE,
				workflow_args: { question: "message 1" },
				graph_id: "body-revival",
				graph_owner: "user:owner",
			});
			assert.equal(started.status, 202, JSON.stringify(started.body));
			let sessionId = "";
			for (let attempt = 0; attempt < 120 && !sessionId; attempt += 1) {
				const agents = await get<{ agents?: Array<{ sessionId: string }> }>(
					`/api/workflows/runs/${String(started.body.runId)}/agents`,
				);
				sessionId = agents.agents?.[0]?.sessionId ?? "";
				if (!sessionId) await sleep(250);
			}
			assert.ok(sessionId, log.slice(-3000));
			type Event = { seq: number; type: string; payload?: { value?: { commandId?: string } } };
			const events = () => get<Event[]>(`/api/agent-sessions/${sessionId}/events?since=-1`);
			const until = async (ok: (all: Event[]) => boolean, what: string) => {
				for (let attempt = 0; attempt < 200; attempt += 1) {
					const all = await events();
					if (ok(all)) return all;
					await sleep(200);
				}
				const { commands } = await get<{ commands: Array<Record<string, unknown>> }>(
					`/api/agent-sessions/${sessionId}/commands`,
				);
				const states = commands.map((c) => [
					c.command_id,
					c.state,
					c.target_generation,
					c.delivery_generation,
					c.error,
				]);
				const types = (await events()).map(
					(event) => `${event.type}${event.payload?.value?.commandId ? `(${event.payload.value.commandId})` : ""}`,
				);
				throw new Error(`${what} never came: ${JSON.stringify(states)} ${JSON.stringify(types)}`);
			};
			await until((all) => all.some((event) => event.type === "message.completed"), "the first answer");
			assert.equal((await post(`/api/agent-sessions/${sessionId}/driver`, { clientId: "client-a" })).status, 200);
			await until((all) => all.some((event) => event.type === "runtime.passivated"), "passivation");

			const send = (id: string, name: string) =>
				post(`/api/agent-sessions/${sessionId}/commands`, {
					clientId: "client-a",
					commandId: id,
					idempotencyKey: id,
					name,
					payload: { text: id },
				});
			assert.equal((await send("cmd-a", "follow_up")).status, 202);
			assert.equal((await send("cmd-b", "prompt")).status, 202);
			const answered = (all: Event[], id: string) =>
				all.find((event) => event.type === "message.completed" && event.payload?.value?.commandId === id);
			const all = await until((list) => Boolean(answered(list, "cmd-a") && answered(list, "cmd-b")), "both answers");
			const b = answered(all, "cmd-b")!;
			// The second answer comes from the revived generation itself, not from the one its next idle passivation
			// delivers it to: no second quiesce came before it.
			const quiescesBefore = all.filter((event) => event.type === "runtime.quiescing" && event.seq < b.seq).length;
			assert.equal(quiescesBefore, 1, "cmd-b was answered before the revived generation's own idle passivation");
			const { commands } = await get<{ commands: Array<{ command_id: string; state: string }> }>(
				`/api/agent-sessions/${sessionId}/commands`,
			);
			assert.deepEqual(
				commands.filter((command) => command.command_id.startsWith("cmd-")).map((c) => [c.command_id, c.state]),
				[
					["cmd-a", "completed"],
					["cmd-b", "completed"],
				],
			);
		},
	);
});
