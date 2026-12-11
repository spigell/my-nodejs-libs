import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAgentUsage } from '../agents/agent-usage-evaluator.js';
import { MODEL_SLUG_MAP } from '../agents/model-slugs.js';

import {
  getAgyUsage,
  parseAgyUsage,
  resolveAgyFamilies,
} from '../agents/agy-usage.js';

/**
 * Captured verbatim from `agy -p '/usage' --dangerously-skip-permissions
 * --output-format stream-json` on agy 1.3.3 (October 2026). The trailing `result`
 * line is included because the parser must ignore it and read only
 * `command_result`.
 *
 * Upstream observation:
 * - Gemini Models: weekly (`gemini-weekly`) and five-hour (`gemini-5h`)
 * - Claude and GPT models: weekly (`3p-weekly`) and five-hour (`3p-5h`)
 * - Gemini 4 Argon: weekly (`gemini-argon-wtu-weekly`) only. Upstream agy CLI emits
 *   no five-hour bucket for Argon; the absent window originates directly from the
 *   provider/CLI layer, not sidecar parsing or downstream metric normalization.
 */
const commandResultLine = JSON.stringify({
  event: 'command_result',
  command: {
    name: 'usage',
    data: {
      description:
        'Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description:
                'You have used some of your weekly limit, it will fully refresh in 6 days, 11 hours.',
              window: 'weekly',
              remaining_fraction: 0.9186660051345825,
              reset_time: '2026-10-24T00:00:28Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              description:
                'You have used some of your 5-hour limit, it will fully refresh in 4 hours, 39 minutes.',
              window: '5h',
              remaining_fraction: 0.9433193802833557,
              reset_time: '2026-10-17T16:59:43Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description:
            'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
              reset_time: '2026-10-24T12:20:07Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '2026-10-17T17:20:07Z',
            },
          ],
        },
        {
          name: 'Gemini 4 Argon',
          description:
            'For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.',
          buckets: [
            {
              id: 'gemini-argon-wtu-weekly',
              name: 'Gemini 4 Argon Weekly Limit',
              window: 'weekly',
              remaining_fraction: 1,
              reset_time: '2026-10-24T12:20:07Z',
            },
          ],
        },
      ],
    },
  },
});

const resultLine = JSON.stringify({
  event: 'result',
  result: {
    conversation_id: '',
    status: 'SUCCESS',
    response:
      'Gemini Models\tWeekly Limit Remaining\t92%\t2026-10-24T00:00:28Z\nGemini Models\tFive Hour Limit Remaining\t94%\t2026-10-17T16:59:43Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t2026-10-24T12:20:07Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t2026-10-17T17:20:07Z\nGemini 4 Argon\tGemini 4 Argon Weekly Limit\t100%\t2026-10-24T12:20:07Z\n',
    duration_seconds: 0,
    num_turns: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    },
    command: {
      name: 'usage',
      data: {
        description:
          'Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini Flash, Gemini Pro',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                description:
                  'You have used some of your weekly limit, it will fully refresh in 6 days, 11 hours.',
                window: 'weekly',
                remaining_fraction: 0.9186660051345825,
                reset_time: '2026-10-24T00:00:28Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                description:
                  'You have used some of your 5-hour limit, it will fully refresh in 4 hours, 39 minutes.',
                window: '5h',
                remaining_fraction: 0.9433193802833557,
                reset_time: '2026-10-17T16:59:43Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            description:
              'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: '2026-10-24T12:20:07Z',
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '2026-10-17T17:20:07Z',
              },
            ],
          },
          {
            name: 'Gemini 4 Argon',
            description:
              'For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.',
            buckets: [
              {
                id: 'gemini-argon-wtu-weekly',
                name: 'Gemini 4 Argon Weekly Limit',
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: '2026-10-24T12:20:07Z',
              },
            ],
          },
        ],
      },
    },
  },
});

const stdout = `${commandResultLine}\n${resultLine}\n`;

/** Derived from the captured agy 1.3.3 command_result: only the 3p-5h
 * remaining fraction and reset are changed to the agy 1.4.7 reported case.
 * The exact exhausted CLI reply was not available. */
