import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { MAX_STREAM_EVENTS, readEventStream } from "../dist/event-stream.js";
import {
    SeqHttpError,
    SeqNetworkError,
    SeqResponseTooLargeError,
} from "../dist/seq-client.js";

async function startFixture(t, { onRequest, onUpgrade, onConnection } = {}) {
    const server = http.createServer(onRequest);
    const webSockets = new WebSocketServer({ noServer: true });
    const sockets = new Set();
    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });
    if (onUpgrade) server.on("upgrade", onUpgrade);
    if (onConnection) {
        server.on("upgrade", (request, socket, head) => {
            webSockets.handleUpgrade(request, socket, head, (peer) => {
                onConnection(peer, request);
            });
        });
    }

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await Promise.all([
            new Promise((resolve) => server.close(resolve)),
            new Promise((resolve) => webSockets.close(resolve)),
        ]);
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    return {
        origin,
        config: {
            seqUrl: `${origin}/seq/api`,
            seqApiKey: "fixture-api-key",
            seqTimeoutMs: 1_000,
            seqMaxResponseBytes: 1_024,
        },
    };
}

test(
    "streams individual Seq events on an authenticated, prefixed WebSocket route",
    { timeout: 5_000 },
    async (t) => {
        let request;
        let closed;
        const { config, origin } = await startFixture(t, {
            onConnection(peer, incoming) {
                request = incoming;
                closed = once(peer, "close");
                peer.send('{"Id":"ab', { fin: false });
                peer.send('c"}', { fin: true });
                peer.send(Buffer.from('{"Id":"def"}'));
            },
        });

        const options = {
            filter: "Application = 'checkout & café'",
            signal: "signal-1,signal-2",
            render: true,
            wait: 1,
        };
        const result = await readEventStream(config, options);
        await closed;

        const url = new URL(request.url, origin);
        assert.equal(url.pathname, "/seq/api/events/stream");
        assert.deepEqual(Object.fromEntries(url.searchParams), {
            filter: options.filter,
            signal: options.signal,
            render: "true",
        });
        assert.equal(request.headers["x-seq-apikey"], config.seqApiKey);
        assert.deepEqual(result.events, [{ Id: "abc" }, { Id: "def" }]);
    },
);

test(
    "wait zero connects and returns an empty event batch immediately",
    { timeout: 3_000 },
    async (t) => {
        let request;
        let closed;
        const { config } = await startFixture(t, {
            onConnection(peer, incoming) {
                request = incoming;
                closed = once(peer, "close");
                peer.send('{"Id":"event-1"}');
            },
        });

        assert.deepEqual(await readEventStream(config, { wait: 0 }), {
            events: [],
        });
        assert.equal(request.url, "/seq/api/events/stream");
        await closed;
    },
);

test(
    "stops at the configured event count ceiling",
    { timeout: 3_000 },
    async (t) => {
        const { config } = await startFixture(t, {
            onConnection(peer) {
                for (let id = 0; id < MAX_STREAM_EVENTS + 5; id++) {
                    peer.send(JSON.stringify({ id }));
                }
            },
        });

        const result = await readEventStream(
            { ...config, seqMaxResponseBytes: 10_000 },
            { wait: 30 },
        );
        assert.deepEqual(
            result.events,
            Array.from({ length: 100 }, (_, id) => ({ id })),
        );
    },
);

test(
    "rejects an oversized WebSocket message and aggregate event bytes",
    { timeout: 3_000 },
    async (t) => {
        const fixtures = [
            { lengths: [129], responseBytes: undefined },
            { lengths: [64, 65], responseBytes: 129 },
        ];
        for (const { lengths, responseBytes } of fixtures) {
            const { config } = await startFixture(t, {
                onConnection(peer) {
                    for (const length of lengths) {
                        const value = "é".repeat(Math.floor((length - 8) / 2));
                        const json = JSON.stringify({ v: value });
                        peer.send(
                            json.padEnd(
                                json.length + length - Buffer.byteLength(json),
                            ),
                        );
                    }
                },
            });

            await assert.rejects(
                readEventStream(
                    { ...config, seqMaxResponseBytes: 128 },
                    { wait: 30 },
                ),
                (error) =>
                    error instanceof SeqResponseTooLargeError &&
                    error.maxResponseBytes === 128 &&
                    error.responseBytes === responseBytes &&
                    error.httpStatus === 101,
            );
        }
    },
);

test(
    "returns a sanitized error when the WebSocket handshake is declined",
    { timeout: 3_000 },
    async (t) => {
        const { config } = await startFixture(t, {
            onRequest(request, response) {
                response.writeHead(403, "Do not echo this response text");
                response.end("Do not echo this response body");
            },
        });

        await assert.rejects(readEventStream(config, { wait: 0 }), (error) => {
            assert.ok(error instanceof SeqHttpError);
            assert.equal(error.status, 403);
            assert.equal(error.statusText, "Forbidden");
            assert.equal(
                error.payload,
                "Seq did not accept the WebSocket upgrade.",
            );
            return true;
        });
    },
);

test(
    "does not follow a WebSocket handshake redirect",
    { timeout: 3_000 },
    async (t) => {
        const paths = [];
        const { config } = await startFixture(t, {
            onRequest(request, response) {
                paths.push(request.url);
                response.writeHead(302, { Location: "/redirect-target" });
                response.end();
            },
        });

        await assert.rejects(
            readEventStream(config, { wait: 0 }),
            (error) =>
                error instanceof SeqNetworkError &&
                error.kind === "redirect" &&
                error.httpStatus === 302,
        );
        assert.deepEqual(paths, ["/seq/api/events/stream"]);
    },
);

test(
    "closes the WebSocket when a capture is cancelled",
    { timeout: 3_000 },
    async (t) => {
        let connected;
        const connection = new Promise((resolve) => {
            connected = resolve;
        });
        const controller = new AbortController();
        const { config } = await startFixture(t, {
            onConnection(peer) {
                connected({
                    pong: once(peer, "pong"),
                    closed: once(peer, "close"),
                });
                peer.ping();
            },
        });

        const result = readEventStream(config, { wait: 30 }, controller.signal);
        const rejected = assert.rejects(
            result,
            (error) =>
                error instanceof SeqNetworkError && error.kind === "cancelled",
        );
        const { pong, closed } = await connection;
        await pong;
        controller.abort();
        await rejected;
        await closed;
    },
);

test(
    "times out a pending WebSocket handshake",
    { timeout: 3_000 },
    async (t) => {
        const { config } = await startFixture(t, { onUpgrade() {} });

        await assert.rejects(
            readEventStream({ ...config, seqTimeoutMs: 25 }, { wait: 30 }),
            (error) =>
                error instanceof SeqNetworkError && error.kind === "timeout",
        );
    },
);
