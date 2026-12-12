/* Copyright (c) 2026 Huawei Technologies Co.,Ltd.
 * MindStudio is licensed under Mulan PSL v2. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveFirstCommand } from "./capabilityCenterConfig.mjs";
import { isSecretEnvKey } from "../security/secretProjection.mjs";

export const readCapabilityDocument = path => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));

// macOS moves Python into Contents/Resources before signing the application.
export const bundledProfilerPython = (resourceDir, platform = process.platform) => {
    if (platform === "win32") {
        const root = resolve(resourceDir, "../python");
        if (existsSync(join(root, "Lib/site-packages/msprof_mcp/server.py"))) return join(root, "python.exe");
    }
    if (platform === "darwin") {
        const root = resolve(resourceDir, "../../../python");
        const lib = join(root, "lib");
        if (existsSync(lib) && readdirSync(lib).some(name =>
            /^python3\.\d+$/.test(name) && existsSync(join(lib, name, "site-packages/msprof_mcp/server.py")))) {
            return join(root, "bin/python3");
        }
    }
    return undefined;
};

const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const serverNamePattern = /^[a-zA-Z0-9_-]{1,64}$/;
const environmentReference = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const expandMcpValue = (value, env) => value.replace(environmentReference, (_match, name, fallback) => {
    const resolved = env[name] ?? fallback;
    if (resolved === undefined) throw new Error("MCP environment variable is missing: " + name);
    return resolved;
});

const validateStringMap = (value, label) => {
    if (value === undefined) return;
    if (!isRecord(value) || Object.values(value).some(item => typeof item !== "string" || item.includes("\0"))) {
        throw new Error(label + " must contain string values without null bytes");
    }
};

const parseMcpUrl = value => {
    const url = URL.parse(value);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("MCP URL requires HTTP or HTTPS without embedded credentials");
    }
    return url;
};

export const validateMcpServers = (servers = {}) => {
    if (!isRecord(servers)) throw new Error("mcpServers must be an object");
    for (const [name, server] of Object.entries(servers)) {
        if (!serverNamePattern.test(name) || name.startsWith("msinsight-")) throw new Error("Invalid or reserved MCP server name: " + name);
        if (!isRecord(server)) throw new Error("MCP server must be an object: " + name);
        const unknown = Object.keys(server).find(key => !["type", "command", "args", "env", "url", "headers", "enabled"].includes(key));
        if (unknown) throw new Error("Unknown MCP server field: " + unknown);
        if (server.enabled !== undefined && typeof server.enabled !== "boolean") throw new Error("MCP enabled must be boolean");
        if (server.command !== undefined) {
            if (server.headers !== undefined) throw new Error("MCP stdio transport does not accept headers");
            if (server.type !== undefined && server.type !== "stdio") throw new Error("MCP command requires stdio transport");
            if (typeof server.command !== "string" || !server.command.trim() || server.command.includes("\0") || server.url !== undefined) {
                throw new Error("MCP command is invalid: " + name);
            }
            if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some(arg => typeof arg !== "string" || arg.includes("\0")))) {
                throw new Error("MCP args must be an array of strings");
            }
            validateStringMap(server.env, "MCP env");
        } else {
            if (server.env !== undefined || server.args !== undefined) throw new Error("MCP URL transport does not accept env or args");
            if (!["http", "sse", undefined].includes(server.type) || typeof server.url !== "string") throw new Error("MCP URL transport is invalid: " + name);
            if (!server.url.includes("$" + "{")) {
                parseMcpUrl(server.url);
            }
            validateStringMap(server.headers, "MCP headers");
        }
    }
    return servers;
};

const readSecret = (crypto, value, name, field, key) => {
    const binding = ["capability-center.json", name, field, key];
    const aad = binding.join("|");
    const secret = crypto.persistIfPlain(value, aad);
    if (secret.changed) return { plain: value, persisted: secret.value };
    try {
        return { plain: crypto.openAtRest(value, aad), persisted: value };
    } catch (error) {
        if (error.code !== "secret_ciphertext_invalid") throw error;
        const plain = crypto.openAtRest(value, JSON.stringify(binding));
        return { plain, persisted: crypto.sealAtRest(plain, aad) };
    }
};

// Commit a migration only after every credential for that server has been opened.
const readServer = (name, server, crypto) => {
    validateMcpServers({ [name]: server });
    const plain = structuredClone(server);
    const persisted = structuredClone(server);
    let changed = false;
    for (const field of ["env", "headers"]) {
        for (const [key, value] of Object.entries(server[field] ?? {})) {
            if (field === "env" && !isSecretEnvKey(key)) continue;
            const secret = readSecret(crypto, value, name, field, key);
            plain[field][key] = secret.plain;
            persisted[field][key] = secret.persisted;
            changed ||= secret.persisted !== value;
        }
    }
    if (server.env || server.headers) validateMcpServers({ [name]: plain });
    return { plain, persisted, changed };
};

export const loadMcpServers = (servers = {}, crypto) => {
    const configured = Object.create(null);
    if (!isRecord(servers)) {
        console.warn("Ignoring invalid mcpServers; expected an object.");
        return { configured };
    }
    let migrated;
    for (const [index, [name, server]] of Object.entries(servers).entries()) {
        try {
            const result = readServer(name, server, crypto);
            configured[name] = result.plain;
            if (result.changed) {
                migrated ??= { ...servers };
                migrated[name] = result.persisted;
            }
        } catch (error) {
            // Names, exception messages and field values may all contain user input.
            const reason = error.code === "secret_ciphertext_invalid" ? "credential decryption failed" : "invalid configuration";
            console.warn(`Skipping MCP entry #${index + 1}: ${reason}.`);
        }
    }
    return { configured, migrated };
};

export const resolveMcpServers = ({ servers = {}, resourceDir, env = process.env, workspacePath }) => {
    validateMcpServers(servers);
    const environment = {
        ...env,
        ...(workspacePath ? { MSINSIGHT_WORKSPACE: workspacePath } : {}),
    };
    const resolved = [];
    const diagnostics = [];
    for (const [name, server] of Object.entries(servers)) {
        if (server.enabled === false) {
            diagnostics.push({ name, status: "disabled" });
            continue;
        }
        try {
            if (server.command !== undefined) {
                const command = resolveFirstCommand([{
                    executable: expandMcpValue(server.command, environment),
                    argsPrefix: (server.args ?? []).map(arg => expandMcpValue(arg, environment)),
                }], { resourceDir, env: environment, platform: process.platform, allowShellScripts: true });
                if (!command) throw new Error("MCP executable is unavailable");
                resolved.push({
                    name, command: command.executable, args: command.argsPrefix,
                    env: Object.entries({
                        ...server.env,
                        ...(workspacePath ? { MSINSIGHT_WORKSPACE: workspacePath } : {}),
                    }).map(([key, value]) => ({ name: key, value: expandMcpValue(value, environment) })),
                });
            } else {
                const url = parseMcpUrl(expandMcpValue(server.url, environment));
                resolved.push({
                    name, type: server.type ?? "http", url: url.toString(),
                    headers: Object.entries(server.headers ?? {}).map(([key, value]) => ({ name: key, value: expandMcpValue(value, environment) })),
                });
            }
            diagnostics.push({ name, status: "ready" });
        } catch {
            diagnostics.push({ name, status: "unavailable" });
        }
    }
    return { servers: resolved, diagnostics };
};
