import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  AGENT_USAGE_DEFAULT_CACHE_TTL_MS,
  AGENT_USAGE_DEFAULT_POLL_INTERVAL_MS,
  AGENT_USAGE_KINDS,
  CachedUsageLoader,
  UsagePoller,
  createAgentUsageProxy,
  createUsageHandler,
  isAgentUsageKind,
  usageSamples,
  type AgentUsagePayload,
  type UsagePollState,
} from '../agents/usage-proxy.js';
import { ClaudeTokenRefreshError } from '../agents/claude-usage.js';
import { CodexTokenRefreshError } from '../agents/codex-usage.js';
import { Logging } from '../logger/logger.js';

const emptyAgyFamilies = {
  gemini: null,
  argon: null,
  claude: null,
  gpt: null,
};

const agyUsage: AgentUsagePayload = {
  agent: 'agy',
  groups: [],
  families: emptyAgyFamilies,
};

type CapturedResponse = { statusCode?: number; body?: unknown };

/** Invokes a handler with just the response surface it uses. */
const invoke = async (
  handler: ReturnType<typeof createUsageHandler>,
): Promise<CapturedResponse> => {
  const captured: CapturedResponse = {};
  const res = {
    status(code: number) {
      captured.statusCode = code;
      return this;
    },
    json(body: unknown) {
      captured.body = body;
      return this;
    },
  };
  await (handler as (req: unknown, res: unknown) => Promise<void>)({}, res);
  return captured;
};

const silentLogging = () => new Logging('error');

void test('isAgentUsageKind accepts only the supported agents', () => {
  assert.deepEqual([...AGENT_USAGE_KINDS], ['claude', 'codex', 'agy']);
  for (const kind of AGENT_USAGE_KINDS) {
    assert.equal(isAgentUsageKind(kind), true);
  }
  assert.equal(isAgentUsageKind('gemini'), false);
  assert.equal(isAgentUsageKind(undefined), false);
});

void test('agy gets a longer default cache TTL than the HTTP-backed agents', () => {
  assert.ok(
    AGENT_USAGE_DEFAULT_CACHE_TTL_MS.agy >
      AGENT_USAGE_DEFAULT_CACHE_TTL_MS.codex,
  );
  assert.equal(
    AGENT_USAGE_DEFAULT_CACHE_TTL_MS.claude,
    AGENT_USAGE_DEFAULT_CACHE_TTL_MS.codex,
  );
});

void test('CachedUsageLoader serves a fresh result from memory until the TTL passes', async () => {
  let now = 1_000;
  let calls = 0;
  const loader = new CachedUsageLoader(
    () => {
      calls++;
      return Promise.resolve(agyUsage);
    },
    500,
    () => now,
  );

  await loader.load();
  now = 1_499;
  await loader.load();
  assert.equal(calls, 1);

  now = 1_500;
  await loader.load();
  assert.equal(calls, 2);
});

void test('CachedUsageLoader shares one upstream call between concurrent misses', async () => {
  let calls = 0;
  let release: (value: AgentUsagePayload) => void = () => {};
  const loader = new CachedUsageLoader(() => {
    calls++;
    return new Promise((resolve) => {
      release = resolve;
    });
  }, 1_000);

  const pending = Promise.all([loader.load(), loader.load(), loader.load()]);
  release(agyUsage);
  const results = await pending;

  assert.equal(calls, 1);
  assert.deepEqual(results, [agyUsage, agyUsage, agyUsage]);
});

void test('CachedUsageLoader does not cache failures', async () => {
  let calls = 0;
  const loader = new CachedUsageLoader(() => {
    calls++;
    return calls === 1
      ? Promise.reject(new Error('upstream down'))
      : Promise.resolve(agyUsage);
  }, 60_000);

  await assert.rejects(loader.load(), /upstream down/);
  assert.deepEqual(await loader.load(), agyUsage);
  assert.equal(calls, 2);
});

void test('CachedUsageLoader rejects a negative TTL', () => {
  assert.throws(
    () => new CachedUsageLoader(() => Promise.resolve(agyUsage), -1),
    /non-negative/,
  );
});

void test('usage handler returns the native payload', async () => {
  const handler = createUsageHandler(
    'agy',
    new CachedUsageLoader(() => Promise.resolve(agyUsage), 1_000),
    silentLogging(),
  );

  assert.deepEqual(await invoke(handler), {
    statusCode: 200,
    body: agyUsage,
  });
});

