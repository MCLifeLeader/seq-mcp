import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import process from "node:process";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";

function waitForEvent(emitter, event, timeoutMessage, timeoutMs = 5_000) {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timeout);
            emitter.off(event, onEvent);
            emitter.off("error", onError);
        };
        const onEvent = (...args) => {
            cleanup();
            resolve(args);
        };
        const onError = (error) => {
            cleanup();
            reject(error);
        };
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error(timeoutMessage));
        }, timeoutMs);

        emitter.once(event, onEvent);
        emitter.once("error", onError);
    });
}

function waitForChildExit(child, timeoutMs = 5_000) {
    return waitForEvent(
        child,
        "close",
        `Child process did not exit within ${timeoutMs}ms.`,
        timeoutMs,
    );
}

function waitForChildInitialization(child, timeoutMs = 5_000) {
    if (!child.stdout) {
        throw new Error("Child process stdout is not available.");
    }

    return waitForEvent(
        child.stdout,
        "data",
        `Child process did not initialize within ${timeoutMs}ms.`,
        timeoutMs,
    );
}

function spawnMcpServer() {
    return spawn(process.execPath, ["dist/index.js"], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            SEQ_URL: "http://127.0.0.1:65535",
            SEQ_API_KEY: "test-api-key",
            MCP_IDLE_TIMEOUT_MS: "900000",
        },
        stdio: ["pipe", "pipe", "pipe"],
    });
}

test("bounded event waits reject and remove listeners on timeout", async () => {
    const emitter = new EventEmitter();

    await assert.rejects(
        waitForEvent(emitter, "ready", "Timed out waiting for readiness.", 10),
        /Timed out waiting for readiness/,
    );
    assert.equal(emitter.listenerCount("ready"), 0);
    assert.equal(emitter.listenerCount("error"), 0);
});

test("stdio MCP server exits cleanly when its client closes stdin", async () => {
    const child = spawnMcpServer();

    try {
        await once(child, "spawn");
        child.stdin.end();

        const [code, signal] = await waitForChildExit(child);
        assert.equal(code, 0);
        assert.equal(signal, null);
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
        }
    }
});

test(
    "stdio MCP server exits cleanly on SIGTERM",
    {
        skip:
            process.platform === "win32"
                ? "Windows terminates child processes directly for SIGTERM."
                : false,
    },
    async () => {
        const child = spawnMcpServer();

        try {
            await once(child, "spawn");
            const initialized = waitForChildInitialization(child);
            child.stdin.write(
                `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                        protocolVersion: LATEST_PROTOCOL_VERSION,
                        capabilities: {},
                        clientInfo: {
                            name: "shutdown-test",
                            version: "0.0.0",
                        },
                    },
                })}\n`,
            );
            await initialized;
            child.kill("SIGTERM");

            const [code, signal] = await waitForChildExit(child);
            assert.equal(code, 0);
            assert.equal(signal, null);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL");
            }
        }
    },
);

