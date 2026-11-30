import assert from "node:assert/strict";
import test from "node:test";
import { formatJson, paginateJsonEntries } from "../dist/format.js";
import { resolveQueryWindow } from "../dist/query-window.js";
import { SEQ_ROUTE_CATALOG } from "../dist/route-catalog.js";
import { SeqRequestValidationError } from "../dist/seq-client.js";

test("formatJson preserves ordinary JSON and bounds escaped previews", () => {
    const data = {
        event: 'quote " and newline \n',
        nested: [true, null, { omitted: undefined, value: 1 }],
    };
    const expected = JSON.stringify(data, null, 2);
    assert.equal(formatJson(data, expected.length), expected);

    const large = { event: '"\\\n😀'.repeat(20_000) };
    const original = JSON.stringify(large, null, 2);
    for (const limit of [18, 64, 16_000]) {
        const result = formatJson(large, limit);
        assert.ok(result.length <= limit);
        const parsed = JSON.parse(result);
        assert.equal(parsed.truncated, true);
        if (limit > 18) {
            assert.ok(parsed.preview.length > 0);
            assert.ok(original.startsWith(parsed.preview));
        }
    }
});

test("formatJson can truncate deeply nested payloads", () => {
    let data = null;
    for (let depth = 0; depth < 12_000; depth++) {
        data = [data];
    }
    const result = formatJson(data);
    assert.ok(result.length <= 16_000);
    assert.equal(JSON.parse(result).truncated, true);
});

test("catalog pagination fits the response limit and enumerates every entry in order", () => {
    const collected = [];
    let offset = 0;
    do {
        const page = paginateJsonEntries(SEQ_ROUTE_CATALOG, offset, 1_000);
        const json = formatJson(page);
        assert.ok(json.length <= 16_000);
        assert.deepEqual(JSON.parse(json), page);
        assert.equal(page.total, SEQ_ROUTE_CATALOG.length);
        assert.ok(page.entries.length > 0);
        collected.push(...page.entries);
        if (page.nextOffset !== null) {
            assert.equal(page.nextOffset, offset + page.entries.length);
        }
        offset = page.nextOffset;
    } while (offset !== null);

    assert.deepEqual(collected, SEQ_ROUTE_CATALOG);
    assert.deepEqual(
        paginateJsonEntries(SEQ_ROUTE_CATALOG, collected.length + 10, 1),
        {
            total: collected.length,
            entries: [],
            nextOffset: null,
        },
    );
    assert.equal(paginateJsonEntries(SEQ_ROUTE_CATALOG, 4, 5).nextOffset, 9);
    assert.throws(
        () => paginateJsonEntries(["x".repeat(16_000)], 0, 1),
        RangeError,
    );
});

const now = new Date("2026-05-11T03:00:00Z");

test("query window derives a one-hour interval for omitted bounds", () => {
    assert.deepEqual(resolveQueryWindow(undefined, undefined, now), {
        fromDateUtc: "2026-05-11T02:00:00.000Z",
        toDateUtc: "2026-05-11T03:00:00.000Z",
    });
    assert.deepEqual(
        resolveQueryWindow("2026-05-11T00:30:00Z", undefined, now),
        {
            fromDateUtc: "2026-05-11T00:30:00.000Z",
            toDateUtc: "2026-05-11T01:30:00.000Z",
        },
    );
    assert.deepEqual(
        resolveQueryWindow("2026-05-11T02:45:00Z", undefined, now),
        {
            fromDateUtc: "2026-05-11T02:45:00.000Z",
            toDateUtc: "2026-05-11T03:00:00.000Z",
        },
    );
    assert.deepEqual(
        resolveQueryWindow(undefined, "2026-05-11T02:12:34.1234567+00:00", now),
        {
            fromDateUtc: "2026-05-11T01:12:34.1234567Z",
            toDateUtc: "2026-05-11T02:12:34.1234567Z",
        },
    );
});

test("query window rejects invalid UTC dates, ordering and spans over seven days", () => {
    for (const invalid of [
        "2026-05-11",
        "2026-05-11T00:00:00",
        "2026-05-11T00:00:00+04:00",
        "2026-05-11T00:00:00Z\n",
        "2026-02-29T00:00:00Z",
        "2026-05-11T24:00:00Z",
    ]) {
        assert.throws(
            () => resolveQueryWindow(invalid, undefined, now, "api/events"),
            {
                name: "SeqRequestValidationError",
                endpoint: "api/events",
                message: /fromDateUtc/,
            },
        );
    }
    assert.throws(
        () => resolveQueryWindow("2026-05-11T04:00:00Z", undefined, now),
        /fromDateUtc must be before toDateUtc/,
    );
    assert.throws(
        () =>
            resolveQueryWindow(
                "2026-05-11T00:00:00Z",
                "2026-05-11T00:00:00Z",
                now,
            ),
        SeqRequestValidationError,
    );
    assert.throws(
        () =>
            resolveQueryWindow(
                "2026-05-04T00:00:00Z",
                "2026-05-11T00:00:00.0000001Z",
                now,
            ),
        /must not exceed 7 days/,
    );
    assert.doesNotThrow(() =>
        resolveQueryWindow("2026-05-04T00:00:00Z", "2026-05-11T00:00:00Z", now),
    );
    assert.doesNotThrow(() =>
        resolveQueryWindow(
            "2026-05-11T00:00:00.0000001Z",
            "2026-05-11T00:00:00.0000002Z",
            now,
        ),
    );
});
