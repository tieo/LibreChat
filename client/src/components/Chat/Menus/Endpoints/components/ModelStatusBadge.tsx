import { Ban, Clock, CircleHelp } from 'lucide-react';
import type { TModelStatus } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const DAY_MS = 86_400_000;

/** A limit's end: weekday and time within six days, date and time beyond. */
export function formatUntil(until: string, now = Date.now()): string {
  const t = Date.parse(until);
  if (Number.isNaN(t)) {
    return '';
  }
  const near = t - now < 6 * DAY_MS;
  return new Date(t).toLocaleString(
    undefined,
    near
      ? { weekday: 'short', hour: '2-digit', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  );
}

export function unavailableReasonLabel(
  status: TModelStatus | undefined,
  localize: LocalizeFunction,
): string | undefined {
  if (status?.state !== 'unavailable') {
    return;
  }
  switch (status.reason) {
    case 'no_plan':
      return localize('com_ui_model_status_no_plan');
    case 'signed_out':
      return localize('com_ui_model_status_signed_out');
    case 'refused':
      return localize('com_ui_model_status_refused');
  }
}

function formatFull(until: string): string {
  const t = Date.parse(until);
  return Number.isNaN(t)
    ? until
    : new Date(t).toLocaleString(undefined, {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}

/**
 * A model's state now on its picker entry: a green dot when it answers, a clock with the
 * time its limit ends, a question mark when its state is not known. `compact` drops the
 * word beside the dot (the trigger and group rows).
 */
export default function ModelStatusBadge({
  status,
  compact = false,
  className,
}: {
  status?: TModelStatus;
  compact?: boolean;
  className?: string;
}) {
  const localize = useLocalize();
  const base = cn(
    'inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs tabular-nums text-text-secondary',
    className,
  );

  if (status?.state === 'ready') {
    const label = localize('com_ui_model_status_ready');
    return (
      <span className={base} title={label} data-model-state="ready">
        <span className="size-2 rounded-full bg-green-500" aria-hidden="true" />
        {compact ? <span className="sr-only">{label}</span> : localize('com_ui_model_status_now')}
      </span>
    );
  }

  if (status?.state === 'limited' && status.until) {
    const label = localize('com_ui_model_status_limited', { 0: formatFull(status.until) });
    return (
      <span className={base} title={label} data-model-state="limited">
        <Clock className="size-3.5" aria-hidden="true" />
        <span aria-hidden="true">{formatUntil(status.until)}</span>
        <span className="sr-only">{label}</span>
      </span>
    );
  }

  if (status?.state === 'unavailable') {
    const label = unavailableReasonLabel(status, localize);
    return (
      <span className={base} title={label} data-model-state="unavailable">
        <Ban className="size-3.5" aria-hidden="true" />
        {label && <span className="sr-only">{label}</span>}
      </span>
    );
  }

  const label = localize('com_ui_model_status_unknown');
  return (
    <span className={base} title={label} data-model-state="unknown">
      <CircleHelp className="size-3.5" aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
