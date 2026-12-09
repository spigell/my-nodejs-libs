/** Normalizes an unknown thrown value into an Error. Internal; not exported from the package root. */
export const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));
