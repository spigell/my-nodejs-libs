import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  KEEPALIVE_LAST_TEXT,
  KEEPALIVE_TEXT,
  TranscriptReader,
  parseZmxList,
  sessionFileMatches,
  typedText,
} from '../agents/claude-cache-keeper.js';

const ESC = '\x1b';
// Claude Code pads the prompt marker with a no-break space.
const MARKER = '❯\u00a0';

void test('typedText reads an empty input box as empty', () => {
  assert.equal(typedText(`${MARKER}${ESC}[7m ${ESC}[27m`), '');
});

void test('typedText ignores a dim prompt suggestion under the cursor', () => {
  assert.equal(
    typedText(
      `${MARKER}${ESC}[7mf${ESC}[27m${ESC}[2mix the failing test${ESC}[22m`,
    ),
    '',
  );
});

void test('typedText returns a typed draft', () => {
  assert.equal(
    typedText(`${MARKER}deploy the${ESC}[7m ${ESC}[27m`),
    'deploy the',
  );
});

void test('typedText returns a keepalive left in the box', () => {
  assert.equal(typedText(`${MARKER}${KEEPALIVE_TEXT}`), KEEPALIVE_TEXT);
});

const user = (timestamp: string, content: string): string =>
  JSON.stringify({ type: 'user', timestamp, message: { content } }) + '\n';

const assistant = (timestamp: string): string =>
  JSON.stringify({
    type: 'assistant',
    timestamp,
    message: {
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: 200_000,
        cache_creation_input_tokens: 1_000,
        cache_creation: { ephemeral_1h_input_tokens: 1_000 },
      },
    },
  }) + '\n';