void test('Agy proxy serves exhausted 3p bucket with unknown reset and keeps Gemini samples', async () => {
  const fiveHour = { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h',
    normalized_window: 'five_hour', remaining_fraction: 0, reset_time: null, limit_reached: true };
  const weekly = { ...fiveHour, id: '3p-weekly', window: 'weekly', normalized_window: 'seven_day',
    remaining_fraction: 1, reset_time: '2026-10-24T12:20:07Z', limit_reached: false };
  const gemini = { ...weekly, id: 'gemini-weekly', remaining_fraction: 0.9 };
  const usage: AgentUsagePayload = { agent: 'agy', groups: [
    { name: 'Gemini Models', families: ['gemini'], models: ['Gemini Flash'],
      buckets: [gemini], five_hour: null, seven_day: gemini },
    { name: 'Claude and GPT models', families: ['claude', 'gpt'], models: ['Claude Opus', 'GPT-OSS'],
      buckets: [fiveHour, weekly], five_hour: fiveHour, seven_day: weekly },
  ], families: { gemini: { family: 'gemini', group_name: 'Gemini Models', models: ['Gemini Flash'], five_hour: null, seven_day: gemini },
    argon: null, claude: { family: 'claude', group_name: 'Claude and GPT models', models: ['Claude Opus', 'GPT-OSS'], five_hour: fiveHour, seven_day: weekly },
    gpt: { family: 'gpt', group_name: 'Claude and GPT models', models: ['Claude Opus', 'GPT-OSS'], five_hour: fiveHour, seven_day: weekly } } };
  const handler = createUsageHandler('agy', new CachedUsageLoader(() => Promise.resolve(usage), 1_000), silentLogging());
  assert.deepEqual(await invoke(handler), { statusCode: 200, body: usage });
  const samples = usageSamples(usage);
  for (const scope of ['claude', 'gpt']) {
    assert.deepEqual(samples.find((sample) => sample.scope === scope && sample.window === 'five_hour'),
      { scope, window: 'five_hour', usedPercent: 100, resetsAt: undefined });
  }
  assert.equal(Math.round(samples.find((sample) => sample.scope === 'gemini')?.usedPercent ?? -1), 10);
});

void test('usage handler reports a retryable upstream failure as 502', async () => {
  const handler = createUsageHandler(
    'claude',
    new CachedUsageLoader(
      () => Promise.reject(new Error('Claude usage request failed')),
      1_000,
    ),
    silentLogging(),
  );

  assert.deepEqual(await invoke(handler), {
    statusCode: 502,
    body: { agent: 'claude', error: 'Claude usage request failed' },
  });
});

void test('usage handler flags a spent Codex refresh token as reauth_required', async () => {
  const handler = createUsageHandler(
    'codex',
    new CachedUsageLoader(
      () =>
        Promise.reject(
          new CodexTokenRefreshError('refresh token reused', {
            permanent: true,
            code: 'refresh_token_reused',
          }),
        ),
      1_000,
    ),
    silentLogging(),
  );

  assert.deepEqual(await invoke(handler), {
    statusCode: 502,
    body: {
      agent: 'codex',
      error: 'refresh token reused',
      reauth_required: true,
    },
  });
});

void test('usage handler leaves a transient Codex refresh failure retryable', async () => {
  const handler = createUsageHandler(
    'codex',
    new CachedUsageLoader(
      () =>
        Promise.reject(
          new CodexTokenRefreshError('auth unavailable', { permanent: false }),
        ),
      1_000,
    ),
    silentLogging(),
  );

  const response = await invoke(handler);
  assert.equal(response.statusCode, 502);
  assert.equal(
    (response.body as Record<string, unknown>).reauth_required,
    undefined,
  );
});

const claudeRefreshRefused = (status: number, code: string) => () =>
  Promise.reject(
    new ClaudeTokenRefreshError(`refresh refused: ${code}`, {
      permanent: status === 400 && code === 'invalid_grant',
      status,
      code,
    }),
  );

