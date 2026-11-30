# Agent Workflows

This MCP server is designed for AI agents that need safe, bounded access to a
user-owned Datalust Seq instance.

## Start Here

Agents should use this order unless the user asks for a specific route:

1. Call `seq_agent_guide` to learn the tool selection rules, examples, and limits.
2. Call `seq_connection_test` when connection or authentication status is unknown.
3. Call `seq_starter_overview` to understand the current user, diagnostics status, signals, and workspaces.
4. Use a `seq_starter_*` tool for common read workflows.
5. Use `seq_api_catalog` before `seq_api_request` for advanced routes.

See the [MCP Tool Reference](tool-reference.md) for every curated tool's arguments,
defaults, results, and selection guidance.

## Common Tasks

The server shuts down after 15 minutes without an MCP request by default
(`MCP_IDLE_TIMEOUT_MS` configures this). Use `seq_server_ttl` to read
`idleTimeoutMs` and `remainingMs` without extending the lifetime. Use
`seq_server_keep_alive` to reset the timer without querying Seq. Other MCP
requests, including ping and discovery, reset it. Once it expires, start a new
server/container to reconnect. Launch containers with `--rm` for automatic removal.

| Task                          | Preferred tool                                           | Notes                                                                  |
| ----------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------- |
| Verify configuration          | `seq_connection_test`                                    | Reports resolved API and health URLs.                                  |
| Get a quick Seq summary       | `seq_starter_overview`                                   | Uses safe read-only endpoints and scoped list requests.                |
| Search logs/events            | `seq_starter_events_search`                              | Supports filter, signal, UTC time range, count, and rendered messages. |
| Fetch one event               | `seq_starter_event_by_id`                                | Use after an event id is known.                                        |
| Run an aggregate query        | `seq_starter_data_query`                                 | Use `q`, `count`, and UTC time bounds when possible.                   |
| Discover signals              | `seq_starter_signals_list`                               | Returns shared and personal signals visible to the API key.            |
| Discover dashboards or alerts | `seq_starter_dashboards_list`, `seq_starter_alerts_list` | Returns shared and personal resources visible to the API key.          |
| Discover API routes           | `seq_api_catalog`                                        | Search by method, permission, route family, or notes.                  |
| Call an advanced route        | `seq_api_request`                                        | Only accepts official cataloged route templates.                       |

## Query Patterns

Recent errors:

```json
{
    "tool": "seq_starter_events_search",
    "arguments": {
        "filter": "@Level = 'Error'",
        "count": 50,
        "render": true
    }
}
```

Bounded aggregate query. Replace both example timestamps with the UTC bounds of
the requested interval. Use an aggregate for a total rather than counting events
in a capped search response.

```json
{
    "tool": "seq_starter_data_query",
    "arguments": {
        "q": "select count(*) as Count from stream",
        "fromDateUtc": "2026-11-29T19:00:00Z",
        "toDateUtc": "2026-11-30T19:00:00Z",
        "count": 100
    }
}
```

For OTLP log correlation, use `@TraceId` or `@SpanId` in a Seq filter if the
event carries that ID. Inspect a sample event before choosing a service filter:
Seq stores OTLP resource attributes under `@Resource`, separate from the event's
own properties. See [Datalust's OpenTelemetry log guide](https://datalust.co/docs/ingestion-with-opentelemetry).

Advanced route call:

```json
{
    "tool": "seq_api_request",
    "arguments": {
        "method": "GET",
        "path": "api/events/{id}",
        "pathParams": {
            "id": "event-123"
        },
        "query": {
            "render": "true"
        }
    }
}
```

## Guardrails

- Prefer starter tools for read workflows.
- Keep event and query counts at or below `500`.
- Provide UTC time windows for broad searches.
- For a specific interval, pass both `fromDateUtc` and `toDateUtc`. Event searches
  and SQL queries default to the last hour; supplying only one boundary derives the
  other within an hour. The Seq UI's `#/events?range=1d` fragment is not an MCP
  argument and does not affect the server-side query.
- `seq_starter_events_stream` captures only future arrivals after the WebSocket
  handshake. It does not backfill stored events; use `seq_starter_events_search` for
  history.
- Use least-privilege Seq API keys.
- Do not guess advanced paths; call `seq_api_catalog` first.
- Treat `Project`, `Organization`, and `System` routes as elevated operations.
