/* Copyright (c) 2026 Huawei Technologies Co.,Ltd.
 * MindStudio is licensed under Mulan PSL v2. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHttpMcpAdapter } from "../../capability-adapters/http-mcp/adapter.mjs";
import { createCapabilityCenter } from "../../capability-center/service.mjs";
import { createNativeMcpTools } from "../../native-agent/tools/mcpTools.mjs";
import { createToolRegistry } from "../../native-agent/tools/ToolRegistry.mjs";

const fixture = async (t, onDelete) => {
    const accessToken = "integration-capability-token";
    const center = createCapabilityCenter({
        logger: { warn() {} },
        frontendCommandService: { request: async () => ({}) },
    });
    center.register({
        name: "echo", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
        execute: async input => ({ value: input.value }),
    });
    const calls = new Map();
    const observers = [];
    center.register({
        name: "wait", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
        execute: (input, context) => new Promise((resolveCall, rejectCall) => {
            let observed;
            const aborted = new Promise(resolveAbort => { observed = resolveAbort; });
            const abort = () => { observed(); rejectCall(new Error("request cancelled")); };
            calls.set(input.key, {
                signal: context.signal, aborted,
                complete: () => { context.signal.removeEventListener("abort", abort); resolveCall({ key: input.key }); },
            });
            context.signal.addEventListener("abort", abort, { once: true });
            for (const observer of observers) observer();
        }),
    });
    const adapter = createHttpMcpAdapter({ capabilityCenter: center, accessToken });
    const terminated = [];
    const server = createServer((req, res) => {
        if (req.method === "DELETE") {
            terminated.push(req.headers["mcp-session-id"]);
            if (onDelete) return onDelete(res);
        }
        void adapter.handle(req, res).catch(error => { res.writeHead(500); res.end(error.message); });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port + "/mcp/capabilities";
    t.after(async () => {
        await adapter.close();
        server.closeAllConnections();
        await new Promise(done => server.close(done));
    });
    const connect = async token => {
        const client = new Client({ name: "integration-client", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { Authorization: "Bearer " + token } },
        });
        await client.connect(transport);
        t.after(() => client.close());
        return { client, transport };
    };
    const waitForCalls = count => new Promise(done => {
        const check = () => { if (calls.size >= count) done(); };
        observers.push(check);
        check();
    });
    return { accessToken, url, adapter, connect, calls, waitForCalls, center, terminated };
};

test("disconnecting one HTTP tool response cancels only that invocation", { timeout: 10000 }, async t => {
    const f = await fixture(t);
    const { client, transport } = await f.connect(f.accessToken);
    const controller = new AbortController();
    const first = fetch(f.url, {
        method: "POST", signal: controller.signal,
        headers: {
            Authorization: "Bearer " + f.accessToken,
            "Content-Type": "application/json", Accept: "application/json, text/event-stream",
            "mcp-session-id": transport.sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "tools/call", params: { name: "wait", arguments: { key: "first" } } }),
    }).catch(error => error);
    const second = client.callTool({ name: "wait", arguments: { key: "second" } });
    await f.waitForCalls(2);
    controller.abort();
    await first;
    await f.calls.get("first").aborted;
    assert.equal(f.calls.get("second").signal.aborted, false);
    f.calls.get("second").complete();
    assert.equal((await second).structuredContent.key, "second");
    assert.ok((await client.listTools()).tools.some(tool => tool.name === "echo"));
});

test("Native exposes real MCP tools per session and closing one session preserves the other", { timeout: 10000 }, async t => {
    const f = await fixture(t);
    const sessions = new Map();
    for (const id of ["native-a", "native-b"]) {
        sessions.set(id, {
            sessionId: id, cwd: process.cwd(), permissionMode: "full-access",
            mcpServers: [{ type: "http", name: "upstream", url: f.url, headers: [{ name: "Authorization", value: "Bearer " + f.accessToken }] }],
        });
    }
    const registry = createToolRegistry();
    const manager = createNativeMcpTools({ sessions, toolRegistry: registry, hostClient: {} });
    t.after(() => manager.close());
    await Promise.all([...sessions.values()].map(session => manager.prepare(session)));
    assert.equal(registry.list().length, 0);
    const tool = registry.list({ sessionId: "native-a" }).find(item => item.name.startsWith("mcp_upstream_echo_"));
    assert.ok(tool);
    const [a, b] = await Promise.all([
        registry.execute(tool.name, { value: "a" }, { sessionId: "native-a" }),
        registry.execute(tool.name, { value: "b" }, { sessionId: "native-b" }),
    ]);
    assert.equal(a.structuredContent.value, "a");
    assert.equal(b.structuredContent.value, "b");
    await manager.closeSession("native-a");
    assert.equal(f.terminated.length, 1);
    assert.ok(f.terminated[0]);
    assert.equal(registry.list({ sessionId: "native-a" }).length, 0);
    assert.equal((await registry.execute(tool.name, { value: "still-b" }, { sessionId: "native-b" })).structuredContent.value, "still-b");
    await manager.close();
    assert.equal(new Set(f.terminated).size, 2);
    assert.equal(f.adapter.hasConnections(), false);
});

for (const status of [405, 500, "timeout"]) {
    test(`Native clears local MCP tools when remote termination returns ${status}`, { timeout: 6000 }, async t => {
        const f = await fixture(t, res => {
            if (status !== "timeout") res.writeHead(status).end();
        });
        const session = {
            sessionId: "main",
            mcpServers: [{ type: "http", name: "remote", url: f.url, headers: [{ name: "Authorization", value: "Bearer " + f.accessToken }] }],
        };
        const registry = createToolRegistry();
        const manager = createNativeMcpTools({ sessions: new Map([["main", session]]), toolRegistry: registry });
        t.after(() => manager.close());
        await manager.prepare(session);
        assert.ok(registry.list(session).length > 0);
        await manager.closeSession("main");
        assert.equal(f.terminated.length, 1);
        assert.deepEqual(registry.list(session), []);
    });
}