void test('usage handler flags a Claude invalid_grant refresh as reauth_required', async () => {
  const handler = createUsageHandler(
    'claude',
    new CachedUsageLoader(claudeRefreshRefused(400, 'invalid_grant'), 1_000),
    silentLogging(),
  );

  assert.deepEqual(await invoke(handler), {
    statusCode: 502,
    body: {
      agent: 'claude',
      error: 'refresh refused: invalid_grant',
      reauth_required: true,
    },
  });
});

void test('usage handler leaves a Claude 503 refresh failure retryable', async () => {
  const handler = createUsageHandler(
    'claude',
    new CachedUsageLoader(claudeRefreshRefused(503, 'overloaded'), 1_000),
    silentLogging(),
  );

  const response = await invoke(handler);
  assert.equal(response.statusCode, 502);
  assert.equal(
    (response.body as Record<string, unknown>).reauth_required,
    undefined,
  );
});

for (const [status, code, expected] of [
  [400, 'invalid_grant', 1],
  [503, 'overloaded', 0],
] as const) {
  void test(`createAgentUsageProxy sets the Claude reauth gauge to ${expected} for HTTP ${status}`, async () => {
    const proxy = createAgentUsageProxy({
      agent: 'claude',
      logging: silentLogging(),
      loader: claudeRefreshRefused(status, code),
    });
    await proxy.poller?.tick();
    proxy.start(0);
    try {
      const address = (
        proxy.server as unknown as {
          httpServer: import('node:http').Server;
        }
      ).httpServer.address();
      assert.ok(address && typeof address === 'object');
      const metrics = await (
        await fetch(`http://127.0.0.1:${address.port}/metrics`)
      ).text();

      assert.match(
        metrics,
        new RegExp(
          `agent_usage_proxy_reauth_required\\{agent="claude"\\} ${expected}`,
        ),
      );
    } finally {
      await proxy.stop();
    }
  });
}

void test('UsagePoller logs recovery once after failed polls', async () => {
  let fail = true;
  const logging = silentLogging();
  const infos: Array<{ message: string; meta: unknown }> = [];
  logging.info = (message, meta) => {
    infos.push({ message, meta });
  };
  const poller = new UsagePoller(
    'claude',
    new CachedUsageLoader(
      () =>
        fail
          ? claudeRefreshRefused(400, 'invalid_grant')()
          : Promise.resolve(claudeUsage(false)),
      60_000,
    ),
    60_000,
    logging,
  );

  await poller.tick();
  await poller.tick();
  fail = false;
  await poller.tick();
  await poller.tick();

  assert.deepEqual(infos, [
    {
      message: 'background usage poll recovered',
      meta: {
        agent: 'claude',
        consecutive_failures: 2,
        reauth_required: true,
      },
    },
  ]);
});

void test('CachedUsageLoader.refresh goes upstream even when the cache is fresh', async () => {
  let calls = 0;
  const loader = new CachedUsageLoader(() => {
    calls++;
    return Promise.resolve(agyUsage);
  }, 60_000);

  await loader.load();
  await loader.refresh();
  await loader.load();

  assert.equal(calls, 2);
});

void test('UsagePoller records success, then failure, then recovery', async () => {
  let fail = false;
  let now = 5_000;
  const ticks: UsagePollState[] = [];
  const loader = new CachedUsageLoader(
    () =>
      fail
        ? Promise.reject(new Error('upstream down'))
        : Promise.resolve(agyUsage),
    60_000,
  );
  const poller = new UsagePoller(
    'agy',
    loader,
    60_000,
    silentLogging(),
    (state) => ticks.push(state),
    () => now,
  );

  await poller.tick();
  assert.deepEqual(poller.getState(), {
    lastSuccessAt: 5_000,
    lastFailureAt: undefined,
    lastError: undefined,
    consecutiveFailures: 0,
    reauthRequired: false,
  });

  fail = true;
  now = 6_000;
  await poller.tick();
  now = 7_000;
  await poller.tick();
  assert.equal(poller.getState().consecutiveFailures, 2);
  assert.equal(poller.getState().lastError, 'upstream down');
  assert.equal(poller.getState().lastFailureAt, 7_000);
  assert.equal(poller.getState().lastSuccessAt, 5_000);

  fail = false;
  now = 8_000;
  await poller.tick();
  assert.equal(poller.getState().consecutiveFailures, 0);
  assert.equal(poller.getState().lastError, undefined);
  assert.equal(poller.getState().lastSuccessAt, 8_000);
  assert.equal(ticks.length, 4);
});

