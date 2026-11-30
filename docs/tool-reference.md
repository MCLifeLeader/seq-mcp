# MCP Tool Reference

Use the MCP tools below through normal MCP tool discovery and invocation. Begin with
`seq_agent_guide` when available; it returns compact, current guidance from the running
server. Tool calls access only the Seq instance configured by `SEQ_URL` and
`SEQ_API_KEY`.

## Connection and orientation

| Tool                   | Arguments                                           | Use and behavior                                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seq_agent_guide`      | None                                                | Get tool-selection rules, safe workflows, examples, and limits before choosing a query tool.                                                                                                          |
| `seq_connection_test`  | `includeApiInfo` (optional boolean, default `true`) | Check configured Seq reachability, `/health`, and API-key authentication/read access separately. Use this first when connection, URL, or permissions are uncertain.                                   |
| `seq_starter_help`     | None                                                | List the compact starter aliases when tool discovery needs a quick index.                                                                                                                             |
| `seq_starter_overview` | None                                                | Get a quick summary of API info, current user, diagnostics status, visible signals, and workspaces. A failed section is returned with `unavailable` and a reason; other sections can still be useful. |

## Search and retrieve events

| Tool                        | Arguments                                                                                                                                                                                           | Use and behavior                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seq_starter_events_search` | `filter` (optional Seq filter); `signal` (optional signal ID/name); `count` (1–500, default 50); `fromDateUtc`, `toDateUtc` (optional UTC timestamps); `render` (optional boolean, default `false`) | Search stored events. Use both UTC bounds for a known interval; the default interval is the last hour. With only an end, the start is one hour earlier. With only a start, the end is at most one hour later and never later than now. The start is inclusive, the end exclusive, and intervals are limited to seven days. A successful empty result means no visible matches for that query/window; it does not mean Seq is unreachable. |
| `seq_starter_event_by_id`   | `id` (required event ID); `render` (optional boolean, default `false`)                                                                                                                              | Retrieve one known event. Search first if the event ID is unknown.                                                                                                                                                                                                                                                                                                                                                                        |
| `seq_starter_events_stream` | `filter` (optional Seq filter); `signal` (optional signal ID/name); `wait` (integer 0–30 seconds, default 5); `render` (optional boolean, default `false`)                                          | Capture newly arriving events from the WebSocket stream, up to 100. This does not replay stored history. The wait begins after the stream handshake; `wait: 0` only checks the connection and returns an empty capture. An empty capture is valid when no matching event arrives.                                                                                                                                                         |

## Run Seq queries and discover saved resources

| Tool                          | Arguments                                                                                                                                                                                             | Use and behavior                                                                                                                                                                                                                                                                                                           |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seq_starter_data_query`      | `q` (required Seq query, 1–2048 characters); `signalId` (optional); `fromDateUtc`, `toDateUtc` (optional UTC timestamps); `count` (1–500, default 100); `usePost` (optional boolean, default `false`) | Run a Seq `q` query. Use both UTC bounds when the intended period matters; window defaults and validation match event search. `count` caps returned rows across flat rows, slices, and series; check `RowsTruncated` for omitted results. `usePost` changes the HTTP method, while the query remains in the `q` parameter. |
| `seq_starter_signals_list`    | None                                                                                                                                                                                                  | List shared and personal signals visible to the configured API key. Use to discover signal IDs/names before filtering.                                                                                                                                                                                                     |
| `seq_starter_signal_by_id`    | `id` (required signal ID)                                                                                                                                                                             | Retrieve one known signal.                                                                                                                                                                                                                                                                                                 |
| `seq_starter_dashboards_list` | None                                                                                                                                                                                                  | List shared and personal dashboards visible to the configured API key.                                                                                                                                                                                                                                                     |
| `seq_starter_alerts_list`     | None                                                                                                                                                                                                  | List shared and personal alerts visible to the configured API key.                                                                                                                                                                                                                                                         |

## Explore or call the Seq HTTP API

| Tool                 | Arguments                                                                                                             | Use and behavior                                                                                                                                                                                                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seq_api_catalog`    | `method`, `permission`, `search`, `includeNotes` (optional filters); `offset` (default 0); `limit` (1–50, default 25) | Search the server's official route catalog before using an advanced endpoint. Results include method, permission, and whether the route is enabled. Pass returned `nextOffset` as `offset` to continue.                                                                                            |
| `seq_api_live_links` | `sourceFilter` (optional)                                                                                             | Discover live `name -> route` links from the configured Seq instance. Use when an API response contains related-resource links that need resolving.                                                                                                                                                |
| `seq_api_request`    | `method` and `path` (required exact catalog route template); optional `pathParams`, `query`, `body`, `contentType`    | Call a cataloged route when no focused starter tool fits. Use `seq_api_catalog` first; supply path parameters separately and query values as strings. Read-only routes are available by default. Mutating routes require server-side `SEQ_ALLOW_MUTATIONS=true` and the API key's Seq permissions. |
| `seq_<verb>_<route>` | Optional `pathParams`, `query`, `body`, `contentType`                                                                 | Generated aliases fix the method and route. Supply values supported by that route. Alias availability depends on server configuration.                                                                                                                                                             |

For a raw request body, pass a string as `body` and set `contentType` to the
non-JSON media type required by the route. The default `application/json`
serializes the string as a JSON value.

## Server lifetime

| Tool                    | Arguments | Use and behavior                                                              |
| ----------------------- | --------- | ----------------------------------------------------------------------------- |
| `seq_server_ttl`        | None      | Read the configured idle timeout and remaining lifetime without extending it. |
| `seq_server_keep_alive` | None      | Reset the idle timer without making a request to Seq.                         |

## Reliable query workflow

1. If the target or credentials are uncertain, call `seq_connection_test`.
2. Choose `seq_starter_events_search` for matching individual events, or
   `seq_starter_data_query` for aggregation and projections.
3. For any intended period, provide **both** `fromDateUtc` and `toDateUtc` in UTC.
   A Seq UI URL fragment such as `#/events?range=1d` does not set MCP query bounds.
4. If a stored search is empty, check the time interval, filter, signal, and API key's
   visible data before treating it as an outage. For new arrivals, use the stream tool;
   it does not backfill history.
5. Keep counts bounded. If a historical result reports truncation, narrow the
   interval or filter, or reduce the count. A second live capture observes new
   arrivals. To recover stored events from the original capture, search with both
   UTC bounds for that interval.

For advanced routes, inspect `seq_api_catalog` and the official [Seq HTTP API
endpoint table](https://datalust.co/docs/server-http-api). Configure `SEQ_URL` with
the HTTP(S) server/API base URL only, without a UI path, query string, or fragment.
