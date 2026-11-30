import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import process from "node:process";
import { z } from "zod";
import { loadConfig, type ServerConfig } from "./config.js";
import { runConnectionTest } from "./connection-probe.js";
import {
    DEFAULT_STREAM_WAIT_SECONDS,
    MAX_STREAM_EVENTS,
    MAX_STREAM_WAIT_SECONDS,
    readEventStream,
} from "./event-stream.js";
import { formatJson, paginateJsonEntries } from "./format.js";
import { IdleLifetime, loadIdleTimeoutMs } from "./idle-lifetime.js";
import { limitQueryResult } from "./query-result.js";
import { resolveQueryWindow } from "./query-window.js";
import {
    encodeSeqPathSegment,
    SeqClient,
    SeqHttpError,
    SeqNetworkError,
    SeqRequestValidationError,
    SeqResponseTooLargeError,
} from "./seq-client.js";
import {
    SEQ_ROUTE_CATALOG,
    type SeqRouteCatalogEntry,
} from "./route-catalog.js";

let config: ServerConfig | undefined;
let seq: SeqClient | undefined;

const server = new McpServer(
    {
        name: "mcp-seq-otlp",
        version: "0.4.1",
        description:
            "Query Datalust Seq logs and OpenTelemetry events, aggregate historical data, capture live events, and discover official Seq API routes. Start with seq_agent_guide for tool selection.",
    },
    {
        instructions: [
            "Use seq_agent_guide for examples and seq_connection_test when connection or access is unknown.",
            "Use seq_starter_events_search for historical events, seq_starter_data_query for aggregation, and seq_starter_events_stream for newly arriving events.",
            "For a known incident window, supply both fromDateUtc (inclusive) and toDateUtc (exclusive) as ISO 8601 UTC timestamps. The start must precede the end by at most seven days. Omit both to use the last hour.",
            "For advanced calls, use seq_api_catalog to find an enabled route before invoking seq_api_request.",
        ].join(" "),
    },
);

let shutdownPromise: Promise<void> | undefined;
let idleLifetime: IdleLifetime | undefined;

server.tool(
    "seq_server_ttl",
    "Check how long the MCP server can remain idle before shutdown. Returns idleTimeoutMs and remainingMs without resetting the timer.",
    {},
    async () => okResult(idleLifetime!.status()),
);

server.tool(
    "seq_server_keep_alive",
    "Extend the MCP server idle lifetime without contacting Seq. Resets the timer to the configured timeout and returns idleTimeoutMs and remainingMs.",
    {},
    async () => {
        idleLifetime!.reset();
        return okResult(idleLifetime!.status());
    },
);

const MAX_QUERY_ENTRIES = 25;
const MAX_PATH_PARAM_ENTRIES = 10;
const MAX_STRING_VALUE_LENGTH = 2_048;
const MAX_ROUTE_TEMPLATE_LENGTH = 256;
const MAX_RESOLVED_PATH_LENGTH = 4_096;
const MAX_DISCOVERED_LINKS = 1_000;
const EVENT_STREAM_PATH = "api/events/stream";
const READ_ONLY_POST_ROUTES = new Set([
    "api/data",
    "api/events/scan",
    "api/events/signal",
    "api/events/tabulate",
]);
const OWNERSHIP_SCOPED_LIST_QUERY = Object.freeze({
    shared: "true",
    personal: "true",
});

interface ToolResult {
    [key: string]: unknown;
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
}

const constrainedStringSchema = z.string().min(1).max(MAX_STRING_VALUE_LENGTH);
const queryWindowSchema = {
    fromDateUtc: z
        .string()
        .optional()
        .describe(
            "Inclusive ISO 8601 UTC start (Z or +00:00). Defaults to one hour before the effective end. The start must precede the end by at most seven days.",
        ),
    toDateUtc: z
        .string()
        .optional()
        .describe(
            "Exclusive ISO 8601 UTC end (Z or +00:00). Defaults to the earlier of now and one hour after the supplied start, or now if no start is supplied.",
        ),
};
const renderMessageSchema = z
    .boolean()
    .default(false)
    .describe(
        "Set true to request rendered event message text. Default false.",
    );
const eventStreamInputSchema = z.strictObject({
    filter: constrainedStringSchema
        .optional()
        .describe(
            "Seq filter expression applied to live events, for example @Level = 'Error'. Use the level spelling present in Seq.",
        ),
    signal: constrainedStringSchema
        .optional()
        .describe("Seq signal ID or name to scope live events."),
    wait: z
        .number()
        .int()
        .min(0)
        .max(MAX_STREAM_WAIT_SECONDS)
        .default(DEFAULT_STREAM_WAIT_SECONDS)
        .describe(
            `Whole seconds to collect events after the WebSocket opens, from 0 to ${MAX_STREAM_WAIT_SECONDS}. Default ${DEFAULT_STREAM_WAIT_SECONDS}. Set 0 for a handshake check that returns an empty events array.`,
        ),
    render: renderMessageSchema,
});
const stringRecordSchema = z
    .record(z.string().min(1).max(100), constrainedStringSchema)
    .optional();