const exhausted3pReply = (missingReset = false): string => {
  const captured = JSON.parse(commandResultLine) as { command: { data: { groups: Array<{ buckets: Array<Record<string, unknown>> }> } } };
  const bucket = captured.command.data.groups[1]!.buckets[1]!;
  bucket.remaining_fraction = 0;
  if (missingReset) delete bucket.reset_time;
  else bucket.reset_time = '';
  return JSON.stringify(captured);
};

void test('evaluator accepts the captured raw agy sidecar body for every agy slug', () => {
  const commandResult = JSON.parse(commandResultLine) as { command: { data: Record<string, unknown> } };
  const raw: Record<string, unknown> = { agent: 'agy', ...commandResult.command.data };
  const normalized = parseAgyUsage(stdout);
  const slugs = Object.keys(MODEL_SLUG_MAP).filter((slug) =>
    /^gemini-|^claude-(opus|sonnet)-5-5-(high|medium|low)$|^gpt-oss-120b-medium$/.test(slug));
  assert.equal(slugs.length, 35);
  const policy = { fiveHourMaxPercent: 80 };
  const now = Date.parse('2026-10-17T12:00:00Z');
  for (const slug of slugs) {
    const actual = evaluateAgentUsage('agy', raw, slug, policy, null, now);
    const expected = evaluateAgentUsage('agy', normalized, slug, policy, null, now);
    assert.deepEqual(actual, expected, slug);
    assert.equal(actual.reasonCode, 'available', slug);
  }
  for (const slug of ['gemini-3.8-flash-medium', 'gemini-4-argon-high', 'claude-opus-5-5-high']) {
    assert.equal(evaluateAgentUsage('agy', raw, slug, policy, null, now).available, true, slug);
  }
  const malformed = structuredClone(raw);
  const groups = malformed.groups as Array<{ buckets: Array<Record<string, unknown>> }>;
  groups[0]!.buckets[0]!.reset_time = 42;
  assert.equal(evaluateAgentUsage('agy', malformed, 'gemini-3.8-flash-medium', policy, null, now).reasonCode, 'missing_window');
});

void test('derived exhausted 3p-5h reply preserves Gemini and closes Claude/GPT', () => {
  for (const missingReset of [false, true]) {
    const usage = parseAgyUsage(exhausted3pReply(missingReset));
    const bucket = usage.families.claude?.five_hour;
    assert.equal(bucket?.remaining_fraction, 0);
    assert.equal(bucket?.limit_reached, true);
    assert.equal(bucket?.reset_time, null);
    assert.equal(usage.families.gpt?.five_hour, bucket);
    const policy = { fiveHourMaxPercent: 80 };
    const now = Date.parse('2026-10-17T12:00:00Z');
    for (const model of ['Gemini 3.8 Flash (High)', 'Gemini 4 Argon']) {
      assert.equal(evaluateAgentUsage('agy', usage, model, policy, null, now).reasonCode, 'available');
    }
    for (const model of ['Claude Opus', 'GPT-OSS']) {
      const verdict = evaluateAgentUsage('agy', usage, model, policy, null, now);
      assert.equal(verdict.reasonCode, 'quota_limit');
      assert.equal(verdict.fiveHourUsedPercent, 100);
      assert.equal(verdict.fiveHourResetAt, null);
    }
  }
});

void test('malformed 3p bucket closes its family while the parsed Gemini family remains usable', () => {
  const captured = JSON.parse(commandResultLine) as { command: { data: { groups: Array<{ buckets: Array<Record<string, unknown>> }> } } };
  captured.command.data.groups[1]!.buckets[1]!.remaining_fraction = 'bad';
  const usage = parseAgyUsage(JSON.stringify(captured));
  const policy = { fiveHourMaxPercent: 80 };
  const now = Date.parse('2026-10-17T12:00:00Z');
  assert.equal(evaluateAgentUsage('agy', usage, 'Gemini 3.8 Flash (High)', policy, null, now).reasonCode, 'available');
  assert.equal(evaluateAgentUsage('agy', usage, 'Claude Opus', policy, null, now).reasonCode, 'missing_window');
});

