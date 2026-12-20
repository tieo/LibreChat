import { render, screen } from '@testing-library/react';
import ModelStatusBadge, { formatUntil } from '../ModelStatusBadge';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, vars?: Record<string, string>) =>
    vars ? `${key}:${Object.values(vars).join(',')}` : key,
}));

describe('ModelStatusBadge', () => {
  it('limited shows the end time and names it in full for assistive tech', () => {
    render(<ModelStatusBadge status={{ state: 'limited', until: '2026-12-16T23:00:28Z' }} />);
    const badge = document.querySelector('[data-model-state="limited"]') as HTMLElement;
    expect(badge.title.startsWith('com_ui_model_status_limited:')).toBe(true);
    expect(badge.textContent).toContain(formatUntil('2026-12-16T23:00:28Z'));
  });

  it('limited without a time is shown as unknown, never guessed', () => {
    render(<ModelStatusBadge status={{ state: 'limited' }} />);
    expect(document.querySelector('[data-model-state="unknown"]')).not.toBeNull();
  });

  it.each(['no_plan', 'signed_out', 'refused'])(
    'announces the unavailable reason %s',
    (reason) => {
      render(<ModelStatusBadge status={{ state: 'unavailable', reason }} />);
      const label = `com_ui_model_status_${reason}`;
      expect(screen.getByTitle(label)).toBeTruthy();
      expect(screen.getByText(label)).toBeTruthy();
    },
  );

  it('ready shows a dot with "now", compact drops the word', () => {
    const { rerender } = render(<ModelStatusBadge status={{ state: 'ready' }} />);
    expect(screen.getByText('com_ui_model_status_now')).toBeTruthy();
    rerender(<ModelStatusBadge status={{ state: 'ready' }} compact />);
    expect(screen.queryByText('com_ui_model_status_now')).toBeNull();
  });
});

describe('formatUntil', () => {
  it('within six days: weekday and time; beyond: date', () => {
    const now = Date.parse('2026-12-14T14:40:00Z');
    const near = formatUntil('2026-12-16T23:00:28Z', now);
    const far = formatUntil('2026-12-24T10:00:00Z', now);
    expect(near).toBe(
      new Date('2026-12-16T23:00:28Z').toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' }),
    );
    expect(far).toBe(
      new Date('2026-12-24T10:00:00Z').toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    );
  });
});
