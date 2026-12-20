import { z } from 'zod';
import type { TModelSpec } from './models';

/**
 * A model's state now, as the model bridge's own limit data has it:
 * - `ready`: it takes requests now
 * - `limited`: it is at its usage limit until `until` (ISO time)
 * - `unavailable`: every serving sign-in is refused, signed out, or has no plan (`reason`)
 * - `unknown`: the bridge keeps no limit data for it, or the data could not be read
 */
export const modelStatusSchema = z.object({
  state: z.enum(['ready', 'limited', 'unavailable', 'unknown']),
  until: z.string().optional(),
  reason: z.string().optional(),
});

export type TModelStatus = z.infer<typeof modelStatusSchema>;
export type TModelState = TModelStatus['state'];

/** What `GET /api/config/model-status` answers: each model's state by model id. */
export type TModelStatusReport = {
  readAt?: string;
  models: Record<string, TModelStatus>;
};

const UNKNOWN: TModelStatus = { state: 'unknown' };

/** The state of the model a spec sends to; unknown where the report does not name it. */
export function modelStatusOf(
  spec: Pick<TModelSpec, 'preset'>,
  report?: TModelStatusReport | null,
): TModelStatus {
  const model = spec.preset?.model;
  if (!report || !model) {
    return UNKNOWN;
  }
  return report.models[model] ?? UNKNOWN;
}

function untilMs(status?: TModelStatus): number {
  const t = status?.until ? Date.parse(status.until) : NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/**
 * The spec a new chat starts on: in list order, the first that is ready; else the first
 * whose state is unknown; else the limited one whose limit ends first; never an unavailable one.
 */
export function pickAnsweringSpec<T extends TModelSpec>(list: T[]): T | undefined {
  const ready = list.find((s) => s.status?.state === 'ready');
  if (ready) {
    return ready;
  }
  const unknown = list.find((s) => !s.status || s.status.state === 'unknown');
  if (unknown) {
    return unknown;
  }
  const limited = list.filter((s) => s.status?.state === 'limited');
  if (limited.length === 0) {
    return undefined;
  }
  return [...limited].sort((a, b) => untilMs(a.status) - untilMs(b.status))[0];
}

/**
 * The best state among specs, for a group's row: ready over unknown over limited over
 * unavailable, and a limited group shows the soonest end.
 */
export function bestModelStatus(specs: Pick<TModelSpec, 'status'>[]): TModelStatus {
  if (specs.some((s) => s.status?.state === 'ready')) {
    return { state: 'ready' };
  }
  if (specs.length === 0 || specs.some((s) => !s.status || s.status.state === 'unknown')) {
    return UNKNOWN;
  }
  const limited = specs.filter((s) => s.status?.state === 'limited');
  if (limited.length > 0) {
    const soonest = [...limited].sort((a, b) => untilMs(a.status) - untilMs(b.status))[0];
    return soonest.status ?? UNKNOWN;
  }
  const unavailable = specs.find((s) => s.status?.state === 'unavailable');
  return unavailable?.status ?? UNKNOWN;
}

/**
 * The spec list with each entry's state from `report`, and `default` on the spec a new chat
 * should start on (`pickAnsweringSpec`). Only lists that set a default have it moved: a list
 * without one keeps LibreChat's own choice (last used, soft default).
 */
export function applyModelStatus<T extends { list?: TModelSpec[] }>(
  modelSpecs: T,
  report?: TModelStatusReport | null,
): T {
  const list = modelSpecs?.list;
  if (!Array.isArray(list) || list.length === 0) {
    return modelSpecs;
  }
  const hadDefault = list.some((s) => s.default);
  const withStatus = list.map((s) => ({ ...s, status: modelStatusOf(s, report) }));
  if (!hadDefault) {
    return { ...modelSpecs, list: withStatus };
  }
  const chosen = pickAnsweringSpec(withStatus);
  return {
    ...modelSpecs,
    list: withStatus.map((s) => ({ ...s, default: s === chosen })),
  };
}