const nodeEmitting = (text: string) => ({
  command: process.execPath,
  args: ['-e', `process.stdout.write(${JSON.stringify(text)})`],
});

void test('parseAgyUsage reads quota groups and normalizes families from command_result', () => {
  const usage = parseAgyUsage(stdout);

  assert.equal(usage.agent, 'agy');
  assert.equal(usage.groups.length, 3);

  const [gemini, thirdParty, argon] = usage.groups;
  assert.equal(gemini?.name, 'Gemini Models');
  assert.deepEqual(gemini?.families, ['gemini']);
  assert.deepEqual(gemini?.models, ['Gemini Flash', 'Gemini Pro']);

  assert.deepEqual(thirdParty?.families, ['claude', 'gpt']);
  assert.deepEqual(thirdParty?.models, [
    'Claude Opus',
    'Claude Sonnet',
    'GPT-OSS',
  ]);

  assert.equal(argon?.name, 'Gemini 4 Argon');
  assert.deepEqual(argon?.families, ['argon']);
  assert.deepEqual(argon?.models, []);

  const weekly = gemini?.buckets.find(
    (bucket) => bucket.id === 'gemini-weekly',
  );
  assert.equal(weekly?.window, 'weekly');
  assert.equal(weekly?.normalized_window, 'seven_day');
  assert.equal(weekly?.remaining_fraction, 0.9186660051345825);
  assert.equal(weekly?.reset_time, '2026-10-24T00:00:28Z');
  assert.equal(weekly?.limit_reached, false);

  const fiveHour = gemini?.buckets.find((bucket) => bucket.id === 'gemini-5h');
  assert.equal(fiveHour?.window, '5h');
  assert.equal(fiveHour?.normalized_window, 'five_hour');
  assert.equal(fiveHour?.remaining_fraction, 0.9433193802833557);
  assert.equal(fiveHour?.reset_time, '2026-10-17T16:59:43Z');
  assert.equal(fiveHour?.limit_reached, false);
});

void test('parseAgyUsage populates normalized family map covering all observed families', () => {
  const usage = parseAgyUsage(stdout);

  assert.ok(usage.families.gemini);
  assert.equal(usage.families.gemini.family, 'gemini');
  assert.equal(usage.families.gemini.group_name, 'Gemini Models');
  assert.equal(usage.families.gemini.five_hour?.id, 'gemini-5h');
  assert.equal(usage.families.gemini.seven_day?.id, 'gemini-weekly');

  assert.ok(usage.families.claude);
  assert.equal(usage.families.claude.family, 'claude');
  assert.equal(usage.families.claude.group_name, 'Claude and GPT models');
  assert.equal(usage.families.claude.five_hour?.id, '3p-5h');
  assert.equal(usage.families.claude.seven_day?.id, '3p-weekly');

  assert.ok(usage.families.gpt);
  assert.equal(usage.families.gpt.family, 'gpt');
  assert.equal(usage.families.gpt.group_name, 'Claude and GPT models');
  assert.equal(usage.families.gpt.five_hour?.id, '3p-5h');
  assert.equal(usage.families.gpt.seven_day?.id, '3p-weekly');

  assert.ok(usage.families.argon);
  assert.equal(usage.families.argon.family, 'argon');
  assert.equal(usage.families.argon.group_name, 'Gemini 4 Argon');
  assert.equal(usage.families.argon.seven_day?.id, 'gemini-argon-wtu-weekly');
  // Argon has no five-hour limit upstream: missing window must remain explicitly null
  assert.equal(usage.families.argon.five_hour, null);
  assert.equal(usage.groups[2]?.five_hour, null);
});

