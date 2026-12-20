import { useCallback, useMemo } from 'react';
import { Ban, Clock } from 'lucide-react';
import type { TConversation, TModelSpec } from 'librechat-data-provider';
import type { ConvoGenerator } from '~/common';
import SpecIcon from '~/components/Chat/Menus/Endpoints/components/SpecIcon';
import { formatUntil } from '~/components/Chat/Menus/Endpoints/components/ModelStatusBadge';
import useSelectMention from '~/hooks/Input/useSelectMention';
import { useGetEndpointsQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

/**
 * Gives the conversation a way to continue when its model reaches a limit or becomes unavailable.
 */
export default function LimitedModelNotice({
  spec,
  specs,
  conversation,
  newConversation,
  onSwitched,
}: {
  spec?: TModelSpec;
  specs: TModelSpec[];
  conversation: TConversation | null;
  newConversation: ConvoGenerator;
  onSwitched: () => void;
}) {
  const localize = useLocalize();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const getConversation = useCallback(() => conversation, [conversation]);
  const { onSelectSpec } = useSelectMention({
    modelSpecs: specs,
    getConversation,
    newConversation,
    endpointsConfig: endpointsConfig ?? {},
    returnHandlers: true,
  });
  const answering = useMemo(() => specs.find((s) => s.status?.state === 'ready'), [specs]);

  const unavailable = spec?.status?.state === 'unavailable';
  const until = spec?.status?.state === 'limited' ? spec.status.until : undefined;
  if (!spec || (!unavailable && !until)) {
    return null;
  }
  const full = until
    ? localize('com_ui_model_status_limited', { 0: new Date(until).toLocaleString() })
    : undefined;

  return (
    <div
      data-testid="limited-model-notice"
      className="mx-2 mb-2 flex min-w-0 items-center gap-2 rounded-xl border border-border-light bg-surface-secondary px-3 py-2 text-sm"
    >
      {unavailable ? (
        <Ban className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
      ) : (
        <Clock className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
      )}
      <span className="min-w-0 truncate whitespace-nowrap text-text-secondary" title={full}>
        {until ? `${spec.label} · ${formatUntil(until)}` : spec.label}
      </span>
      {full && <span className="sr-only">{full}</span>}
      <span className="flex-1" />
      {answering && onSelectSpec && (
        <button
          type="button"
          title={localize('com_ui_model_continue_with', { 0: answering.label })}
          onClick={() => {
            onSelectSpec(answering);
            onSwitched();
          }}
          className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border-light px-2 py-1 text-text-primary hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary"
        >
          <SpecIcon currentSpec={answering} endpointsConfig={endpointsConfig ?? {}} />
          <span>{answering.label}</span>
        </button>
      )}
    </div>
  );
}
