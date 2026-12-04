import assert from 'node:assert/strict';
import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach } from 'node:test';
import {
  createAgyIsolation,
  DEFAULT_AGY_MODEL,
  normalizeAgyMcpConfig,
} from '../agents/agy-isolation.js';

const originalHome = process.env.HOME;
const originalAgentName = process.env.AGENT_NAME;
const tempDirs: string[] = [];
const realLstat = fs.lstat;
const realReadlink = fs.readlink;
const realSymlink = fs.symlink;

afterEach(async () => {
  process.env.HOME = originalHome;
  process.env.AGENT_NAME = originalAgentName;
  fs.lstat = realLstat;
  fs.readlink = realReadlink;
  fs.symlink = realSymlink;
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

void test('createAgyIsolation writes prompt, config, env, and requested skills', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-isolation-'));
  tempDirs.push(tempRoot);
  const userHome = path.join(tempRoot, 'home');
  process.env.HOME = userHome;
  process.env.AGENT_NAME = 'agy';
  const sharedOauthTokenPath =
    '/home/ubuntu/.gemini/antigravity-cli/antigravity-oauth-token';
  const symlinkCalls: Array<{ target: string; path: string }> = [];
  fs.lstat = (async (targetPath: PathLike) => {
    if (String(targetPath) === sharedOauthTokenPath) {
      return {
        isSymbolicLink: () => false,
      } as Awaited<ReturnType<typeof realLstat>>;
    }
    return realLstat(targetPath);
  }) as typeof fs.lstat;
  fs.symlink = (async (target: PathLike, pathArg: PathLike) => {
    symlinkCalls.push({
      target: String(target),
      path: String(pathArg),
    });
    return realSymlink(target, pathArg);
  });

  const promptSourcePath = path.join(tempRoot, 'prompt.md');
  await fs.writeFile(promptSourcePath, '# Prompt\n', 'utf8');

  const skillRoot = path.join(tempRoot, 'source-skills');
  await fs.mkdir(path.join(skillRoot, 'k8s-cli'), { recursive: true });
  await fs.writeFile(
    path.join(skillRoot, 'k8s-cli', 'SKILL.md'),
    '# k8s-cli\n',
    'utf8',
  );

  const result = await createAgyIsolation({
    toolName: 'task-runner',
    promptPath: promptSourcePath,
    cwd: '/spigell-reforge-ai/my-shared-infra/my-nodejs-libs',
    settings: {
      model: 'Claude Opus 4.6 (Thinking)',
      enableTelemetry: false,
      trustedWorkspaces: ['/spigell-reforge-ai'],
    },
    mcpConfig: {
      mcpServers: {
        'git-mcp': {
          serverURL: 'http://mcp-git-gemini:8080/mcp/',
          trust: true,
        },
      },
    },
    skillSources: [{ rootDir: skillRoot, dirNames: ['k8s-cli'] }],
  });

  assert.equal(
    result.env.HOME,
    path.join(userHome, '.agents-home', 'agy', 'task-runner'),
  );
  assert.equal(result.env.SSH_CONNECTION, '127.0.0.1 50000 127.0.0.1 22');
  assert.equal(result.env.SSH_CLIENT, '127.0.0.1 50000 22');
  assert.equal(
    await fs.readFile(result.promptPath, 'utf8'),
    await fs.readFile(promptSourcePath, 'utf8'),
  );
  const settingsJson = JSON.parse(
    await fs.readFile(result.settingsPath, 'utf8'),
  ) as {
    model?: string;
    trustedWorkspaces?: string[];
  };
  assert.equal(settingsJson.model, 'Claude Opus 4.6 (Thinking)');
  assert.deepEqual(settingsJson.trustedWorkspaces, [
    '/spigell-reforge-ai',
    '/spigell-reforge-ai/my-shared-infra/my-nodejs-libs',
  ]);
  assert.match(await fs.readFile(result.mcpConfigPath, 'utf8'), /"git-mcp":/);
  await assert.doesNotReject(
    fs.access(path.join(result.skillsDir, 'k8s-cli', 'SKILL.md')),
  );
  assert.deepEqual(symlinkCalls, [
    {
      target: '../config/skills',
      path: path.join(path.dirname(result.oauthTokenPath), 'skills'),
    },
    {
      target: sharedOauthTokenPath,
      path: result.oauthTokenPath,
    },
  ]);
  assert.equal(await fs.readlink(result.oauthTokenPath), sharedOauthTokenPath);
});

void test('createAgyIsolation does not require a shared oauth token', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-isolation-'));
  tempDirs.push(tempRoot);
  process.env.HOME = path.join(tempRoot, 'home');
  const sharedOauthTokenPath =
    '/home/ubuntu/.gemini/antigravity-cli/antigravity-oauth-token';
  fs.lstat = (async (targetPath: PathLike) => {
    if (String(targetPath) === sharedOauthTokenPath) {
      const err = new Error(
        'ENOENT: no such file or directory',
      ) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return realLstat(targetPath);
  }) as typeof fs.lstat;

  const result = await createAgyIsolation({
    toolName: 'no-token',
  });

  await assert.rejects(fs.lstat(result.oauthTokenPath), /ENOENT/);
});

void test('createAgyIsolation writes the default model when settings omit it', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-isolation-'));
  tempDirs.push(tempRoot);
  process.env.HOME = path.join(tempRoot, 'home');

  const result = await createAgyIsolation({
    toolName: 'default-model',
    cwd: '/spigell-reforge-ai',
    settings: {
      enableTelemetry: false,
    },
  });

  const settingsJson = JSON.parse(
    await fs.readFile(result.settingsPath, 'utf8'),
  ) as {
    model?: string;
    trustedWorkspaces?: string[];
  };

  assert.equal(DEFAULT_AGY_MODEL, 'Gemini 4 Neon (Medium)');
  assert.equal(settingsJson.model, DEFAULT_AGY_MODEL);
  assert.deepEqual(settingsJson.trustedWorkspaces, ['/spigell-reforge-ai']);
});