void test('UsagePoller flags a spent Codex refresh token', async () => {
  const poller = new UsagePoller(
    'codex',
    new CachedUsageLoader(
      () =>
        Promise.reject(
          new CodexTokenRefreshError('refresh token reused', {
            permanent: true,
          }),
        ),
      60_000,
    ),
    60_000,
    silentLogging(),
  );

  await poller.tick();

  assert.equal(poller.getState().reauthRequired, true);
});

void test('UsagePoller skips a tick while the previous one is still running', async () => {
  let calls = 0;
  let release: (value: AgentUsagePayload) => void = () => {};
  const poller = new UsagePoller(
    'agy',
    new CachedUsageLoader(() => {
      calls++;
      return new Promise((resolve) => {
        release = resolve;
      });
    }, 60_000),
    60_000,
    silentLogging(),
  );

  const first = poller.tick();
  await poller.tick();
  release(agyUsage);
  await first;

  assert.equal(calls, 1);
});

void test('UsagePoller polls immediately on start and stops cleanly', async () => {
  let calls = 0;
  const poller = new UsagePoller(
    'agy',
    new CachedUsageLoader(() => {
      calls++;
      return Promise.resolve(agyUsage);
    }, 60_000),
    60_000,
    silentLogging(),
  );

  poller.start();
  poller.start();
  await new Promise((resolve) => setImmediate(resolve));
  poller.stop();

  assert.equal(calls, 1);
});

void test('UsagePoller rejects a non-positive interval', () => {
  assert.throws(
    () =>
      new UsagePoller(
        'agy',
        new CachedUsageLoader(() => Promise.resolve(agyUsage), 1_000),
        0,
        silentLogging(),
      ),
    /positive/,
  );
});

void test('createAgentUsageProxy polls by default and can disable polling', () => {
  const loader = () => Promise.resolve(agyUsage);

  const polling = createAgentUsageProxy({
    agent: 'codex',
    logging: silentLogging(),
    loader,
  });
  assert.ok(polling.poller instanceof UsagePoller);
  assert.equal(AGENT_USAGE_DEFAULT_POLL_INTERVAL_MS.codex, 60_000);

  const quiet = createAgentUsageProxy({
    agent: 'codex',
    logging: silentLogging(),
    loader,
    pollIntervalMs: 0,
  });
  assert.equal(quiet.poller, undefined);
});

void test('createAgentUsageProxy keeps /healthz ready while polls fail', async () => {
  const proxy = createAgentUsageProxy({
    agent: 'codex',
    logging: silentLogging(),
    loader: () =>
      Promise.reject(
        new CodexTokenRefreshError('refresh token reused', { permanent: true }),
      ),
  });

  await proxy.poller?.tick();
  proxy.start(0);
  try {
    const address = (
      proxy.server as unknown as {
        httpServer: import('node:http').Server;
      }
    ).httpServer.address();
    assert.ok(address && typeof address === 'object');
    const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ready: true,
      error: 'reauth required: refresh token reused',
    });
  } finally {
    await proxy.stop();
  }
});

const claudeUsage = (opus: boolean): AgentUsagePayload => ({
  agent: 'claude',
  five_hour: { utilization: 12, resets_at: '2026-10-02T11:20:00+00:00' },
  seven_day: { utilization: 35, resets_at: null },
  seven_day_sonnet: null,
  seven_day_opus: opus
    ? { utilization: 50, resets_at: '2026-10-06T04:00:00+00:00' }
    : null,
  limits: [],
  extra_usage: null,
});

