/*
 * Copyright (c) 2026 Huawei Technologies Co.,Ltd.
 * MindStudio is licensed under Mulan PSL v2.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createNativeMcpTools } from "../../native-agent/tools/mcpTools.mjs";
import { createToolRegistry } from "../../native-agent/tools/ToolRegistry.mjs";

const local = {
    name: "local",
    command: process.execPath,
    args: [fileURLToPath(new URL("../fixtures/mcpStdioServer.mjs", import.meta.url))],
    env: [{ name: "MCP_FIXTURE_LABEL", value: "fixture" }],
};

test("Native MCP tools use the session cwd, honor approval and disappear when the session closes", { timeout: 15000 }, async t => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "native-mcp-cwd-")));
    const sessions = new Map();
    const registry = createToolRegistry();
    let permission = "deny";
    const hostClient = { request: async () => ({ outcome: { optionId: permission } }) };
    const updates = [];
    const manager = createNativeMcpTools({
        sessions, toolRegistry: registry, hostClient,
        onStatus: (sessionId, servers) => updates.push({ sessionId, servers }),
    });
    t.after(async () => {
        await manager.close();
        await rm(cwd, { recursive: true, force: true });
    });

    const session = { sessionId: "main", mcpCwd: cwd, mcpServers: [local], permissionMode: "ask" };
    sessions.set(session.sessionId, session);
    await manager.prepare(session);
    const [tool] = registry.list(session);
    assert.deepEqual(updates, [{ sessionId: "main", servers: [{ name: "local", type: "stdio", status: "connected" }] }]);
    assert.match(tool.name, /^mcp_local_where_/);
    assert.deepEqual(registry.list({ sessionId: "other" }), []);
    await assert.rejects(registry.execute(tool.name, {}, session), { code: "CAPABILITY_DENIED_BY_USER" });

    permission = "allow_once";
    const result = await registry.execute(tool.name, {}, session);
    assert.deepEqual(result.structuredContent, { cwd, label: "fixture" });
    await manager.closeSession(session.sessionId);
    assert.deepEqual(registry.list(session), []);
});

for (const type of ["http", "sse"]) {
    test(`Native discovers and calls tools over authenticated ${type} MCP`, { timeout: 15000 }, async t => {
        const mcp = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
        }));
        mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
            content: [{ type: "text", text: params.arguments.text }],
        }));

        let transport;
        if (type === "http") {
            transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
            await mcp.connect(transport);
        }
        const endpoint = createServer(async (req, res) => {
            try {
                if (req.headers["x-fixture-header"] !== "expected-value") {
                    res.writeHead(401).end();
                    return;
                }
                if (type === "http") {
                    await transport.handleRequest(req, res);
                } else if (req.method === "GET") {
                    transport = new SSEServerTransport("/messages", res);
                    await mcp.connect(transport);
                } else {
                    await transport.handlePostMessage(req, res);
                }
            } catch {
                if (!res.headersSent) res.writeHead(500);
                res.end();
            }
        });
        endpoint.listen(0, "127.0.0.1");
        await once(endpoint, "listening");
        const session = {
            sessionId: "main", permissionMode: "full-access",
            mcpServers: [{
                name: "remote", type, url: `http://127.0.0.1:${endpoint.address().port}/mcp`,
                headers: [{ name: "x-fixture-header", value: "expected-value" }],
            }],
        };
        const registry = createToolRegistry();
        const manager = createNativeMcpTools({ sessions: new Map([[session.sessionId, session]]), toolRegistry: registry });
        t.after(async () => {
            await manager.close();
            await mcp.close();
            endpoint.closeAllConnections();
            const closed = once(endpoint, "close");
            endpoint.close();
            await closed;
        });

        await manager.prepare(session);
        const [tool] = registry.list(session);
        assert.match(tool?.name ?? "", /^mcp_remote_echo_/);
        const result = await registry.execute(tool.name, { text: "hello" }, session);
        assert.deepEqual(result.content, [{ type: "text", text: "hello" }]);
    });
}
