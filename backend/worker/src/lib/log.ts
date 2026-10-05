/**
 * Structured JSON logs (Workers Logs indexes JSON fields). Never log coordinates, tokens or
 * other personal data: pass identifiers and counters only.
 */
type Fields = Record<string, string | number | boolean | null | undefined>;

export const log = {
  info(event: string, fields: Fields = {}): void {
    console.log(JSON.stringify({ level: "info", event, ...fields }));
  },
  warn(event: string, fields: Fields = {}): void {
    console.warn(JSON.stringify({ level: "warn", event, ...fields }));
  },
  error(event: string, error: unknown, fields: Fields = {}): void {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ level: "error", event, error: message, ...fields }));
  },
};