const genericJsonSchema = z.unknown().optional();
const pathParamsSchema = stringRecordSchema.describe(
    `String values for named path placeholders, for example { id: 'event-123' } for api/events/{id}. Supply every placeholder. Values are URL-encoded. Up to ${MAX_PATH_PARAM_ENTRIES} entries.`,
);
const querySchema = stringRecordSchema.describe(
    `Seq query parameters as strings, for example { count: '25', render: 'true' }. Up to ${MAX_QUERY_ENTRIES} entries. Supply route-specific time and count limits when available.`,
);
const bodySchema = genericJsonSchema.describe(
    "JSON-compatible payload for routes that accept a body. To send raw text, supply a string and set contentType to a non-JSON media type such as text/plain.",
);
const contentTypeSchema = z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !/[\r\n]/.test(value), {
        message: "contentType must not contain line breaks",
    })
    .optional()
    .describe(
        "Request Content-Type for the supplied body. Defaults to application/json. Use a single-line value of up to 128 characters.",
    );

function getConfig(): ServerConfig {
    if (!config) {
        config = loadConfig();
    }

    return config;
}

function getSeqClient(): SeqClient {
    if (!seq) {
        seq = new SeqClient(getConfig());
    }

    return seq;
}

function okResult(value: unknown, isError = false): ToolResult {
    return {
        ...(isError ? { isError } : {}),
        content: [
            {
                type: "text",
                text: formatJson(value),
            },
        ],
    };
}

function errorResult(
    tool: string,
    error: unknown,
    requiredPermission?: string,
): ToolResult {
    if (error instanceof SeqRequestValidationError) {
        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: formatJson({
                        error: "Invalid Seq API request.",
                        tool,
                        endpoint: error.endpoint,
                        detail: error.message,
                        remediation: [
                            "Use seq_api_catalog to choose an official Seq route template.",
                            "Reduce path, query, or body size if this request exceeds the server limits.",
                        ],
                    }),
                },
            ],
        };
    }

    if (error instanceof SeqResponseTooLargeError) {
        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: formatJson({
                        error: "Seq API response exceeded the configured size limit.",
                        tool,
                        endpoint: error.endpoint,
                        responseBytes: error.responseBytes,
                        maxResponseBytes: error.maxResponseBytes,
                        remediation: [
                            "Narrow the Seq query or time range.",
                            "Lower count-style parameters when available.",
                            "Increase SEQ_MAX_RESPONSE_BYTES only if larger payloads are expected and safe.",
                        ],
                    }),
                },
            ],
        };
    }

    if (error instanceof SeqHttpError) {
        if (error.status === 401) {
            return {
                isError: true,
                content: [
                    {
                        type: "text",
                        text: formatJson({
                            error: "Unauthorized to Seq API.",
                            tool,
                            status: error.status,
                            endpoint: error.endpoint,
                            remediation: [
                                "Verify SEQ_API_KEY is valid.",
                                "Confirm SEQ_URL points to the correct Seq instance.",
                            ],
                        }),
                    },
                ],
            };
        }

        if (error.status === 403) {
            const remediation = [
                "The API key does not have enough permissions for this request.",
            ];

            if (requiredPermission) {
                remediation.push(
                    `Enable '${requiredPermission}' permission on the Seq API key.`,
                );
            }

            return {
                isError: true,
                content: [
                    {
                        type: "text",
                        text: formatJson({
                            error: "Permission denied by Seq API.",
                            tool,
                            status: error.status,
                            endpoint: error.endpoint,
                            requiredPermission: requiredPermission ?? "unknown",
                            remediation,
                        }),
                    },
                ],
            };
        }

        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: formatJson({
                        error: "Seq API request failed.",
                        tool,
                        status: error.status,
                        endpoint: error.endpoint,
                        detail:
                            typeof error.payload === "string"
                                ? error.payload
                                : (error.payload ?? error.message),
                    }),
                },
            ],
        };
    }

    if (error instanceof SeqNetworkError) {
        return {
            isError: true,
            content: [
                {
                    type: "text",
                    text: formatJson({
                        error: "Failed to reach Seq API.",
                        tool,
                        endpoint: error.endpoint,
                        detail: error.message,
                        remediation: [
                            "Verify SEQ_URL is reachable from this runtime.",
                            "Check network, DNS, and TLS settings.",
                        ],
                    }),
                },
            ],
        };
    }

    const message = error instanceof Error ? error.message : String(error);
    return {
        isError: true,
        content: [
            {
                type: "text",
                text: formatJson({
                    error: "Unexpected tool error.",
                    tool,
                    detail: message,
                }),
            },
        ],
    };
}

async function withGracefulErrors(
    tool: string,
    handler: () => Promise<unknown>,
    requiredPermission?: string,
): Promise<ToolResult> {
    try {
        const value = await handler();
        return okResult(value);
    } catch (error: unknown) {
        return errorResult(tool, error, requiredPermission);
    }
}

function slugify(input: string): string {
    return input
        .toLowerCase()
        .replace(/\{\?[^}]+\}/g, "")
        .replace(/\{[^}]+\}/g, "by")
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .replace(/_+/g, "_");
}

