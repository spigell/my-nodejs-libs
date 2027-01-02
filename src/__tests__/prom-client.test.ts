import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ConflictingMetricDefinitionError,
  InvalidMetricDefinitionError,
  InvalidMetricLabelsError,
  InvalidMetricValueError,
  MetricCollectionError,
  MetricRegistry,
  MetricSeriesLimitError,
  MetricsShutdownError,
  PromClient,
} from '../index.js';

void test('PromClient preserves legacy observable metric behavior', async () => {
  const client = new PromClient();

  client.registerObservableGauge('requests_active', 'Requests', { kind: 'a' });
  client.registerObservableGauge('requests_active', 'Requests', { kind: 'b' });
  client.updateMetric('requests_active', 3, { kind: 'a' });

  assert.equal(client.getMetricCount('requests_active'), 2);
  assert.throws(() => {
    client.registerObservableGauge('requests_active', 'Requests', {
      kind: 'a',
    });
  }, /Duplicate metric registration/);
  assert.match((await client.collect()).body, /requests_active\{kind="a"\} 3/);

  client.createCounter({ name: 'jobs', help: 'Jobs' });
  assert.throws(
    () => client.createCounter({ name: 'jobs', help: 'Jobs' }),
    ConflictingMetricDefinitionError,
  );
  await client.shutdown();
});

void test('MetricRegistry exposes counters, gauges, histograms, and info', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'vlad',
    meterName: 'vlad-control-api',
    defaultLabels: {
      installation: 'uspio-workbench',
      component: 'control-api',
    },
    defaultHistogramBoundaries: [0.01, 0.05, 0.1],
  });
  const requests = metrics.counter({
    name: 'api_requests_total',
    help: 'Completed control API requests',
    labelNames: ['method', 'status_class'],
  });
  const duty = metrics.gauge({
    name: 'duty_active',
    help: 'Whether duty is active',
  });
  const duration = metrics.histogram({
    name: 'api_request_duration_seconds',
    help: 'Control API request duration',
    unit: 's',
    labelNames: ['method', 'status_class'],
  });

  requests.add(2, { status_class: '2xx', method: 'GET' });
  duty.set(1);
  duration.record(0.042, { method: 'GET', status_class: '2xx' });
  metrics.info({
    name: 'component_info',
    help: 'Component build information',
    labels: { runtime_revision: 'sha256:abc' },
  });
  metrics.info({
    name: 'component_info',
    help: 'Component build information',
    labels: { runtime_revision: 'sha256:abc' },
  });

  const snapshot = await metrics.collect();
  assert.equal(snapshot.contentType, 'text/plain');
  assert.match(snapshot.body, /# TYPE vlad_api_requests_total counter/);
  assert.match(
    snapshot.body,
    /vlad_api_requests_total\{component="control-api",installation="uspio-workbench",method="GET",status_class="2xx"\} 2/,
  );
  assert.match(
    snapshot.body,
    /vlad_duty_active\{component="control-api",installation="uspio-workbench"\} 1/,
  );
  assert.match(snapshot.body, /# UNIT vlad_api_request_duration_seconds s/);
  assert.match(
    snapshot.body,
    /vlad_api_request_duration_seconds_bucket\{[^}]*le="0.05"[^}]*\} 1/,
  );
  assert.match(
    snapshot.body,
    /vlad_api_request_duration_seconds_count\{[^}]*\} 1/,
  );
  assert.match(
    snapshot.body,
    /vlad_api_request_duration_seconds_sum\{[^}]*\} 0.042/,
  );
  assert.match(
    snapshot.body,
    /vlad_component_info\{component="control-api",installation="uspio-workbench",runtime_revision="sha256:abc"\} 1/,
  );
  await metrics.shutdown();
});

void test('MetricRegistry copies default histogram boundaries', async () => {
  const boundaries = [0.01, 0.05, 0.1];
  const metrics = new MetricRegistry({
    subsystem: 'vlad',
    meterName: 'vlad-control-api',
    defaultHistogramBoundaries: boundaries,
  });
  boundaries[1] = 5;
  boundaries.push(-1);

  const duration = metrics.histogram({
    name: 'request_duration_seconds',
    help: 'Request duration',
  });
  duration.record(0.042);

  const snapshot = await metrics.collect();
  assert.match(
    snapshot.body,
    /vlad_request_duration_seconds_bucket\{[^}]*le="0.05"[^}]*\} 1/,
  );
  assert.doesNotMatch(snapshot.body, /le="5"/);
  assert.doesNotMatch(snapshot.body, /le="-1"/);
  await metrics.shutdown();
});