void test('parseAgyUsage marks an exhausted bucket as limit reached', () => {
  const exhaustedPayload = JSON.stringify({
    event: 'command_result',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Exhausted Group',
            description: 'Custom',
            buckets: [
              {
                id: 'exhausted-5h',
                window: '5h',
                remaining_fraction: 0,
                reset_time: '2026-10-17T17:00:00Z',
              },
            ],
          },
        ],
      },
    },
  });
  const usage = parseAgyUsage(exhaustedPayload);
  const exhausted = usage.groups[0]?.buckets[0];

  assert.equal(exhausted?.remaining_fraction, 0);
  assert.equal(exhausted?.limit_reached, true);
});

void test('resolveAgyFamilies distinguishes group models from explanatory prose', () => {
  // Description mentions Argon in explanatory prose, but the group and models are Gemini
  const geminiFamilies = resolveAgyFamilies(
    'Gemini Models',
    'Models within this group: Gemini Flash, Gemini Pro. Argon quota is separate.',
  );
  assert.deepEqual(geminiFamilies, ['gemini']);

  // Explanatory prose mentioning Argon without "Models within this group:"
  const geminiProseFamilies = resolveAgyFamilies(
    'Gemini Models',
    'Argon quota is separate.',
  );
  assert.deepEqual(geminiProseFamilies, ['gemini']);

  // Description mentions Gemini in explanatory prose, but the group is Argon
  const argonFamilies = resolveAgyFamilies(
    'Gemini 4 Argon',
    'For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.',
  );
  assert.deepEqual(argonFamilies, ['argon']);
});

void test('parseAgyUsage correctly resolves families when descriptions contain explanatory prose mentioning other families', () => {
  const payload = JSON.stringify({
    event: 'command_result',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description:
              'Models within this group: Gemini Flash, Gemini Pro. Argon quota is separate.',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0.9,
                reset_time: '2026-10-24T00:00:00Z',
              },
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.8,
                reset_time: '2026-10-17T17:00:00Z',
              },
            ],
          },
          {
            name: 'Gemini 4 Argon',
            description:
              'For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.',
            buckets: [
              {
                id: 'gemini-argon-wtu-weekly',
                window: 'weekly',
                remaining_fraction: 1.0,
                reset_time: '2026-10-24T12:00:00Z',
              },
            ],
          },
        ],
      },
    },
  });

  const usage = parseAgyUsage(payload);
  assert.deepEqual(usage.groups[0]?.families, ['gemini']);
  assert.deepEqual(usage.groups[0]?.models, ['Gemini Flash', 'Gemini Pro']);
  assert.equal(usage.families.gemini?.group_name, 'Gemini Models');
  assert.equal(usage.families.gemini?.five_hour?.id, 'gemini-5h');
  assert.equal(usage.families.gemini?.seven_day?.id, 'gemini-weekly');

  assert.deepEqual(usage.groups[1]?.families, ['argon']);
  assert.equal(usage.families.argon?.group_name, 'Gemini 4 Argon');
  assert.equal(usage.families.argon?.five_hour, null);
  assert.equal(usage.families.argon?.seven_day?.id, 'gemini-argon-wtu-weekly');
});

void test('parseAgyUsage selects the dedicated Argon group when an earlier group also lists Argon', () => {
  const payload = JSON.stringify({
    event: 'command_result',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini Flash, Gemini 4 Argon',
            buckets: [{
              id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9,
              reset_time: '2026-10-24T00:00:00Z',
            }],
          },
          {
            name: 'Gemini 4 Argon',
            buckets: [{
              id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.5,
              reset_time: '2026-10-24T12:00:00Z',
            }],
          },
        ],
      },
    },
  });
  const usage = parseAgyUsage(payload);
  assert.equal(usage.families.argon?.group_name, 'Gemini 4 Argon');
  assert.equal(usage.families.argon?.seven_day?.remaining_fraction, 0.5);
  assert.equal(usage.families.argon?.five_hour, null);
  assert.equal(usage.families.gemini?.group_name, 'Gemini Models');
});