async function startFakeSeqServer() {
    const requests = [];
    const fixtureDeletedAlerts = new Set();

    function hasOwnershipScope(url) {
        return (
            url.searchParams.get("shared") === "true" &&
            url.searchParams.get("personal") === "true"
        );
    }

    const server = http.createServer(async (request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const bodyChunks = [];

        for await (const chunk of request) {
            bodyChunks.push(
                Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
            );
        }

        const body = Buffer.concat(bodyChunks);
        requests.push({
            method: request.method,
            path: url.pathname,
            search: url.search,
            headers: request.headers,
            host: request.headers.host,
            body: body.toString("utf8"),
        });

        const isPublicProbe =
            url.pathname === "/health" ||
            url.pathname === "/api" ||
            url.pathname === "/api/" ||
            url.pathname === "/api/settings/setting-isauthenticationenabled";
        if (
            !isPublicProbe &&
            request.headers["x-seq-apikey"] !== "test-api-key"
        ) {
            response.writeHead(401, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "unauthorized" }));
            return;
        }

        if (url.pathname === "/health") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    status: "healthy",
                    description: "Fake Seq health endpoint",
                }),
            );
            return;
        }

        if (url.pathname === "/api" || url.pathname === "/api/") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Product: "Seq",
                    Version: "test",
                    Links: {
                        EventsResources: "api/events/resources",
                        AppsResources: "api/apps/resources",
                        SettingsResources: "api/settings/resources",
                    },
                }),
            );
            return;
        }

        if (url.pathname === "/api/users/current") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Username: "admin",
                    Id: "user-admin",
                }),
            );
            return;
        }

        if (url.pathname === "/api/diagnostics/status") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    StatusMessages: [],
                }),
            );
            return;
        }

        if (url.pathname === "/api/settings/setting-isauthenticationenabled") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Name: "IsAuthenticationEnabled",
                    Value: true,
                }),
            );
            return;
        }

        if (
            url.pathname.startsWith("/api/alerts/") &&
            request.method === "DELETE"
        ) {
            const id = decodeURIComponent(
                url.pathname.slice("/api/alerts/".length),
            );
            fixtureDeletedAlerts.add(id);
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ deletedFixtureAlert: id }));
            return;
        }

        if (
            [
                "/api/signals",
                "/api/workspaces",
                "/api/dashboards",
                "/api/alerts",
            ].includes(url.pathname)
        ) {
            if (!hasOwnershipScope(url)) {
                response.writeHead(400, { "Content-Type": "application/json" });
                response.end(
                    JSON.stringify({
                        error: "Only shared or personal items can be requested.",
                    }),
                );
                return;
            }

            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    scope: {
                        shared: url.searchParams.get("shared"),
                        personal: url.searchParams.get("personal"),
                    },
                    items: [],
                }),
            );
            return;
        }

        if (url.pathname === "/api/events/resources") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Links: {
                        Self: "api/events/resources",
                    },
                }),
            );
            return;
        }

        if (url.pathname === "/api/apps/resources") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Links: { AppById: "api/apps/{id}" },
                }),
            );
            return;
        }

        if (url.pathname === "/api/settings/resources") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Links: { SettingById: "api/settings/{id}" },
                }),
            );
            return;
        }

        if (url.pathname === "/api/events") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    query: Object.fromEntries(url.searchParams.entries()),
                    Events: [],
                }),
            );
            return;
        }

        if (url.pathname === "/api/data" && request.method === "POST") {
            const query = Object.fromEntries(url.searchParams.entries());
            const responseBody = {
                accepted: true,
                query,
                body:
                    body.length > 0 ? JSON.parse(body.toString("utf8")) : null,
                ...(query.q?.includes("count(*)")
                    ? {
                          Rows: Array.from({ length: 11 }, (_, index) => ({
                              Count: index,
                          })),
                      }
                    : {}),
            };
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify(responseBody));
            return;
        }

        if (url.pathname === "/api/events/event-1") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Id: "event-1",
                    MessageTemplate: "hello world",
                }),
            );
            return;
        }

        if (url.pathname === "/api/events/large-event") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(
                JSON.stringify({
                    Id: "large-event",
                    Payload: "x".repeat(512),
                }),
            );
            return;
        }

        if (url.pathname === "/api/apps/app-1/icon") {
            response.writeHead(200, { "Content-Type": "image/png" });
            response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
            return;
        }

        if (url.pathname === "/api/settings/setting-minimumfreestoragespace") {
            response.writeHead(403, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "forbidden" }));
            return;
        }

        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(
            JSON.stringify({ error: "not found", path: url.pathname }),
        );
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address();
    assert(address && typeof address === "object");

    return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        fixtureDeletedAlerts,
        async close() {
            server.close();
            await once(server, "close");
        },
    };
}

async function withClient(env, run) {
    const mergedEnv = {
        ...process.env,
        MCP_IDLE_TIMEOUT_MS: "900000",
        SEQ_ALLOW_MUTATIONS: "false",
        ...env,
    };

    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: mergedEnv,
        stderr: "pipe",
        cwd: process.cwd(),
    });

    const stderrChunks = [];
    transport.stderr?.on("data", (chunk) => {
        stderrChunks.push(chunk.toString());
    });

    const client = new Client({
        name: "stdio-smoke-test",
        version: "0.0.0",
    });

    try {
        await client.connect(transport);
        return await run(client, () => stderrChunks.join(""));
    } finally {
        await client.close();
    }
}

