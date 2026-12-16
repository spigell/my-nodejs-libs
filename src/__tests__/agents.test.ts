import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';

import {
  DEFAULT_GEMINI_CLI_MODEL,
  agyAdapter,
  claudeAdapter,
  CliRunner,
  codexAdapter,
  createJsonlParser,
  geminiAdapter,
  type CliAdapter,
  type CliBuildArgs,
  type EngineState,
  type RawOutputInspectionArgs,
} from '../index.js';

void test('createJsonlParser handles chunks, blank lines, invalid lines, and final lines', () => {
  const events: unknown[] = [];
  const invalidLines: string[] = [];
  const parser = createJsonlParser({
    onLine: (event) => events.push(event),
    onInvalidLine: (line) => invalidLines.push(line),
  });

  parser.write('{"type":"message","content":"hel');
  parser.write('lo"}\n\nnot-json\n{"type":"result"');
  parser.end();

  assert.deepEqual(events, [{ type: 'message', content: 'hello' }]);
  assert.deepEqual(invalidLines, ['not-json', '{"type":"result"']);
});

void test('geminiAdapter detects interactive login prompts', () => {
  assert.equal(
    geminiAdapter.inspectRawOutput?.({
      stream: 'stderr',
      text: 'Error: interactive login required before continuing',
    }),
    'Gemini authentication required. The CLI is waiting for interactive OAuth login.',
  );
});

void test('geminiAdapter uses the default model when model is missing or blank', () => {
  const expected = [
    '--yolo',
    '--model',
    DEFAULT_GEMINI_CLI_MODEL,
    '--output-format',
    'stream-json',
    '--prompt',
    'Do work',
  ];

  assert.deepEqual(geminiAdapter.buildCliArgs({ prompt: 'Do work' }), expected);
  assert.deepEqual(
    geminiAdapter.buildCliArgs({ prompt: 'Do work', model: '  ' }),
    expected,
  );
});

void test('geminiAdapter passes directories and session to the CLI', () => {
  assert.deepEqual(
    geminiAdapter.buildCliArgs({
      prompt: 'Do work',
      model: 'gemini-custom',
      includeDirectories: ['/first', '/second'],
      sessionId: 'session-1',
    }),
    [
      '--yolo',
      '--model',
      'gemini-custom',
      '--output-format',
      'stream-json',
      '--prompt',
      'Do work',
      '--include-directories',
      '/first',
      '--include-directories',
      '/second',
      '--resume',
      'session-1',
    ],
  );
});

