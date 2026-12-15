/**
 * `JSON.stringify`, also escaping the line breaks it leaves raw (U+0085,
 * U+2028, U+2029), so no framed text inside can start a line of its own.
 */
export function jsonLine(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u0085\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