test("stdio MCP server initializes and answers seq_connection_test", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client, getStderr) => {
                const tools = await client.listTools();
                assert(
                    tools.tools.some(
                        (tool) => tool.name === "seq_connection_test",
                    ),
                );

                const result = await client.callTool({
                    name: "seq_connection_test",
                    arguments: {
                        includeApiInfo: true,
                    },
                });

                assert.equal(result.isError, undefined);
                assert.equal(result.content.length, 1);

                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.seqApiBase, `${fakeSeq.baseUrl}/api`);
                assert.equal(payload.seqHealthUrl, `${fakeSeq.baseUrl}/health`);
                assert.deepEqual(payload.health, {
                    status: "healthy",
                    description: "Fake Seq health endpoint",
                });
                assert.equal(payload.reachable, true);
                assert.deepEqual(payload.authentication, {
                    endpoint: "api/diagnostics/status",
                    status: "verified",
                    enabled: true,
                    readAccess: "allowed",
                });
                assert.equal(payload.api.Product, "Seq");
                assert.equal(getStderr(), "");
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_connection_test separates reachability from rejected authentication", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "bad-test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_connection_test",
                    arguments: { includeApiInfo: true },
                });

                assert.equal(result.isError, true);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.reachable, true);
                assert.deepEqual(payload.health, {
                    status: "healthy",
                    description: "Fake Seq health endpoint",
                });
                assert.deepEqual(payload.api.Links, {
                    EventsResources: "api/events/resources",
                    AppsResources: "api/apps/resources",
                    SettingsResources: "api/settings/resources",
                });
                assert.equal(
                    payload.authentication.endpoint,
                    "api/diagnostics/status",
                );
                assert.equal(payload.authentication.status, "rejected");
                assert.equal(payload.authentication.httpStatus, 401);
                assert.equal(payload.authentication.readAccess, "denied");
                assert.match(
                    payload.authentication.remediation.join(" "),
                    /SEQ_API_KEY/,
                );
                assert(
                    fakeSeq.requests.some(
                        (request) =>
                            request.path === "/api/diagnostics/status" &&
                            request.headers["x-seq-apikey"] ===
                                "bad-test-api-key",
                    ),
                );
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_api_catalog paginates stable JSON entries with defaults and limits", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const firstResult = await client.callTool({
                    name: "seq_api_catalog",
                    arguments: {},
                });
                assert.equal(firstResult.isError, undefined);
                const first = JSON.parse(firstResult.content[0].text);
                assert.equal(first.entries.length, 25);
                assert(first.total > first.entries.length);
                assert.equal(first.nextOffset, 25);
                assert(
                    first.entries.every(
                        (entry) => typeof entry.enabled === "boolean",
                    ),
                );

                const secondResult = await client.callTool({
                    name: "seq_api_catalog",
                    arguments: { offset: first.nextOffset },
                });
                assert.equal(secondResult.isError, undefined);
                const second = JSON.parse(secondResult.content[0].text);
                assert.equal(second.total, first.total);
                assert(second.entries.length > 0);
                assert.notDeepEqual(second.entries[0], first.entries[0]);

                const maxPageResult = await client.callTool({
                    name: "seq_api_catalog",
                    arguments: { limit: 50 },
                });
                assert.equal(maxPageResult.isError, undefined);
                const maxPage = JSON.parse(maxPageResult.content[0].text);
                assert(maxPage.entries.length <= 50);
                assert.equal(maxPage.total, first.total);

                const invalidLimit = await client.callTool({
                    name: "seq_api_catalog",
                    arguments: { limit: 51 },
                });
                assert.equal(invalidLimit.isError, true);
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_api_live_links follows relative resource links on the configured Seq host", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_api_live_links",
                    arguments: {},
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert(payload.links.some((link) => link.name === "AppById"));
                assert(
                    payload.links.some((link) => link.name === "SettingById"),
                );
                assert(
                    fakeSeq.requests.some(
                        (request) => request.path === "/api/apps/resources",
                    ),
                );
                assert(
                    fakeSeq.requests.some(
                        (request) => request.path === "/api/settings/resources",
                    ),
                );
                const expectedHost = new URL(fakeSeq.baseUrl).host;
                assert(
                    fakeSeq.requests.every(
                        (request) => request.host === expectedHost,
                    ),
                );
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("stdio MCP discovery explains tool selection and query bounds", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const instructions = client.getInstructions() ?? "";
                assert.match(
                    instructions,
                    /seq_starter_events_search.*historical/i,
                );
                assert.match(
                    instructions,
                    /seq_starter_data_query.*aggregation/i,
                );
                assert.match(
                    instructions,
                    /seq_starter_events_stream.*newly arriving/i,
                );
                assert.match(instructions, /fromDateUtc.*inclusive/i);
                assert.match(instructions, /toDateUtc.*exclusive/i);
                assert.match(instructions, /seven days/i);
                assert.match(instructions, /last hour/i);

                const tools = await client.listTools();
                const byName = new Map(
                    tools.tools.map((tool) => [tool.name, tool]),
                );

                assert.match(
                    byName.get("seq_agent_guide")?.description ?? "",
                    /tool selection/i,
                );
                assert.match(
                    byName.get("seq_starter_events_search")?.description ?? "",
                    /historical.*events/i,
                );
                assert.match(
                    byName.get("seq_api_request")?.description ?? "",
                    /seq_api_catalog.*enabled routes/i,
                );
                assert.match(
                    byName.get("seq_get_api_events")?.description ?? "",
                    /GET.*api\/events/i,
                );

                const eventsSearchProperties =
                    byName.get("seq_starter_events_search")?.inputSchema
                        ?.properties ?? {};
                assert.match(
                    eventsSearchProperties.filter.description,
                    /Seq filter expression/i,
                );
                assert.match(
                    eventsSearchProperties.fromDateUtc.description,
                    /inclusive.*UTC start/i,
                );
                assert.match(
                    eventsSearchProperties.toDateUtc.description,
                    /exclusive.*UTC end/i,
                );

                const apiRequestProperties =
                    byName.get("seq_api_request")?.inputSchema?.properties ??
                    {};
                assert.match(
                    apiRequestProperties.path.description,
                    /route template.*seq_api_catalog/i,
                );
                assert.match(
                    apiRequestProperties.pathParams.description,
                    /placeholder/i,
                );
                assert.match(
                    apiRequestProperties.body.description,
                    /string.*contentType.*non-JSON/i,
                );
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_agent_guide returns process guidance and examples", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_agent_guide",
                    arguments: {},
                });

                assert.equal(result.isError, undefined);

                const payload = JSON.parse(result.content[0].text);
                assert.match(payload.purpose, /Datalust Seq/i);
                assert(
                    payload.recommendedProcess.some((step) =>
                        /Use seq_api_catalog to find an enabled route template before seq_api_request/.test(
                            step,
                        ),
                    ),
                );
                assert(
                    payload.starterTools.includes("seq_starter_events_search"),
                );
                assert.equal(payload.safetyLimits.maxEventOrQueryCount, 500);
                assert.match(
                    payload.resultHandling,
                    /live capture.*new arrivals/i,
                );
                assert.match(
                    payload.resultHandling,
                    /stored events.*capture.*UTC bounds/i,
                );
                assert.equal(
                    payload.examples[0].tool,
                    "seq_starter_events_search",
                );
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_api_request reports missing path params as a validation error", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_api_request",
                    arguments: {
                        method: "GET",
                        path: "api/events/{id}",
                    },
                });

                assert.equal(result.isError, true);

                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.error, "Invalid Seq API request.");
                assert.equal(payload.endpoint, "api/events/{id}");
                assert.match(payload.detail, /Missing path parameter 'id'/);
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("SeqClient resolves root routes against the Seq subpath", async () => {
    const requests = [];
    const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        requests.push(url.pathname);

        if (request.headers["x-seq-apikey"] !== "test-api-key") {
            response.writeHead(401, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "unauthorized" }));
            return;
        }

        if (
            url.pathname === "/seq/health" ||
            url.pathname === "/seq/health/cluster"
        ) {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ ok: true, path: url.pathname }));
            return;
        }

        if (url.pathname === "/seq/api" || url.pathname === "/seq/api/") {
            response.writeHead(200, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ Links: {} }));
            return;
        }

        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(
            JSON.stringify({ error: "not found", path: url.pathname }),
        );
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address();
    assert(address && typeof address === "object");

    try {
        const { SeqClient } = await import("../dist/seq-client.js");
        const client = new SeqClient({
            seqUrl: `http://127.0.0.1:${address.port}/seq/api`,
            seqApiKey: "test-api-key",
            seqTimeoutMs: 5_000,
            seqMaxRequestBytes: 262_144,
            seqMaxResponseBytes: 1_048_576,
        });

        const health = await client.getHealth();
        const cluster = await client.request({
            method: "GET",
            path: "health/cluster",
        });
        const api = await client.request({ method: "GET", path: "api" });

        assert.deepEqual(health, { ok: true, path: "/seq/health" });
        assert.deepEqual(cluster, { ok: true, path: "/seq/health/cluster" });
        assert.deepEqual(api, { Links: {} });
        assert.deepEqual(requests, [
            "/seq/health",
            "/seq/health/cluster",
            "/seq/api",
        ]);
    } finally {
        server.close();
        await once(server, "close");
    }
});