void test('TranscriptReader tracks the cache, the last real prompt and the last bump', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-keeper-'));
  const path = join(dir, 'session.jsonl');
  try {
    writeFileSync(
      path,
      user('2026-10-08T00:00:00Z', 'fix the build') +
        assistant('2026-10-08T00:00:30Z'),
    );
    const reader = new TranscriptReader();
    let state = reader.read(path);
    assert.equal(state.ttl, 3600);
    assert.equal(state.context, 201_002);
    assert.equal(state.idle, true);
    assert.equal(state.lastPrompt, Date.parse('2026-10-08T00:00:00Z') / 1000);
    assert.equal(state.lastBumpSent, false);

    // Keepalives move the request start but are not real prompts.
    appendFileSync(
      path,
      user('2026-10-08T00:55:00Z', KEEPALIVE_TEXT) +
        assistant('2026-10-08T00:55:05Z'),
    );
    state = reader.read(path);
    assert.equal(state.reqStart, Date.parse('2026-10-08T00:55:00Z') / 1000);
    assert.equal(state.lastPrompt, Date.parse('2026-10-08T00:00:00Z') / 1000);
    assert.equal(state.lastBumpSent, false);

    appendFileSync(
      path,
      user('2026-10-08T01:50:00Z', KEEPALIVE_LAST_TEXT) +
        assistant('2026-10-08T01:50:05Z'),
    );
    assert.equal(reader.read(path).lastBumpSent, true);

    appendFileSync(
      path,
      user('2026-10-08T02:10:00Z', 'continue') +
        assistant('2026-10-08T02:10:20Z'),
    );
    state = reader.read(path);
    assert.equal(state.lastBumpSent, false);
    assert.equal(state.lastPrompt, Date.parse('2026-10-08T02:10:00Z') / 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('TranscriptReader skips a null entry and keeps reading', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-keeper-'));
  const path = join(dir, 'session.jsonl');
  try {
    writeFileSync(
      path,
      'null\n' +
        user('2026-10-08T00:00:00Z', 'fix the build') +
        assistant('2026-10-08T00:00:30Z'),
    );
    const state = new TranscriptReader().read(path);
    assert.equal(state.lastPrompt, Date.parse('2026-10-08T00:00:00Z') / 1000);
    assert.equal(state.context, 201_002);
    assert.equal(state.ttl, 3600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CREATED = 1_780_000_000;
const sessionFile = {
  cwd: '/workspace/app',
  startedAt: (CREATED + 2) * 1000,
  sessionId: 'session-1',
};

void test('parseZmxList reads the directory from start_dir (zmx 0.6)', () => {
  const sessions = parseZmxList(
    `name=dev\tpid=4242\tclients=1\tcreated=${CREATED}\tstart_dir=/workspace/app\tcmd=claude --resume\n`,
  );
  assert.deepEqual(sessions, [
    { name: 'dev', pid: 4242, created: CREATED, startDir: '/workspace/app' },
  ]);
  const [session] = sessions;
  assert.ok(session);
  assert.equal(sessionFileMatches(sessionFile, session), true);
});

void test('parseZmxList reads the directory from cwd with labels (zmx 0.8+)', () => {
  const sessions = parseZmxList(
    [
      `→ name=dev\tpid=4242\tclients=1\tcreated=${CREATED}\tcwd=/workspace/app\tcmd=claude\tteam=infra\tenv=prod`,
      `name=shell\tpid=4343\tclients=0\tcreated=${CREATED}\tcwd=/workspace\tcmd=bash`,
      '',
    ].join('\n'),
  );
  assert.deepEqual(sessions, [
    { name: 'dev', pid: 4242, created: CREATED, startDir: '/workspace/app' },
  ]);
  const [session] = sessions;
  assert.ok(session);
  assert.equal(sessionFileMatches(sessionFile, session), true);
  assert.equal(
    sessionFileMatches({ ...sessionFile, cwd: '/workspace/other' }, session),
    false,
  );
});

void test('parseZmxList reads a file:// URL cwd with a hostname (zmx 1.x)', () => {
  const sessions = parseZmxList(
    [
      `→ name=claude-secondary-reforge-tasks\tpid=328\tclients=1\tcreated=${CREATED}\tcwd=file://workbench-claude-7849bf4795-8pk95/workspace/app\tcmd=claude`,
      `name=shell\tpid=4343\tclients=0\tcreated=${CREATED}\tcwd=file://workbench-claude-7849bf4795-8pk95/workspace\tcmd=bash`,
      '',
    ].join('\n'),
  );
  assert.deepEqual(sessions, [
    {
      name: 'claude-secondary-reforge-tasks',
      pid: 328,
      created: CREATED,
      startDir: '/workspace/app',
    },
  ]);
  const [session] = sessions;
  assert.ok(session);
  assert.equal(sessionFileMatches(sessionFile, session), true);
  assert.equal(
    sessionFileMatches({ ...sessionFile, cwd: '/workspace/other' }, session),
    false,
  );
});

void test('parseZmxList percent-decodes a file:// URL cwd (zmx 1.x)', () => {
  const sessions = parseZmxList(
    `→ name=dev\tpid=4242\tclients=1\tcreated=${CREATED}\tcwd=file://workbench-host/workspace/my%20app/%C3%A9t%C3%A9\tcmd=claude`,
  );
  const [session] = sessions;
  assert.ok(session);
  assert.equal(session.startDir, '/workspace/my app/été');
  assert.equal(
    sessionFileMatches(
      { ...sessionFile, cwd: '/workspace/my app/été' },
      session,
    ),
    true,
  );
});

void test('parseZmxList leaves startDir empty without cwd or start_dir', () => {
  const sessions = parseZmxList(
    `name=dev\tpid=4242\tcreated=${CREATED}\tcmd=claude`,
  );
  const [session] = sessions;
  assert.ok(session);
  assert.equal(session.startDir, '');
  assert.equal(sessionFileMatches(sessionFile, session), false);
});

// Runs the bin with HOME in a fresh temporary directory, so the settings file
// never comes from the real Claude home.
function runKeeperBin(args: string[]) {
  const bin = fileURLToPath(
    new URL('../bin/claude-cache-keeper.js', import.meta.url),
  );
  const home = mkdtempSync(join(tmpdir(), 'cache-keeper-cli-'));
  try {
    return spawnSync(process.execPath, [bin, ...args], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
      timeout: 10_000,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

for (const flag of ['--help', '-h']) {
  void test(`claude-cache-keeper bin prints usage on stdout for ${flag}`, () => {
    const result = runKeeperBin([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.startsWith('Usage: claude-cache-keeper'));
    assert.equal(result.stderr, '');
  });
}

void test('claude-cache-keeper bin rejects an unknown command', () => {
  const result = runKeeperBin(['bogus']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(
    result.stderr,
    /^Unknown command: bogus\n\nUsage: claude-cache-keeper/,
  );
});

void test('claude-cache-keeper bin prints usage on stderr without a command', () => {
  const result = runKeeperBin([]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Usage: claude-cache-keeper/);
});

void test('claude-cache-keeper bin rejects an extra positional', () => {
  const result = runKeeperBin(['bogus', 'extra']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(
    result.stderr,
    /^Unexpected arguments: extra\n\nUsage: claude-cache-keeper/,
  );
});

void test('claude-cache-keeper bin rejects --interval 0', () => {
  const result = runKeeperBin(['--interval', '0']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(
    result.stderr,
    /^--interval must be a number >= 1\n\nUsage: claude-cache-keeper/,
  );
});