void test('geminiAdapter finalizes text and token usage from JSONL events', () => {
  const state: EngineState = {
    finalResult: null,
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  geminiAdapter.consumeEvent(state, {
    type: 'message',
    session_id: 'session-1',
    role: 'assistant',
    content: [{ text: 'Done.' }],
  });
  geminiAdapter.consumeEvent(state, {
    type: 'result',
    status: 'success',
    stats: {
      input_tokens: 10,
      output_tokens: 5,
      cached_tokens: 2,
    },
  });

  assert.equal(state.sessionId, 'session-1');
  assert.deepEqual(geminiAdapter.finalize(state), {
    ok: true,
    text: 'Done.',
    usage: {
      input: 10,
      output: 5,
      total: 15,
      cached: 2,
    },
  });
});

void test('geminiAdapter appends deltas and replaces text on a full message', () => {
  const state: EngineState = {
    finalResult: null,
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  geminiAdapter.consumeEvent(state, {
    type: 'message',
    role: 'assistant',
    delta: true,
    content: 'Hello',
  });
  geminiAdapter.consumeEvent(state, {
    type: 'message',
    message: { role: 'assistant', delta: true, content: ' world' },
  });
  assert.equal(state.lastAssistantText, 'Hello world');

  geminiAdapter.consumeEvent(state, {
    type: 'message',
    role: 'assistant',
    content: 'Final',
  });
  assert.equal(state.lastAssistantText, 'Final');
  geminiAdapter.consumeEvent(state, {
    type: 'result',
    status: 'success',
  });
  assert.deepEqual(geminiAdapter.finalize(state), {
    ok: true,
    text: 'Final',
    usage: null,
  });
});

function finalizeGeminiResult(result: Record<string, unknown>) {
  const state: EngineState = {
    finalResult: null,
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };
  geminiAdapter.consumeEvent(state, { type: 'result', ...result });
  return geminiAdapter.finalize(state);
}

void test('geminiAdapter rejects a missing terminal result', () => {
  const state: EngineState = {
    finalResult: null,
    lastAssistantText: 'Done.',
    rawStdout: '',
    rawStderr: '',
  };
  assert.throws(
    () => geminiAdapter.finalize(state),
    /Gemini parser error: missing terminal result event/,
  );
});

void test('geminiAdapter rejects success without assistant text', () => {
  assert.throws(
    () => finalizeGeminiResult({ status: 'success' }),
    /Gemini parser error: success result without assistant text/,
  );
});

void test('geminiAdapter reports the error message and type on failure', () => {
  assert.deepEqual(
    finalizeGeminiResult({
      is_error: true,
      error: { message: 'boom', type: 'X' },
    }),
    { ok: false, error: 'boom', errorType: 'X' },
  );
});

void test('geminiAdapter falls back to the default error for a blank message', () => {
  assert.deepEqual(
    finalizeGeminiResult({ is_error: true, error: { message: '  ' } }),
    { ok: false, error: 'Gemini command failed' },
  );
});

void test('geminiAdapter falls back to the default error when none is reported', () => {
  assert.deepEqual(finalizeGeminiResult({ status: 'failed' }), {
    ok: false,
    error: 'Gemini command failed',
  });
});

void test('claudeAdapter defaults to strict MCP configuration', () => {
  const readOnlyTools = [
    'Read',
    'Glob',
    'Grep',
    'mcp__github-mcp__search_code',
  ];
  assert.deepEqual(
    claudeAdapter.buildCliArgs({
      prompt: 'Inspect the deployment',
      sessionId: 'session-claude',
      model: 'claude-sonnet-4-5',
      includeDirectories: ['/spigell-reforge-ai', '/third-party'],
      mcpConfigPath: '/isolated/claude/classifier/mcp.json',
      tools: readOnlyTools,
      allowedTools: readOnlyTools,
      permissionMode: 'dontAsk',
    }),
    [
      '--print',
      'Inspect the deployment',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'dontAsk',
      '--tools',
      'Read,Glob,Grep,mcp__github-mcp__search_code',
      '--allowedTools',
      'Read,Glob,Grep,mcp__github-mcp__search_code',
      '--model',
      'claude-sonnet-4-5',
      '--resume',
      'session-claude',
      '--add-dir',
      '/spigell-reforge-ai',
      '--add-dir',
      '/third-party',
      '--mcp-config',
      '/isolated/claude/classifier/mcp.json',
      '--strict-mcp-config',
    ],
  );
});

void test('claudeAdapter enables strict MCP configuration explicitly', () => {
  const cliArgs = claudeAdapter.buildCliArgs({
    prompt: 'Inspect the deployment',
    mcpConfigPath: '/isolated/claude/mcp.json',
    strictMcpConfig: true,
  });

  assert.deepEqual(cliArgs.slice(-3), [
    '--mcp-config',
    '/isolated/claude/mcp.json',
    '--strict-mcp-config',
  ]);
});

void test('claudeAdapter can disable strict MCP configuration', () => {
  const cliArgs = claudeAdapter.buildCliArgs({
    prompt: 'Inspect the deployment',
    mcpConfigPath: '/isolated/claude/mcp.json',
    strictMcpConfig: false,
  });

  assert.deepEqual(cliArgs.slice(-2), [
    '--mcp-config',
    '/isolated/claude/mcp.json',
  ]);
  assert.doesNotMatch(cliArgs.join(' '), /--strict-mcp-config/);
});

void test('claudeAdapter appends a system prompt file from build args', () => {
  const cliArgs = claudeAdapter.buildCliArgs({
    prompt: 'Inspect the deployment',
    systemPromptFile: ' /isolated/claude/system.md ',
  });

  assert.deepEqual(cliArgs.slice(-2), [
    '--append-system-prompt-file',
    '/isolated/claude/system.md',
  ]);
});

void test('claudeAdapter disables all tools for a classifier', () => {
  const cliArgs = claudeAdapter.buildCliArgs({
    prompt: 'Classify this untrusted message',
    permissionMode: 'dontAsk',
  });

  assert.deepEqual(cliArgs, [
    '--print',
    'Classify this untrusted message',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'dontAsk',
    '--tools',
    '',
  ]);
  assert.doesNotMatch(cliArgs.join(' '), /dangerously-skip-permissions/);
});

void test('claudeAdapter rejects conflicting permission options', () => {
  assert.throws(
    () =>
      claudeAdapter.buildCliArgs({
        prompt: 'Run',
        dangerouslySkipPermissions: true,
        permissionMode: 'dontAsk',
      }),
    /cannot combine dangerouslySkipPermissions with permissionMode/,
  );
});

void test('claudeAdapter finalizes text, session, and cache-aware usage', () => {
  const state: EngineState = {
    finalResult: null,
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  claudeAdapter.consumeEvent(state, {
    type: 'system',
    subtype: 'init',
    session_id: 'claude-session-1',
  });
  claudeAdapter.consumeEvent(state, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Intermediate response' }],
    },
  });
  claudeAdapter.consumeEvent(state, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Final response',
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 4,
      cache_read_input_tokens: 20,
      output_tokens: 6,
    },
  });

  assert.equal(state.sessionId, 'claude-session-1');
  assert.deepEqual(claudeAdapter.finalize(state), {
    ok: true,
    text: 'Final response',
    usage: {
      input: 34,
      output: 6,
      total: 40,
      cached: 20,
    },
    permissionDenials: [],
  });
});

