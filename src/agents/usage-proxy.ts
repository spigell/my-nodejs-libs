import type { RequestHandler } from 'express';

import type { App } from '../app/app.js';
import { Server } from '../http/server.js';
import type { Logging } from '../logger/logger.js';
import {
  agyFamilyGroups,
  getAgyUsage,
  resolveAgyFamilies,
  type AgyUsage,
} from './agy-usage.js';
import {
  ClaudeTokenRefreshError,
  getClaudeUsage,
  type ClaudeUsage,
} from './claude-usage.js';
import {
  CodexTokenRefreshError,
  getCodexUsage,
  type CodexUsage,
} from './codex-usage.js';

export const AGENT_USAGE_KINDS = ['claude', 'codex', 'agy'] as const;
export type AgentUsageKind = (typeof AGENT_USAGE_KINDS)[number];
export type AgentUsagePayload = ClaudeUsage | CodexUsage | AgyUsage;
export type AgentUsageLoader = () => Promise<AgentUsagePayload>;

export const AGENT_USAGE_ROUTE = '/usage';

/**
 * agy answers `/usage` by spawning its CLI (~3.5s plus auth), so it gets a
 * longer default than the two HTTP-backed providers.
 */
export const AGENT_USAGE_DEFAULT_CACHE_TTL_MS: Record<AgentUsageKind, number> =
  {
    claude: 30_000,
    codex: 30_000,
    agy: 120_000,
  };

/**
 * The Claude and Codex usage clients refresh OAuth credentials as a side effect
 * of fetching usage, so without a caller nothing would keep those tokens
 * rotated. The poll is that caller. It stays well inside the five-minute
 * pre-expiry window both clients use. agy's CLI owns its own auth, so for agy
 * the poll only keeps the slow spawn off the request path.
 */
export const AGENT_USAGE_DEFAULT_POLL_INTERVAL_MS: Record<
  AgentUsageKind,
  number
> = {
  claude: 60_000,
  codex: 60_000,
  agy: 300_000,
};

export function isAgentUsageKind(value: unknown): value is AgentUsageKind {
  return (
    typeof value === 'string' &&
    (AGENT_USAGE_KINDS as readonly string[]).includes(value)
  );
}

/**
 * Each loader reads the credentials of the agent home it runs next to:
 * `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or the agy CLI's own `~/.gemini`.
 */
export function defaultAgentUsageLoader(
  agent: AgentUsageKind,
): AgentUsageLoader {
  switch (agent) {
    case 'claude':
      return () => getClaudeUsage();
    case 'codex':
      return () => getCodexUsage();
    case 'agy':
      return () => getAgyUsage();
  }
}

/**
 * Serves a fresh result from memory and lets concurrent callers on a miss share
 * one upstream call. Failures are never cached, so the next request retries.
 */
export class CachedUsageLoader {
  private cache: { value: AgentUsagePayload; expiresAt: number } | null = null;
  private inFlight: Promise<AgentUsagePayload> | null = null;

  constructor(
    private readonly loadUsage: AgentUsageLoader,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new Error('cache TTL must be a non-negative number');
    }
  }

  load(): Promise<AgentUsagePayload> {
    if (this.cache && this.cache.expiresAt > this.now()) {
      return Promise.resolve(this.cache.value);
    }

    return this.refresh();
  }

  /**
   * Goes upstream even when the cache is fresh, still joining a call already
   * in flight. The background poll uses this: a usage fetch is what rotates
   * OAuth tokens, so serving it from the cache would skip the refresh.
   */
  refresh(): Promise<AgentUsagePayload> {
    if (!this.inFlight) {
      this.inFlight = this.loadUsage()
        .then((value) => {
          this.cache = { value, expiresAt: this.now() + this.ttlMs };
          return value;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }

    return this.inFlight;
  }
}

/**
 * `reauth_required` tells a consumer that retrying is pointless until someone
 * logs in again; every other failure is safe to retry on the next poll.
 */
export function createUsageHandler(
  agent: AgentUsageKind,
  loader: CachedUsageLoader,
  logging: Logging,
): RequestHandler {
  return async (_req, res) => {
    try {
      res.status(200).json(await loader.load());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reauthRequired = isReauthRequired(error);
      // The usage clients never embed tokens in their errors, and the shared
      // logger additionally redacts credential-like keys.
      logging.error('failed to load agent usage', {
        agent,
        error: message,
        reauth_required: reauthRequired,
      });
      res.status(502).json({
        agent,
        error: message,
        ...(reauthRequired ? { reauth_required: true } : {}),
      });
    }
  };
}

export type UsagePollState = {
  lastSuccessAt: number | undefined;
  lastFailureAt: number | undefined;
  lastError: string | undefined;
  consecutiveFailures: number;
  reauthRequired: boolean;
};

/**
 * Fetches usage on a fixed interval, starting immediately. A tick is skipped
 * while the previous one is still running, so a slow upstream never stacks
 * calls. Failures are recorded, never thrown.
 */
export class UsagePoller {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private state: UsagePollState = {
    lastSuccessAt: undefined,
    lastFailureAt: undefined,
    lastError: undefined,
    consecutiveFailures: 0,
    reauthRequired: false,
  };

  constructor(
    private readonly agent: AgentUsageKind,
    private readonly loader: CachedUsageLoader,
    private readonly intervalMs: number,
    private readonly logging: Logging,
    private readonly onTick: (state: UsagePollState) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new Error('poll interval must be a positive number');
    }
  }

  start(): void {
    if (this.timer) {
      return;
    }
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  getState(): UsagePollState {
    return { ...this.state };
  }

  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.loader.refresh();
      if (this.state.consecutiveFailures > 0) {
        this.logging.info('background usage poll recovered', {
          agent: this.agent,
          consecutive_failures: this.state.consecutiveFailures,
          reauth_required: this.state.reauthRequired,
        });
      }
      this.state = {
        ...this.state,
        lastSuccessAt: this.now(),
        lastError: undefined,
        consecutiveFailures: 0,
        reauthRequired: false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state = {
        ...this.state,
        lastFailureAt: this.now(),
        lastError: message,
        consecutiveFailures: this.state.consecutiveFailures + 1,
        reauthRequired: isReauthRequired(error),
      };
      this.logging.warn('background usage poll failed', {
        agent: this.agent,
        error: message,
        consecutive_failures: this.state.consecutiveFailures,
        reauth_required: this.state.reauthRequired,
      });
    } finally {
      this.running = false;
      this.onTick(this.getState());
    }
  }
}

