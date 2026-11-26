export type RowStatus = "would_update" | "updated" | "unchanged" | "error";

export interface PlanRow {
    status: RowStatus;
}

export interface PlanResult<T extends PlanRow> {
    applied: boolean;
    summary: Record<RowStatus, number>;
    results: T[];
    next?: string;
}

export const PREVIEW_NOTE = "Nothing was changed. Review the results, then call again with apply: true.";

export function planResult<T extends PlanRow>(results: T[], apply: boolean): PlanResult<T> {
    const summary: Record<RowStatus, number> = { would_update: 0, updated: 0, unchanged: 0, error: 0 };
    for (const row of results) summary[row.status] += 1;
    return { applied: apply, summary, results, ...(apply ? {} : { next: PREVIEW_NOTE }) };
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function duplicateKeys(keys: string[]): Set<string> {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const key of keys) {
        if (seen.has(key)) duplicates.add(key);
        seen.add(key);
    }
    return duplicates;
}
