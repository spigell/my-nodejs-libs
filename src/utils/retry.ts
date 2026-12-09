// Node coerces timer delays above 2^31 - 1 ms to 1 ms, so cap backoff there.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const sleep = async (delayMs: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });

const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

export class RetryError extends Error {
  attempts: number;
  lastError: Error;

  constructor(message: string, attempts: number, lastError: Error) {
    super(message);
    this.name = 'RetryError';
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

export async function simple<T>(
  fn: () => Promise<T>,
  retries: number = 3,
  delay: number = 1000,
): Promise<{ result: T; tries: number }> {
  if (!Number.isFinite(retries) || !Number.isInteger(retries) || retries < 1) {
    throw new Error('The number of retries must be a positive finite integer.');
  }
  if (!Number.isFinite(delay) || delay < 0) {
    throw new Error('The retry delay must be a non-negative finite number.');
  }

  let attempts = 0;
  let lastError: Error | null = null;

  while (attempts < retries) {
    try {
      attempts++;
      const result = await fn(); // Try the provided function
      return { result, tries: attempts }; // Return the result on success
    } catch (error) {
      lastError = toError(error);
      if (attempts >= retries) {
        throw new RetryError(
          `Maximum retries reached (${retries}).`,
          attempts,
          lastError,
        );
      }
      // Exponential backoff with delay, capped to Node's maximum timer delay
      await sleep(Math.min(delay * 2 ** (attempts - 1), MAX_TIMER_DELAY_MS));
    }
  }

  // Fallback, should not reach here
  throw new RetryError(
    'Unexpected exit from retry logic.',
    attempts,
    lastError!,
  );
}
