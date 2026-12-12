/* Copyright (c) 2026 Huawei Technologies Co.,Ltd.
 * MindStudio is licensed under Mulan PSL v2. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundledProfilerPython, resolveMcpServers, validateMcpServers } from "../../config/mcpConfig.mjs";

test("MCP server resolution substitutes the workspace and skips disabled servers", () => {
    const servers = {
        local: { command: process.execPath, args: ["-e", "process.exit(0)"], env: { WORKSPACE: "$" + "{MSINSIGHT_WORKSPACE}" } },
        remote: { type: "http", url: "https://example.com/mcp", headers: {} },
        disabled: { command: process.execPath, enabled: false },
    };
    const first = resolveMcpServers({ servers, resourceDir: process.cwd(), workspacePath: "workspace-a" });
    const second = resolveMcpServers({ servers, resourceDir: process.cwd(), workspacePath: "workspace-b" });
    assert.equal(first.servers[0].env.find(item => item.name === "WORKSPACE").value, "workspace-a");
    assert.equal(second.servers[0].env.find(item => item.name === "WORKSPACE").value, "workspace-b");
    assert.equal(servers.local.env.WORKSPACE, "$" + "{MSINSIGHT_WORKSPACE}");
    assert.equal(first.servers.length, 2);
    assert.throws(() => validateMcpServers({ invalid: { url: "file:///tmp/tool" } }), /HTTP/);
    assert.throws(() => validateMcpServers({ "msinsight-reserved": { command: process.execPath } }), /reserved/);
    assert.throws(() => validateMcpServers({ mixed: { command: process.execPath, headers: {} } }), /headers/);
    assert.throws(() => validateMcpServers({ mixed: { url: "https://example.com/mcp", env: {} } }), /env or args/);
});

test("only packaged profiler modules enable the bundled Python launchers", async t => {
    const root = await mkdtemp(join(tmpdir(), "msprof package "));
    t.after(() => rm(root, { recursive: true, force: true }));
    const resourceDir = join(root, "profiler/server/insight_web_agent");
    for (const [platform, directory, executable] of [
        ["win32", "profiler/server/python/Lib", "profiler/server/python/python.exe"],
        ["darwin", "python/lib/python3.12", "python/bin/python3"],
    ]) {
        assert.equal(bundledProfilerPython(resourceDir, platform), undefined);
        const pkg = join(root, directory, "site-packages/msprof_mcp");
        await mkdir(pkg, { recursive: true });
        await writeFile(join(pkg, "server.py"), "");
        assert.equal(bundledProfilerPython(resourceDir, platform), join(root, executable));
    }
});
