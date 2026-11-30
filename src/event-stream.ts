import { addAbortListener } from "node:events";
import { STATUS_CODES } from "node:http";
import WebSocket from "ws";
import type { ServerConfig } from "./config.js";
import {
    SeqHttpError,
    SeqNetworkError,
    SeqRequestValidationError,
    SeqResponseTooLargeError,
} from "./seq-client.js";

export const MAX_STREAM_EVENTS = 100;
export const DEFAULT_STREAM_WAIT_SECONDS = 5;
export const MAX_STREAM_WAIT_SECONDS = 30;

interface EventStreamOptions {
    filter?: string;
    signal?: string;
    wait?: number;
    render?: boolean;
}

type EventStreamConfig = Pick<
    ServerConfig,
    "seqUrl" | "seqApiKey" | "seqTimeoutMs" | "seqMaxResponseBytes"
>;

export async function readEventStream(
    config: EventStreamConfig,
    {
        filter,
        signal,
        wait = DEFAULT_STREAM_WAIT_SECONDS,
        render,
    }: EventStreamOptions,
    requestSignal?: AbortSignal,
): Promise<{ events: Record<string, unknown>[] }> {
    const endpoint = URL.parse(config.seqUrl);
    if (
        !endpoint ||
        (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash
    ) {
        throw new SeqRequestValidationError("SEQ_URL", "Invalid Seq API URL.");
    }
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/events/stream`;
    const path = endpoint.pathname;

    if (!Number.isInteger(wait) || wait < 0 || wait > MAX_STREAM_WAIT_SECONDS) {
        throw new SeqRequestValidationError(
            path,
            `Stream wait must be a whole number of seconds from 0 to ${MAX_STREAM_WAIT_SECONDS}.`,
        );
    }
    if (requestSignal?.aborted) {
        throw new SeqNetworkError(path, "Request cancelled", "cancelled");
    }

    if (filter !== undefined) endpoint.searchParams.set("filter", filter);
    if (signal !== undefined) endpoint.searchParams.set("signal", signal);
    if (render) endpoint.searchParams.set("render", "true");

    let socket: WebSocket;
    try {
        socket = new WebSocket(endpoint, {
            headers: {
                "X-Seq-ApiKey": config.seqApiKey,
                Accept: "application/json",
            },
            agent: false,
            followRedirects: false,
            maxPayload: config.seqMaxResponseBytes,
            perMessageDeflate: false,
        });
    } catch {
        throw new SeqNetworkError(
            path,
            "Could not start the WebSocket handshake.",
        );
    }

    return new Promise((resolve, reject) => {
        const events: Record<string, unknown>[] = [];
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let responseBytes = 0;
        let status: number | undefined;
        let finished = false;
        let captureTimer: NodeJS.Timeout | undefined;

        const handshakeTimer = setTimeout(() => {
            fail("WebSocket handshake timed out.", "timeout");
        }, config.seqTimeoutMs);
        const abortListener =
            requestSignal &&
            addAbortListener(requestSignal, () => {
                fail("Request cancelled", "cancelled");
            });

        function finish(error?: Error): void {
            if (finished) return;
            finished = true;
            clearTimeout(handshakeTimer);
            clearTimeout(captureTimer);
            abortListener?.[Symbol.dispose]();
            socket.terminate();
            if (error) reject(error);
            else resolve({ events });
        }

        function fail(message: string, kind?: SeqNetworkError["kind"]): void {
            finish(new SeqNetworkError(path, message, kind, status));
        }

        socket.once("open", () => {
            status = 101;
            clearTimeout(handshakeTimer);
            if (wait === 0) finish();
            else captureTimer = setTimeout(finish, wait * 1_000);
        });

        socket.once("unexpected-response", (_, response) => {
            const code = response.statusCode ?? 0;
            response.destroy();
            if (code >= 300 && code < 400 && response.headers.location) {
                finish(
                    new SeqNetworkError(
                        path,
                        "Seq redirected the request. Configure SEQ_URL with the final destination.",
                        "redirect",
                        code,
                    ),
                );
            } else {
                finish(
                    new SeqHttpError(
                        code,
                        STATUS_CODES[code] ?? "Unexpected status",
                        path,
                        "Seq did not accept the WebSocket upgrade.",
                    ),
                );
            }
        });

        socket.on("message", (message) => {
            if (finished) return;

            // The socket's default nodebuffer mode delivers complete messages, including fragments.
            if (!Buffer.isBuffer(message)) {
                fail("Invalid Seq event message.");
                return;
            }

            responseBytes += message.byteLength;
            if (responseBytes > config.seqMaxResponseBytes) {
                finish(
                    new SeqResponseTooLargeError(
                        path,
                        responseBytes,
                        config.seqMaxResponseBytes,
                        status,
                    ),
                );
                return;
            }

            try {
                const event: unknown = JSON.parse(decoder.decode(message));
                if (
                    !event ||
                    typeof event !== "object" ||
                    Array.isArray(event)
                ) {
                    throw new Error("Expected a JSON object.");
                }
                events.push(event as Record<string, unknown>);
            } catch {
                fail("Invalid Seq event message.");
                return;
            }

            if (events.length === MAX_STREAM_EVENTS) finish();
        });

        socket.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") {
                finish(
                    new SeqResponseTooLargeError(
                        path,
                        undefined,
                        config.seqMaxResponseBytes,
                        status,
                    ),
                );
            } else {
                fail("Seq WebSocket connection failed.");
            }
        });

        socket.once("close", (code) => {
            if (code === 1000) finish();
            else fail(`Seq WebSocket closed with code ${code}.`);
        });
    });
}