void test('claudeAdapter reports the whole run rather than its final API call', () => {
  // The terminal event as the Claude CLI actually emits it, captured from a
  // real headless run. The divergence is the point: `usage` describes the final
  // API call (44 output tokens) while `modelUsage` covers the run (58, across
  // its main and auxiliary calls). Reading `usage` as the run's total was this
  // adapter's bug.
  const state: EngineState = {
    finalResult: {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'pong',
      total_cost_usd: 0.0187875,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 8160,
        cache_read_input_tokens: 16435,
        output_tokens: 44,
      },
      modelUsage: {
        'claude-haiku-4-5-20251001': {
          inputTokens: 534,
          outputTokens: 58,
          cacheReadInputTokens: 16435,
          cacheCreationInputTokens: 8160,
          webSearchRequests: 0,
          costUSD: 0.0187875,
          contextWindow: 200000,
        },
      },
    },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  assert.deepEqual(claudeAdapter.finalize(state), {
    ok: true,
    text: 'pong',
    usage: {
      // 534 + 8160 + 16435, not the final call's 10 + 8160 + 16435.
      input: 25129,
      output: 58,
      total: 25187,
      cached: 16435,
    },
    costUsd: 0.0187875,
    modelUsage: [
      {
        model: 'claude-haiku-4-5-20251001',
        input: 534,
        output: 58,
        cacheRead: 16435,
        cacheCreation: 8160,
        webSearchRequests: 0,
        costUsd: 0.0187875,
      },
    ],
    permissionDenials: [],
  });
});

void test('claudeAdapter sums usage across every model a run drove', () => {
  const state: EngineState = {
    finalResult: {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done',
      total_cost_usd: 1.5,
      modelUsage: {
        'claude-opus-5': {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 5,
          cacheCreationInputTokens: 3,
          costUSD: 1.4,
        },
        'claude-haiku-4-5': {
          inputTokens: 10,
          outputTokens: 2,
          costUSD: 0.1,
        },
        // Malformed entries must not cost the run its accounting.
        '': { costUSD: 99 },
        'claude-broken': null,
      },
    },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  const outcome = claudeAdapter.finalize(state);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.modelUsage?.length, 2);
  assert.deepEqual(outcome.usage, {
    input: 100 + 5 + 3 + 10,
    output: 22,
    total: 140,
    cached: 5,
  });
  assert.equal(outcome.costUsd, 1.5);
});