void test('normalizeAgyMcpConfig turns a millisecond timeout into timeoutSeconds', () => {
  assert.deepEqual(
    normalizeAgyMcpConfig({
      mcpServers: {
        pulumi: {
          serverUrl: 'http://pulumi/mcp',
          trust: true,
          timeout: 1_200_000,
        },
        build: { serverUrl: 'http://build/mcp', timeout: 1500 },
        kept: {
          serverUrl: 'http://kept/mcp',
          timeout: 60_000,
          timeoutSeconds: 900,
        },
        bad: { serverUrl: 'http://bad/mcp', timeout: 'soon' },
        plain: { serverUrl: 'http://plain/mcp' },
      },
    }),
    {
      mcpServers: {
        pulumi: {
          serverUrl: 'http://pulumi/mcp',
          trust: true,
          timeoutSeconds: 1200,
        },
        build: { serverUrl: 'http://build/mcp', timeoutSeconds: 2 },
        kept: { serverUrl: 'http://kept/mcp', timeoutSeconds: 900 },
        bad: { serverUrl: 'http://bad/mcp' },
        plain: { serverUrl: 'http://plain/mcp' },
      },
    },
  );
});

void test('normalizeAgyMcpConfig leaves non-server configs as given', () => {
  assert.deepEqual(normalizeAgyMcpConfig({ mcpServers: {} }), {
    mcpServers: {},
  });
  assert.equal(normalizeAgyMcpConfig(null), null);
  assert.deepEqual(normalizeAgyMcpConfig({ other: 1 }), { other: 1 });
});

void test('createAgyIsolation writes timeoutSeconds to mcp_config.json', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-isolation-'));
  tempDirs.push(tempRoot);
  process.env.HOME = path.join(tempRoot, 'home');
  process.env.AGENT_NAME = 'agy';

  const isolation = await createAgyIsolation({
    toolName: 'timeouts',
    mcpConfig: {
      mcpServers: {
        pulumi: { serverUrl: 'http://pulumi/mcp', timeout: 1_800_000 },
      },
    },
  });

  assert.deepEqual(
    JSON.parse(await fs.readFile(isolation.mcpConfigPath, 'utf8')),
    {
      mcpServers: {
        pulumi: { serverUrl: 'http://pulumi/mcp', timeoutSeconds: 1800 },
      },
    },
  );
});

void test('createAgyIsolation rejects unsafe toolName and AGENT_NAME before filesystem changes', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-isolation-'));
  tempDirs.push(tempRoot);
  const userHome = path.join(tempRoot, 'home');
  process.env.HOME = userHome;

  process.env.AGENT_NAME = 'agy';
  for (const toolName of ['..', 'a/../../x', 'nested/name']) {
    await assert.rejects(
      createAgyIsolation({ toolName }),
      /toolName must be a single name/,
    );
  }

  for (const agentName of ['..', 'a/b', 'a/../x']) {
    process.env.AGENT_NAME = agentName;
    await assert.rejects(
      createAgyIsolation({ toolName: 'task-runner' }),
      /AGENT_NAME must be a single name/,
    );
  }

  await assert.rejects(fs.access(userHome), /ENOENT/);
});
