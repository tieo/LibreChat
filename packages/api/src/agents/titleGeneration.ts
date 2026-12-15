import { detachOnAbort } from '../utils/promises';
import { withTimeout } from '../utils/promise';

/**
 * Stop waiting for the title when its owning turn stops, even if the client
 * ignores cancellation. The deadline remains independent of the turn.
 */
export async function generateAgentTitle<T>(
  generate: (controller: AbortController) => Promise<T>,
  signal: AbortSignal | undefined,
  reportError: (kind: 'timeout' | 'client', error: unknown) => void,
): Promise<T | undefined> {
  if (signal?.aborted) {
    return undefined;
  }

  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  let deadlineReached = false;
  try {
    return await withTimeout(
      detachOnAbort(generate(controller), controller.signal),
      45000,
      'Title generation timeout',
      () => {
        deadlineReached = true;
      },
    );
  } catch (error) {
    if (!controller.signal.aborted || error !== controller.signal.reason) {
      reportError(deadlineReached ? 'timeout' : 'client', error);
    }
    return undefined;
  } finally {
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}
