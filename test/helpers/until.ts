import assert from 'node:assert/strict';

export const WAIT_MS = 10_000;

const POLL_MS = 5;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function until<T>(
  what: string,
  observed: () => T | Promise<T>,
  holds: (value: T) => boolean,
  ms: number = WAIT_MS,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await observed();
    if (holds(value)) {
      return value;
    }
    if (Date.now() >= deadline) {
      assert.fail(`${what} did not happen within ${ms} ms: the last observation was ${JSON.stringify(value)}`);
    }
    await delay(POLL_MS);
  }
}