void test('MetricRegistry validates definitions, labels, and values', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'vlad',
    meterName: 'validation-test',
    defaultLabels: { installation: 'test' },
  });

  assert.throws(
    () =>
      metrics.gauge({
        name: 'bad-name',
        help: 'Invalid',
      }),
    InvalidMetricDefinitionError,
  );
  assert.throws(
    () =>
      metrics.gauge({
        name: 'collision',
        help: 'Invalid',
        labelNames: ['installation'],
      }),
    InvalidMetricDefinitionError,
  );
  assert.throws(
    () =>
      metrics.histogram({
        name: 'duration_seconds',
        help: 'Invalid boundaries',
        boundaries: [1, 0.5],
      }),
    InvalidMetricDefinitionError,
  );

  const gauge = metrics.gauge({
    name: 'state',
    help: 'Current state',
    labelNames: ['kind'],
  });
  assert.throws(
    () => gauge.set(1, { kind: 'safe', secret: 'do-not-print' }),
    (error: unknown) => {
      assert.ok(error instanceof InvalidMetricLabelsError);
      assert.doesNotMatch(error.message, /do-not-print/);
      return true;
    },
  );
  assert.throws(
    () => gauge.set(Number.NaN, { kind: 'safe' }),
    InvalidMetricValueError,
  );

  metrics.counter({ name: 'events', help: 'Events' });
  assert.throws(
    () => metrics.gauge({ name: 'events_total', help: 'Events' }),
    ConflictingMetricDefinitionError,
  );
  await metrics.shutdown();
});

void test('MetricRegistry rejects invalid names before adding the subsystem', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'vlad',
    meterName: 'invalid-name-test',
  });

  for (const create of [
    (name: string) => metrics.counter({ name, help: 'Counter' }),
    (name: string) => metrics.gauge({ name, help: 'Gauge' }),
    (name: string) => metrics.histogram({ name, help: 'Histogram' }),
  ]) {
    for (const name of ['', '1requests']) {
      assert.throws(
        () => create(name),
        (error: unknown) => {
          assert.ok(error instanceof InvalidMetricDefinitionError);
          assert.equal(error.metricName, name);
          return true;
        },
      );
    }
  }

  assert.match(
    (await metrics.collect()).body,
    /prom_client_registration_errors_total\{reason="invalid_definition"\} 6/,
  );
  await metrics.shutdown();
});

void test('Gauge replacement is atomic and removal releases cardinality', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'test',
    meterName: 'gauge-test',
    seriesLimit: 2,
    seriesLimitBehavior: 'throw',
  });
  const gauge = metrics.gauge({
    name: 'workers',
    help: 'Workers by state',
    labelNames: ['state'],
  });

  gauge.replace([
    { value: 2, labels: { state: 'ready' } },
    { value: 1, labels: { state: 'busy' } },
  ]);
  assert.throws(
    () =>
      gauge.replace([
        { value: 4, labels: { state: 'ready' } },
        { value: Number.NaN, labels: { state: 'failed' } },
      ]),
    InvalidMetricValueError,
  );
  let body = (await metrics.collect()).body;
  assert.match(body, /test_workers\{state="ready"\} 2/);
  assert.match(body, /test_workers\{state="busy"\} 1/);

  assert.equal(gauge.remove({ state: 'busy' }), true);
  gauge.set(3, { state: 'failed' });
  assert.throws(
    () => gauge.set(1, { state: 'waiting' }),
    MetricSeriesLimitError,
  );
  body = (await metrics.collect()).body;
  assert.doesNotMatch(body, /state="busy"/);
  assert.match(body, /state="failed"/);

  gauge.clear();
  assert.doesNotMatch((await metrics.collect()).body, /test_workers\{/);
  await metrics.shutdown();
});

void test('Gauge replacement rejects duplicate labels without changing samples', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'test',
    meterName: 'gauge-duplicate-test',
  });
  const gauge = metrics.gauge({
    name: 'workers',
    help: 'Workers by state',
    labelNames: ['state'],
  });

  gauge.replace([
    { value: 2, labels: { state: 'ready' } },
    { value: 1, labels: { state: 'busy' } },
  ]);
  assert.throws(
    () =>
      gauge.replace([
        { value: 4, labels: { state: 'ready' } },
        { value: 5, labels: { state: 'ready' } },
      ]),
    InvalidMetricLabelsError,
  );

  const body = (await metrics.collect()).body;
  assert.match(body, /test_workers\{state="ready"\} 2/);
  assert.match(body, /test_workers\{state="busy"\} 1/);
  assert.match(
    body,
    /prom_client_observations_rejected_total\{reason="invalid_labels"\} 1/,
  );
  await metrics.shutdown();
});

