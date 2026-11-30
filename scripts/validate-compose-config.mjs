import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const forwardedSettings = [
    "SEQ_TIMEOUT_MS",
    "SEQ_MAX_REQUEST_BYTES",
    "SEQ_MAX_RESPONSE_BYTES",
    "SEQ_ALLOW_MUTATIONS",
];

function resolveComposeEnvironment(overrides = {}) {
    const env = { ...process.env };
    for (const setting of forwardedSettings) {
        delete env[setting];
    }
    delete env.COMPOSE_ENV_FILES;
    Object.assign(env, {
        COMPOSE_DISABLE_ENV_FILE: "1",
        SEQ_URL: "http://127.0.0.1:10150",
        SEQ_API_KEY: "compose-config-placeholder",
        ...overrides,
    });

    const result = spawnSync(
        "docker",
        ["compose", "-f", "compose.mcp.yaml", "config", "--format", "json"],
        { encoding: "utf8", env },
    );
    assert.equal(
        result.status,
        0,
        `docker compose config failed: ${result.stderr || result.error || "unknown error"}`,
    );

    const config = JSON.parse(result.stdout);
    return config.services["seq-otlp-mcp"].environment;
}

const defaults = resolveComposeEnvironment();
assert.equal(defaults.SEQ_TIMEOUT_MS, "30000");
assert.equal(defaults.SEQ_MAX_REQUEST_BYTES, "262144");
assert.equal(defaults.SEQ_MAX_RESPONSE_BYTES, "1048576");
assert.equal(defaults.SEQ_ALLOW_MUTATIONS, "false");

const overrides = resolveComposeEnvironment({
    SEQ_TIMEOUT_MS: "45000",
    SEQ_MAX_REQUEST_BYTES: "65536",
    SEQ_MAX_RESPONSE_BYTES: "2097152",
    SEQ_ALLOW_MUTATIONS: "true",
});
assert.equal(overrides.SEQ_TIMEOUT_MS, "45000");
assert.equal(overrides.SEQ_MAX_REQUEST_BYTES, "65536");
assert.equal(overrides.SEQ_MAX_RESPONSE_BYTES, "2097152");
assert.equal(overrides.SEQ_ALLOW_MUTATIONS, "true");

console.log("Compose config defaults and overrides validated.");
