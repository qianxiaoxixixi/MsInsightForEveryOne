/* Copyright (c) 2026 Huawei Technologies Co.,Ltd.
 * MindStudio is licensed under Mulan PSL v2. */
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { authorizeCapability } from "./capabilityTools.mjs";

const toolName = (server, name) => {
    const prefix = ("mcp_" + server + "_" + name).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 54);
    return prefix + "_" + createHash("sha256").update(JSON.stringify([server, name])).digest("hex").slice(0, 8);
};

const createTransport = (server, cwd) => {
    if (server.command) return new StdioClientTransport({
        command: server.command, args: server.args ?? [], cwd,
        env: Object.fromEntries((server.env ?? []).map(item => [item.name, item.value])),
        stderr: "pipe",
    });
    const requestInit = { headers: Object.fromEntries((server.headers ?? []).map(item => [item.name, item.value])) };
    const fetchWithoutRedirects = (url, init) => fetch(url, { ...init, redirect: "error" });
    const Transport = server.type === "sse" ? SSEClientTransport : StreamableHTTPClientTransport;
    return new Transport(new URL(server.url), { requestInit, ...(server.headers?.length ? { fetch: fetchWithoutRedirects } : {}) });
};

// SSE can wait for its endpoint before the SDK sends the initialize request.
const connect = async (client, transport, signal) => {
    signal.throwIfAborted();
    let abort;
    try {
        await Promise.race([
            new Promise((_, reject) => {
                abort = () => reject(signal.reason);
                signal.addEventListener("abort", abort, { once: true });
            }),
            client.connect(transport, { signal }),
        ]);
    } finally {
        signal.removeEventListener("abort", abort);
    }
};

const closeClient = async ({ client, transport }) => {
    let timer;
    try {
        if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
            // The SDK aborts any outstanding DELETE when client.close() closes the transport.
            await Promise.race([
                transport.terminateSession(),
                new Promise(resolve => { timer = setTimeout(resolve, 1500); }),
            ]);
        }
    } catch {
        // Remote session termination is best effort. Always release local resources.
    } finally {
        clearTimeout(timer);
        await client.close();
    }
};

export const createNativeMcpTools = ({ sessions, toolRegistry, hostClient, onStatus, connectTimeoutMs = 30000 }) => {
    const entries = new Map();
    const closeSession = async sessionId => {
        const entry = entries.get(sessionId);
        if (!entry) return;
        entries.delete(sessionId);
        entry.controller.abort();
        toolRegistry.clearSessionTools(sessionId);
        await Promise.allSettled([...entry.clients.values()].map(closeClient));
    };

    const prepare = async (session, { signal } = {}) => {
        const servers = session.mcpServers ?? [];
        const cwd = session.mcpCwd ?? process.cwd();
        const key = JSON.stringify([cwd, servers]);
        let entry = entries.get(session.sessionId);
        if (entry && entry.key !== key) {
            await closeSession(session.sessionId);
            entry = undefined;
        }
        if (!servers.length) {
            session.mcpDiagnostics = [];
            onStatus?.(session.sessionId, session.mcpDiagnostics);
            return;
        }
        if (!entry) {
            entry = { key, clients: new Map(), tools: new Map(), diagnostics: new Map(), controller: new AbortController() };
            entries.set(session.sessionId, entry);
        }
        const current = entry;
        const reportStatus = () => {
            session.mcpDiagnostics = [...current.diagnostics.values()];
            onStatus?.(session.sessionId, session.mcpDiagnostics);
        };
        const connectSignal = signal ? AbortSignal.any([signal, current.controller.signal]) : current.controller.signal;
        await Promise.all(servers.map(async server => {
            if (current.clients.has(server.name)) return;
            const client = new Client({ name: "msinsight-native", version: "0.1.0" });
            let transport;
            try {
                const handshakeSignal = AbortSignal.any([connectSignal, AbortSignal.timeout(connectTimeoutMs)]);
                transport = createTransport(server, cwd);
                // Drain stdio diagnostics without sending protocol output to the ACP stream.
                transport.stderr?.on("data", () => {});
                await connect(client, transport, handshakeSignal);
                const definitions = [];
                const cursors = new Set();
                let cursor;
                do {
                    const listed = await client.listTools(cursor ? { cursor } : {}, { signal: connectSignal, timeout: connectTimeoutMs });
                    definitions.push(...listed.tools);
                    cursor = listed.nextCursor;
                    if (cursor && cursors.has(cursor)) throw new Error("MCP tool pagination repeated a cursor");
                    if (cursor) cursors.add(cursor);
                } while (cursor);
                connectSignal.throwIfAborted();
                current.clients.set(server.name, { client, transport });
                current.tools.set(server.name, definitions.map(definition => {
                    const name = toolName(server.name, definition.name);
                    return {
                        name,
                        description: "[" + server.name + "] " + (definition.description ?? definition.name),
                        inputSchema: definition.inputSchema,
                        async execute(input, context = {}) {
                            const owner = sessions.get(context.sessionId);
                            if (!owner || owner.sessionId !== session.sessionId) throw new Error("MCP tool session is unavailable");
                            await authorizeCapability({ definition: { name }, input, session: owner, signal: context.signal, hostClient });
                            const result = await client.callTool({ name: definition.name, arguments: input }, undefined, { signal: context.signal });
                            if (result.isError) throw Object.assign(new Error("MCP tool failed: " + server.name + "/" + definition.name), { code: "MCP_TOOL_FAILED" });
                            return result;
                        },
                    };
                }));
                current.diagnostics.set(server.name, { name: server.name, type: server.type ?? "stdio", status: "connected" });
                client.onclose = () => {
                    current.clients.delete(server.name);
                    current.tools.delete(server.name);
                    current.diagnostics.set(server.name, { name: server.name, type: server.type ?? "stdio", status: "unavailable" });
                    if (!current.controller.signal.aborted) {
                        reportStatus();
                        toolRegistry.setSessionTools(session.sessionId, [...current.tools.values()].flat());
                    }
                };
            } catch {
                await closeClient({ client, transport }).catch(() => {});
                current.diagnostics.set(server.name, { name: server.name, type: server.type ?? "stdio", status: "unavailable" });
            }
        }));
        connectSignal.throwIfAborted();
        toolRegistry.setSessionTools(session.sessionId, [...current.tools.values()].flat());
        reportStatus();
    };

    return {
        prepare,
        closeSession,
        close: () => Promise.allSettled([...entries.keys()].map(closeSession)),
    };
};
