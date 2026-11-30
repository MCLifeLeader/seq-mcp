import type { ServerConfig } from "./config.js";

export interface SeqRequestOptions {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    contentType?: string;
    signal?: AbortSignal;
}

export class SeqHttpError extends Error {
    public readonly status: number;
    public readonly statusText: string;
    public readonly endpoint: string;
    public readonly payload: unknown;

    public constructor(
        status: number,
        statusText: string,
        endpoint: string,
        payload: unknown,
    ) {
        const details =
            typeof payload === "string" ? payload : JSON.stringify(payload);
        super(
            `Seq request failed (${status} ${statusText}) for ${endpoint}: ${details}`,
        );
        this.name = "SeqHttpError";
        this.status = status;
        this.statusText = statusText;
        this.endpoint = endpoint;
        this.payload = payload;
    }
}

export class SeqNetworkError extends Error {
    public readonly endpoint: string;
    public readonly cause: unknown;
    public readonly kind: "network" | "cancelled" | "timeout" | "redirect";
    public readonly httpStatus?: number;

    public constructor(
        endpoint: string,
        cause: unknown,
        kind: SeqNetworkError["kind"] = "network",
        httpStatus?: number,
    ) {
        const message = cause instanceof Error ? cause.message : String(cause);
        super(`Seq network request failed for ${endpoint}: ${message}`);
        this.name = "SeqNetworkError";
        this.endpoint = endpoint;
        this.cause = cause;
        this.kind = kind;
        this.httpStatus = httpStatus;
    }
}

export class SeqRequestValidationError extends Error {
    public readonly endpoint: string;

    public constructor(endpoint: string, message: string) {
        super(message);
        this.name = "SeqRequestValidationError";
        this.endpoint = endpoint;
    }
}

export class SeqResponseTooLargeError extends Error {
    public readonly endpoint: string;
    public readonly responseBytes: number | undefined;
    public readonly maxResponseBytes: number;
    public readonly httpStatus?: number;

    public constructor(
        endpoint: string,
        responseBytes: number | undefined,
        maxResponseBytes: number,
        httpStatus?: number,
    ) {
        super(
            `Seq response exceeded ${maxResponseBytes} bytes for ${endpoint}${responseBytes === undefined ? "" : ` (${responseBytes} bytes)`}.`,
        );
        this.name = "SeqResponseTooLargeError";
        this.endpoint = endpoint;
        this.responseBytes = responseBytes;
        this.maxResponseBytes = maxResponseBytes;
        this.httpStatus = httpStatus;
    }
}

function isJsonContentType(contentType: string): boolean {
    const mediaType = contentType.toLowerCase().split(";", 1)[0]?.trim() ?? "";

    return mediaType === "application/json" || mediaType.endsWith("+json");
}

function isSafePathSegment(value: string): boolean {
    return (
        value.length > 0 &&
        value !== "." &&
        value !== ".." &&
        !/[/\\\x00-\x1f\x7f]|%[0-9a-f]{2}/i.test(value)
    );
}

export function encodeSeqPathSegment(value: string): string {
    if (isSafePathSegment(value)) {
        try {
            return encodeURIComponent(value);
        } catch {
            // Report invalid Unicode through the same validation contract.
        }
    }

    throw new SeqRequestValidationError(
        "pathParams",
        "Each path parameter must be a valid URL path segment.",
    );
}

