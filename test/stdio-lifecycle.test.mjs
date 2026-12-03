import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

test("an initialized stdio server can query Seq after its client has been idle", async () => {
    const dockerImage = process.env.SEQ_MCP_TEST_DOCKER_IMAGE;
    const event = { Id: "after-idle", MessageTemplate: "Seq is reachable" };
    const fakeSeq = http.createServer((request, response) => {
        const path = new URL(request.url, "http://127.0.0.1").pathname;
        if (request.method !== "GET" || path !== "/api/events/after-idle") {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(event));
    });
    fakeSeq.listen(0, dockerImage ? "0.0.0.0" : "127.0.0.1");
    await once(fakeSeq, "listening");
    const address = fakeSeq.address();
    assert(address && typeof address === "object");
    // Pass the retired setting to catch a regression without a 15-minute wait.
    const idleTimeoutMs = "2000";
    const transport = new StdioClientTransport(
        dockerImage
            ? {
                  command: "docker",
                  args: [
                      "run",
                      "--rm",
                      "-i",
                      "--add-host",
                      "host.docker.internal:host-gateway",
                      "-e",
                      `SEQ_URL=http://host.docker.internal:${address.port}`,
                      "-e",
                      "SEQ_API_KEY=test",
                      "-e",
                      `MCP_IDLE_TIMEOUT_MS=${idleTimeoutMs}`,
                      dockerImage,
                  ],
              }
            : {
                  command: process.execPath,
                  args: ["dist/index.js"],
                  env: {
                      ...process.env,
                      SEQ_URL: `http://127.0.0.1:${address.port}`,
                      SEQ_API_KEY: "test",
                      MCP_IDLE_TIMEOUT_MS: idleTimeoutMs,
                  },
              },
    );
    const client = new Client({ name: "stdio-lifecycle-test", version: "1" });
    try {
        await client.connect(transport);
        // Leave stdin open longer than the former timeout without sending requests.
        await delay(Number(idleTimeoutMs) + 250);
        const result = await client.callTool(
            { name: "seq_starter_event_by_id", arguments: { id: event.Id } },
            undefined,
            { timeout: 10000 },
        );
        assert.notEqual(result.isError, true);
        assert.deepEqual(JSON.parse(result.content[0].text), event);
    } finally {
        const closed = new Promise((resolve) => fakeSeq.close(resolve));
        await client.close();
        await closed;
    }
});

function childExit(child, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            child.off("error", onError);
            child.off("close", onClose);
        };
        const onError = (error) => {
            cleanup();
            reject(error);
        };
        const onClose = (code, signal) => {
            cleanup();
            resolve({ code, signal });
        };
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error("Server did not exit before the test deadline"));
        }, timeoutMs);
        child.once("error", onError);
        child.once("close", onClose);
    });
}

async function withPendingSeqRequest(run) {
    const fakeSeq = http.createServer(() => {
        /* Deliberately leave the response pending. */
    });
    fakeSeq.listen(0, "127.0.0.1");
    await once(fakeSeq, "listening");
    const address = fakeSeq.address();
    assert(address && typeof address === "object");
    const child = spawn(process.execPath, ["dist/index.js"], {
        env: {
            ...process.env,
            SEQ_URL: `http://127.0.0.1:${address.port}`,
            SEQ_API_KEY: "test",
            SEQ_TIMEOUT_MS: "30000",
        },
        stdio: ["pipe", "pipe", "pipe"],
    });
    try {
        const initialized = once(child.stdout, "data", {
            signal: AbortSignal.timeout(5000),
        });
        child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pending-request-test", version: "1" } } })}\n`,
        );
        await initialized;
        const received = once(fakeSeq, "request", {
            signal: AbortSignal.timeout(5000),
        });
        child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "seq_starter_event_by_id", arguments: { id: "pending" } } })}\n`,
        );
        const [, response] = await received;
        await run(child, response);
    } finally {
        child.kill();
        fakeSeq.closeAllConnections();
        await new Promise((resolve) => fakeSeq.close(resolve));
    }
}

test("MCP request cancellation closes its upstream request and leaves the server running", async () => {
    await withPendingSeqRequest(async (child, response) => {
        const disconnected = once(response, "close", {
            signal: AbortSignal.timeout(5000),
        });
        child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`,
        );
        await disconnected;
        assert.equal(child.exitCode, null);
    });
});

test("closing MCP stdin cancels an outstanding Seq request and shuts down cleanly", async () => {
    await withPendingSeqRequest(async (child, response) => {
        const completion = Promise.all([
            childExit(child),
            once(response, "close", { signal: AbortSignal.timeout(5000) }),
        ]);
        child.stdin.end();
        const [exit] = await completion;
        assert.deepEqual(exit, { code: 0, signal: null });
    });
});
