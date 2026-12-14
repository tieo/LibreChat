import { useCallback, useMemo } from 'react';
import { Clock } from 'lucide-react';
import type { TConversation, TModelSpec } from 'librechat-data-provider';
import type { ConvoGenerator } from '~/common';
import SpecIcon from '~/components/Chat/Menus/Endpoints/components/SpecIcon';
import { formatUntil } from '~/components/Chat/Menus/Endpoints/components/ModelStatusBadge';
import useSelectMention from '~/hooks/Input/useSelectMention';
import { useGetEndpointsQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

/**
 * Shown above the composer while the conversation's model is at its usage limit: the model
 * with the time its limit ends, and one button that continues the same conversation with the
 * first model that answers now. With no model answering, only the end time shows.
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

  if (spec?.status?.state !== 'limited' || !spec.status.until) {
    return null;
  }
  const full = localize('com_ui_model_status_limited', {
    0: new Date(spec.status.until).toLocaleString(),
  });

  return (
    <div
      data-testid="limited-model-notice"
      className="mx-2 mb-2 flex min-w-0 items-center gap-2 rounded-xl border border-border-light bg-surface-secondary px-3 py-2 text-sm"
    >
      <Clock className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
      <span className="min-w-0 truncate whitespace-nowrap text-text-secondary" title={full}>
        {spec.label} · {formatUntil(spec.status.until)}
      </span>
      <span className="sr-only">{full}</span>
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
