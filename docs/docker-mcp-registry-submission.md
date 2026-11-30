# Docker MCP Registry Submission Checklist

Use this checklist before opening a PR to `https://github.com/docker/mcp-registry`.

## Upstream References

- Add-server flow: https://github.com/docker/mcp-registry/blob/main/docs/add-server.md
- Server schema: https://github.com/docker/mcp-registry/blob/main/tools/json-schema/catalog.schema.json
- Tools schema: https://github.com/docker/mcp-registry/blob/main/tools/json-schema/tools.schema.json

## Files in This Repo Used for Submission

- `catalog/server.yaml`
- `catalog/tools.json`
- `catalog/docker-mcp-toolkit.yaml`
- `assets/seq-otlp-icon.svg`
- `README.md`
- `.dockerhub-readme.md`
- Wiki entry point: https://github.com/MCLifeLeader/seq-mcp/wiki

## Preflight (Required)

1. Confirm image is publicly pullable.
    - Example: `mcp/seq-otlp` (implicit latest) or a versioned tag.

2. Verify `catalog/server.yaml`.
    - `image` is correct and pullable.
    - `source` metadata (URL/ref/path) is correct.
    - `about.icon` points to a public stable URL.
    - `config.env`/`config.secrets` placeholders are accurate.

3. Verify `catalog/tools.json`.
    - Compare the curated tool names, descriptions, and input schemas with
      `tools/list` over stdio. The runtime also advertises generated route aliases
      according to its mutation setting.
    - Check that the `initialize` response includes server instructions and that
      `seq_agent_guide` explains explicit UTC bounds and when to use history,
      aggregation, or live capture.

4. Verify `catalog/docker-mcp-toolkit.yaml`.
    - Entry uses the pullable Docker image reference.
    - `SEQ_URL` is mapped as user configuration.
    - `SEQ_API_KEY` is mapped as a secret.
    - Raw README URL resolves without requiring GitHub HTML scraping.
    - Follow the [client discovery check](../README.md#verify-discovery) after
      connecting a client to the profile.

5. Validate this repo build and contract.
    - `npm run check`
    - `npm run build`
    - `./build-docker-image.ps1` or `./build-docker-image.sh`
    - Run a startup smoke test with required env vars.

6. Re-check upstream docs/schemas on submission day.
    - Registry requirements can change.

## PR Content Checklist

1. Add the server entry using current `docs/add-server.md` guidance.
2. Link to this repository and the public image.
3. Ensure icon and docs links resolve from public internet.
4. Include any required metadata updates requested by maintainers.