function ensureRecordWithinLimit(
    label: string,
    value: Record<string, string> | undefined,
    maxEntries: number,
): void {
    if (!value) {
        return;
    }

    const entries = Object.keys(value).length;
    if (entries > maxEntries) {
        throw new SeqRequestValidationError(
            label,
            `${label} supports at most ${maxEntries} entries.`,
        );
    }
}

function getCatalogEntryOrThrow(
    method: SeqMethod,
    path: string,
): SeqRouteCatalogEntry {
    const entry = findCatalogEntry(method, path);
    if (!entry) {
        throw new SeqRequestValidationError(
            path,
            `Unsupported Seq route '${method} ${path}'.`,
        );
    }

    return entry;
}

function resolvePathTemplate(
    template: string,
    pathParams?: Record<string, string>,
): string {
    const withoutQueryTemplate = template.replace(/\{\?[^}]+\}/g, "");

    const resolvedPath = withoutQueryTemplate.replace(
        /\{([^}]+)\}/g,
        (_, key: string) => {
            const value = pathParams?.[key];
            if (!value) {
                throw new SeqRequestValidationError(
                    template,
                    `Missing path parameter '${key}' for route template '${template}'.`,
                );
            }

            return encodeSeqPathSegment(value);
        },
    );

    if (resolvedPath.length > MAX_RESOLVED_PATH_LENGTH) {
        throw new SeqRequestValidationError(
            template,
            `Resolved path exceeds ${MAX_RESOLVED_PATH_LENGTH} characters for route template '${template}'.`,
        );
    }

    return resolvedPath;
}

type SeqMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

function isReadOnlyRoute({ method, path }: SeqRouteCatalogEntry): boolean {
    return (
        (method === "GET" && path !== "oidc/challenge") ||
        (method === "POST" && READ_ONLY_POST_ROUTES.has(path))
    );
}

function findCatalogEntry(
    method: SeqMethod,
    path: string,
): SeqRouteCatalogEntry | undefined {
    return SEQ_ROUTE_CATALOG.find(
        (entry) => entry.method === method && entry.path === path,
    );
}

async function callCatalogRoute(
    method: SeqMethod,
    path: string,
    signal: AbortSignal,
    options?: {
        pathParams?: Record<string, string>;
        query?: Record<string, string | undefined>;
        body?: unknown;
        contentType?: string;
    },
): Promise<unknown> {
    const resolvedPath = resolvePathTemplate(path, options?.pathParams);
    return getSeqClient().request({
        method,
        path: resolvedPath,
        signal,
        query: options?.query,
        body: options?.body,
        contentType: options?.contentType,
    });
}

async function discoverLiveLinks(
    signal: AbortSignal,
): Promise<Array<{ source: string; name: string; route: string }>> {
    const root = (await getSeqClient().request({
        method: "GET",
        path: "",
        signal,
    })) as {
        Links?: Record<string, string>;
    };

    const links: Array<{ source: string; name: string; route: string }> = [];
    const rootLinks = root?.Links ?? {};

    for (const [name, route] of Object.entries(rootLinks)) {
        signal.throwIfAborted();
        if (links.length >= MAX_DISCOVERED_LINKS) {
            break;
        }

        if (typeof route !== "string") {
            continue;
        }
        links.push({ source: "api", name, route });

        if (!route.endsWith("/resources")) {
            continue;
        }

        try {
            const resourceDoc = (await getSeqClient().requestDiscoveredResource(
                route,
                signal,
            )) as { Links?: Record<string, string> };

            for (const [resourceName, resourceRoute] of Object.entries(
                resourceDoc?.Links ?? {},
            )) {
                if (links.length >= MAX_DISCOVERED_LINKS) {
                    break;
                }

                if (typeof resourceRoute === "string") {
                    links.push({
                        source: route,
                        name: resourceName,
                        route: resourceRoute,
                    });
                }
            }
        } catch {
            signal.throwIfAborted();
            // Continue discovery even when some resources are restricted by permissions.
        }
    }

    return links;
}

function callOwnershipScopedListRoute(
    path: string,
    signal: AbortSignal,
): Promise<unknown> {
    return callCatalogRoute("GET", path, signal, {
        query: OWNERSHIP_SCOPED_LIST_QUERY,
    });
}

const TRACE_LEVEL_ALIASES = [
    "Trace",
    "TRACE",
    "trace",
    "TRC",
    "trc",
    "Verbose",
    "VERBOSE",
    "verbose",
    "VRB",
    "vrb",
];
const DEBUG_LEVEL_ALIASES = [
    "Debug",
    "DEBUG",
    "debug",
    "DBG",
    "dbg",
    "DBUG",
    "dbug",
];
const INFORMATION_LEVEL_ALIASES = [
    "Information",
    "INFO",
    "Info",
    "info",
    "INF",
    "inf",
];
const WARNING_LEVEL_ALIASES = ["Warning", "WARN", "Warn", "warn", "WRN", "wrn"];
const ERROR_LEVEL_ALIASES = ["Error", "ERROR", "error", "ERR", "err"];
const FATAL_LEVEL_ALIASES = [
    "Fatal",
    "FATAL",
    "fatal",
    "FTL",
    "ftl",
    "Critical",
    "CRITICAL",
    "critical",
    "Crit",
    "CRIT",
    "crit",
];