void test('Gauge replacement throws on a series limit without changing samples', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'test',
    meterName: 'gauge-limit-throw-test',
    seriesLimit: 2,
    seriesLimitBehavior: 'throw',
  });
  const gauge = metrics.gauge({
    name: 'workers',
    help: 'Workers by state',
    labelNames: ['state'],
  });

  gauge.replace([
    { value: 2, labels: { state: 'ready' } },
    { value: 1, labels: { state: 'busy' } },
  ]);
  assert.throws(
    () =>
      gauge.replace([
        { value: 4, labels: { state: 'ready' } },
        { value: 3, labels: { state: 'busy' } },
        { value: 1, labels: { state: 'failed' } },
      ]),
    MetricSeriesLimitError,
  );

  const body = (await metrics.collect()).body;
  assert.match(body, /test_workers\{state="ready"\} 2/);
  assert.match(body, /test_workers\{state="busy"\} 1/);
  assert.doesNotMatch(body, /test_workers\{state="failed"\}/);
  await metrics.shutdown();
});

void test('Gauge replacement drops a series limit and keeps existing samples writable', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'test',
    meterName: 'gauge-limit-drop-test',
    seriesLimit: 2,
  });
  const gauge = metrics.gauge({
    name: 'workers',
    help: 'Workers by state',
    labelNames: ['state'],
  });

  gauge.replace([
    { value: 2, labels: { state: 'ready' } },
    { value: 1, labels: { state: 'busy' } },
  ]);
  assert.doesNotThrow(() =>
    gauge.replace([
      { value: 4, labels: { state: 'ready' } },
      { value: 3, labels: { state: 'busy' } },
      { value: 1, labels: { state: 'failed' } },
    ]),
  );

  let body = (await metrics.collect()).body;
  assert.match(body, /test_workers\{state="ready"\} 2/);
  assert.match(body, /test_workers\{state="busy"\} 1/);
  assert.doesNotMatch(body, /test_workers\{state="failed"\}/);
  assert.match(
    body,
    /prom_client_observations_rejected_total\{reason="series_limit"\} 1/,
  );

  gauge.set(5, { state: 'ready' });
  body = (await metrics.collect()).body;
  assert.match(body, /test_workers\{state="ready"\} 5/);
  assert.match(body, /test_workers\{state="busy"\} 1/);
  await metrics.shutdown();
});

void test('Cardinality drops new series by default and reports rejection', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'test',
    meterName: 'cardinality-test',
    seriesLimit: 1,
  });
  const counter = metrics.counter({
    name: 'events_total',
    help: 'Events',
    labelNames: ['kind'],
  });

  counter.add(1, { kind: 'accepted' });
  counter.add(1, { kind: 'dropped' });
  const body = (await metrics.collect()).body;
  assert.match(body, /test_events_total\{kind="accepted"\} 1/);
  assert.doesNotMatch(body, /kind="dropped"/);
  assert.match(
    body,
    /prom_client_observations_rejected_total\{reason="series_limit"\} 1/,
  );
  await metrics.shutdown();
});

void test('Collection is concurrent and shutdown is idempotent', async () => {
  const metrics = new MetricRegistry({
    subsystem: 'test',
    meterName: 'lifecycle-test',
  });
  const gauge = metrics.gauge({ name: 'ready', help: 'Ready state' });
  gauge.set(1);

  const snapshots = await Promise.all([metrics.collect(), metrics.collect()]);
  assert.equal(snapshots.length, 2);
  assert.match(snapshots[0].body, /test_ready 1/);

  const firstShutdown = metrics.shutdown();
  const secondShutdown = metrics.shutdown();
  assert.strictEqual(firstShutdown, secondShutdown);
  await firstShutdown;
  assert.throws(() => gauge.set(0), MetricsShutdownError);
  await assert.rejects(metrics.collect(), MetricsShutdownError);
});

