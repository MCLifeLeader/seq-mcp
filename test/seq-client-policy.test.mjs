import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../dist/config.js";
import {
    encodeSeqPathSegment,
    SeqClient,
    SeqNetworkError,
    SeqRequestValidationError,
} from "../dist/seq-client.js";

function makeClient() {
    return new SeqClient({
        seqUrl: "https://seq.example.test/service/api",
        seqApiKey: "test-api-key",
        seqAllowMutations: false,
        seqTimeoutMs: 5_000,
        seqMaxRequestBytes: 262_144,
        seqMaxResponseBytes: 1_048_576,
    });
}

test("Seq URL and mutation settings are validated at startup", () => {
    const previousEnv = process.env;
    process.env = {
        SEQ_URL: "https://seq.example.test/service/",
        SEQ_API_KEY: "test-api-key",
    };

    try {
        const config = loadConfig();
        assert.equal(config.seqUrl, "https://seq.example.test/service/api");
        assert.equal(config.seqAllowMutations, false);

        process.env.SEQ_ALLOW_MUTATIONS = "true";
        assert.equal(loadConfig().seqAllowMutations, true);
        process.env.SEQ_ALLOW_MUTATIONS = "TRUE";
        assert.throws(loadConfig, /seqAllowMutations/);

        process.env.SEQ_ALLOW_MUTATIONS = "false";
        for (const url of [
            "ftp://seq.example.test/service",
            "https://user:placeholder@seq.example.test/service",
            "https://seq.example.test/service?view=api",
            "https://seq.example.test/service#api",
        ]) {
            process.env.SEQ_URL = url;
            assert.throws(loadConfig, /SEQ_URL must be an HTTP\(S\) URL/);
        }
        process.env.SEQ_URL = "http://localhost:5341/api/";
        assert.equal(loadConfig().seqUrl, "http://localhost:5341/api");
    } finally {
        process.env = previousEnv;
    }
});

test("authenticated discovery is restricted to API resources in the configured deployment", async (t) => {
    const client = makeClient();
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async (endpoint, options) => {
            assert.equal(options.headers["X-Seq-ApiKey"], "test-api-key");
            assert.equal(options.method, "GET");
            return Response.json({ path: endpoint.pathname });
        },
    );
    const pathname = "/service/api/events/resources";

    for (const route of [
        "events/resources",
        "api/events/resources",
        "/api/events/resources",
        pathname,
        `https://seq.example.test${pathname}`,
    ]) {
        assert.deepEqual(await client.requestDiscoveredResource(route), {
            path: pathname,
        });
    }

    for (const route of [
        `https://other.example.test${pathname}`,
        "https://seq.example.test/other/api/events/resources",
        "/other/api/events/resources",
        "/service/api/events",
    ]) {
        await assert.rejects(
            client.requestDiscoveredResource(route),
            SeqRequestValidationError,
        );
    }
    assert.equal(fetch.mock.callCount(), 5);
});

test("route parameters preserve a single canonical path segment", async (t) => {
    const client = makeClient();
    const fetch = t.mock.method(globalThis, "fetch", async (endpoint) =>
        Response.json({ path: endpoint.pathname }),
    );

    const segment = encodeSeqPathSegment("Disk % busy");
    const result = await client.request({ path: `api/metrics/${segment}` });
    assert.deepEqual(result, {
        path: "/service/api/metrics/Disk%20%25%20busy",
    });

    for (const value of [
        ".",
        "..",
        "dashboard/summary",
        "dashboard\\summary",
    ]) {
        assert.throws(
            () => encodeSeqPathSegment(value),
            SeqRequestValidationError,
        );
    }
    assert.equal(fetch.mock.callCount(), 1);
});

test("Seq requests reject redirects without forwarding the credentials", async (t) => {
    const client = makeClient();
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async (_endpoint, options) => {
            assert.equal(options.redirect, "manual");
            return new Response(null, {
                status: 302,
                headers: { Location: "/service/api" },
            });
        },
    );

    await assert.rejects(client.getHealth(), {
        name: "SeqNetworkError",
        message: /Seq redirected the request/,
    });
    assert.equal(fetch.mock.callCount(), 1);
});

test("caller cancellation aborts an in-flight request and skips a pre-aborted request", async (t) => {
    const client = makeClient();
    const controller = new AbortController();
    const fetch = t.mock.method(
        globalThis,
        "fetch",
        async (_endpoint, options) => {
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener(
                    "abort",
                    () => reject(options.signal.reason),
                    { once: true },
                );
            });
        },
    );

    const request = client.request({
        path: "api/events",
        signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(request, SeqNetworkError);
    await assert.rejects(client.getHealth(controller.signal), {
        name: "SeqNetworkError",
        message: /Request cancelled/,
    });
    assert.equal(fetch.mock.callCount(), 1);
});

test("caller cancellation interrupts collection of a Seq response body", async (t) => {
    const client = makeClient();
    const controller = new AbortController();
    const { promise: bodyStarted, resolve: markBodyStarted } =
        Promise.withResolvers();

    t.mock.method(globalThis, "fetch", async (_endpoint, { signal }) => {
        const body = new ReadableStream(
            {
                start(stream) {
                    signal.addEventListener(
                        "abort",
                        () => stream.error(signal.reason),
                        {
                            once: true,
                        },
                    );
                },
                pull() {
                    markBodyStarted();
                },
            },
            { highWaterMark: 0 },
        );
        return new Response(body);
    });

    const request = client.request({
        path: "api/events",
        signal: controller.signal,
    });
    await bodyStarted;
    controller.abort();
    await assert.rejects(request, {
        name: "SeqNetworkError",
        message: /Request cancelled/,
    });
});