test("stdio MCP server resolves health from the Seq host root when SEQ_URL includes /api", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: `${fakeSeq.baseUrl}/api`,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_connection_test",
                    arguments: {
                        includeApiInfo: false,
                    },
                });

                assert.equal(result.isError, undefined);

                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.seqApiBase, `${fakeSeq.baseUrl}/api`);
                assert.equal(payload.seqHealthUrl, `${fakeSeq.baseUrl}/health`);
                assert.deepEqual(payload.health, {
                    status: "healthy",
                    description: "Fake Seq health endpoint",
                });
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("stdio MCP server fails fast with actionable stderr when config is missing", async () => {
    const env = { ...process.env };
    delete env.SEQ_URL;
    delete env.SEQ_API_KEY;

    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env,
        stderr: "pipe",
        cwd: process.cwd(),
    });

    const stderrChunks = [];
    transport.stderr?.on("data", (chunk) => {
        stderrChunks.push(chunk.toString());
    });

    const client = new Client({
        name: "stdio-startup-failure-test",
        version: "0.0.0",
    });

    await assert.rejects(
        () => client.connect(transport),
        /closed|Invalid configuration/i,
    );

    await client.close();

    const stderr = stderrChunks.join("");
    assert.match(stderr, /Invalid configuration/);
    assert.match(stderr, /SEQ_URL/);
    assert.match(stderr, /SEQ_API_KEY/);
});