void test('MetricRegistry leaves legacy keys unchanged when registration fails', async () => {
  const prom = new PromClient();
  const metrics = new MetricRegistry('legacy', prom);
  const original = { name: 'jobs', type: 'counter', help: 'Jobs' };
  metrics.registerMetric('jobs', original, { kind: 'a' });

  assert.throws(() => {
    metrics.registerMetric('jobs_duplicate', original, { kind: 'a' });
  }, /Duplicate counter metric registration/);
  assert.throws(() => metrics.getMetricByKey('jobs_duplicate'), /No metric/);

  assert.throws(() => {
    metrics.registerMetric(
      'jobs',
      { name: 'jobs', type: 'counter', help: 'Replaced' },
      { kind: 'a' },
    );
  }, /Duplicate counter metric registration/);
  assert.deepEqual(metrics.getMetricByKey('jobs'), {
    ...original,
    name: 'legacy_jobs',
  });
  await prom.shutdown();
});

void test('MetricRegistry snapshots registered legacy definitions', async () => {
  const prom = new PromClient();
  const metrics = new MetricRegistry('legacy', prom);
  const definition = { name: 'jobs', type: 'counter', help: 'Jobs' };

  metrics.registerMetric('jobs', definition, {});
  definition.name = 'renamed';
  definition.type = 'gauge';
  definition.help = 'Changed';

  assert.deepEqual(metrics.getMetricByKey('jobs'), {
    name: 'legacy_jobs',
    type: 'counter',
    help: 'Jobs',
  });
  const body = (await prom.collect()).body;
  assert.match(body, /# HELP legacy_jobs_total Jobs/);
  assert.match(body, /# TYPE legacy_jobs_total counter/);
  await prom.shutdown();
});

void test('MetricRegistry only looks up registered legacy keys', async () => {
  const prom = new PromClient();
  const metrics = new MetricRegistry('legacy', prom);
  const metric = { name: 'jobs', type: 'counter', help: 'Jobs' };

  assert.throws(() => metrics.getMetricBykey('toString'), /No metric found/);
  assert.throws(() => metrics.getMetricByKey('toString'), /No metric found/);

  metrics.registerMetric('toString', metric, {});
  assert.deepEqual(metrics.getMetricByKey('toString'), {
    ...metric,
    name: 'legacy_jobs',
  });
  await prom.shutdown();
});

void test('MetricRegistry rejects unknown legacy metric types without storing the key', async () => {
  const prom = new PromClient();
  const metrics = new MetricRegistry('legacy', prom);

  assert.throws(
    () =>
      metrics.registerMetric(
        'jobs',
        { name: 'jobs', type: 'histogram', help: 'Jobs' },
        {},
      ),
    (error) => {
      assert.ok(error instanceof InvalidMetricDefinitionError);
      assert.match(error.message, /legacy_jobs.*gauge or counter/);
      return true;
    },
  );
  assert.throws(() => metrics.getMetricBykey('jobs'), /No metric/);
  await prom.shutdown();
});

void test('PromClient.collect reports exporter failures and counts them', async () => {
  const client = new PromClient();
  const exporter = client.getExporter();
  const original = exporter.getMetricsRequestHandler.bind(exporter);
  exporter.getMetricsRequestHandler = (_request, response) => {
    response.end('# failed to export metrics: boom');
  };

  try {
    await assert.rejects(client.collect(), (error: unknown) => {
      assert.ok(error instanceof MetricCollectionError);
      assert.equal(error.code, 'METRIC_COLLECTION_FAILED');
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /# failed to export metrics: boom/);
      return true;
    });
  } finally {
    exporter.getMetricsRequestHandler = original;
  }

  assert.match(
    (await client.collect()).body,
    /prom_client_collection_errors_total\{reason="collection_failed"\} 1/,
  );
  await client.shutdown();
});

void test('PromClient.collect rejects exporter error status without failure prefix', async () => {
  const client = new PromClient();
  const exporter = client.getExporter();
  const original = exporter.getMetricsRequestHandler.bind(exporter);
  exporter.getMetricsRequestHandler = (_request, response) => {
    response.statusCode = 500;
    response.end('Internal Server Error');
  };

  try {
    await assert.rejects(client.collect(), (error: unknown) => {
      assert.ok(error instanceof MetricCollectionError);
      assert.equal(error.code, 'METRIC_COLLECTION_FAILED');
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /HTTP 500: Internal Server Error/);
      return true;
    });
  } finally {
    exporter.getMetricsRequestHandler = original;
  }

  assert.match(
    (await client.collect()).body,
    /prom_client_collection_errors_total\{reason="collection_failed"\} 1/,
  );
  await client.shutdown();
});