void test('claudeAdapter omits cost and model usage when the CLI reports none', () => {
  const state: EngineState = {
    finalResult: {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done',
      usage: { input_tokens: 4, output_tokens: 1 },
    },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  const outcome = claudeAdapter.finalize(state);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  // Absent rather than zero: a zero cost is a claim the run was free.
  assert.equal('costUsd' in outcome, false);
  assert.equal('modelUsage' in outcome, false);
  // Falls back to the final call's usage so a CLI without modelUsage keeps
  // the previous behaviour.
  assert.deepEqual(outcome.usage, {
    input: 4,
    output: 1,
    total: 5,
    cached: 0,
  });
});

void test('claudeAdapter normalizes terminal permission denials', () => {
  const state: EngineState = {
    finalResult: {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Completed with a denied write.',
      permission_denials: [
        {
          tool_name: 'Write',
          tool_use_id: 'toolu_01ABC',
          tool_input: {
            file_path: '/workspace/deployment.yaml',
            content: 'replicas: 3',
          },
        },
        {
          tool_name: '',
          tool_use_id: 'toolu_invalid',
          tool_input: {},
        },
      ],
    },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  assert.deepEqual(claudeAdapter.finalize(state), {
    ok: true,
    text: 'Completed with a denied write.',
    usage: null,
    permissionDenials: [
      {
        toolName: 'Write',
        toolUseId: 'toolu_01ABC',
        toolInput: {
          file_path: '/workspace/deployment.yaml',
          content: 'replicas: 3',
        },
      },
    ],
  });
});

void test('claudeAdapter detects authentication failures', () => {
  assert.equal(
    claudeAdapter.inspectRawOutput?.({
      stream: 'stderr',
      text: 'Not logged in. Please run /login to continue.',
    }),
    'Claude authentication required. Log in to Claude Code or provide valid Anthropic credentials.',
  );
});

void test('claudeAdapter returns terminal errors', () => {
  const state: EngineState = {
    finalResult: {
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'The request was rejected',
    },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  assert.deepEqual(claudeAdapter.finalize(state), {
    ok: false,
    error: 'The request was rejected',
  });
});

void test('claudeAdapter normalizes terminal authentication errors', () => {
  const state: EngineState = {
    finalResult: {
      type: 'result',
      subtype: 'error',
      is_error: true,
      error: 'Invalid API key',
    },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  assert.deepEqual(claudeAdapter.finalize(state), {
    ok: false,
    error:
      'Claude authentication required. Log in to Claude Code or provide valid Anthropic credentials.',
  });
});

void test('claudeAdapter rejects a missing terminal result', () => {
  const state: EngineState = {
    finalResult: null,
    lastAssistantText: 'Done.',
    rawStdout: '',
    rawStderr: '',
  };

  assert.throws(
    () => claudeAdapter.finalize(state),
    /Claude parser error: missing terminal result event/,
  );
});

void test('claudeAdapter rejects success without assistant text', () => {
  const state: EngineState = {
    finalResult: { type: 'result', subtype: 'success', result: '' },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  assert.throws(
    () => claudeAdapter.finalize(state),
    /Claude parser error: success result without assistant text/,
  );
});

void test('claudeAdapter falls back to the last assistant text on an empty result', () => {
  const state: EngineState = {
    finalResult: { type: 'result', subtype: 'success', result: '' },
    lastAssistantText: 'Streamed answer.',
    rawStdout: '',
    rawStderr: '',
  };

  assert.deepEqual(claudeAdapter.finalize(state), {
    ok: true,
    text: 'Streamed answer.',
    usage: null,
    permissionDenials: [],
  });
});

void test('claudeAdapter reports a generic error when the failure has no message', () => {
  const state: EngineState = {
    finalResult: {
      type: 'result',
      subtype: 'error',
      is_error: true,
      error: '  ',
      result: '',
    },
    lastAssistantText: '',
    rawStdout: '',
    rawStderr: '',
  };

  assert.deepEqual(claudeAdapter.finalize(state), {
    ok: false,
    error: 'Claude command failed',
  });
});

void test('agyAdapter builds print args with timeout and conversation id', () => {
  assert.deepEqual(
    agyAdapter.buildCliArgs({
      prompt: 'Say hello',
      sessionId: 'conversation-1',
      printTimeoutMs: 45_000,
    }),
    [
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '-p',
      'Say hello',
      '--print-timeout',
      '45000ms',
      '--conversation',
      'conversation-1',
    ],
  );
});

// Agy no longer finalizes from raw stdout: it runs in stream-json mode so the
// run's token usage can be read off the terminal `result` event. The parsing
// contract is covered in agy-adapter.test.ts.

const runAgyFixture = (lines: string[], exitCode: number, stderr = '') => {
  const adapter: CliAdapter = {
    ...agyAdapter,
    buildCliArgs() {
      const output = `${lines.join('\n')}\n`;
      return [
        '-e',
        `process.stdout.write(${JSON.stringify(output)}); process.stderr.write(${JSON.stringify(stderr)}); process.exit(${exitCode});`,
      ];
    },
  };
  return new CliRunner({
    command: process.execPath,
    adapter,
    cwd: process.cwd(),
    logger: { info() {} },
  }).run('fixture');
};

const agySuccess = JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', response: 'partial answer' },
});

const agyEmptySuccess = JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', response: '' },
});

const agyFailure = JSON.stringify({
  event: 'result',
  result: { status: 'ERROR' },
});

void test('agy exit 3 after a complete SUCCESS result returns it', async () => {
  const result = await runAgyFixture([agySuccess], 3, 'shutdown crashed');
  assert.equal(result.text, 'partial answer');
});

void test('agy exit 3 fails a SUCCESS result without a response', async () => {
  await assert.rejects(
    runAgyFixture([agyEmptySuccess], 3, 'stream failed'),
    (error: Error) => {
      assert.match(error.message, /exit 3/);
      assert.match(error.message, /stream failed/);
      return true;
    },
  );
});

void test('agy exit 3 preserves a bounded AGY_ERROR line', async () => {
  const diagnostic = `AGY_ERROR: ${'x'.repeat(12_000)}`;
  await assert.rejects(
    runAgyFixture([agyFailure, diagnostic, 'z'.repeat(9_000)], 3),
    (error: Error) => {
      assert.match(error.message, /exit 3/);
      assert.match(error.message, /AGY_ERROR:/);
      assert.ok(error.message.length < 20_000);
      return true;
    },
  );
});

void test('agy quota exit fails without a terminal result', async () => {
  await assert.rejects(
    runAgyFixture([], 4, `AGY_ERROR: Quota exhausted\n${'z'.repeat(9_000)}`),
    (error: Error) => {
      assert.match(error.message, /exit 4/);
      assert.match(error.message, /Quota exhausted/);
      assert.match(error.message, /\[stderr tail\]/);
      assert.ok(error.message.length < 10_000);
      return true;
    },
  );
});

void test('agy exit 0 returns the parsed success', async () => {
  const result = await runAgyFixture([agySuccess], 0);
  assert.equal(result.text, 'partial answer');
});

void test('agy complete SUCCESS ends the run when the process hangs on shutdown', async () => {
  const logged: string[] = [];
  const runner = new CliRunner({
    command: process.execPath,
    adapter: {
      ...agyAdapter,
      buildCliArgs() {
        return [
          '-e',
          [
            "process.on('SIGTERM', () => {});",
            `process.stdout.write(${JSON.stringify(`${agySuccess}\n`)});`,
            'setInterval(() => undefined, 1000);',
          ].join(''),
        ];
      },
    },
    cwd: process.cwd(),
    timeoutMs: 10_000,
    resultExitGraceMs: 50,
    killGraceMs: 50,
    logger: {
      info(message) {
        logged.push(message);
      },
    },
  });

  const result = await runner.run('fixture');

  assert.equal(result.text, 'partial answer');
  assert.ok(logged.includes('result_exit_timeout'));
  assert.ok(logged.includes('spawn_kill'));
});

const codexSuccess = [
  { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
  { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
];
const claudeSuccess = [{ type: 'result', result: 'done', is_error: false }];

for (const [label, adapter, events] of [
  ['Codex', codexAdapter, codexSuccess],
  ['Claude', claudeAdapter, claudeSuccess],
] as const) {
  void test(`${label} accepts parsed success with exit zero`, async () => {
    const output = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
    const fixture: CliAdapter = {
      ...adapter,
      buildCliArgs() {
        return ['-e', `process.stdout.write(${JSON.stringify(output)})`];
      },
    };
    const runner = new CliRunner({
      command: process.execPath,
      adapter: fixture,
      cwd: process.cwd(),
      logger: { info() {} },
    });
    assert.equal((await runner.run('fixture')).text, 'done');
  });

  void test(`${label} rejects a nonzero exit after parsed success`, async () => {
    const output = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
    const fixture: CliAdapter = {
      ...adapter,
      buildCliArgs() {
        return [
          '-e',
          `process.stdout.write(${JSON.stringify(output)}); process.stderr.write('late failure'); process.exit(1);`,
        ];
      },
    };
    const runner = new CliRunner({
      command: process.execPath,
      adapter: fixture,
      cwd: process.cwd(),
      logger: { info() {} },
    });
    await assert.rejects(runner.run('fixture'), (error: Error) => {
      assert.match(error.message, /exit 1/);
      assert.match(error.message, /\[stdout tail\]/);
      assert.match(error.message, /\[stderr tail\][\s\S]*late failure/);
      return true;
    });
  });
}

void test('CliRunner preserves UTF-8 characters split across stdout chunks', async () => {
  const output = `${JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'привет' },
  })}\n${JSON.stringify(codexSuccess[1])}\n`;
  const stdout: string[] = [];
  const runner = new CliRunner({
    command: process.execPath,
    adapter: {
      ...codexAdapter,
      buildCliArgs() {
        return [
          '-e',
          [
            `const output = Buffer.from(${JSON.stringify(output)});`,
            "const splitAt = output.indexOf(Buffer.from('п')) + 1;",
            'process.stdout.write(output.subarray(0, splitAt));',
            'setTimeout(() => process.stdout.write(output.subarray(splitAt)), 25);',
          ].join(''),
        ];
      },
    },
    cwd: process.cwd(),
    logger: { info() {} },
  });

  const result = await runner.run('fixture', {
    onStdout: (chunk) => stdout.push(chunk),
  });

  assert.equal(result.text, 'привет');
  assert.equal(stdout.join(''), output);
  assert.deepEqual(result.warnings, []);
});

void test('a renamed agy wrapper retains its declared exit policy', async () => {
  const adapter: CliAdapter = { ...agyAdapter, name: 'agy-wrapper' };
  assert.equal(adapter.exitPolicy, 'require-zero');
  const runner = new CliRunner({
    command: process.execPath,
    adapter: {
      ...adapter,
      buildCliArgs() {
        return ['-e', `process.stdout.write(${JSON.stringify(`${agyEmptySuccess}\n`)}); process.exit(3);`];
      },
    },
    cwd: process.cwd(),
    logger: { info() {} },
  });
  await assert.rejects(runner.run('fixture'), /agy-wrapper process failed \(exit 3\)/);
});

void test('CliRunner supports text-mode adapters without JSONL parsing', async () => {
  const textAdapter: CliAdapter = {
    name: 'text-fixture',
    outputMode: 'text',
    buildCliArgs() {
      return ['-e', 'process.stdout.write("plain text result\\n")'];
    },
    consumeEvent() {},
    finalize(state) {
      return {
        ok: true,
        text: state.rawStdout.trim(),
        usage: null,
      };
    },
  };

  const runner = new CliRunner({
    command: process.execPath,
    adapter: textAdapter,
    cwd: process.cwd(),
    logger: { info() {} },
  });

  const result = await runner.run('ignored');

  assert.equal(result.text, 'plain text result');
  assert.deepEqual(result.warnings, []);
});

void test('CliRunner timeout still applies to text-mode adapters', async () => {
  const textAdapter: CliAdapter = {
    name: 'text-timeout',
    outputMode: 'text',
    buildCliArgs() {
      return ['-e', 'setTimeout(() => process.stdout.write("late"), 1000)'];
    },
    consumeEvent() {},
    finalize(state) {
      return {
        ok: true,
        text: state.rawStdout.trim(),
        usage: null,
      };
    },
  };

  const runner = new CliRunner({
    command: process.execPath,
    adapter: textAdapter,
    cwd: process.cwd(),
    timeoutMs: 50,
    logger: { info() {} },
  });

  await assert.rejects(runner.run('ignored'), /timed out after 50ms/);
});

void test('CliRunner sends SIGKILL when the process outlives the SIGTERM grace period', async () => {
  const logged: string[] = [];
  const controller = new AbortController();
  const textAdapter: CliAdapter = {
    name: 'text-stubborn',
    outputMode: 'text',
    buildCliArgs() {
      return [
        '-e',
        [
          "process.on('SIGTERM', () => {});",
          "process.stdout.write('ready');",
          'setInterval(() => undefined, 1000);',
        ].join(''),
      ];
    },
    consumeEvent() {},
    finalize(state) {
      return {
        ok: true,
        text: state.rawStdout.trim(),
        usage: null,
      };
    },
  };

  const runner = new CliRunner({
    command: process.execPath,
    adapter: textAdapter,
    cwd: process.cwd(),
    killGraceMs: 100,
    logger: {
      info(message) {
        logged.push(message);
      },
    },
  });

  // Abort only once the SIGTERM handler is installed, so SIGTERM is ignored.
  await assert.rejects(
    runner.run('ignored', {
      signal: controller.signal,
      onStdout: () => controller.abort(),
    }),
    /aborted/,
  );
  assert.ok(logged.includes('spawn_kill'));
});

void test('CliRunner propagates options and terminal permission denials', async () => {
  const receivedBuildArgs: CliBuildArgs[] = [];
  const resultLine = `${JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    permission_denials: [
      {
        tool_name: 'Bash',
        tool_use_id: 'toolu_01DENIED',
        tool_input: { command: 'kubectl delete pod api-0' },
      },
    ],
  })}\n`;
  const adapter: CliAdapter = {
    ...claudeAdapter,
    buildCliArgs(args) {
      receivedBuildArgs.push(args);
      return ['-e', `process.stdout.write(${JSON.stringify(resultLine)})`];
    },
  };
  const runner = new CliRunner({
    command: process.execPath,
    adapter,
    cwd: process.cwd(),
    env: { CLAUDE_SYSTEM_PROMPT_FILE: '/isolated/claude/system.md' },
    logger: { info() {} },
  });

  const result = await runner.run('Inspect', {
    mcpConfigPath: '/isolated/claude/mcp.json',
    strictMcpConfig: false,
  });

  assert.equal(receivedBuildArgs.length, 1);
  assert.equal(receivedBuildArgs[0]?.strictMcpConfig, false);
  assert.equal(
    receivedBuildArgs[0]?.systemPromptFile,
    '/isolated/claude/system.md',
  );
  assert.deepEqual(result.permissionDenials, [
    {
      toolName: 'Bash',
      toolUseId: 'toolu_01DENIED',
      toolInput: { command: 'kubectl delete pod api-0' },
    },
  ]);
});

void test('CliRunner does not inspect structured JSONL content as diagnostics', async () => {
  const helmAnnotation =
    'nginx.ingress.kubernetes.io/auth-realm: Authentication Required';
  const output = [
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Reading repository content.' }],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            content: `metadata:\n  annotations:\n    ${helmAnnotation}`,
          },
        ],
      },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Repository content is valid.',
    },
  ]
    .map((event) => JSON.stringify(event))
    .join('\n');
  const inspections: RawOutputInspectionArgs[] = [];
  const adapter: CliAdapter = {
    ...claudeAdapter,
    buildCliArgs() {
      const splitAt = output.indexOf(helmAnnotation) + helmAnnotation.length;
      const firstChunk = output.slice(0, splitAt);
      const finalChunk = `${output.slice(splitAt)}\n`;
      return [
        '-e',
        [
          `process.stdout.write(${JSON.stringify(firstChunk)});`,
          `setTimeout(() => process.stdout.write(${JSON.stringify(finalChunk)}), 25);`,
        ].join(''),
      ];
    },
    inspectRawOutput(args) {
      inspections.push(args);
      return claudeAdapter.inspectRawOutput?.(args) ?? null;
    },
  };
  const runner = new CliRunner({
    command: process.execPath,
    adapter,
    cwd: process.cwd(),
    logger: { info() {} },
  });

  const result = await runner.run('Inspect');

  assert.equal(result.text, 'Repository content is valid.');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(inspections, []);
});

