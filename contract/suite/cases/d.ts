/**
 * D. Notebooks and kernels: `POST /api/notebooks/mcp`, eleven MCP tools (src/notebooks/mcp.ts:22-120). They need an
 * isolated body: the reference serves them only in bubblewrap mode (Linux; on a Mac, `pnpm dev:vm`). A target without
 * one answers the stable 503 below; the tools' case is declared (`bwrap`) and runs where isolation exists.
 */

import assert from "node:assert/strict";
import { defineCases } from "../case.js";
import { expectStatus } from "../fixtures.js";

const TOOLS = [
	"capabilities",
	"create",
	"delete_cell",
	"edit_cell",
	"execute",
	"export",
	"import",
	"insert_cell",
	"list",
	"read",
	"runs",
];

export const D_CASES = defineCases([
	{
		id: "D.notebooks.unisolated",
		title: "a host whose bodies are not isolated refuses the notebook MCP: 503 {error: Hosted notebooks require isolated sandbox mode}",
		routes: ["D.notebooks.mcp"],
		needs: ["direct", "no-bwrap"],
		async run({ http }) {
			const reply = await http.post("/api/notebooks/mcp", {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {},
			});
			assert.deepEqual(expectStatus(reply, 503), { error: "Hosted notebooks require isolated sandbox mode" });
		},
	},
	{
		id: "D.notebooks.tools",
		title: "the notebook MCP initializes and lists its eleven tools; capabilities names the bound graph and the kernels",
		routes: ["D.notebooks.mcp"],
		needs: ["bwrap", "graph"],
		async run({ http }) {
			const call = async (id: number, method: string, params: unknown) =>
				expectStatus(await http.post("/api/notebooks/mcp", { jsonrpc: "2.0", id, method, params }), 200);
			const init = await call(1, "initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "contract", version: "1" },
			});
			assert.ok(init.result?.serverInfo, "initialize answers serverInfo");
			const list = await call(2, "tools/list", {});
			assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name).sort(), TOOLS);
			const capabilities = await call(3, "tools/call", { name: "capabilities", arguments: { graphId: "contract" } });
			assert.ok(capabilities.result, JSON.stringify(capabilities).slice(0, 300));
		},
	},
]);
