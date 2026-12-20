import { logger } from '@librechat/data-schemas';
import type { TModelStatus, TModelStatusReport } from 'librechat-data-provider';

/**
 * Each model's state now, read from the model bridge's limit data (`MODEL_STATUS_URL`,
 * asked with `MODEL_STATUS_KEY`). The answer is kept `everyMs` and read again on the next
 * request after that; a failed read keeps the last answer until it is `staleMs` old, after
 * which every model reports unknown. Without `MODEL_STATUS_URL` there is no report, and
 * every model's state is unknown.
 */
export type ModelStatusReaderOptions = {
  url?: string;
  key?: string;
  everyMs?: number;
  staleMs?: number;
  timeoutMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
};

type BridgeAnswer = {
  readAt?: string;
  models?: Record<string, TModelStatus & { why?: string }>;
  error?: string;
};

export type ModelStatusReader = {
  /** The current report: null where none was read or the last good read is too old. */
  report: () => Promise<TModelStatusReport | null>;
};

export function createModelStatusReader(options: ModelStatusReaderOptions = {}): ModelStatusReader {
  const {
    url,
    key,
    everyMs = 15_000,
    staleMs = 300_000,
    timeoutMs = 5_000,
    now = Date.now,
    fetchImpl = fetch,
  } = options;

  let last: { report: TModelStatusReport; at: number } | null = null;
  let triedAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<void> | null = null;
  let lastError: string | null = null;

  async function read(): Promise<void> {
    if (!url) {
      return;
    }
    try {
      const res = await fetchImpl(url, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`model-status answered ${res.status}`);
      }
      const body = (await res.json()) as BridgeAnswer;
      if (!body || typeof body.models !== 'object' || body.models == null) {
        throw new Error('model-status answered without models');
      }
      // A bridge read that failed on its side comes back without readAt: its states are not now's.
      if (!body.readAt) {
        throw new Error(`model-status has no current read: ${body.error ?? 'no readAt'}`);
      }
      const models = Object.fromEntries(
        Object.entries(body.models).map(([id, { why, ...status }]) => {
          if (
            status.state === 'unavailable' &&
            status.reason == null &&
            (why === 'no_plan' || why === 'signed_out' || why === 'refused')
          ) {
            status.reason = why;
          }
          return [id, status];
        }),
      );
      last = { report: { readAt: body.readAt, models }, at: now() };
      if (lastError) {
        logger.info('[modelStatus] the bridge\'s limit data is read again');
      }
      lastError = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== lastError) {
        logger.warn(`[modelStatus] the bridge's limit data was not read: ${message}`);
      }
      lastError = message;
    }
  }

  /** The current report: null where none was read or the last good read is too old. */
  async function report(): Promise<TModelStatusReport | null> {
    if (!url) {
      return null;
    }
    if (now() - triedAt >= everyMs && !inflight) {
      triedAt = now();
      inflight = read().finally(() => {
        inflight = null;
      });
    }
    if (inflight && !last) {
      await inflight;
    }
    if (!last || now() - last.at > staleMs) {
      return null;
    }
    return last.report;
  }

  return { report: report };
}

let shared: ModelStatusReader | null = null;

/** The process's reader, configured from the environment. */
export function getModelStatusReader(): ModelStatusReader {
  if (!shared) {
    shared = createModelStatusReader({
      url: process.env.MODEL_STATUS_URL,
      key: process.env.MODEL_STATUS_KEY,
    });
  }
  return shared;
}

/**
 * The model a side request (a conversation's title) goes to: `model` itself unless the
 * report has it limited or unavailable; then the first model of the spec list on the same
 * endpoint that answers now; null when none does, so the caller skips the request instead of
 * sending it to a model that refuses it. Without a report, `model` as configured.
 */
export function answeringModelFor(
  model: string,
  endpoint: string | undefined,
  specs: Array<{ preset?: { endpoint?: string | null; model?: string | null } }> | undefined,
  report: TModelStatusReport | null,
): string | null {
  const state = report?.models[model]?.state;
  if (!report || (state !== 'limited' && state !== 'unavailable')) {
    return model;
  }
  for (const spec of specs ?? []) {
    const candidate = spec.preset?.model;
    if (!candidate || (endpoint && spec.preset?.endpoint && spec.preset.endpoint !== endpoint)) {
      continue;
    }
    if (report.models[candidate]?.state === 'ready') {
      return candidate;
    }
  }
  return null;
}
