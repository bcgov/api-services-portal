// IDIR display names look like "Smith, John CITZ:EX". Everything else is
// "John Smith" or a single word.
export function firstName(displayName?: string): string {
  const trimmed = displayName?.trim() ?? '';
  if (!trimmed) return '';
  const comma = trimmed.indexOf(',');
  const given = (comma >= 0 ? trimmed.slice(comma + 1) : trimmed).trim();
  return given.split(/\s+/)[0] ?? '';
}
