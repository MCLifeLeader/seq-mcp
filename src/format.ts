const MAX_JSON_RESPONSE_CHARS = 16_000;
const TRUNCATED = '{"truncated":true}';
const RESPONSE_LIMIT_REACHED = Symbol("JSON response character limit");

// Tool payloads are JSON data. Generate only the prefix we can send, even when
// a response contains a very large string or deeply nested JSON.
function serializePrefix(value: unknown, maxChars: number) {
    const chunks: string[] = [];
    let remaining = maxChars;

    function append(chunk: string): void {
        chunks.push(chunk.slice(0, remaining));
        remaining -= chunk.length;
        if (remaining < 0) {
            throw RESPONSE_LIMIT_REACHED;
        }
    }

    function appendString(value: string): void {
        append(JSON.stringify(value.slice(0, remaining + 1)));
    }

    function write(value: unknown, depth: number): void {
        if (value === null || typeof value !== "object") {
            if (typeof value === "string") {
                appendString(value);
            } else {
                append(JSON.stringify(value) ?? "null");
            }
            return;
        }

        const array = Array.isArray(value);
        append(array ? "[" : "{");
        let first = true;
        const indent = "  ".repeat(depth);

        function startMember(): void {
            append(first ? "\n" : ",\n");
            append(indent);
            append("  ");
            first = false;
        }

        if (array) {
            for (let i = 0; i < value.length; i++) {
                startMember();
                write(getJsonValue(value[i], String(i)), depth + 1);
            }
        } else {
            const record = value as Record<string, unknown>;
            for (const key in record) {
                if (!Object.hasOwn(record, key)) {
                    continue;
                }
                const member = getJsonValue(record[key], key);
                if (
                    member === undefined ||
                    typeof member === "symbol" ||
                    typeof member === "function"
                ) {
                    continue;
                }
                startMember();
                appendString(key);
                append(": ");
                write(member, depth + 1);
            }
        }
        if (!first) {
            append("\n");
            append(indent);
        }
        append(array ? "]" : "}");
    }

    try {
        write(getJsonValue(value, ""), 0);
        return { prefix: chunks.join(""), truncated: false };
    } catch (error) {
        if (error !== RESPONSE_LIMIT_REACHED) {
            throw error;
        }
        return { prefix: chunks.join(""), truncated: true };
    }
}

function getJsonValue(value: unknown, key: string): unknown {
    if (
        value !== null &&
        (typeof value === "object" || typeof value === "function")
    ) {
        const item = value as { toJSON?: unknown };
        if (typeof item.toJSON === "function") {
            return item.toJSON(key);
        }
    }
    return value;
}

export function formatJson(
    value: unknown,
    maxChars = MAX_JSON_RESPONSE_CHARS,
): string {
    if (!Number.isSafeInteger(maxChars) || maxChars < TRUNCATED.length) {
        throw new RangeError(
            `JSON character limit must be at least ${TRUNCATED.length}.`,
        );
    }

    const { prefix, truncated } = serializePrefix(value, maxChars);
    if (!truncated) {
        return prefix;
    }

    // JSON-escaping the preview changes its length, so budget for the final
    // envelope rather than assuming each input character occupies one character.
    let result = TRUNCATED;
    let lower = 0;
    let upper = prefix.length;
    while (lower <= upper) {
        const length = Math.floor((lower + upper) / 2);
        // Avoid splitting a surrogate pair when the proposed preview ends
        // between its two UTF-16 code units.
        const lastUnit = prefix.charCodeAt(length - 1);
        const nextUnit = prefix.charCodeAt(length);
        const splitsPair =
            lastUnit >= 0xd800 &&
            lastUnit <= 0xdbff &&
            nextUnit >= 0xdc00 &&
            nextUnit <= 0xdfff;
        const preview = prefix.slice(0, splitsPair ? length - 1 : length);
        const candidate = JSON.stringify({ truncated, preview });
        if (candidate.length <= maxChars) {
            result = candidate;
            lower = length + 1;
        } else {
            upper = length - 1;
        }
    }
    return result;
}

export function paginateJsonEntries<T>(
    entries: T[],
    offset: number,
    limit: number,
): { total: number; entries: T[]; nextOffset: number | null } {
    const total = entries.length;
    const start = Math.min(offset, total);
    const page = (end: number) => ({
        total,
        entries: entries.slice(start, end),
        nextOffset: end < total ? end : null,
    });
    let lower = start + 1;
    let upper = Math.min(total, start + limit, start + MAX_JSON_RESPONSE_CHARS);
    let result = page(start);
    while (lower <= upper) {
        const end = Math.floor((lower + upper) / 2);
        const candidate = page(end);
        if (serializePrefix(candidate, MAX_JSON_RESPONSE_CHARS).truncated) {
            upper = end - 1;
        } else {
            result = candidate;
            lower = end + 1;
        }
    }

    if (result.entries.length === 0 && start < total) {
        throw new RangeError(
            "Catalog entry exceeds the JSON response character limit.",
        );
    }
    return result;
}
