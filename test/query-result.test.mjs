import assert from "node:assert/strict";
import test from "node:test";
import { limitQueryResult } from "../dist/query-result.js";

test("SQL count caps flat rows and retains metadata", () => {
    const response = {
        Columns: ["Count"],
        Rows: [[1], [2], [3]],
        Statistics: { ElapsedMilliseconds: 8 },
    };
    assert.deepEqual(limitQueryResult(response, 2), {
        ...response,
        Rows: [[1], [2]],
        RowsTruncated: true,
    });
    assert.deepEqual(response.Rows, [[1], [2], [3]]);
    assert.strictEqual(limitQueryResult(response, 3), response);
});

test("SQL count is shared across time slices", () => {
    const response = {
        Columns: ["Count"],
        TimeColumnMetadata: { Unit: "minute" },
        Slices: [
            { Time: "2026-05-11T01:00:00Z", Rows: [[1]] },
            { Time: "2026-05-11T01:01:00Z", Rows: [[2], [3]] },
            { Time: "2026-05-11T01:02:00Z", Rows: [[4]] },
        ],
    };
    assert.deepEqual(limitQueryResult(response, 2), {
        ...response,
        Slices: [response.Slices[0], { ...response.Slices[1], Rows: [[2]] }],
        RowsTruncated: true,
    });
    assert.strictEqual(limitQueryResult(response, 4), response);
});

test("SQL count is shared across all series, with original keys and empty slices", () => {
    const response = {
        Columns: ["Count"],
        Series: [
            {
                Key: ["api"],
                Slices: [
                    { Time: "2026-05-11T01:00:00Z", Rows: [] },
                    { Time: "2026-05-11T01:01:00Z", Rows: [[1], [2]] },
                ],
            },
            {
                Key: ["worker"],
                Slices: [{ Time: "2026-05-11T01:00:00Z", Rows: [[3], [4]] }],
            },
            {
                Key: ["scheduler"],
                Slices: [{ Time: "2026-05-11T01:00:00Z", Rows: [[5]] }],
            },
        ],
    };
    assert.deepEqual(limitQueryResult(response, 3), {
        ...response,
        Series: [
            response.Series[0],
            {
                Key: ["worker"],
                Slices: [{ Time: "2026-05-11T01:00:00Z", Rows: [[3]] }],
            },
        ],
        RowsTruncated: true,
    });
    assert.strictEqual(limitQueryResult(response, 5), response);
});

test("SQL count preserves responses with no result rows", () => {
    const error = { Error: "Query syntax error", Reasons: ["Invalid query"] };
    assert.strictEqual(limitQueryResult(error, 1), error);
    assert.equal(limitQueryResult(null, 1), null);
});
