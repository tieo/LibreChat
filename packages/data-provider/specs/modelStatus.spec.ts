import { applyModelStatus, bestModelStatus, pickAnsweringSpec } from '../src/modelStatus';
import type { TModelSpec } from '../src/models';
import { tModelSpecSchema } from '../src/models';

const spec = (model: string, extra: Partial<TModelSpec> = {}): TModelSpec =>
  ({ name: model, label: model, preset: { endpoint: 'Subscriptions', model }, ...extra }) as TModelSpec;

const CLAUDE_UNTIL = '2026-12-16T23:00:28Z';
const CODEX_UNTIL = '2026-12-19T04:02:54Z';

describe('model spec status schema', () => {
  it('preserves the unavailable state and its reason from the startup config', () => {
    const status = { state: 'unavailable', reason: 'no_plan' } as const;
    const unavailable = spec('claude-opus-5-5', {
      preset: { endpoint: 'anthropic', model: 'claude-opus-5-5' },
      status,
    });
    expect(tModelSpecSchema.parse(unavailable).status).toEqual(status);
    expect(tModelSpecSchema.safeParse({ ...unavailable, status: { state: 'offline' } }).success).toBe(
      false,
    );
  });
});

describe('applyModelStatus', () => {
  // 2026-12-14 15:21: Claude and Codex at their limits, Opus offered as the default as if usable.
  it('moves the default off a limited model to the one that answers', () => {
    const list = [
      spec('claude-opus-5-5', { default: true }),
      spec('gpt-6.3-astra'),
      spec('gemini-web-auto'),
    ];
    const out = applyModelStatus(
      { list },
      {
        readAt: '2026-12-13T12:00:00Z',
        models: {
          'claude-opus-5-5': { state: 'limited', until: CLAUDE_UNTIL },
          'gpt-6.3-astra': { state: 'ready' },
          'gemini-web-auto': { state: 'unknown' },
        },
      },
    );
    expect(out.list.map((s) => [s.name, s.default, s.status?.state])).toEqual([
      ['claude-opus-5-5', false, 'limited'],
      ['gpt-6.3-astra', true, 'ready'],
      ['gemini-web-auto', false, 'unknown'],
    ]);
  });

  it('starts on an unknown model before a known limited one when none answers', () => {
    const out = applyModelStatus(
      { list: [spec('claude-opus-5-5', { default: true }), spec('gpt-6.3-astra'), spec('gemini-web-auto')] },
      {
        readAt: '2026-12-14T14:40:00Z',
        models: {
          'claude-opus-5-5': { state: 'limited', until: CLAUDE_UNTIL },
          'gpt-6.3-astra': { state: 'limited', until: CODEX_UNTIL },
          'gemini-web-auto': { state: 'unknown' },
        },
      },
    );
    expect(out.list.find((s) => s.default)?.name).toBe('gemini-web-auto');
  });

  it('with every model limited starts on the one whose limit ends first', () => {
    const list = [spec('gpt-6.3-astra', { default: true }), spec('claude-opus-5-5')];
    const out = applyModelStatus(
      { list },
      {
        readAt: '2026-12-14T14:40:00Z',
        models: {
          'gpt-6.3-astra': { state: 'limited', until: CODEX_UNTIL },
          'claude-opus-5-5': { state: 'limited', until: CLAUDE_UNTIL },
        },
      },
    );
    expect(out.list.find((s) => s.default)?.name).toBe('claude-opus-5-5');
  });

  it('marks every model unknown without a report and never ready', () => {
    const out = applyModelStatus({ list: [spec('claude-opus-5-5', { default: true }), spec('gpt-6.3-astra')] }, null);
    expect(out.list.map((s) => s.status)).toEqual([{ state: 'unknown' }, { state: 'unknown' }]);
    expect(out.list.find((s) => s.default)?.name).toBe('claude-opus-5-5');
  });

  it('a limit ending makes the configured order the default again', () => {
    const first = applyModelStatus(
      { list: [spec('claude-opus-5-5', { default: true }), spec('gpt-6.3-astra')] },
      { models: { 'claude-opus-5-5': { state: 'limited', until: CLAUDE_UNTIL }, 'gpt-6.3-astra': { state: 'ready' } } },
    );
    const later = applyModelStatus(first, {
      models: { 'claude-opus-5-5': { state: 'ready' }, 'gpt-6.3-astra': { state: 'ready' } },
    });
    expect(later.list.find((s) => s.default)?.name).toBe('claude-opus-5-5');
  });

  it('leaves a list without a default to LibreChat (last used, soft default)', () => {
    const out = applyModelStatus(
      { list: [spec('a'), spec('b')] },
      { models: { a: { state: 'limited', until: CLAUDE_UNTIL }, b: { state: 'ready' } } },
    );
    expect(out.list.some((s) => s.default)).toBe(false);
    expect(out.list[0].status).toEqual({ state: 'limited', until: CLAUDE_UNTIL });
  });
});

describe('bestModelStatus', () => {
  it('a group answers when one model answers, else unknown, else the soonest end', () => {
    const limitedA = { status: { state: 'limited' as const, until: CODEX_UNTIL } };
    const limitedB = { status: { state: 'limited' as const, until: CLAUDE_UNTIL } };
    expect(bestModelStatus([limitedA, { status: { state: 'ready' } }])).toEqual({ state: 'ready' });
    expect(bestModelStatus([limitedA, { status: { state: 'unknown' } }])).toEqual({ state: 'unknown' });
    expect(bestModelStatus([limitedA, limitedB])).toEqual(limitedB.status);
    const unavailable = { status: { state: 'unavailable' as const, reason: 'no_plan' } };
    expect(bestModelStatus([unavailable, limitedA])).toEqual(limitedA.status);
    expect(bestModelStatus([unavailable])).toEqual(unavailable.status);
  });
});

describe('pickAnsweringSpec', () => {
  it('returns nothing for an empty list', () => {
    expect(pickAnsweringSpec([])).toBeUndefined();
  });

  it('skips unavailable specs and returns undefined when every spec is unavailable', () => {
    const unavailableSpec = { ...spec('claude-opus-5-5'), status: { state: 'unavailable' as const, reason: 'no_plan' } };
    const limitedSpec = { ...spec('gpt-6.3-astra'), status: { state: 'limited' as const, until: CODEX_UNTIL } };
    expect(pickAnsweringSpec([unavailableSpec, limitedSpec])).toEqual(limitedSpec);
    expect(pickAnsweringSpec([unavailableSpec])).toBeUndefined();
  });
});
