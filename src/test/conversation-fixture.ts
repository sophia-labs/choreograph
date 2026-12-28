/**
 * A real Compute for the conversation suites: the orchestrator in its own process (so a test can kill it and start it
 * again on the same data), the pi body, the real store, and a graph cell. The model alone is scripted (`mock:`), and
 * every request it was sent is captured as it was sent (`CHOREOGRAPH_INFERENCE_CAPTURE_DIR`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, type InStatement, type ResultSet } from "@libsql/client";
import { GardenDocumentCell } from "./garden-document-cell.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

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

export interface Reply {
	readonly status: number;
	readonly body: Record<string, any>;
}

export interface StoredEvent {
	readonly seq: number;
	readonly type: string;
	readonly payload?: any;
}

export interface CapturedRequest {
	readonly sessionId: string;
	readonly context: { readonly systemPrompt?: string; readonly messages: Array<{ role: string; content: any }> };
}

/** The words of a captured message, whatever shape its content has. */
export function textOf(message: { content: any }): string {
	return typeof message.content === "string"
		? message.content
		: (message.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
}

export class ComputeUnderTest {
	private child: ChildProcess | undefined;
	private readonly cell = new GardenDocumentCell();
	private readonly secret = `test-secret-${Math.random().toString(36).slice(2)}`;
	readonly dataDir = mkdtempSync(join(tmpdir(), "choreograph-conversation-"));
	readonly captureDir = join(this.dataDir, "captured");
	private base = "";
	log = "";

	constructor(readonly env: Record<string, string>) {}

	/** A second Compute on this one's data. */
	beside(): ComputeUnderTest {
		const second = new ComputeUnderTest(this.env);
		rmSync(second.dataDir, { recursive: true, force: true });
		return Object.assign(second, { dataDir: this.dataDir, captureDir: this.captureDir });
	}

	/** `holds`: `"<point> <commandId>"` to milliseconds (`conversation-host.ts`). */
	async start(extra: Record<string, string> = {}, holds?: Record<string, number>): Promise<void> {
		if (!this.cell.url) {
			// The body asks for these by name before it speaks; no scripted model here calls one.
			this.cell.tools = [
				{ name: "search_documents", scopes: ["search.read"] },
				{ name: "read_document", scopes: ["document.read"] },
				{ name: "write_document", scopes: ["document.write"] },
				{ name: "append_to_document", scopes: ["document.write"] },
				{ name: "remember", scopes: ["document.write"] },
			];
			await this.cell.start();
		}
		const port = await freePort();
		this.base = `http://127.0.0.1:${port}`;
		const child = spawn(
			process.execPath,
			["--import", "tsx", holds ? "src/test/conversation-host.ts" : "src/orchestrator.ts"],
			{
				cwd: ROOT,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					PATH: process.env.PATH,
					HOME: process.env.HOME,
					...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
					PORT: String(port),
					DATA_DIR: this.dataDir,
					CHOREOGRAPH_SANDBOX_MODE: "local-native",
					CHOREOGRAPH_BIND_HOST: "127.0.0.1",
					OTEL_SDK_DISABLED: "true",
					BILLING_FEE_BPS: "0",
					MNEMOSYNE_INTERNAL_SERVICE_SECRET: this.secret,
					MNEMOSYNE_MCP_URL: this.cell.url,
					MNEMOSYNE_MCP_ACCESS_TOKEN: "cell-access-token",
					CHOREOGRAPH_LOCAL_AGENT_DEFAULTS: "1",
					CHOREOGRAPH_WORKSPACE_CHAT_MODEL: "mock:text",
					SOPHIA_AGENT_RUNTIME_ENTRYPOINT: join(ROOT, "packages/agent-body/src/main.ts"),
					CHOREOGRAPH_INFERENCE_CAPTURE_DIR: this.captureDir,
					...this.env,
					...extra,
					...(holds ? { CONVERSATION_TEST_HOLDS: JSON.stringify(holds) } : {}),
				},
			},
		);
		this.child = child;
		const keep = (chunk: unknown) => {
			this.log = (this.log + String(chunk)).slice(-200_000);
		};
		child.stdout?.on("data", keep);
		child.stderr?.on("data", keep);
		for (let attempt = 0; ; attempt += 1) {
			try {
				if ((await fetch(`${this.base}/health`)).ok) return;
			} catch {
				// not listening yet
			}
			if (attempt > 240) throw new Error(`the orchestrator never answered /health:\n${this.log.slice(-4000)}`);
			await sleep(250);
		}
	}

	/** End the process: `SIGTERM` as a restart does, `SIGKILL` as a crash does. */
	async stop(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
		const child = this.child;
		this.child = undefined;
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		const ended = new Promise((done) => child.once("exit", done));
		child.kill(signal);
		const late = setTimeout(() => child.kill("SIGKILL"), 15_000);
		await ended;
		clearTimeout(late);
	}

	/** End what a Compute started by `beside` has of its own. */
	closeCell(): Promise<unknown> {
		return this.cell.stop();
	}

	async close(): Promise<void> {
		await this.stop();
		await this.cell.stop();
		rmSync(this.dataDir, { recursive: true, force: true });
	}

	async call(method: string, path: string, body?: unknown): Promise<Reply> {
		const answer = await fetch(`${this.base}${path}`, {
			method,
			headers: {
				"content-type": "application/json",
				"x-internal-service": this.secret,
				"x-user-id": "owner-1",
				"x-graph-id": "angels",
				"x-graph-owner": "user:owner-1",
				"x-sophia-graph-role": "owner",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		return { status: answer.status, body: (await answer.json()) as Record<string, any> };
	}

	/** Say something in a conversation, as the chat edge does. */
	say(threadKey: string, commandId: string, text: string, fields: Record<string, unknown> = {}): Promise<Reply> {
		return this.call("POST", "/api/agent-sessions", {
			agent: { builtin: "workspace-chat" },
			threadKey,
			clientId: "@ana:home",
			commandId,
			eventId: commandId,
			text,
			conversation: { continues: true },
			...fields,
		});
	}

	async events(sessionId: string): Promise<StoredEvent[]> {
		return (await this.call("GET", `/api/agent-sessions/${sessionId}/events?since=-1`)).body as never;
	}

	/** The event a message ended with: `message.completed`, or `turn.failed`. */
	async ending(sessionId: string, commandId: string): Promise<StoredEvent> {
		const until = Date.now() + 45_000;
		for (;;) {
			const events = await this.events(sessionId);
			const found = events.find(
				(event) =>
					["message.completed", "turn.failed", "budget.exhausted"].includes(event.type) &&
					event.payload?.value?.commandId === commandId,
			);
			if (found) return found;
			if (events.some((e) => e.type === "turn.failed" && !e.payload?.value?.commandId) || Date.now() > until) {
				throw new Error(
					`no ending for ${commandId}: ${JSON.stringify(events.map((e) => (e.type === "turn.failed" ? e : e.type)))}\n${this.log.slice(-3000)}`,
				);
			}
			await sleep(100);
		}
	}

	/** Say it and wait for its ending. */
	async ask(
		threadKey: string,
		commandId: string,
		text: string,
		fields: Record<string, unknown> = {},
	): Promise<{ reply: Reply; sessionId: string; ending: StoredEvent }> {
		const reply = await this.say(threadKey, commandId, text, fields);
		if (reply.status >= 300) {
			throw new Error(`${commandId}: ${reply.status} ${JSON.stringify(reply.body)}\n${this.log.slice(-2000)}`);
		}
		const sessionId = String(reply.body.sessionId);
		return { reply, sessionId, ending: await this.ending(sessionId, commandId) };
	}

	/** Every request a session's model was sent, in order. */
	captured(sessionId: string): CapturedRequest[] {
		const directory = join(this.captureDir, sessionId);
		if (!existsSync(directory)) return [];
		return readdirSync(directory)
			.sort()
			.map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as CapturedRequest);
	}

	/** Read the store's rows from outside the process. */
	async rows(sql: string, args: Array<string | number> = []): Promise<Array<Record<string, any>>> {
		return (await this.execute({ sql, args })).rows as never;
	}

	async execute(statement: InStatement): Promise<ResultSet> {
		const file = readdirSync(this.dataDir, { recursive: true })
			.map(String)
			.find((name) => /workflow-?runtime[^/]*\.(sqlite|db)$/.test(name));
		if (!file) throw new Error(`no runtime store in ${readdirSync(this.dataDir).join(", ")}`);
		const client = createClient({ url: `file:${join(this.dataDir, file)}` });
		try {
			return await client.execute(statement);
		} finally {
			client.close();
		}
	}
}
