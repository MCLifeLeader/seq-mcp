import {
    SeqHttpError,
    SeqNetworkError,
    SeqResponseTooLargeError,
    type SeqClient,
} from "./seq-client.js";

const DIAGNOSTICS_PATH = "api/diagnostics/status";
const AUTHENTICATION_SETTING_PATH =
    "api/settings/setting-isauthenticationenabled";

interface ProbeDiagnostic {
    httpStatus?: number;
    detail: string;
    remediation?: string[];
    responseBytes?: number;
    maxResponseBytes?: number;
}

const networkDiagnostics = {
    network: {
        detail: "The Seq request failed during network I/O.",
        remediation: [
            "Check SEQ_URL, network connectivity, DNS, and TLS settings.",
        ],
    },
    cancelled: { detail: "The Seq request was cancelled." },
    timeout: {
        detail: "The Seq request timed out.",
        remediation: ["Check Seq responsiveness and SEQ_TIMEOUT_MS."],
    },
    redirect: {
        detail: "Seq returned a redirect.",
        remediation: ["Configure SEQ_URL with the final destination."],
    },
} satisfies Record<SeqNetworkError["kind"], ProbeDiagnostic>;

function probeDiagnostic(error: unknown): ProbeDiagnostic {
    if (error instanceof SeqNetworkError) {
        return {
            ...networkDiagnostics[error.kind],
            httpStatus: error.httpStatus,
        };
    }
    if (error instanceof SeqResponseTooLargeError) {
        return {
            httpStatus: error.httpStatus,
            detail: "The Seq response exceeded the configured size limit.",
            remediation: [
                "Review SEQ_MAX_RESPONSE_BYTES for the expected response size.",
            ],
            responseBytes: error.responseBytes,
            maxResponseBytes: error.maxResponseBytes,
        };
    }
    if (error instanceof SeqHttpError) {
        return {
            httpStatus: error.status,
            detail: `Seq returned HTTP ${error.status}.`,
            remediation:
                error.status === 401
                    ? ["Verify SEQ_API_KEY and SEQ_URL."]
                    : error.status === 403
                      ? [
                            "Verify that the configured API key has Read permission.",
                        ]
                      : undefined,
        };
    }
    return { detail: "The Seq probe failed unexpectedly." };
}

function probeValue(probe: PromiseSettledResult<unknown>): unknown {
    return probe.status === "fulfilled"
        ? probe.value
        : { available: false, ...probeDiagnostic(probe.reason) };
}

function authenticationEnabled(value: unknown): boolean | undefined {
    if (
        value !== null &&
        typeof value === "object" &&
        "Name" in value &&
        value.Name === "IsAuthenticationEnabled" &&
        "Value" in value &&
        typeof value.Value === "boolean"
    ) {
        return value.Value;
    }
}

function isDiagnosticsStatus(value: unknown): boolean {
    return (
        value !== null &&
        typeof value === "object" &&
        "StatusMessages" in value &&
        Array.isArray(value.StatusMessages)
    );
}

function probeAuthentication(
    diagnostics: PromiseSettledResult<unknown>,
    setting: PromiseSettledResult<unknown>,
) {
    const enabled =
        setting.status === "fulfilled"
            ? authenticationEnabled(setting.value)
            : undefined;
    const base = {
        endpoint: DIAGNOSTICS_PATH,
        enabled,
        ...(setting.status === "rejected"
            ? {
                  setting: {
                      endpoint: AUTHENTICATION_SETTING_PATH,
                      ...probeDiagnostic(setting.reason),
                  },
              }
            : {}),
    };
    if (diagnostics.status === "rejected") {
        const failure = probeDiagnostic(diagnostics.reason);
        const denied = failure.httpStatus === 401 || failure.httpStatus === 403;
        return {
            ...base,
            status:
                failure.httpStatus === 401
                    ? "rejected"
                    : failure.httpStatus === 403
                      ? "insufficient_permissions"
                      : "unverified",
            readAccess: denied ? "denied" : "unverified",
            ...failure,
        };
    }
    if (!isDiagnosticsStatus(diagnostics.value)) {
        return {
            ...base,
            status: "unverified",
            readAccess: "unverified",
            detail: "The diagnostics probe did not return the expected Seq response.",
            remediation: [
                "Verify that SEQ_URL points directly to the Seq deployment.",
            ],
        };
    }
    if (setting.status === "rejected") {
        return {
            ...base,
            status: "unverified",
            readAccess: "allowed",
        };
    }
    if (enabled !== true) {
        return {
            ...base,
            status: "unverified",
            readAccess: "allowed",
            detail:
                enabled === false
                    ? "Seq authentication is disabled."
                    : "The authentication setting did not return the expected Seq response.",
        };
    }
    return { ...base, status: "verified", readAccess: "allowed" };
}

export async function runConnectionTest(
    client: SeqClient,
    includeApiInfo: boolean,
    signal?: AbortSignal,
) {
    const [health, diagnostics, setting, api] = await Promise.allSettled([
        client.getHealth(signal),
        client.request({ path: DIAGNOSTICS_PATH, signal }),
        client.request({ path: AUTHENTICATION_SETTING_PATH, signal }),
        includeApiInfo ? client.request({ path: "", signal }) : undefined,
    ]);
    const probes = includeApiInfo
        ? [health, diagnostics, setting, api]
        : [health, diagnostics, setting];
    const authentication = probeAuthentication(diagnostics, setting);
    return {
        result: {
            seqApiBase: client.getApiBaseUrl(),
            seqHealthUrl: client.getHealthUrl(),
            reachable: probes.some(
                (probe) =>
                    probe.status === "fulfilled" ||
                    probeDiagnostic(probe.reason).httpStatus !== undefined,
            ),
            health: probeValue(health),
            authentication,
            ...(includeApiInfo ? { api: probeValue(api) } : {}),
        },
        isError:
            authentication.status !== "verified" ||
            probes.some((probe) => probe.status === "rejected"),
    };
}
