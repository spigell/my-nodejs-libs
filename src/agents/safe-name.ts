/**
 * Validates a value used as a single path segment under an isolation root.
 * Blank values fall back to `fallback`; anything that is not a single name of
 * letters, numbers, dots, underscores, or hyphens (including `.` and `..`)
 * throws so it can never resolve outside the isolation root.
 */
export function normalizeSafeName(
  value: string,
  fieldName: string,
  fallback = 'tool',
): string {
  const normalized = value.trim() || fallback;
  if (
    normalized === '.' ||
    normalized === '..' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(normalized)
  ) {
    throw new Error(
      `${fieldName} must be a single name containing only letters, numbers, dots, underscores, or hyphens`,
    );
  }

  return normalized;
}