void test('usageSamples normalises every provider onto window and scope', () => {
  assert.deepEqual(usageSamples(claudeUsage(true)), [
    {
      window: 'five_hour',
      scope: 'all',
      usedPercent: 12,
      resetsAt: Date.parse('2026-10-02T11:20:00Z') / 1000,
    },
    { window: 'seven_day', scope: 'all', usedPercent: 35, resetsAt: undefined },
    {
      window: 'seven_day',
      scope: 'opus',
      usedPercent: 50,
      resetsAt: Date.parse('2026-10-06T04:00:00Z') / 1000,
    },
  ]);

  const codexWindow = (used: number, seconds: number, reset: number) => ({
    used_percent: used,
    limit_window_seconds: seconds,
    reset_after_seconds: reset,
    limit_reached: false,
  });
  assert.deepEqual(
    usageSamples(
      {
        agent: 'codex',
        plan_type: 'plus',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: codexWindow(13, 18_000, 600),
          secondary_window: codexWindow(27, 604_800, 86_400),
        },
      },
      () => 1_000_000,
    ),
    [
      { window: 'five_hour', scope: 'all', usedPercent: 13, resetsAt: 1_600 },
      { window: 'seven_day', scope: 'all', usedPercent: 27, resetsAt: 87_400 },
    ],
  );

  const [sample] = usageSamples({
    agent: 'agy',
    families: emptyAgyFamilies,
    groups: [
      {
        name: 'Gemini Models',
        families: ['gemini'],
        models: ['Gemini Flash', 'Gemini Pro'],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            normalized_window: 'five_hour',
            remaining_fraction: 0.75,
            reset_time: '2026-10-02T10:00:00Z',
            limit_reached: false,
          },
        ],
      },
    ],
  });
  assert.deepEqual(sample, {
    window: 'five_hour',
    scope: 'gemini',
    usedPercent: 25,
    resetsAt: Date.parse('2026-10-02T10:00:00Z') / 1000,
  });
});

void test('usageSamples maps all observed agy families and keeps missing windows explicit', () => {
  const agyPayload: AgentUsagePayload = {
    agent: 'agy',
    families: emptyAgyFamilies,
    groups: [
      {
        name: 'Gemini Models',
        families: ['gemini'],
        models: ['Gemini Flash', 'Gemini Pro'],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit',
            window: 'weekly',
            normalized_window: 'seven_day',
            remaining_fraction: 0.9,
            reset_time: '2026-10-24T00:00:00Z',
            limit_reached: false,
          },
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit',
            window: '5h',
            normalized_window: 'five_hour',
            remaining_fraction: 0.8,
            reset_time: '2026-10-17T16:00:00Z',
            limit_reached: false,
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        families: ['claude', 'gpt'],
        models: ['Claude Opus', 'Claude Sonnet', 'GPT-OSS'],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: '3p-weekly',
            name: 'Weekly Limit',
            window: 'weekly',
            normalized_window: 'seven_day',
            remaining_fraction: 0.7,
            reset_time: '2026-10-24T12:00:00Z',
            limit_reached: false,
          },
          {
            id: '3p-5h',
            name: 'Five Hour Limit',
            window: '5h',
            normalized_window: 'five_hour',
            remaining_fraction: 0.6,
            reset_time: '2026-10-17T17:00:00Z',
            limit_reached: false,
          },
        ],
      },
      {
        name: 'Gemini 4 Argon',
        families: ['argon'],
        models: [],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'gemini-argon-wtu-weekly',
            name: 'Argon Weekly Limit',
            window: 'weekly',
            normalized_window: 'seven_day',
            remaining_fraction: 1,
            reset_time: '2026-10-24T12:00:00Z',
            limit_reached: false,
          },
        ],
      },
      {
        name: 'Custom Unrecognized Group',
        families: [],
        models: [],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'custom-weekly',
            name: 'Custom Weekly',
            window: 'weekly',
            normalized_window: 'seven_day',
            remaining_fraction: 0.5,
            reset_time: '2026-10-24T12:00:00Z',
            limit_reached: false,
          },
        ],
      },
    ],
  };

  const samples = usageSamples(agyPayload);

  // Gemini family
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'gemini' &&
        s.window === 'five_hour' &&
        Math.round(s.usedPercent) === 20,
    ),
  );
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'gemini' &&
        s.window === 'seven_day' &&
        Math.round(s.usedPercent) === 10,
    ),
  );

  // Claude family (from shared 3p group)
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'claude' &&
        s.window === 'five_hour' &&
        Math.round(s.usedPercent) === 40,
    ),
  );
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'claude' &&
        s.window === 'seven_day' &&
        Math.round(s.usedPercent) === 30,
    ),
  );

  // GPT family (from shared 3p group)
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'gpt' &&
        s.window === 'five_hour' &&
        Math.round(s.usedPercent) === 40,
    ),
  );
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'gpt' &&
        s.window === 'seven_day' &&
        Math.round(s.usedPercent) === 30,
    ),
  );

  // Argon family: only seven_day exists, five_hour MUST NOT exist (not 0%, not 100%)
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'argon' && s.window === 'seven_day' && s.usedPercent === 0,
    ),
  );
  assert.equal(
    samples.some((s) => s.scope === 'argon' && s.window === 'five_hour'),
    false,
  );

  // Unrecognized group falls back to group name
  assert.ok(
    samples.some(
      (s) =>
        s.scope === 'Custom Unrecognized Group' && s.window === 'seven_day',
    ),
  );
});