/**
 * One rate-limit window of a usage answer, normalised across providers so a
 * dashboard can chart them together. `window` is `five_hour` or `seven_day`
 * where the provider's window maps onto one, else the provider's own name;
 * `scope` is `all` for an account-wide window, the model family for Claude's
 * per-model weeks (`opus`, `sonnet`), and the model family for agy (`gemini`,
 * `argon`, `claude`, `gpt`). Missing windows remain omitted rather than
 * defaulting to zero or unlimited.
 */
export type AgentUsageSample = {
  window: string;
  scope: string;
  usedPercent: number;
  resetsAt: number | undefined;
};

const WINDOW_NAMES: Record<string, string> = {
  '18000': 'five_hour',
  '604800': 'seven_day',
  '5h': 'five_hour',
  weekly: 'seven_day',
};

const parseTimestamp = (value: string | null): number | undefined => {
  if (!value) {
    return undefined;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms / 1000 : undefined;
};

export function usageSamples(
  usage: AgentUsagePayload,
  now: () => number = Date.now,
): AgentUsageSample[] {
  switch (usage.agent) {
    case 'claude': {
      const windows = [
        ['five_hour', 'all', usage.five_hour],
        ['seven_day', 'all', usage.seven_day],
        ['seven_day', 'opus', usage.seven_day_opus],
        ['seven_day', 'sonnet', usage.seven_day_sonnet],
      ] as const;
      return windows.flatMap(([window, scope, value]) =>
        value
          ? [
              {
                window,
                scope,
                usedPercent: value.utilization,
                resetsAt: parseTimestamp(value.resets_at),
              },
            ]
          : [],
      );
    }
    case 'codex': {
      const { primary_window: primary, secondary_window: secondary } =
        usage.rate_limit;
      return (
        [
          ['primary', primary],
          ['secondary', secondary],
        ] as const
      ).map(([fallback, window]) => ({
        window: WINDOW_NAMES[String(window.limit_window_seconds)] ?? fallback,
        scope: 'all',
        usedPercent: window.used_percent,
        resetsAt: now() / 1000 + window.reset_after_seconds,
      }));
    }
    case 'agy': {
      const groups = usage.groups.map((group) => ({
        ...group,
        families:
          group.families && group.families.length > 0
            ? group.families
            : resolveAgyFamilies(
                group.name,
                undefined,
                group.buckets,
                group.models,
              ),
      }));
      const familyGroups = agyFamilyGroups(groups);

      const seen = new Set<string>();
      return groups.flatMap((group) => {
        const families = group.families;
        const scopes =
          families.length > 0
            ? families.filter((family) => familyGroups.get(family) === group)
            : [group.name];

        return scopes.flatMap((scope) =>
          group.buckets.flatMap((bucket) => {
            const window = WINDOW_NAMES[bucket.window] ?? bucket.window;
            const key = `${window}\u0000${scope}`;
            if (seen.has(key)) {
              return [];
            }
            seen.add(key);
            return [
              {
                window,
                scope,
                usedPercent: (1 - bucket.remaining_fraction) * 100,
                resetsAt: parseTimestamp(bucket.reset_time),
              },
            ];
          }),
        );
      });
    }
  }
}

export type AgentUsageProxyOptions = {
  agent: AgentUsageKind;
  logging: Logging;
  cacheTtlMs?: number;
  /** `0` disables the background poll. */
  pollIntervalMs?: number;
  loader?: AgentUsageLoader;
};

export type AgentUsageProxy = {
  server: Server;
  poller: UsagePoller | undefined;
  start(port: number): void;
  stop(): Promise<void>;
};

/**
 * `/healthz` never fails on upstream state. The sidecar shares a pod with the
 * workbench, so an unready container would pull the whole pod out of every
 * Service, and a spent refresh token would crash-loop a liveness restart
 * without fixing anything. Poll state goes into the health body and the
 * metrics instead, where it is visible without being acted on.
 */
export function createAgentUsageProxy(
  options: AgentUsageProxyOptions,
): AgentUsageProxy {
  const { agent, logging } = options;
  const pollIntervalMs =
    options.pollIntervalMs ?? AGENT_USAGE_DEFAULT_POLL_INTERVAL_MS[agent];
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
    throw new Error('poll interval must be a non-negative number');
  }

  let poller: UsagePoller | undefined;
  const app: App = {
    logging,
    status: () =>
      Promise.resolve({
        ready: true,
        error: describePollError(poller?.getState()),
      }),
  };
  const server = new Server(app);
  const recordUsage = createUsageRecorder(server, agent);
  const loadUsage = options.loader ?? defaultAgentUsageLoader(agent);
  // Every upstream answer, from the poll or a cache miss, updates the usage
  // gauges, so a scrape always sees the last values the proxy fetched.
  const loader = new CachedUsageLoader(
    () =>
      loadUsage().then((usage) => {
        recordUsage(usage);
        return usage;
      }),
    options.cacheTtlMs ?? AGENT_USAGE_DEFAULT_CACHE_TTL_MS[agent],
  );
  server.addRoute(
    'get',
    AGENT_USAGE_ROUTE,
    createUsageHandler(agent, loader, logging),
  );
  server.setInfoMetric('agent_usage_proxy', { agent });

  if (pollIntervalMs > 0) {
    const prom = server.getPrometheusClient();
    const labelNames = ['agent'] as const;
    const pollHealthy = prom.createGauge({
      name: 'agent_usage_proxy_poll_healthy',
      help: 'Whether the last background usage poll succeeded (1) or failed (0)',
      labelNames,
    });
    const lastSuccess = prom.createGauge({
      name: 'agent_usage_proxy_poll_last_success_timestamp_seconds',
      help: 'Unix time of the last successful background usage poll',
      labelNames,
    });
    const reauthRequired = prom.createGauge({
      name: 'agent_usage_proxy_reauth_required',
      help: 'Whether the stored credentials need a new login (1) or not (0)',
      labelNames,
    });
    poller = new UsagePoller(
      agent,
      loader,
      pollIntervalMs,
      logging,
      (state) => {
        pollHealthy.set(state.consecutiveFailures === 0 ? 1 : 0, { agent });
        reauthRequired.set(state.reauthRequired ? 1 : 0, { agent });
        if (state.lastSuccessAt !== undefined) {
          lastSuccess.set(state.lastSuccessAt / 1000, { agent });
        }
      },
    );
  }

  return {
    server,
    poller,
    start(port) {
      server.start(port);
      poller?.start();
    },
    stop() {
      poller?.stop();
      return server.stop();
    },
  };
}

