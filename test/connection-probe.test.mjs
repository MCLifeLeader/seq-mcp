import assert from "node:assert/strict";
import test from "node:test";
import { runConnectionTest } from "../dist/connection-probe.js";
import { SeqClient } from "../dist/seq-client.js";

const authSettingPath = "/api/settings/setting-isauthenticationenabled";
const diagnosticsPath = "/api/diagnostics/status";

function makeClient() {
    return new SeqClient({
        seqUrl: "https://seq.example.test/api",
        seqApiKey: "test-api-key",
        seqAllowMutations: false,
        seqTimeoutMs: 5_000,
        seqMaxRequestBytes: 1_024,
        seqMaxResponseBytes: 128,
    });
}

function authSetting(enabled) {
    return Response.json({ Name: "IsAuthenticationEnabled", Value: enabled });
}

test("connection probe verifies the key only on an authenticated Seq diagnostics response", async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (endpoint) => {
        requests.push(endpoint.pathname);
        switch (endpoint.pathname) {
            case "/health":
                return Response.json({ status: "healthy" });
            case diagnosticsPath:
                return Response.json({ StatusMessages: [] });
            case authSettingPath:
                return authSetting(true);
            default:
                assert.fail(`Unexpected request ${endpoint.pathname}`);
        }
    });

    const { result, isError } = await runConnectionTest(makeClient(), false);
    assert.equal(isError, false);
    assert.equal(result.reachable, true);
    assert.deepEqual(result.authentication, {
        endpoint: diagnosticsPath.slice(1),
        enabled: true,
        status: "verified",
        readAccess: "allowed",
    });
    assert.equal("api" in result, false);
    assert.deepEqual(requests.sort(), [
        diagnosticsPath,
        authSettingPath,
        "/health",
    ]);
});

test("connection probe keeps authentication unverified for fallback HTML, disabled authentication, and unavailable settings", async (t) => {
    let setting = () => authSetting(true);
    let diagnostics = () =>
        new Response("<h1>Proxy landing page</h1>", {
            headers: { "Content-Type": "text/html" },
        });
    t.mock.method(globalThis, "fetch", async (endpoint) => {
        if (endpoint.pathname === authSettingPath) return setting();
        if (endpoint.pathname === diagnosticsPath) return diagnostics();
        return Response.json({ status: "healthy" });
    });
    const client = makeClient();

    const fallback = await runConnectionTest(client, false);
    assert.equal(fallback.isError, true);
    assert.equal(fallback.result.reachable, true);
    assert.equal(fallback.result.authentication.status, "unverified");
    assert.equal(fallback.result.authentication.readAccess, "unverified");

    diagnostics = () => Response.json({ StatusMessages: [] });
    setting = () => authSetting(false);
    const disabled = await runConnectionTest(client, false);
    assert.equal(disabled.isError, true);
    assert.equal(disabled.result.authentication.enabled, false);
    assert.equal(disabled.result.authentication.status, "unverified");
    assert.equal(disabled.result.authentication.readAccess, "allowed");

    setting = () => new Response(null, { status: 404 });
    const missing = await runConnectionTest(client, false);
    assert.equal(missing.isError, true);
    assert.equal(missing.result.authentication.status, "unverified");
    assert.equal(missing.result.authentication.readAccess, "allowed");
    assert.equal(missing.result.authentication.setting.httpStatus, 404);
});

test("diagnostics status distinguishes rejected credentials from insufficient permissions", async (t) => {
    let status = 401;
    t.mock.method(globalThis, "fetch", async (endpoint) => {
        if (endpoint.pathname === diagnosticsPath)
            return new Response(null, { status });
        if (endpoint.pathname === authSettingPath) return authSetting(true);
        return Response.json({ status: "healthy" });
    });
    const client = makeClient();

    const rejected = await runConnectionTest(client, false);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.result.authentication.status, "rejected");
    assert.equal(rejected.result.authentication.httpStatus, 401);
    assert.equal(rejected.result.authentication.readAccess, "denied");

    status = 403;
    const insufficient = await runConnectionTest(client, false);
    assert.equal(insufficient.isError, true);
    assert.equal(
        insufficient.result.authentication.status,
        "insufficient_permissions",
    );
    assert.equal(insufficient.result.authentication.httpStatus, 403);
    assert.equal(insufficient.result.authentication.readAccess, "denied");
});

test("connection probe retains HTTP status and safe remediation for redirect, size, and network failures", async (t) => {
    t.mock.method(globalThis, "fetch", async (endpoint) => {
        if (endpoint.pathname === "/health") {
            return new Response(null, {
                status: 302,
                headers: { Location: "/api" },
            });
        }
        if (endpoint.pathname === "/api") {
            return new Response("large response", {
                status: 503,
                headers: { "Content-Length": "256" },
            });
        }
        throw new TypeError("Internal network diagnostic");
    });

    const { result, isError } = await runConnectionTest(makeClient(), true);
    assert.equal(isError, true);
    assert.equal(result.reachable, true);
    assert.equal(result.health.available, false);
    assert.equal(result.health.httpStatus, 302);
    assert.match(result.health.remediation[0], /final destination/);
    assert.equal(result.api.available, false);
    assert.equal(result.api.httpStatus, 503);
    assert.equal(result.api.responseBytes, 256);
    assert.match(result.api.remediation[0], /SEQ_MAX_RESPONSE_BYTES/);
    assert.equal(result.authentication.httpStatus, undefined);
    assert.match(result.authentication.remediation[0], /network connectivity/);
    assert.doesNotMatch(JSON.stringify(result), /Internal network diagnostic/);
});

test("connection probe marks network failures without HTTP responses as unreachable", async (t) => {
    t.mock.method(globalThis, "fetch", async () => {
        throw new TypeError("upstream unavailable");
    });
    const { result, isError } = await runConnectionTest(makeClient(), false);
    assert.equal(isError, true);
    assert.equal(result.reachable, false);
    assert.equal(result.health.available, false);
    assert.equal(result.health.httpStatus, undefined);
    assert.match(result.health.remediation[0], /network connectivity/);
});
