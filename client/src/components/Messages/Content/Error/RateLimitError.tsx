import type { ErrorRendererProps } from './parts';
import { formatTimestamp, readString } from './parts';
import { useLocalize } from '~/hooks';

/**
 * A model refused for its usage limit. The server stamps when the provider said it takes requests
 * again; shown in the reader's locale and timezone. A refusal that named no time keeps the general
 * rate limit copy rather than a guessed one.
 */
export default function RateLimitError({ json }: ErrorRendererProps) {
  const localize = useLocalize();
  const resetAt = readString(json, 'resetAt');
  const time = resetAt == null ? NaN : Date.parse(resetAt);
  if (Number.isNaN(time)) {
    return <>{localize('com_error_model_rate_limit')}</>;
  }
  return <>{localize('com_error_model_rate_limit_until', { 0: formatTimestamp(time) })}</>;
}