void test('usageSamples produces 0 to 100 usedPercent for boundary fractions', () => {
  const agyPayload: AgentUsagePayload = {
    agent: 'agy',
    families: emptyAgyFamilies,
    groups: [
      {
        name: 'Boundary Group',
        families: ['gemini'],
        models: [],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'exhausted',
            name: 'Exhausted',
            window: '5h',
            normalized_window: 'five_hour',
            remaining_fraction: 0,
            reset_time: '2026-10-17T17:00:00Z',
            limit_reached: true,
          },
          {
            id: 'full',
            name: 'Full',
            window: 'weekly',
            normalized_window: 'seven_day',
            remaining_fraction: 1,
            reset_time: '2026-10-24T12:00:00Z',
            limit_reached: false,
          },
        ],
      },
    ],
  };

  const samples = usageSamples(agyPayload);
  assert.equal(samples.find((s) => s.window === 'five_hour')?.usedPercent, 100);
  assert.equal(samples.find((s) => s.window === 'seven_day')?.usedPercent, 0);
});

void test('usageSamples assigns gemini scope when resolving families without cross-contaminating from prose', () => {
  const agyPayload: AgentUsagePayload = {
    agent: 'agy',
    families: emptyAgyFamilies,
    groups: [
      {
        name: 'Gemini Models',
        families: [], // Forces fallback to resolveAgyFamilies
        models: ['Gemini Flash', 'Gemini Pro'],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit',
            window: '5h',
            normalized_window: 'five_hour',
            remaining_fraction: 0.85,
            reset_time: '2026-10-17T17:00:00Z',
            limit_reached: false,
          },
        ],
      },
    ],
  };

  const samples = usageSamples(agyPayload);
  assert.equal(samples.length, 1);
  assert.equal(samples[0]?.scope, 'gemini');
  assert.equal(samples[0]?.window, 'five_hour');
  assert.equal(Math.round(samples[0]?.usedPercent ?? 0), 15);
});

void test('usageSamples prefers the dedicated family group over an earlier shared group', () => {
  const agyPayload: AgentUsagePayload = {
    agent: 'agy',
    families: emptyAgyFamilies,
    groups: [
      {
        name: 'Gemini Models',
        families: ['gemini', 'argon'],
        models: ['Gemini Flash', 'Gemini 4 Argon'],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit',
            window: 'weekly',
            normalized_window: 'seven_day',
            remaining_fraction: 0.9,
            reset_time: '2026-10-24T00:00:00Z',
            limit_reached: false,
          },
        ],
      },
      {
        name: 'Gemini 4 Argon',
        families: ['argon'],
        models: [],
        five_hour: null,
        seven_day: null,
        buckets: [
          {
            id: 'gemini-argon-wtu-weekly',
            name: 'Argon Weekly Limit',
            window: 'weekly',
            normalized_window: 'seven_day',
            remaining_fraction: 0.5,
            reset_time: '2026-10-24T12:00:00Z',
            limit_reached: false,
          },
        ],
      },
    ],
  };

  const samples = usageSamples(agyPayload);
  const argonSamples = samples.filter((s) => s.scope === 'argon');
  assert.equal(argonSamples.length, 1);
  assert.equal(argonSamples[0]?.window, 'seven_day');
  assert.equal(Math.round(argonSamples[0]?.usedPercent ?? 0), 50);
});