function validateRoutePath(path: string): void {
    try {
        const segments = path.replace(/^\//, "").replace(/\/$/, "").split("/");
        if (
            !path.startsWith("//") &&
            !/[:?#\\\s]/.test(path) &&
            segments.every((segment) =>
                isSafePathSegment(decodeURIComponent(segment)),
            )
        ) {
            return;
        }
    } catch {
        // Invalid URL encoding is reported as a path validation failure.
    }

    throw new SeqRequestValidationError("path", "Invalid Seq route path.");
}

export class SeqClient {
    private readonly apiBase: URL;
    private readonly rootBase: URL;
    private readonly apiBasePath: string;
    private readonly apiKey: string;
    private readonly timeoutMs: number;
    private readonly maxRequestBytes: number;
    private readonly maxResponseBytes: number;

    public constructor(config: ServerConfig) {
        this.apiBase = new URL(config.seqUrl);
        this.apiBasePath = this.apiBase.pathname.replace(/\/+$/, "");
        this.rootBase = new URL(this.apiBase.toString());

        if (this.apiBasePath.endsWith("/api")) {
            const rootPath = this.apiBasePath.slice(0, -4);
            this.rootBase.pathname = rootPath === "" ? "/" : `${rootPath}/`;
        } else {
            this.rootBase.pathname =
                this.apiBasePath === "" ? "/" : `${this.apiBasePath}/`;
        }

        this.apiKey = config.seqApiKey;
        this.timeoutMs = config.seqTimeoutMs;
        this.maxRequestBytes = config.seqMaxRequestBytes;
        this.maxResponseBytes = config.seqMaxResponseBytes;
    }

    public getApiBaseUrl(): string {
        return this.apiBase.toString().replace(/\/+$/, "");
    }

    public getHealthUrl(): string {
        return new URL("health", this.rootBase).toString();
    }

    public async getHealth(signal?: AbortSignal): Promise<unknown> {
        return this.sendRequest(new URL("health", this.rootBase), {
            method: "GET",
            signal,
        });
    }

    public async get(options: SeqRequestOptions): Promise<unknown> {
        return this.request({ ...options, method: "GET" });
    }

    public async request(options: SeqRequestOptions): Promise<unknown> {
        const endpoint = this.resolveEndpoint(options.path);

        return this.sendRequest(endpoint, options);
    }

    public async requestDiscoveredResource(
        path: string,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const invalidLink = () =>
            new SeqRequestValidationError(
                "discovery",
                "Discovered resource URL must identify an API resource in the configured Seq deployment.",
            );

        const absolutePath = /^https?:\/\/[^/]+(\/.*)$/i.exec(path)?.[1];
        const discoveryPath = absolutePath ?? path;
        if (!discoveryPath.endsWith("/resources") || /[?#\\\s]/.test(path)) {
            throw invalidLink();
        }

        validateRoutePath(discoveryPath);
        const apiPrefix = `${this.apiBasePath}/`;
        let pathname: string;

        if (absolutePath) {
            const url = URL.parse(path);
            if (
                !url ||
                url.origin !== this.apiBase.origin ||
                url.username ||
                url.password ||
                url.pathname !== absolutePath
            ) {
                throw invalidLink();
            }
            pathname = url.pathname;
        } else if (discoveryPath.startsWith(apiPrefix)) {
            pathname = discoveryPath;
        } else {
            const relativePath = discoveryPath.replace(/^\//, "");
            if (
                discoveryPath.startsWith("/") &&
                !relativePath.startsWith("api/")
            ) {
                throw invalidLink();
            }
            pathname = `${apiPrefix}${relativePath.replace(/^api\//, "")}`;
        }

        if (!pathname.startsWith(apiPrefix)) {
            throw invalidLink();
        }

        return this.sendRequest(this.endpointWithPath(pathname), {
            method: "GET",
            signal,
        });
    }

    private async sendRequest(
        endpoint: URL,
        options: Omit<SeqRequestOptions, "path"> & { path?: string },
    ): Promise<unknown> {
        for (const [key, value] of Object.entries(options.query ?? {})) {
            if (value !== undefined) {
                endpoint.searchParams.set(key, String(value));
            }
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        const signal = options.signal
            ? AbortSignal.any([controller.signal, options.signal])
            : controller.signal;
        let httpStatus: number | undefined;

        try {
            signal.throwIfAborted();
            const method = options.method ?? "GET";
            const headers: Record<string, string> = {
                "X-Seq-ApiKey": this.apiKey,
                Accept: "application/json",
            };
            let requestPayload: string | undefined;

            if (options.body !== undefined) {
                headers["Content-Type"] =
                    options.contentType ?? "application/json";
                requestPayload = isJsonContentType(headers["Content-Type"])
                    ? JSON.stringify(options.body)
                    : String(options.body);

                const requestBytes = Buffer.byteLength(requestPayload);
                if (requestBytes > this.maxRequestBytes) {
                    throw new SeqRequestValidationError(
                        endpoint.pathname,
                        `Request body exceeds ${this.maxRequestBytes} bytes.`,
                    );
                }
            }

            const response = await fetch(endpoint, {
                method,
                headers,
                body: requestPayload,
                redirect: "manual",
                signal,
            });
            httpStatus = response.status;

            if (
                response.status >= 300 &&
                response.status < 400 &&
                response.headers.has("location")
            ) {
                await response.body?.cancel().catch(() => undefined);
                throw new SeqNetworkError(
                    endpoint.pathname,
                    "Seq redirected the request. Configure SEQ_URL with the final destination.",
                    "redirect",
                    httpStatus,
                );
            }

            const contentLength = response.headers.get("content-length");
            if (contentLength) {
                const parsedContentLength = Number.parseInt(contentLength, 10);
                if (
                    Number.isFinite(parsedContentLength) &&
                    parsedContentLength > this.maxResponseBytes
                ) {
                    await response.body?.cancel().catch(() => undefined);
                    throw new SeqResponseTooLargeError(
                        endpoint.pathname,
                        parsedContentLength,
                        this.maxResponseBytes,
                        httpStatus,
                    );
                }
            }

            const payloadBytes = await this.readResponseBytes(
                response,
                endpoint,
                controller,
            );

            const payload = this.parsePayload(
                response.headers.get("content-type") ??
                    "application/octet-stream",
                payloadBytes,
            );

            if (!response.ok) {
                throw new SeqHttpError(
                    response.status,
                    response.statusText,
                    endpoint.pathname,
                    payload,
                );
            }

            return payload;
        } catch (error: unknown) {
            if (
                error instanceof SeqHttpError ||
                error instanceof SeqNetworkError ||
                error instanceof SeqRequestValidationError ||
                error instanceof SeqResponseTooLargeError
            ) {
                throw error;
            }

            if (
                options.signal?.aborted &&
                signal.reason === options.signal.reason
            ) {
                throw new SeqNetworkError(
                    endpoint.pathname,
                    "Request cancelled",
                    "cancelled",
                    httpStatus,
                );
            }

            if (controller.signal.aborted) {
                throw new SeqNetworkError(
                    endpoint.pathname,
                    "Request timed out",
                    "timeout",
                    httpStatus,
                );
            }

            throw new SeqNetworkError(
                endpoint.pathname,
                error,
                "network",
                httpStatus,
            );
        } finally {
            clearTimeout(timer);
        }
    }

    private async readResponseBytes(
        response: Response,
        endpoint: URL,
        controller: AbortController,
    ): Promise<Buffer> {
        if (!response.body) {
            return Buffer.alloc(0);
        }

        const reader = response.body.getReader();
        const chunks: Buffer[] = [];
        let responseBytes = 0;

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }

                const chunk = Buffer.from(value);
                responseBytes += chunk.byteLength;

                if (responseBytes > this.maxResponseBytes) {
                    controller.abort();
                    await reader.cancel().catch(() => undefined);
                    throw new SeqResponseTooLargeError(
                        endpoint.pathname,
                        responseBytes,
                        this.maxResponseBytes,
                        response.status,
                    );
                }

                chunks.push(chunk);
            }
        } finally {
            reader.releaseLock();
        }

        return Buffer.concat(chunks, responseBytes);
    }

    private resolveEndpoint(path: string): URL {
        if (path === "" || path === "/") {
            return new URL(this.apiBase.toString());
        }

        validateRoutePath(path);
        const relativePath = path.replace(/^\//, "");

        if (this.apiBasePath.endsWith("/api")) {
            const apiRoute = /^api(?:\/|$)/i.exec(relativePath);
            if (!apiRoute) {
                return this.endpointWithPath(
                    `${this.rootBase.pathname}${relativePath}`,
                );
            }
            if (apiRoute[0] === relativePath) {
                return new URL(this.apiBase.toString());
            }
            return this.endpointWithPath(
                `${this.apiBasePath}/${relativePath.slice(apiRoute[0].length)}`,
            );
        }

        return this.endpointWithPath(`${this.apiBasePath}/${relativePath}`);
    }

    private endpointWithPath(pathname: string): URL {
        const endpoint = new URL(this.apiBase);
        endpoint.pathname = pathname;
        if (endpoint.pathname !== pathname) {
            throw new SeqRequestValidationError(
                "path",
                "Seq route path changed during URL normalization.",
            );
        }
        return endpoint;
    }

    private parsePayload(contentType: string, payloadBytes: Buffer): unknown {
        if (payloadBytes.byteLength === 0) {
            return null;
        }

        if (isJsonContentType(contentType)) {
            const text = payloadBytes.toString("utf8");

            try {
                return JSON.parse(text);
            } catch {
                return text;
            }
        }

        if (
            contentType.startsWith("text/") ||
            contentType.includes("xml") ||
            contentType.includes("javascript")
        ) {
            return payloadBytes.toString("utf8");
        }

        return {
            contentType,
            byteLength: payloadBytes.byteLength,
            base64: payloadBytes.toString("base64"),
        };
    }
}