const LOG_LEVEL_ALIASES = new Map<string, string[]>([
    ["trace", TRACE_LEVEL_ALIASES],
    ["trc", TRACE_LEVEL_ALIASES],
    ["verbose", TRACE_LEVEL_ALIASES],
    ["vrb", TRACE_LEVEL_ALIASES],
    ["debug", DEBUG_LEVEL_ALIASES],
    ["dbg", DEBUG_LEVEL_ALIASES],
    ["dbug", DEBUG_LEVEL_ALIASES],
    ["information", INFORMATION_LEVEL_ALIASES],
    ["info", INFORMATION_LEVEL_ALIASES],
    ["inf", INFORMATION_LEVEL_ALIASES],
    ["warning", WARNING_LEVEL_ALIASES],
    ["warn", WARNING_LEVEL_ALIASES],
    ["wrn", WARNING_LEVEL_ALIASES],
    ["error", ERROR_LEVEL_ALIASES],
    ["err", ERROR_LEVEL_ALIASES],
    ["fatal", FATAL_LEVEL_ALIASES],
    ["ftl", FATAL_LEVEL_ALIASES],
    ["critical", FATAL_LEVEL_ALIASES],
    ["crit", FATAL_LEVEL_ALIASES],
]);

function expandCommonLevelAliases(
    filter: string | undefined,
): string | undefined {
    if (filter === undefined) {
        return undefined;
    }

    return filter.replace(
        /@Level\s*=\s*(['"])([^'"]+)\1/gi,
        (match, _, level) => {
            const aliases = LOG_LEVEL_ALIASES.get(String(level).toLowerCase());
            if (aliases === undefined) {
                return match;
            }

            const comparisons = aliases.map((alias) => `@Level = '${alias}'`);
            return `(${comparisons.join(" or ")})`;
        },
    );
}

const STARTER_TOOL_NAMES = [
    "seq_starter_overview",
    "seq_starter_events_search",
    "seq_starter_event_by_id",
    "seq_starter_data_query",
    "seq_starter_signals_list",
    "seq_starter_signal_by_id",
    "seq_starter_dashboards_list",
    "seq_starter_alerts_list",
    "seq_starter_events_stream",
] as const;

const AGENT_GUIDE = Object.freeze({
    purpose:
        "Query and inspect a user-owned Datalust Seq instance through bounded MCP tools. Prefer read-focused starter tools before using the generic route invoker.",
    recommendedProcess: [
        "Call seq_connection_test first when connectivity, auth, or Seq URL shape is unknown.",
        "Use seq_starter_overview to learn the current user, diagnostics status, signals, and workspaces.",
        "Use seq_starter_events_search for log/event retrieval by Seq filter, signal, count, and UTC time range.",
        "Use seq_starter_data_query for Seq SQL-style q queries and aggregations.",
        "Use seq_starter_events_stream when you expect new events to arrive during a short live capture.",
        "Use seq_api_catalog to find an enabled route template before seq_api_request. Continue with nextOffset when present.",
        "Use seq_api_request only with enabled routes and explicit method/path/pathParams/query/body values.",
    ],
    toolSelection: {
        serverLifetime:
            "seq_server_ttl reports remaining idle lifetime without extending it; seq_server_keep_alive resets it without contacting Seq. The default idle timeout is 15 minutes.",
        troubleshooting:
            "seq_connection_test, then seq_starter_overview, then seq_starter_events_search.",
        eventSearch:
            "Use seq_starter_events_search for historical events and seq_starter_event_by_id for a known event ID.",
        aggregation:
            "Use seq_starter_data_query for SQL-style projection and aggregation. The count caps returned rows across all time slices and series.",
        liveCapture:
            "Use seq_starter_events_stream for events arriving after the WebSocket opens. One call returns up to 100 events after the wait, at the cap, or on a clean close. An empty array is a valid result.",
        routeDiscovery:
            "seq_api_catalog for documented routes; seq_api_live_links for routes advertised by the target Seq instance.",
        advancedApi:
            "seq_api_request for official cataloged routes; generated seq_<verb>_<route> tools are direct route aliases.",
    },
    queryWindow:
        "Event search and data queries default to the last hour. Supply ISO 8601 UTC bounds for the incident window, with an inclusive start, exclusive end, and a maximum span of seven days.",
    resultHandling:
        "Tool payloads are JSON in MCP text content. If a historical query returns truncated: true, narrow the filter or time range, or lower the count. Each live capture sees only new arrivals. To look for stored events from a truncated live capture, search using the capture's approximate UTC bounds. Check isError and any remediation on failures.",
    examples: [
        {
            task: "Find recent errors",
            tool: "seq_starter_events_search",
            arguments: {
                filter: "@Level = 'Error'",
                count: 50,
                render: true,
            },
        },
        {
            task: "Count events over a time range",
            tool: "seq_starter_data_query",
            arguments: {
                q: "select count(*) as Count from stream",
                fromDateUtc: "2026-05-11T00:00:00Z",
                toDateUtc: "2026-05-11T01:00:00Z",
                count: 100,
            },
        },
        {
            task: "Call a specific documented route",
            tool: "seq_api_request",
            arguments: {
                method: "GET",
                path: "api/events/{id}",
                pathParams: {
                    id: "event-123",
                },
                query: {
                    render: "true",
                },
            },
        },
    ],
    safetyLimits: {
        maxEventOrQueryCount: 500,
        maxQueryEntries: MAX_QUERY_ENTRIES,
        maxPathParamEntries: MAX_PATH_PARAM_ENTRIES,
        maxStringValueLength: MAX_STRING_VALUE_LENGTH,
        maxRouteTemplateLength: MAX_ROUTE_TEMPLATE_LENGTH,
        maxResolvedPathLength: MAX_RESOLVED_PATH_LENGTH,
    },
});

server.tool(
    "seq_agent_guide",
    "Start here for Seq MCP tool selection, example calls, query limits, and response handling. Returns guidance without contacting Seq.",
    {},
    async () => {
        return okResult({
            ...AGENT_GUIDE,
            starterTools: STARTER_TOOL_NAMES,
            genericTools: [
                "seq_api_catalog",
                "seq_api_live_links",
                "seq_api_request",
                "seq_<verb>_<route>",
            ],
        });
    },
);

server.tool(
    "seq_starter_overview",
    "Inspect the Seq API root, current user, diagnostics status, and visible shared and personal signals and workspaces. An unavailable section includes its own reason.",
    {},
    async (_, { signal }) => {
        return withGracefulErrors("seq_starter_overview", async () => {
            const calls = await Promise.allSettled([
                callCatalogRoute("GET", "api", signal),
                callCatalogRoute("GET", "api/users/current", signal),
                callCatalogRoute("GET", "api/diagnostics/status", signal),
                callOwnershipScopedListRoute("api/signals", signal),
                callOwnershipScopedListRoute("api/workspaces", signal),
            ]);

            const valueOrError = (
                result: PromiseSettledResult<unknown>,
            ): unknown => {
                if (result.status === "fulfilled") {
                    return result.value;
                }

                return {
                    unavailable: true,
                    reason:
                        result.reason instanceof Error
                            ? result.reason.message
                            : String(result.reason),
                };
            };

            return {
                api: valueOrError(calls[0]),
                currentUser: valueOrError(calls[1]),
                diagnosticsStatus: valueOrError(calls[2]),
                signals: valueOrError(calls[3]),
                workspaces: valueOrError(calls[4]),
            };
        });
    },
);

server.tool(
    "seq_starter_events_search",
    "Retrieve historical Seq events with an optional Seq filter and signal. Defaults to 50 events from the last hour. Use an explicit UTC interval of up to seven days for a known incident.",
    {
        filter: constrainedStringSchema
            .optional()
            .describe(
                "Seq filter expression, for example @Level = 'Error' or RequestPath like '/api%'. Quoted @Level equality checks expand common severity aliases.",
            ),
        signal: constrainedStringSchema
            .optional()
            .describe("Seq signal ID or name to scope the event search."),
        count: z
            .number()
            .int()
            .min(1)
            .max(500)
            .optional()
            .default(50)
            .describe("Maximum events to return, from 1 to 500. Default 50."),
        ...queryWindowSchema,
        render: renderMessageSchema,
    },
    async (
        { filter, signal, count, fromDateUtc, toDateUtc, render },
        { signal: requestSignal },
    ) => {
        const route = findCatalogEntry("GET", "api/events");
        return withGracefulErrors(
            "seq_starter_events_search",
            async () =>
                callCatalogRoute("GET", "api/events", requestSignal, {
                    query: {
                        filter: expandCommonLevelAliases(filter),
                        signal,
                        count: String(count),
                        ...resolveQueryWindow(
                            fromDateUtc,
                            toDateUtc,
                            undefined,
                            "api/events",
                        ),
                        render: String(render),
                    },
                }),
            route?.permission,
        );
    },
);

server.tool(
    "seq_starter_event_by_id",
    "Fetch the full Seq event for a known event ID. Set render to true to include rendered message text.",
    {
        id: constrainedStringSchema.describe(
            "Seq event ID from an event search or capture.",
        ),
        render: renderMessageSchema,
    },
    async ({ id, render }, { signal }) => {
        const route = findCatalogEntry("GET", "api/events/{id}");
        return withGracefulErrors(
            "seq_starter_event_by_id",
            async () =>
                callCatalogRoute("GET", "api/events/{id}", signal, {
                    pathParams: { id },
                    query: { render: String(render) },
                }),
            route?.permission,
        );
    },
);

server.tool(
    "seq_starter_data_query",
    "Run a SQL-style Seq q query to count, group, or project historical events. Defaults to the last hour and up to 100 returned rows. RowsTruncated is true when the row cap is applied.",
    {
        q: constrainedStringSchema.describe(
            "Seq q query, up to 2,048 characters, for example select count(*) as Count from stream.",
        ),
        signalId: constrainedStringSchema
            .optional()
            .describe("Seq signal ID to scope the query."),
        ...queryWindowSchema,
        count: z
            .number()
            .int()
            .min(1)
            .max(500)
            .optional()
            .default(100)
            .describe(
                "Maximum rows returned across flat results, time slices, and series, from 1 to 500. Default 100. This cap is applied after Seq runs the query.",
            ),
        usePost: z
            .boolean()
            .optional()
            .default(false)
            .describe(
                "Set true to use POST for the read-only query. Default false uses GET. Both send q as a query parameter.",
            ),
    },
    async (
        { q, signalId, fromDateUtc, toDateUtc, count, usePost },
        { signal },
    ) => {
        const method: SeqMethod = usePost ? "POST" : "GET";
        const route = findCatalogEntry(method, "api/data");

        return withGracefulErrors(
            "seq_starter_data_query",
            async () => {
                const range = resolveQueryWindow(
                    fromDateUtc,
                    toDateUtc,
                    undefined,
                    "api/data",
                );
                const response = await callCatalogRoute(
                    method,
                    "api/data",
                    signal,
                    {
                        query: {
                            q,
                            signal: signalId,
                            rangeStartUtc: range.fromDateUtc,
                            rangeEndUtc: range.toDateUtc,
                        },
                        body: usePost ? {} : undefined,
                    },
                );
                return limitQueryResult(response, count);
            },
            route?.permission,
        );
    },
);

server.tool(
    "seq_starter_signals_list",
    "List visible shared and personal Seq signals. Use an ID to scope a data query, or an ID or name to scope an event search or live capture.",
    {},
    async (_, { signal }) => {
        const route = findCatalogEntry("GET", "api/signals");
        return withGracefulErrors(
            "seq_starter_signals_list",
            async () => callOwnershipScopedListRoute("api/signals", signal),
            route?.permission,
        );
    },
);

server.tool(
    "seq_starter_signal_by_id",
    "Fetch a Seq signal definition when you know its ID. Use seq_starter_signals_list to find IDs.",
    {
        id: constrainedStringSchema.describe("Seq signal ID."),
    },
    async ({ id }, { signal }) => {
        const route = findCatalogEntry("GET", "api/signals/{id}");
        return withGracefulErrors(
            "seq_starter_signal_by_id",
            async () =>
                callCatalogRoute("GET", "api/signals/{id}", signal, {
                    pathParams: { id },
                }),
            route?.permission,
        );
    },
);

server.tool(
    "seq_starter_dashboards_list",
    "List shared and personal Seq dashboards visible to the configured API key.",
    {},
    async (_, { signal }) => {
        const route = findCatalogEntry("GET", "api/dashboards");
        return withGracefulErrors(
            "seq_starter_dashboards_list",
            async () => callOwnershipScopedListRoute("api/dashboards", signal),
            route?.permission,
        );
    },
);

server.tool(
    "seq_starter_alerts_list",
    "List shared and personal Seq alerts visible to the configured API key.",
    {},
    async (_, { signal }) => {
        const route = findCatalogEntry("GET", "api/alerts");
        return withGracefulErrors(
            "seq_starter_alerts_list",
            async () => callOwnershipScopedListRoute("api/alerts", signal),
            route?.permission,
        );
    },
);

server.tool(
    "seq_starter_events_stream",
    `Capture up to ${MAX_STREAM_EVENTS} new Seq events over WebSocket in one call. Returns an events array when the wait ends, the cap is reached, or the stream closes cleanly. Use seq_starter_events_search for historical events.`,
    eventStreamInputSchema.shape,
    async (options, { signal }) =>
        withGracefulErrors(
            "seq_starter_events_stream",
            () => readEventStream(getConfig(), options, signal),
            findCatalogEntry("GET", EVENT_STREAM_PATH)?.permission,
        ),
);

server.tool(
    "seq_starter_help",
    "List the starter tools with workflow guidance and example calls. Returns guidance without contacting Seq.",
    {},
    async () => {
        return okResult({
            starterTools: STARTER_TOOL_NAMES,
            recommendedProcess: AGENT_GUIDE.recommendedProcess,
            toolSelection: AGENT_GUIDE.toolSelection,
            examples: AGENT_GUIDE.examples,
            note: "Use seq_api_catalog to find enabled routes for seq_api_request.",
        });
    },
);

server.tool(
    "seq_connection_test",
    "Diagnose Seq reachability, health, and API-key access before querying. Inspect authentication.status and authentication.readAccess even when Seq is reachable. Failed probes or unverified authentication set isError.",
    {
        includeApiInfo: z
            .boolean()
            .optional()
            .default(true)
            .describe(
                "Fetch the Seq API root document as an additional probe. Default true.",
            ),
    },
    async ({ includeApiInfo }, { signal }) => {
        const { result, isError } = await runConnectionTest(
            getSeqClient(),
            includeApiInfo,
            signal,
        );
        return okResult(result, isError);
    },
);

server.tool(
    "seq_api_catalog",
    "Search documented Seq routes by method, permission, or text. Entries include an enabled flag for the current mutation policy. Pass nextOffset as offset with the same filters to continue until nextOffset is null.",
    {
        method: z
            .enum(["GET", "POST", "PUT", "PATCH", "DELETE"])
            .optional()
            .describe("Exact HTTP method filter."),
        permission: z
            .string()
            .optional()
            .describe(
                "Case-insensitive exact Seq permission label, for example Public, Read, or System.",
            ),
        search: z
            .string()
            .optional()
            .describe(
                "Case-insensitive text search across route, permission, requirements, and notes.",
            ),
        includeNotes: z
            .boolean()
            .optional()
            .default(false)
            .describe("Include catalog notes in results. Default false."),
        offset: z
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER)
            .default(0)
            .describe(
                "Start position in the filtered catalog. Default 0. For subsequent pages, use nextOffset from the previous result.",
            ),
        limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .default(25)
            .describe(
                "Maximum entries per page, from 1 to 50. Default 25. The output size limit may shorten a page.",
            ),
    },
    async ({ method, permission, search, includeNotes, offset, limit }) => {
        const { seqAllowMutations } = getConfig();
        const filtered = SEQ_ROUTE_CATALOG.filter((entry) => {
            if (method && entry.method !== method) {
                return false;
            }

            if (
                permission &&
                entry.permission.toLowerCase() !== permission.toLowerCase()
            ) {
                return false;
            }

            if (search) {
                const needle = search.toLowerCase();
                const haystack =
                    `${entry.path} ${entry.permission} ${entry.additional} ${entry.notes}`.toLowerCase();
                if (!haystack.includes(needle)) {
                    return false;
                }
            }

            return true;
        }).map((entry) => ({
            path: entry.path,
            method: entry.method,
            permission: entry.permission,
            additional: entry.additional,
            notes: includeNotes ? entry.notes : undefined,
            enabled: seqAllowMutations || isReadOnlyRoute(entry),
        }));

        return okResult(paginateJsonEntries(filtered, offset, limit));
    },
);

server.tool(
    "seq_api_live_links",
    `Inspect links advertised by this Seq instance's API root and accessible resource documents. Discovery stops at ${MAX_DISCOVERED_LINKS} links before filtering. Use seq_api_catalog for the supported invocation templates.`,
    {
        sourceFilter: z
            .string()
            .optional()
            .describe(
                "Case-insensitive substring of the link's source route, for example api/events/resources.",
            ),
    },
    async ({ sourceFilter }, { signal }) => {
        return withGracefulErrors("seq_api_live_links", async () => {
            const links = await discoverLiveLinks(signal);
            const filtered = sourceFilter
                ? links.filter((l) =>
                      l.source
                          .toLowerCase()
                          .includes(sourceFilter.toLowerCase()),
                  )
                : links;

            return {
                total: filtered.length,
                links: filtered,
            };
        });
    },
);

server.tool(
    "seq_api_request",
    "Call a documented Seq route when the starter tools do not cover the task. Use seq_api_catalog to find enabled routes and required permissions. Returns route metadata and the Seq response. State-changing routes require server opt-in.",
    {
        method: z
            .enum(["GET", "POST", "PUT", "PATCH", "DELETE"])
            .describe("HTTP method matching an entry from seq_api_catalog."),
        path: z
            .string()
            .min(1)
            .max(MAX_ROUTE_TEMPLATE_LENGTH)
            .describe(
                "Exact route template from seq_api_catalog, for example api/events/{id}. Copy it without a leading slash and pass placeholder values in pathParams.",
            ),
        pathParams: pathParamsSchema,
        query: querySchema,
        body: bodySchema,
        contentType: contentTypeSchema,
    },
    async ({ method, path, ...args }, { signal }) => {
        const route = findCatalogEntry(method, path);

        return withGracefulErrors(
            "seq_api_request",
            async () =>
                invokeCatalogEntry(
                    route ?? getCatalogEntryOrThrow(method, path),
                    args,
                    signal,
                ),
            route?.permission,
        );
    },
);

async function invokeCatalogEntry(
    entry: SeqRouteCatalogEntry,
    args: {
        pathParams?: Record<string, string>;
        query?: Record<string, string>;
        body?: unknown;
        contentType?: string;
    },
    signal: AbortSignal,
) {
    if (!getConfig().seqAllowMutations && !isReadOnlyRoute(entry)) {
        throw new SeqRequestValidationError(
            entry.path,
            "This route can change Seq state and requires SEQ_ALLOW_MUTATIONS=true on the server.",
        );
    }

    const { pathParams, query, body, contentType } = args;
    ensureRecordWithinLimit("pathParams", pathParams, MAX_PATH_PARAM_ENTRIES);
    ensureRecordWithinLimit("query", query, MAX_QUERY_ENTRIES);
    const resolvedPath = resolvePathTemplate(entry.path, pathParams);
    const response =
        entry.path === EVENT_STREAM_PATH && entry.method === "GET"
            ? await readCatalogEventStream(query, body, contentType, signal)
            : await getSeqClient().request({
                  method: entry.method,
                  path: resolvedPath,
                  query,
                  body,
                  contentType,
                  signal,
              });

    return {
        route: entry.path,
        resolvedPath,
        method: entry.method,
        permission: entry.permission,
        response,
    };
}

function readCatalogEventStream(
    query: Record<string, string> = {},
    body: unknown,
    contentType: string | undefined,
    signal: AbortSignal,
) {
    if (body !== undefined || contentType !== undefined) {
        throw new SeqRequestValidationError(
            EVENT_STREAM_PATH,
            "The event stream does not accept a body or content type.",
        );
    }
    const { wait, render, ...options } = query;
    const parsed = eventStreamInputSchema.safeParse({
        ...options,
        wait:
            wait === undefined
                ? undefined
                : /^\d+$/.test(wait)
                  ? Number(wait)
                  : NaN,
        render: render === "true" ? true : render === "false" ? false : render,
    });
    if (!parsed.success) {
        throw new SeqRequestValidationError(
            EVENT_STREAM_PATH,
            `Use filter, signal, wait (0–${MAX_STREAM_WAIT_SECONDS} seconds), and render (true/false) as the event stream query options.`,
        );
    }
    return readEventStream(getConfig(), parsed.data, signal);
}

function registerCatalogAliases(allowMutations: boolean): void {
    const seenToolNames = new Set<string>();
    for (const entry of SEQ_ROUTE_CATALOG) {
        if (!allowMutations && !isReadOnlyRoute(entry)) {
            continue;
        }
        const toolName = `seq_${entry.method.toLowerCase()}_${slugify(entry.path)}`;
        if (seenToolNames.has(toolName)) {
            continue;
        }
        seenToolNames.add(toolName);

        const streamGuidance =
            entry.method === "GET" && entry.path === EVENT_STREAM_PATH
                ? ` Captures up to ${MAX_STREAM_EVENTS} newly arriving events via WebSocket. Use query.filter, query.signal, query.wait (0–${MAX_STREAM_WAIT_SECONDS} seconds, default ${DEFAULT_STREAM_WAIT_SECONDS}), or query.render ('true' or 'false'). Pass query values as strings and omit body and contentType.`
                : "";
        server.tool(
            toolName,
            `Direct Seq ${entry.method} route alias for '${entry.path}'. Permission: ${entry.permission || "unknown"}.${entry.additional ? ` ${entry.additional}` : ""}${streamGuidance}`,
            {
                pathParams: pathParamsSchema,
                query: querySchema,
                body: bodySchema,
                contentType: contentTypeSchema,
            },
            async (args, { signal }) =>
                withGracefulErrors(
                    toolName,
                    async () => ({
                        ...(await invokeCatalogEntry(entry, args, signal)),
                        additionalRequirements: entry.additional,
                    }),
                    entry.permission,
                ),
        );
    }
}

async function start(): Promise<void> {
    registerCatalogAliases(getConfig().seqAllowMutations);
    getSeqClient();
    idleLifetime = new IdleLifetime(loadIdleTimeoutMs(), () => {
        process.stderr.write(
            "mcp-seq-otlp idle timeout reached; shutting down.\n",
        );
        // Exit after transport cleanup even if an outstanding Seq request holds a socket.
        void shutdown()
            .then(() => process.exit(0))
            .catch((error: unknown) => {
                writeFatalError("mcp-seq-otlp shutdown error", error, () =>
                    process.exit(1),
                );
            });
    });
    const transport = new StdioServerTransport();
    // The SDK preserves this callback when it installs its protocol handler.
    transport.onmessage = (message) => {
        if (
            "id" in message &&
            "method" in message &&
            !(
                message.method === "tools/call" &&
                message.params?.name === "seq_server_ttl"
            )
        ) {
            idleLifetime?.reset();
        }
    };
    await server.connect(transport);
}

async function shutdown(exitCode = 0): Promise<void> {
    if (!shutdownPromise) {
        shutdownPromise = (async () => {
            idleLifetime?.stop();
            await server.close();
            process.stdin.pause();
            process.stdin.destroy();
            process.exitCode = exitCode;
        })();
    }

    return shutdownPromise;
}

function writeFatalError(
    prefix: string,
    error: unknown,
    onWritten?: () => void,
): void {
    const message =
        error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${prefix}: ${message}\n`, onWritten);
}

function requestShutdown(): void {
    void shutdown().catch((error: unknown) => {
        writeFatalError("mcp-seq-otlp shutdown error", error, () => {
            process.exit(1);
        });
    });
}

process.stdin.once("end", requestShutdown);
process.once("SIGTERM", requestShutdown);
process.once("SIGINT", requestShutdown);

process.on("uncaughtException", (error: Error) => {
    writeFatalError("mcp-seq-otlp uncaught exception", error, () => {
        process.exit(1);
    });
});

process.on("unhandledRejection", (reason: unknown) => {
    writeFatalError("mcp-seq-otlp unhandled rejection", reason, () => {
        process.exit(1);
    });
});

start().catch((error: unknown) => {
    writeFatalError("mcp-seq-otlp startup error", error, () => {
        process.exit(1);
    });
});
