import { setTimeout as delay } from 'node:timers/promises';

export function startPollingLoop({ check, nextDelayMs, onError } = {}) {
  if ([check, nextDelayMs, onError].some(callback => typeof callback !== 'function')) {
    throw new TypeError('Provide polling check, delay and error callbacks.');
  }
  const controller = new AbortController();
  const { signal } = controller;
  const done = Promise.resolve().then(async () => {
    let consecutiveFailures = 0;
    while (!signal.aborted) {
      let outcome;
      try {
        const value = await check({ signal });
        consecutiveFailures = 0;
        outcome = { status: 'success', value, consecutiveFailures };
      } catch (error) {
        if (signal.aborted) break;
        outcome = { status: 'failure', error, consecutiveFailures: ++consecutiveFailures };
        try {
          await onError(error);
        } catch (reportingError) {
          throw new AggregateError([error, reportingError], 'Polling check and error reporting both failed.');
        }
      }
      if (signal.aborted) break;
      const milliseconds = nextDelayMs(outcome);
      if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 2_147_483_647) {
        throw new RangeError('Polling delay must be an integer from 1 to 2147483647 milliseconds.');
      }
      try {
        await delay(milliseconds, undefined, { signal });
      } catch (error) {
        if (!signal.aborted || error?.name !== 'AbortError') throw error;
      }
    }
  });
  return Object.freeze({ stop: () => controller.abort(), done });
}