test("ownership-scoped starter list tools send shared and personal filters", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const signalResult = await client.callTool({
                    name: "seq_starter_signals_list",
                    arguments: {},
                });
                const dashboardResult = await client.callTool({
                    name: "seq_starter_dashboards_list",
                    arguments: {},
                });
                const alertResult = await client.callTool({
                    name: "seq_starter_alerts_list",
                    arguments: {},
                });

                for (const result of [
                    signalResult,
                    dashboardResult,
                    alertResult,
                ]) {
                    assert.equal(result.isError, undefined);
                    const payload = JSON.parse(result.content[0].text);
                    assert.deepEqual(payload.scope, {
                        shared: "true",
                        personal: "true",
                    });
                }

                assert.match(fakeSeq.requests[0].search, /shared=true/);
                assert.match(fakeSeq.requests[0].search, /personal=true/);
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_starter_overview uses scoped list requests for signals and workspaces", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_starter_overview",
                    arguments: {},
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert.deepEqual(payload.signals.scope, {
                    shared: "true",
                    personal: "true",
                });
                assert.deepEqual(payload.workspaces.scope, {
                    shared: "true",
                    personal: "true",
                });

                const signalRequest = fakeSeq.requests.find(
                    (request) => request.path === "/api/signals",
                );
                const workspaceRequest = fakeSeq.requests.find(
                    (request) => request.path === "/api/workspaces",
                );
                assert.match(signalRequest?.search ?? "", /shared=true/);
                assert.match(workspaceRequest?.search ?? "", /personal=true/);
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_api_request only allows official catalog routes", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_api_request",
                    arguments: {
                        method: "GET",
                        path: "api/not-real",
                    },
                });

                assert.equal(result.isError, true);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.error, "Invalid Seq API request.");
                assert.match(payload.detail, /Unsupported Seq route/);
                assert.equal(fakeSeq.requests.length, 0);
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("mutating Seq routes require opt-in while read-only POST data stays available", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
                SEQ_ALLOW_MUTATIONS: "false",
            },
            async (client) => {
                const tools = await client.listTools();
                assert(
                    !tools.tools.some(
                        (tool) => tool.name === "seq_delete_api_alerts_by_id",
                    ),
                );

                const blockedDelete = await client.callTool({
                    name: "seq_api_request",
                    arguments: {
                        method: "DELETE",
                        path: "api/alerts/{id}",
                        pathParams: { id: "fixture-only" },
                    },
                });
                assert.equal(blockedDelete.isError, true);
                assert.match(
                    JSON.parse(blockedDelete.content[0].text).detail,
                    /requires SEQ_ALLOW_MUTATIONS=true/,
                );
                assert.equal(fakeSeq.fixtureDeletedAlerts.size, 0);
                assert(
                    !fakeSeq.requests.some(
                        (request) =>
                            request.path === "/api/alerts/fixture-only",
                    ),
                );

                const readOnlyPost = await client.callTool({
                    name: "seq_api_request",
                    arguments: {
                        method: "POST",
                        path: "api/data",
                        body: { q: "select count(*) from stream" },
                    },
                });
                assert.equal(readOnlyPost.isError, undefined);
                assert.equal(fakeSeq.requests.at(-1)?.path, "/api/data");
            },
        );

        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
                SEQ_ALLOW_MUTATIONS: "true",
            },
            async (client) => {
                const tools = await client.listTools();
                assert(
                    tools.tools.some(
                        (tool) => tool.name === "seq_delete_api_alerts_by",
                    ),
                );

                const result = await client.callTool({
                    name: "seq_delete_api_alerts_by",
                    arguments: {
                        pathParams: { id: "fixture-only" },
                    },
                });
                assert.equal(result.isError, undefined);
                assert.equal(
                    fakeSeq.fixtureDeletedAlerts.has("fixture-only"),
                    true,
                );
                assert.equal(
                    fakeSeq.requests.at(-1)?.path,
                    "/api/alerts/fixture-only",
                );
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_starter_events_search expands common warning level aliases", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_starter_events_search",
                    arguments: {
                        filter: "@Level = 'Warning'",
                        count: 10,
                    },
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(
                    payload.query.filter,
                    "(@Level = 'Warning' or @Level = 'WARN' or @Level = 'Warn' or @Level = 'warn' or @Level = 'WRN' or @Level = 'wrn')",
                );
                assert.equal(fakeSeq.requests.at(-1)?.path, "/api/events");
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("event search applies a one-hour default window and rejects invalid ranges", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const beforeCall = Date.now();
                const result = await client.callTool({
                    name: "seq_starter_events_search",
                    arguments: {},
                });
                const afterCall = Date.now();

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                const query = payload.query;
                assert(query.fromDateUtc);
                assert(query.toDateUtc);
                const from = Date.parse(query.fromDateUtc);
                const to = Date.parse(query.toDateUtc);
                assert.equal(to - from, 60 * 60 * 1000);
                assert(to >= beforeCall - 1_000 && to <= afterCall + 1_000);
                assert.equal(fakeSeq.requests.at(-1)?.path, "/api/events");

                const requestCount = fakeSeq.requests.length;
                const invalid = await client.callTool({
                    name: "seq_starter_events_search",
                    arguments: {
                        fromDateUtc: "2026-01-02T00:00:00Z",
                        toDateUtc: "2026-01-01T00:00:00Z",
                    },
                });
                assert.equal(invalid.isError, true);
                assert.match(
                    JSON.parse(invalid.content[0].text).detail,
                    /must be before/,
                );
                assert.equal(fakeSeq.requests.length, requestCount);
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_starter_events_search expands common information level aliases", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_starter_events_search",
                    arguments: {
                        filter: '@Level = "Info"',
                        count: 10,
                    },
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(
                    payload.query.filter,
                    "(@Level = 'Information' or @Level = 'INFO' or @Level = 'Info' or @Level = 'info' or @Level = 'INF' or @Level = 'inf')",
                );
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_starter_events_search expands short debug and critical level aliases", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const debugResult = await client.callTool({
                    name: "seq_starter_events_search",
                    arguments: {
                        filter: "@Level = 'dbg'",
                        count: 10,
                    },
                });
                assert.equal(debugResult.isError, undefined);
                const debugPayload = JSON.parse(debugResult.content[0].text);
                assert.equal(
                    debugPayload.query.filter,
                    "(@Level = 'Debug' or @Level = 'DEBUG' or @Level = 'debug' or @Level = 'DBG' or @Level = 'dbg' or @Level = 'DBUG' or @Level = 'dbug')",
                );

                const criticalResult = await client.callTool({
                    name: "seq_starter_events_search",
                    arguments: {
                        filter: "@Level = 'crit'",
                        count: 10,
                    },
                });
                assert.equal(criticalResult.isError, undefined);
                const criticalPayload = JSON.parse(
                    criticalResult.content[0].text,
                );
                assert.equal(
                    criticalPayload.query.filter,
                    "(@Level = 'Fatal' or @Level = 'FATAL' or @Level = 'fatal' or @Level = 'FTL' or @Level = 'ftl' or @Level = 'Critical' or @Level = 'CRITICAL' or @Level = 'critical' or @Level = 'Crit' or @Level = 'CRIT' or @Level = 'crit')",
                );
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_api_request forwards cataloged POST bodies to Seq", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_api_request",
                    arguments: {
                        method: "POST",
                        path: "api/data",
                        body: {
                            q: "select *",
                            count: 10,
                        },
                    },
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.permission, "Read");
                assert.deepEqual(payload.response.body, {
                    q: "select *",
                    count: 10,
                });
                assert.equal(fakeSeq.requests.at(-1)?.path, "/api/data");
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("seq_starter_data_query sends q as a query parameter for POST", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_starter_data_query",
                    arguments: {
                        q: "select count(*) as Count from stream",
                        signalId: "signal-test",
                        fromDateUtc: "2026-01-01T00:00:00Z",
                        toDateUtc: "2026-01-01T01:00:00Z",
                        count: 10,
                        usePost: true,
                    },
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert.deepEqual(payload.query, {
                    q: "select count(*) as Count from stream",
                    signal: "signal-test",
                    rangeStartUtc: "2026-01-01T00:00:00.000Z",
                    rangeEndUtc: "2026-01-01T01:00:00.000Z",
                });
                assert.deepEqual(payload.body, {});
                assert.equal(payload.Rows.length, 10);
                assert.equal(payload.RowsTruncated, true);
                assert.equal(fakeSeq.requests.at(-1)?.method, "POST");
                assert.equal(fakeSeq.requests.at(-1)?.path, "/api/data");
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("starter, generic invoker and route alias collect Seq events over WebSocket", async () => {
    const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(upstream, "listening");
    const address = upstream.address();
    assert.equal(typeof address, "object");
    const event = { Id: "event-1", RenderedMessage: "Fixture event" };
    const upgrades = [];
    upstream.on("connection", (peer, request) => {
        upgrades.push(request);
        peer.send(JSON.stringify(event));
        peer.close(1000);
    });

    const options = { signal: "signal-test", wait: "1", render: "true" };
    try {
        await withClient(
            {
                SEQ_URL: `http://127.0.0.1:${address.port}/seq/api`,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const requests = [
                    {
                        name: "seq_starter_events_stream",
                        arguments: {
                            signal: options.signal,
                            wait: 1,
                            render: true,
                        },
                    },
                    {
                        name: "seq_api_request",
                        arguments: {
                            method: "GET",
                            path: "api/events/stream",
                            query: options,
                        },
                    },
                    {
                        name: "seq_get_api_events_stream",
                        arguments: { query: options },
                    },
                ];
                for (const [index, request] of requests.entries()) {
                    const response = await client.callTool(request);
                    const payload = JSON.parse(response.content[0].text);
                    assert.equal(
                        response.isError,
                        undefined,
                        response.content[0].text,
                    );
                    assert.deepEqual(
                        (index === 0 ? payload : payload.response).events,
                        [event],
                    );
                }
                const invalid = await client.callTool({
                    name: "seq_get_api_events_stream",
                    arguments: { query: { wait: "31" } },
                });
                assert.equal(invalid.isError, true);
            },
        );
        assert.equal(upgrades.length, 3);
        for (const request of upgrades) {
            const url = new URL(request.url, "http://127.0.0.1");
            assert.equal(url.pathname, "/seq/api/events/stream");
            assert.equal(url.searchParams.get("signal"), "signal-test");
            assert.match(url.searchParams.get("render"), /^true$/i);
            assert.equal(request.headers["x-seq-apikey"], "test-api-key");
        }
    } finally {
        for (const peer of upstream.clients) peer.terminate();
        await new Promise((resolve) => upstream.close(resolve));
    }
});

test("SeqClient JSON-stringifies parameterized JSON request content types", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_api_request",
                    arguments: {
                        method: "POST",
                        path: "api/data",
                        contentType: "application/json; charset=utf-8",
                        body: {
                            q: "select *",
                            count: 10,
                        },
                    },
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert.deepEqual(payload.response.body, {
                    q: "select *",
                    count: 10,
                });

                const request = fakeSeq.requests.at(-1);
                assert.equal(
                    request?.headers["content-type"],
                    "application/json; charset=utf-8",
                );
                assert.equal(request?.body, '{"q":"select *","count":10}');
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("binary Seq responses are returned as structured payloads", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_get_api_apps_by_icon",
                    arguments: {
                        pathParams: {
                            id: "app-1",
                        },
                    },
                });

                assert.equal(result.isError, undefined);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.response.contentType, "image/png");
                assert.equal(payload.response.byteLength, 4);
                assert.equal(payload.response.base64, "iVBORw==");
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("permission failures include the catalog permission hint", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_get_api_settings_setting_minimumfreestoragespace",
                    arguments: {},
                });

                assert.equal(result.isError, true);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(payload.error, "Permission denied by Seq API.");
                assert.equal(payload.requiredPermission, "System");
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("oversized responses fail gracefully with limit guidance", async () => {
    const fakeSeq = await startFakeSeqServer();

    try {
        await withClient(
            {
                SEQ_URL: fakeSeq.baseUrl,
                SEQ_API_KEY: "test-api-key",
                SEQ_MAX_RESPONSE_BYTES: "128",
            },
            async (client) => {
                const result = await client.callTool({
                    name: "seq_starter_event_by_id",
                    arguments: {
                        id: "large-event",
                    },
                });

                assert.equal(result.isError, true);
                const payload = JSON.parse(result.content[0].text);
                assert.equal(
                    payload.error,
                    "Seq API response exceeded the configured size limit.",
                );
                assert.equal(payload.maxResponseBytes, 128);
            },
        );
    } finally {
        await fakeSeq.close();
    }
});

