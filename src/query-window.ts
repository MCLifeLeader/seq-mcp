import { SeqRequestValidationError } from "./seq-client.js";

export const DEFAULT_QUERY_WINDOW_HOURS = 1;
export const MAX_QUERY_WINDOW_DAYS = 7;

const HOUR_MS = 3_600_000;
const DEFAULT_WINDOW_MS = DEFAULT_QUERY_WINDOW_HOURS * HOUR_MS;
const MAX_WINDOW_MS = MAX_QUERY_WINDOW_DAYS * 24 * HOUR_MS;
const UTC_TIMESTAMP =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(?:Z|\+00:00)$/;

interface Instant {
    milliseconds: number;
    extraFraction: string;
}

function parseBound(value: string, name: string, endpoint: string): Instant {
    const match = UTC_TIMESTAMP.exec(value);
    if (match?.[0] === value && !value.startsWith("0000")) {
        const [, wholeSeconds, fraction = ""] = match;
        const milliseconds = Date.parse(
            `${wholeSeconds}.${fraction.slice(0, 3).padEnd(3, "0")}Z`,
        );
        if (
            Number.isFinite(milliseconds) &&
            new Date(milliseconds).toISOString().startsWith(wholeSeconds)
        ) {
            return {
                milliseconds,
                extraFraction: fraction.slice(3).padEnd(4, "0"),
            };
        }
    }
    throw new SeqRequestValidationError(
        endpoint,
        `${name} must be an ISO 8601 UTC timestamp, for example 2026-05-11T00:00:00Z.`,
    );
}

function compare(left: Instant, right: Instant): number {
    return (
        left.milliseconds - right.milliseconds ||
        Number(left.extraFraction) - Number(right.extraFraction)
    );
}

function add(instant: Instant, milliseconds: number): Instant {
    return { ...instant, milliseconds: instant.milliseconds + milliseconds };
}

function format(instant: Instant): string {
    const milliseconds = new Date(instant.milliseconds).toISOString();
    const extraFraction = instant.extraFraction.replace(/0+$/, "");
    return `${milliseconds.slice(0, -1)}${extraFraction}Z`;
}

export function resolveQueryWindow(
    fromDateUtc?: string,
    toDateUtc?: string,
    now = new Date(),
    endpoint = "query window",
): { fromDateUtc: string; toDateUtc: string } {
    const current = { milliseconds: now.getTime(), extraFraction: "0000" };
    const requestedFrom =
        fromDateUtc === undefined
            ? undefined
            : parseBound(fromDateUtc, "fromDateUtc", endpoint);
    const requestedTo =
        toDateUtc === undefined
            ? undefined
            : parseBound(toDateUtc, "toDateUtc", endpoint);
    const hourAfterStart =
        requestedFrom && add(requestedFrom, DEFAULT_WINDOW_MS);
    const to =
        requestedTo ??
        (hourAfterStart && compare(hourAfterStart, current) < 0
            ? hourAfterStart
            : current);
    const from = requestedFrom ?? add(to, -DEFAULT_WINDOW_MS);

    if (compare(from, to) >= 0) {
        throw new SeqRequestValidationError(
            endpoint,
            "fromDateUtc must be before toDateUtc.",
        );
    }
    if (compare(to, add(from, MAX_WINDOW_MS)) > 0) {
        throw new SeqRequestValidationError(
            endpoint,
            `The query window must not exceed ${MAX_QUERY_WINDOW_DAYS} days.`,
        );
    }
    if (
        new Date(from.milliseconds).getUTCFullYear() < 1 ||
        new Date(to.milliseconds).getUTCFullYear() > 9999
    ) {
        throw new SeqRequestValidationError(
            endpoint,
            "The query window must use years 0001 through 9999.",
        );
    }

    return {
        fromDateUtc: format(from),
        toDateUtc: format(to),
    };
}