/**
 * A window the provider stops reporting (Claude drops a model's week when the
 * plan has none) is removed, so its last value does not linger as current.
 */
function createUsageRecorder(
  server: Server,
  agent: AgentUsageKind,
): (usage: AgentUsagePayload) => void {
  const prom = server.getPrometheusClient();
  const labelNames = ['agent', 'window', 'scope'] as const;
  const usedPercent = prom.createGauge({
    name: 'agent_usage_used_percent',
    help: 'Percent of the rate-limit window already spent, from the last usage fetch',
    labelNames,
  });
  const resetsAt = prom.createGauge({
    name: 'agent_usage_resets_at_timestamp_seconds',
    help: 'Unix time at which the rate-limit window resets',
    labelNames,
  });
  let previous = new Map<
    string,
    { agent: string; window: string; scope: string }
  >();

  return (usage) => {
    const current = new Map<
      string,
      { agent: string; window: string; scope: string }
    >();
    for (const sample of usageSamples(usage)) {
      const labels = { agent, window: sample.window, scope: sample.scope };
      current.set(`${sample.window}\u0000${sample.scope}`, labels);
      usedPercent.set(sample.usedPercent, labels);
      if (sample.resetsAt === undefined) {
        resetsAt.remove(labels);
      } else {
        resetsAt.set(sample.resetsAt, labels);
      }
    }
    for (const [key, labels] of previous) {
      if (!current.has(key)) {
        usedPercent.remove(labels);
        resetsAt.remove(labels);
      }
    }
    previous = current;
  };
}

function isReauthRequired(error: unknown): boolean {
  return (
    (error instanceof CodexTokenRefreshError ||
      error instanceof ClaudeTokenRefreshError) &&
    error.permanent
  );
}

function describePollError(state: UsagePollState | undefined): string {
  if (!state?.lastError) {
    return '';
  }
  return state.reauthRequired
    ? `reauth required: ${state.lastError}`
    : state.lastError;
}
