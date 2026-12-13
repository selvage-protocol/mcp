// Helpers shared across modules.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** An error's message, for a diagnostic or refusal that quotes the failure. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
// Entry-chunk modules only: importing this from a lazily loaded chunk would make the
// bundler emit a shared chunk the entry imports ahead of its first statement, which
// scripts/build.mjs refuses. Lazy-side modules keep local copies of these two helpers.