void test('parseAgyUsage leaves missing windows explicit and handles partial groups', () => {
  const partialPayload = JSON.stringify({
    event: 'command_result',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Five Hour Only Group',
            description: 'Custom',
            buckets: [
              {
                id: 'custom-5h',
                window: '5h',
                remaining_fraction: 0.5,
                reset_time: '2026-10-24T12:00:00Z',
              },
            ],
          },
          {
            name: 'Empty Buckets Group',
            description: 'Custom',
            buckets: [],
          },
        ],
      },
    },
  });

  const usage = parseAgyUsage(partialPayload);
  assert.equal(usage.groups[0]?.five_hour?.id, 'custom-5h');
  assert.equal(usage.groups[0]?.seven_day, null);
  assert.equal(usage.groups[1]?.five_hour, null);
  assert.equal(usage.groups[1]?.seven_day, null);
  assert.equal(usage.families.gemini, null);
  assert.equal(usage.families.argon, null);
  assert.equal(usage.families.claude, null);
  assert.equal(usage.families.gpt, null);
});

void test('parseAgyUsage isolates malformed groups and rejects malformed envelopes', () => {
  const assertParseError = (data: unknown, pattern: RegExp) => {
    const json = JSON.stringify({
      event: 'command_result',
      command: { name: 'usage', data },
    });
    if (!data || typeof data !== 'object' || !('groups' in data) || !Array.isArray(data.groups)) {
      assert.throws(() => parseAgyUsage(json), pattern);
      return;
    }
    const usage = parseAgyUsage(json);
    const group = data.groups[0] as { name?: string };
    if (typeof group?.name === 'string' && group.name.trim()) {
      assert.equal(usage.groups[0]?.name, group.name);
      assert.deepEqual(usage.groups[0]?.buckets, []);
    } else {
      assert.deepEqual(usage.groups, []);
    }
  };

  assertParseError({}, /groups must be an array/);
  assertParseError(
    { groups: ['not an object'] },
    /groups\[0\] must be an object/,
  );
  assertParseError(
    { groups: [{ name: '', buckets: [] }] },
    /groups\[0\]\.name must be a non-empty string/,
  );
  assertParseError(
    { groups: [{ name: 'G', buckets: 'not array' }] },
    /groups\[0\]\.buckets must be an array/,
  );
  assertParseError(
    { groups: [{ name: 'G', buckets: ['not object'] }] },
    /groups\[0\]\.buckets\[0\] must be an object/,
  );
  assertParseError(
    {
      groups: [
        {
          name: 'G',
          buckets: [
            {
              id: 'b',
              window: '5h',
              remaining_fraction: '1',
              reset_time: '2026-10-01',
            },
          ],
        },
      ],
    },
    /remaining_fraction must be a finite number/,
  );
  assertParseError(
    {
      groups: [
        {
          name: 'G',
          buckets: [
            {
              id: 'b',
              window: '5h',
              remaining_fraction: -0.01,
              reset_time: '2026-10-01',
            },
          ],
        },
      ],
    },
    /remaining_fraction must be a finite number between 0 and 1/,
  );
  assertParseError(
    {
      groups: [
        {
          name: 'G',
          buckets: [
            {
              id: 'b',
              window: '5h',
              remaining_fraction: 1.2,
              reset_time: '2026-10-01',
            },
          ],
        },
      ],
    },
    /remaining_fraction must be a finite number between 0 and 1/,
  );
  assertParseError(
    {
      groups: [
        {
          name: 'G',
          buckets: [
            {
              id: 'b',
              window: '',
              remaining_fraction: 1,
              reset_time: '2026-10-01',
            },
          ],
        },
      ],
    },
    /window must be a non-empty string/,
  );
  assertParseError(
    {
      groups: [
        {
          name: 'G',
          buckets: [
            { id: 'b', window: '5h', remaining_fraction: 1, reset_time: 42 },
          ],
        },
      ],
    },
    /reset_time must be a non-empty string/,
  );

  const missingCommand = JSON.stringify({ event: 'command_result' });
  assert.throws(
    () => parseAgyUsage(missingCommand),
    /missing a command object/,
  );

  const missingData = JSON.stringify({ event: 'command_result', command: {} });
  assert.throws(() => parseAgyUsage(missingData), /missing command\.data/);
});