test("SeqClient enforces response size while streaming without content-length", async () => {
    const requests = [];
    const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        requests.push(url.pathname);

        if (url.pathname !== "/api/events/large-stream") {
            response.writeHead(404, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "not found" }));
            return;
        }

        response.writeHead(200, { "Content-Type": "application/json" });
        response.write(`{"payload":"${"x".repeat(256)}`);
        setTimeout(() => {
            if (!response.destroyed) {
                response.end('"}');
            }
        }, 2_000);
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const address = server.address();
    assert(address && typeof address === "object");

    try {
        const { SeqClient, SeqResponseTooLargeError } =
            await import("../dist/seq-client.js");
        const client = new SeqClient({
            seqUrl: `http://127.0.0.1:${address.port}/api`,
            seqApiKey: "test-api-key",
            seqTimeoutMs: 5_000,
            seqMaxRequestBytes: 262_144,
            seqMaxResponseBytes: 128,
        });

        const started = Date.now();
        await assert.rejects(
            () =>
                client.request({
                    method: "GET",
                    path: "api/events/large-stream",
                }),
            (error) => {
                assert(error instanceof SeqResponseTooLargeError);
                assert.equal(error.maxResponseBytes, 128);
                assert.equal(error.endpoint, "/api/events/large-stream");
                return true;
            },
        );
        assert(Date.now() - started < 1_500);
        assert.deepEqual(requests, ["/api/events/large-stream"]);
    } finally {
        server.close();
        await once(server, "close");
    }
});
