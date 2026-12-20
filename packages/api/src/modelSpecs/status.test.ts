import { createModelStatusReader } from './status';

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const okBody = {
  readAt: '2026-12-14T14:40:00Z',
  models: { 'gpt-6.3-astra': { state: 'limited', until: '2026-12-19T04:02:54Z' } },
};

function fakeFetch(answers: Array<() => Promise<Response>>) {
  const calls: Array<{ url: string; auth?: string }> = [];
  const impl = jest.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
    const next = answers.shift();
    if (!next) {
      throw new Error('no answer left');
    }
    return next();
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('createModelStatusReader', () => {
  it('has no report without MODEL_STATUS_URL', async () => {
    const reader = createModelStatusReader({});
    await expect(reader.report()).resolves.toBeNull();
  });

  it('asks with the bridge key and reads again only after 15 s', async () => {
    let t = 1_000_000;
    const { impl, calls } = fakeFetch([json(okBody), json(okBody)]);
    const reader = createModelStatusReader({ url: 'http://bridge/v1/model-status', key: 'k', fetchImpl: impl, now: () => t });
    expect(await reader.report()).toEqual(okBody);
    t += 5_000;
    await reader.report();
    expect(calls).toHaveLength(1);
    expect(calls[0].auth).toBe('Bearer k');
    t += 11_000;
    await reader.report();
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(2);
  });

  it('maps the bridge refusal reasons to the Chat status contract', async () => {
    const { impl } = fakeFetch([
      json({
        readAt: okBody.readAt,
        models: {
          opus: { state: 'unavailable', why: 'no_plan' },
          sonnet: { state: 'unavailable', why: 'signed_out' },
          haiku: { state: 'unavailable', why: 'refused' },
          fable: { state: 'unavailable', reason: 'no_plan' },
          unknown: { state: 'unavailable', why: 'unexpected' },
        },
      }),
    ]);
    const reader = createModelStatusReader({ url: 'http://bridge/x', fetchImpl: impl });
    await expect(reader.report()).resolves.toEqual({
      readAt: okBody.readAt,
      models: {
        opus: { state: 'unavailable', reason: 'no_plan' },
        sonnet: { state: 'unavailable', reason: 'signed_out' },
        haiku: { state: 'unavailable', reason: 'refused' },
        fable: { state: 'unavailable', reason: 'no_plan' },
        unknown: { state: 'unavailable' },
      },
    });
  });

  it('keeps the last report through failures for 5 minutes, then has none', async () => {
    let t = 1_000_000;
    const fail = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    const { impl } = fakeFetch([json(okBody), fail, fail]);
    const reader = createModelStatusReader({ url: 'http://bridge/x', fetchImpl: impl, now: () => t });
    expect(await reader.report()).toEqual(okBody);
    t += 60_000;
    expect(await reader.report()).toEqual(okBody);
    t += 300_000;
    await reader.report();
    await new Promise((r) => setImmediate(r));
    expect(await reader.report()).toBeNull();
  });

  it('takes no states from an answer whose bridge read failed', async () => {
    const { impl } = fakeFetch([json({ models: { a: { state: 'ready' } }, error: 'refused' })]);
    const reader = createModelStatusReader({ url: 'http://bridge/x', fetchImpl: impl });
    await expect(reader.report()).resolves.toBeNull();
  });

  it('a refused answer gives no report', async () => {
    const { impl } = fakeFetch([json({ error: 'unauthorized' }, 401)]);
    const reader = createModelStatusReader({ url: 'http://bridge/x', fetchImpl: impl });
    await expect(reader.report()).resolves.toBeNull();
  });
});

describe('answeringModelFor', () => {
  // 2026-12-14 14:27Z to 14:43Z: six titles asked of claude-opus-5-5 at its limit, each refused.
  const { answeringModelFor } = jest.requireActual('./status');
  const specs = [
    { preset: { endpoint: 'Subscriptions', model: 'claude-opus-5-5' } },
    { preset: { endpoint: 'Subscriptions', model: 'gpt-6.3-astra' } },
    { preset: { endpoint: 'Other', model: 'gpt-x' } },
  ];
  const limited = { state: 'limited', until: '2026-12-16T23:00:28Z' };

  it('keeps the model when it is not at its limit or no report exists', () => {
    expect(answeringModelFor('claude-opus-5-5', 'Subscriptions', specs, null)).toBe('claude-opus-5-5');
    expect(answeringModelFor('claude-opus-5-5', 'Subscriptions', specs, { models: { 'claude-opus-5-5': { state: 'unknown' } } })).toBe('claude-opus-5-5');
  });

  it('moves a limited title model to the first answering one on its endpoint', () => {
    const report = { models: { 'claude-opus-5-5': limited, 'gpt-6.3-astra': { state: 'ready' }, 'gpt-x': { state: 'ready' } } };
    expect(answeringModelFor('claude-opus-5-5', 'Subscriptions', specs, report)).toBe('gpt-6.3-astra');
  });

  it('skips when nothing on the endpoint answers', () => {
    const report = { models: { 'claude-opus-5-5': limited, 'gpt-6.3-astra': limited, 'gpt-x': { state: 'ready' } } };
    expect(answeringModelFor('claude-opus-5-5', 'Subscriptions', specs, report)).toBeNull();
  });

  it('moves an unavailable title model to the first answering one, or skips when none answers', () => {
    const unavailable = { state: 'unavailable', reason: 'no_plan' };
    const report = { models: { 'claude-opus-5-5': unavailable, 'gpt-6.3-astra': { state: 'ready' } } };
    expect(answeringModelFor('claude-opus-5-5', 'Subscriptions', specs, report)).toBe('gpt-6.3-astra');
    const none = { models: { 'claude-opus-5-5': unavailable, 'gpt-6.3-astra': unavailable } };
    expect(answeringModelFor('claude-opus-5-5', 'Subscriptions', specs, none)).toBeNull();
  });
});