void test('parseAgyUsage accepts boundary remaining_fraction values 0 and 1', () => {
  const payload = JSON.stringify({
    event: 'command_result',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Boundary Group',
            buckets: [
              {
                id: 'zero',
                window: '5h',
                remaining_fraction: 0,
                reset_time: '2026-10-24T12:00:00Z',
              },
              {
                id: 'one',
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: '2026-10-24T12:00:00Z',
              },
            ],
          },
        ],
      },
    },
  });

  const usage = parseAgyUsage(payload);
  assert.equal(usage.groups[0]?.buckets[0]?.remaining_fraction, 0);
  assert.equal(usage.groups[0]?.buckets[0]?.limit_reached, true);
  assert.equal(usage.groups[0]?.buckets[1]?.remaining_fraction, 1);
  assert.equal(usage.groups[0]?.buckets[1]?.limit_reached, false);
});

void test('parseAgyUsage rejects output without a command_result event', () => {
  assert.throws(
    () => parseAgyUsage(`${resultLine}\n`),
    /did not contain a command_result event line/,
  );
});

void test('parseAgyUsage ignores non-JSON noise lines', () => {
  const usage = parseAgyUsage(`warning: something\n${stdout}`);
  assert.equal(usage.groups.length, 3);
});

void test('getAgyUsage parses the spawned CLI output', async () => {
  const usage = await getAgyUsage(nodeEmitting(stdout));

  assert.equal(usage.agent, 'agy');
  assert.equal(usage.groups.length, 3);
});

void test('getAgyUsage rejects when the CLI exits non-zero', async () => {
  await assert.rejects(
    getAgyUsage({
      command: process.execPath,
      args: ['-e', 'process.stderr.write("not logged in"); process.exit(3);'],
    }),
    /exited with code 3: not logged in/,
  );
});

void test('getAgyUsage times out instead of blocking the caller', async () => {
  await assert.rejects(
    getAgyUsage({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60000);'],
      timeoutMs: 250,
    }),
    /timed out after 250ms/,
  );
});

void test('getAgyUsage rejects an already-aborted request without spawning', async () => {
  const controller = new AbortController();
  controller.abort();
  let spawnCalls = 0;

  await assert.rejects(
    getAgyUsage({
      signal: controller.signal,
      spawn: () => {
        spawnCalls++;
        throw new Error('CLI was spawned');
      },
    }),
    /Agy usage command was aborted/,
  );
  assert.equal(spawnCalls, 0);
});

void test('parseAgyUsage tracks only the families a group lists (December 2026 catalogue)', () => {
  // agy 1.5.19 after the Gemini 4 switch: the group names still say "GPT", but
  // no GPT model is listed, and Argon has no dedicated quota any more.
  const payload = JSON.stringify({
    event: 'command_result',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description:
              'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-08T06:10:29Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-12-01T11:10:29Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.58, reset_time: '2026-12-02T07:49:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.96, reset_time: '2026-12-01T11:10:10Z' },
            ],
          },
        ],
      },
    },
  });
  const usage = parseAgyUsage(payload);
  assert.deepEqual(usage.groups[0]?.families, ['gemini']);
  assert.deepEqual(usage.groups[1]?.families, ['claude']);
  assert.equal(usage.families.gemini?.group_name, 'Gemini Models');
  assert.equal(usage.families.claude?.group_name, 'Claude and GPT models');
  assert.equal(usage.families.argon, null);
  assert.equal(usage.families.gpt, null);
});

void test('resolveAgyFamilies reads a GPT family from the group name only when no models are listed', () => {
  assert.deepEqual(
    resolveAgyFamilies('Claude and GPT models', 'Models within this group: Claude Opus 5.5'),
    ['claude'],
  );
  assert.deepEqual(resolveAgyFamilies('Claude and GPT models'), ['claude', 'gpt']);
  assert.deepEqual(
    resolveAgyFamilies('Gemini 4 Argon', 'Models within this group: Gemini 4 Argon'),
    ['argon'],
  );
});
