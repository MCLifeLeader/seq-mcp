function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function limitQueryResult(response: unknown, count: number): unknown {
    if (!isRecord(response)) {
        return response;
    }

    let remaining = count;
    let truncated = false;

    function limitRows(rows: unknown[]): unknown[] {
        const kept = Math.min(rows.length, remaining);
        remaining -= kept;
        if (kept < rows.length) {
            truncated = true;
            return rows.slice(0, kept);
        }
        return rows;
    }

    function limitSlices(slices: unknown[]): unknown[] {
        const result: unknown[] = [];
        for (const slice of slices) {
            if (!isRecord(slice) || !Array.isArray(slice.Rows)) {
                result.push(slice);
                continue;
            }

            const rows = limitRows(slice.Rows);
            if (rows === slice.Rows) {
                result.push(slice);
            } else if (rows.length > 0) {
                result.push({ ...slice, Rows: rows });
            }
        }
        return result;
    }

    function limitSeries(series: unknown[]): unknown[] {
        const result: unknown[] = [];
        for (const item of series) {
            if (!isRecord(item) || !Array.isArray(item.Slices)) {
                result.push(item);
                continue;
            }

            const slices = limitSlices(item.Slices);
            if (slices.length > 0 || item.Slices.length === 0) {
                result.push({ ...item, Slices: slices });
            }
        }
        return result;
    }

    // Seq returns one of Rows, Slices, or Series. A row within a timestamped
    // slice uses the same budget as a flat row.
    const limited = { ...response };
    if (Array.isArray(response.Rows)) {
        limited.Rows = limitRows(response.Rows);
    }
    if (Array.isArray(response.Slices)) {
        limited.Slices = limitSlices(response.Slices);
    }
    if (Array.isArray(response.Series)) {
        limited.Series = limitSeries(response.Series);
    }
    return truncated ? { ...limited, RowsTruncated: true } : response;
}
