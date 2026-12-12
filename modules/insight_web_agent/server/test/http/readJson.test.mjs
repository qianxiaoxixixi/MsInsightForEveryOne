/* Copyright (c) 2026 Huawei Technologies Co.,Ltd.
 * MindStudio is licensed under Mulan PSL v2. */
import assert from "node:assert/strict";
import test from "node:test";
import { readJson } from "../../http/response.mjs";

test("MCP arguments survive UTF-8 characters split across request chunks", async () => {
    const body = { method: "tools/call", params: { arguments: { query: "查询路径/算子📊" } } };
    const bytes = Buffer.from(JSON.stringify(body));
    const offset = bytes.indexOf("查");
    const chunks = [bytes.subarray(0, offset + 1), bytes.subarray(offset + 1, offset + 2), bytes.subarray(offset + 2)];
    assert.deepEqual(await readJson(chunks), body);
});

test("the JSON request limit counts bytes before decoding", async () => {
    const limit = 10 * 1024 * 1024;
    await assert.rejects(readJson([Buffer.alloc(limit - 1), Buffer.from("查")]), {
        status: 413, code: "request_body_too_large", details: { limitBytes: limit, receivedBytes: limit + 2 },
    });
    assert.equal(await readJson([]), undefined);
});