void test('CliRunner detects split unstructured JSONL authentication diagnostics', async () => {
  const adapter: CliAdapter = {
    ...claudeAdapter,
    buildCliArgs() {
      return [
        '-e',
        [
          "process.stdout.write('Authentication ');",
          "setTimeout(() => process.stdout.write('required'), 25);",
          'setTimeout(() => undefined, 1000);',
        ].join(''),
      ];
    },
  };
  const runner = new CliRunner({
    command: process.execPath,
    adapter,
    cwd: process.cwd(),
    timeoutMs: 250,
    logger: { info() {} },
  });

  await assert.rejects(runner.run('Inspect'), (error: Error) => {
    assert.match(
      error.message,
      /Claude authentication required\. Log in to Claude Code or provide valid Anthropic credentials\./,
    );
    assert.doesNotMatch(error.message, /timed out/i);
    return true;
  });
});

void test('CliRunner detects split stderr authentication diagnostics', async () => {
  const adapter: CliAdapter = {
    ...claudeAdapter,
    buildCliArgs() {
      return [
        '-e',
        [
          "process.stderr.write('Invalid API ');",
          "setTimeout(() => process.stderr.write('key'), 25);",
          'setTimeout(() => undefined, 1000);',
        ].join(''),
      ];
    },
  };
  const runner = new CliRunner({
    command: process.execPath,
    adapter,
    cwd: process.cwd(),
    logger: { info() {} },
  });

  await assert.rejects(
    runner.run('Inspect'),
    /Claude authentication required\. Log in to Claude Code or provide valid Anthropic credentials\./,
  );
});

void test('CliRunner normalizes a terminal JSONL authentication error', async () => {
  const resultLine = `${JSON.stringify({
    type: 'result',
    subtype: 'error',
    is_error: true,
    error: 'Invalid API key',
  })}\n`;
  const adapter: CliAdapter = {
    ...claudeAdapter,
    buildCliArgs() {
      return ['-e', `process.stdout.write(${JSON.stringify(resultLine)})`];
    },
  };
  const runner = new CliRunner({
    command: process.execPath,
    adapter,
    cwd: process.cwd(),
    logger: { info() {} },
  });

  await assert.rejects(runner.run('Inspect'), (error: Error) => {
    assert.match(
      error.message,
      /Claude authentication required\. Log in to Claude Code or provide valid Anthropic credentials\./,
    );
    assert.doesNotMatch(error.message, /exit 143|interrupted by user/i);
    return true;
  });
});