void test('createAgentUsageProxy exports usage gauges and drops windows that disappear', async () => {
  let opus = true;
  const proxy = createAgentUsageProxy({
    agent: 'claude',
    logging: silentLogging(),
    loader: () => Promise.resolve(claudeUsage(opus)),
    pollIntervalMs: 0,
    cacheTtlMs: 0,
  });
  proxy.start(0);
  try {
    const address = (
      proxy.server as unknown as {
        httpServer: import('node:http').Server;
      }
    ).httpServer.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const metrics = async () => {
      assert.equal((await fetch(`${base}/usage`)).status, 200);
      return (await fetch(`${base}/metrics`)).text();
    };

    const first = await metrics();
    assert.match(
      first,
      /agent_usage_used_percent\{agent="claude",scope="all",window="five_hour"\} 12/,
    );
    assert.match(
      first,
      /agent_usage_used_percent\{agent="claude",scope="opus",window="seven_day"\} 50/,
    );
    assert.match(
      first,
      /agent_usage_resets_at_timestamp_seconds\{agent="claude",scope="all",window="five_hour"\} 1790\d+/,
    );
    assert.doesNotMatch(
      first,
      /agent_usage_resets_at_timestamp_seconds\{agent="claude",scope="all",window="seven_day"\}/,
    );

    opus = false;
    const second = await metrics();
    assert.doesNotMatch(second, /scope="opus"/);
    assert.match(
      second,
      /agent_usage_used_percent\{agent="claude",scope="all",window="seven_day"\} 35/,
    );
  } finally {
    await proxy.stop();
  }
});

void test('agent-usage-proxy bin rejects PORT above 65535 as a config error', () => {
  const bin = fileURLToPath(new URL('../bin/agent-usage-proxy.js', import.meta.url));
  const result = spawnSync(process.execPath, [bin], {
    env: { ...process.env, PORT: '70000', USAGE_AGENT: 'codex' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /PORT must be at most 65535, got "70000"/);
});

void test('agent-usage-proxy bin shuts down once on repeated signals', async () => {
  const bin = fileURLToPath(new URL('../bin/agent-usage-proxy.js', import.meta.url));
  const child = spawn(process.execPath, [bin], {
    env: {
      ...process.env,
      USAGE_AGENT: 'agy',
      USAGE_POLL_INTERVAL_MS: '0',
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let signalsSent = false;
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`proxy did not exit after repeated signals: ${output}`));
      }, 10_000);
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (!signalsSent && output.includes('agent usage proxy listening')) {
          signalsSent = true;
          setTimeout(() => {
            child.kill('SIGTERM');
            child.kill('SIGINT');
          }, 50);
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.on('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    },
  );
  assert.equal(signalsSent, true, output);
  assert.deepEqual(result, { code: 0, signal: null }, output);
  assert.equal(output.match(/shutting down/g)?.length, 1, output);
  assert.doesNotMatch(output, /shutdown failed/);
});

for (const [agent, expected] of [
  [undefined, 'USAGE_AGENT must be one of: claude, codex, agy; got ""'],
  ['unknown', 'USAGE_AGENT must be one of: claude, codex, agy; got "unknown"'],
] as const) {
  void test(`agent-usage-proxy bin rejects ${agent ?? 'missing'} USAGE_AGENT`, () => {
    const bin = fileURLToPath(
      new URL('../bin/agent-usage-proxy.js', import.meta.url),
    );
    const result = spawnSync(process.execPath, [bin], {
      env: { ...process.env, USAGE_AGENT: agent },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, `${expected}\n`);
  });
}

for (const [name, value] of [
  ['USAGE_CACHE_TTL_MS', '1.5'],
  ['USAGE_CACHE_TTL_MS', '-1'],
  ['USAGE_POLL_INTERVAL_MS', '1.5'],
  ['USAGE_POLL_INTERVAL_MS', '-1'],
  ['USAGE_POLL_INTERVAL_MS', '08'],
  ['USAGE_POLL_INTERVAL_MS', 'abc'],
  ['PORT', '08'],
] as const) {
  void test(`agent-usage-proxy bin rejects ${name}=${value}`, () => {
    const bin = fileURLToPath(
      new URL('../bin/agent-usage-proxy.js', import.meta.url),
    );
    const result = spawnSync(process.execPath, [bin], {
      env: {
        ...process.env,
        USAGE_AGENT: 'codex',
        PORT: '8080',
        USAGE_CACHE_TTL_MS: '0',
        USAGE_POLL_INTERVAL_MS: '0',
        [name]: value,
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 2);
    assert.equal(
      result.stderr,
      `${name} must be a non-negative integer, got "${value}"\n`,
    );
  });
}
