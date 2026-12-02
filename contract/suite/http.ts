/**
 * The suite's HTTP client: plain `fetch` against a target's base, with the target's own authentication per principal,
 * and a Server-Sent-Events reader that keeps comments (`:ok`, `:keepalive`, `:eof`) because they are contract too.
 */

import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";

/**
 * Who a request acts as. `none` sends no credentials at all; `public` sends the least the target lets through (none
 * on a direct target; the proxy's own owner credential through gardend, which admits nothing without one);
 * `owner-bearer` is the owner with a person's bearer.
 */
export type Principal = "owner" | "stranger" | "owner-bearer" | "public" | "none";

export interface Reply {
	readonly method: string;
	readonly path: string;
	readonly status: number;
	readonly headers: Headers;
	readonly text: string;
	/** The body parsed as JSON (throws with the body when it is not JSON). */
	json<T = any>(): T;
}

export interface CallOptions {
	readonly as?: Principal;
	readonly body?: unknown;
	/** Send `body` as these exact bytes instead of JSON. */
	readonly rawBody?: string;
	readonly headers?: Record<string, string>;
	readonly timeoutMs?: number;
}

export interface SseFrame {
	readonly event?: string;
	readonly id?: string;
	readonly data: string;
}

export interface SseResult {
	readonly status: number;
	readonly headers: Headers;
	/** Every frame and comment, in arrival order. */
	readonly items: ReadonlyArray<{ kind: "frame"; frame: SseFrame } | { kind: "comment"; text: string }>;
	readonly frames: readonly SseFrame[];
	readonly comments: readonly string[];
	/** The server ended the stream (as opposed to `until` or the timeout ending it). */
	readonly closedByServer: boolean;
	/** A non-SSE answer's body (an error, say). */
	readonly text?: string;
}

export interface SseOptions extends CallOptions {
	/** Stop reading once this returns true for a frame. */
	readonly until?: (frame: SseFrame, all: readonly SseFrame[]) => boolean;
	/** Called on each frame as it arrives (to act on a live stream). */
	readonly onFrame?: (frame: SseFrame) => void | Promise<void>;
}

export type AuthFor = (principal: Principal) => Record<string, string>;

export class Http {
	constructor(
		/** Everything before `/api/…` (or `/health`): `http://127.0.0.1:3456`, or gardend's `…/services/choreograph`. */
		readonly base: string,
		private readonly authFor: AuthFor,
		/** How the target spells a contract path (hosted: `/api/X` is `/o/{o}/g/{g}/X`, design §6.2). */
		private readonly mapPath: (path: string) => string = (path) => path,
	) {}

	url(path: string): string {
		return `${this.base}${this.mapPath(path)}`;
	}

	headersFor(options: CallOptions): Record<string, string> {
		return {
			...this.authFor(options.as ?? "owner"),
			...(options.body !== undefined || options.rawBody !== undefined ? { "content-type": "application/json" } : {}),
			...options.headers,
		};
	}

	async call(method: string, path: string, options: CallOptions = {}): Promise<Reply> {
		const response = await fetch(this.url(path), {
			method,
			headers: this.headersFor(options),
			body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
			signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
		});
		const text = await response.text();
		return {
			method,
			path,
			status: response.status,
			headers: response.headers,
			text,
			json() {
				try {
					return JSON.parse(text);
				} catch {
					throw new Error(
						`${method} ${path} answered ${response.status} with a body that is not JSON: ${text.slice(0, 400)}`,
					);
				}
			},
		};
	}

	get(path: string, options?: CallOptions) {
		return this.call("GET", path, options);
	}

	post(path: string, body?: unknown, options: CallOptions = {}) {
		return this.call("POST", path, { ...options, body: body ?? options.body });
	}

	/** Read an SSE stream until the server closes it, `until` says so, or `timeoutMs` (default 20 s) passes. */
	async sse(path: string, options: SseOptions = {}): Promise<SseResult> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
		const items: Array<{ kind: "frame"; frame: SseFrame } | { kind: "comment"; text: string }> = [];
		const frames: SseFrame[] = [];
		const comments: string[] = [];
		let closedByServer = false;
		try {
			const response = await fetch(this.url(path), {
				method: "GET",
				headers: { accept: "text/event-stream", ...this.headersFor(options) },
				signal: controller.signal,
			});
			if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
				return {
					status: response.status,
					headers: response.headers,
					items,
					frames,
					comments,
					closedByServer: true,
					text: await response.text(),
				};
			}
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			let pending: { event?: string; id?: string; data: string[] } = { data: [] };
			let stop = false;
			const flush = async () => {
				if (pending.event === undefined && pending.id === undefined && pending.data.length === 0) return;
				const frame: SseFrame = { event: pending.event, id: pending.id, data: pending.data.join("\n") };
				pending = { data: [] };
				frames.push(frame);
				items.push({ kind: "frame", frame });
				await options.onFrame?.(frame);
				if (options.until?.(frame, frames)) stop = true;
			};
			while (!stop) {
				let chunk: Awaited<ReturnType<typeof reader.read>>;
				try {
					chunk = await reader.read();
				} catch (error) {
					if (controller.signal.aborted) break;
					throw error;
				}
				if (chunk.done) {
					closedByServer = true;
					break;
				}
				buffer += decoder.decode(chunk.value, { stream: true });
				let newline = buffer.indexOf("\n");
				while (newline >= 0 && !stop) {
					const line = buffer.slice(0, newline).replace(/\r$/, "");
					buffer = buffer.slice(newline + 1);
					if (line === "") await flush();
					else if (line.startsWith(":")) {
						comments.push(line.slice(1));
						items.push({ kind: "comment", text: line.slice(1) });
					} else {
						const colon = line.indexOf(":");
						const field = colon < 0 ? line : line.slice(0, colon);
						const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
						if (field === "event") pending.event = value;
						else if (field === "id") pending.id = value;
						else if (field === "data") pending.data.push(value);
					}
					newline = buffer.indexOf("\n");
				}
			}
			if (!closedByServer) await reader.cancel().catch(() => undefined);
			return { status: response.status, headers: response.headers, items, frames, comments, closedByServer };
		} finally {
			clearTimeout(timer);
			controller.abort();
		}
	}

	/** Attempt a WebSocket upgrade and return the HTTP status the server answers it with (101 when it upgrades). */
	upgradeStatus(path: string, options: CallOptions = {}): Promise<number> {
		const url = new URL(this.url(path));
		return new Promise((resolve, reject) => {
			const req = httpRequest({
				host: url.hostname,
				port: url.port,
				path: `${url.pathname}${url.search}`,
				method: "GET",
				headers: {
					connection: "Upgrade",
					upgrade: "websocket",
					"sec-websocket-version": "13",
					"sec-websocket-key": randomBytes(16).toString("base64"),
					...this.headersFor(options),
				},
				timeout: options.timeoutMs ?? 10_000,
			});
			req.on("upgrade", (response, socket) => {
				socket.destroy();
				resolve(response.statusCode ?? 0);
			});
			req.on("response", (response) => {
				response.resume();
				resolve(response.statusCode ?? 0);
			});
			req.on("timeout", () => req.destroy(new Error("upgrade timed out")));
			req.on("error", reject);
			req.end();
		});
	}
}
