/**
 * Whether a raw SQLite row holds a usable repository and PR number. SQLite
 * does not enforce column types, so a corrupted row can hold a blob or number
 * in `repo` or a non-integer `pr_number`.
 *
 * @param row - Raw row with `repo` and `pr_number` columns
 */
export function isPrRef<T extends { repo: unknown; pr_number: unknown }>(
  row: T,
): row is T & { repo: string; pr_number: number } {
  return typeof row.repo === "string" && Number.isInteger(row.pr_number);
}
