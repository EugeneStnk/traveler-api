// Prometheus metrics. They are served on their own port, which Docker does not publish, so
// users of the API cannot read them. Without METRICS_PORT nothing is collected.
import { createServer } from 'node:http';
import client from 'prom-client';
import { config } from './config.js';

export const metricsEnabled = config.metricsPort !== null;

// The label must have few values: an id or an unknown path would create a new series each time
const ROUTES = [
  [/^\/api\/travel-plans\/?$/, '/api/travel-plans'],
  [/^\/api\/travel-plans\/[^/]+\/?$/, '/api/travel-plans/:id'],
  [/^\/api\/travel-plans\/[^/]+\/locations\/?$/, '/api/travel-plans/:id/locations'],
  [/^\/api\/locations\/[^/]+\/?$/, '/api/locations/:id'],
  [/^\/health\/?$/, '/health'],
];
const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);

export function routeOf(url) {
  const path = url.split('?', 1)[0];
  return ROUTES.find(([pattern]) => pattern.test(path))?.[1] ?? 'other';
}

const httpRequests = new client.Counter({
  name: 'http_requests_total',
  help: 'Answered requests; the status is "aborted" if the client did not wait for the answer',
  labelNames: ['method', 'route', 'status'],
});
const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Time from receiving a request to sending the whole answer',
  labelNames: ['method', 'route'],
  // 0.2 is the requirement, so the share of slower requests is exact
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1, 2.5, 5, 10],
});
const httpInFlight = new client.Gauge({
  name: 'http_requests_in_flight',
  help: 'Requests that are being processed now',
});
const dbDuration = new client.Histogram({
  name: 'db_operation_duration_seconds',
  help: 'A query or a whole transaction, including waiting for a connection',
  labelNames: ['database', 'operation', 'result'],
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 5],
});

if (metricsEnabled) client.collectDefaultMetrics();
// JavaScript runs in one thread: a growth of 1 second per second means it has no spare time
exposeCounter(
  'nodejs_eventloop_active_seconds_total',
  'Time when the event loop was busy',
  () => performance.eventLoopUtilization().active / 1000,
);

export function httpMetrics(req, res, next) {
  const started = performance.now();
  const route = routeOf(req.originalUrl);
  httpInFlight.inc();
  // "close" also comes when the client has gone away without waiting for the answer
  res.once('close', () => {
    httpInFlight.dec();
    const status = res.writableFinished ? res.statusCode : 'aborted';
    const method = METHODS.has(req.method) ? req.method : 'other';
    httpRequests.inc({ method, route, status });
    httpDuration.observe({ method, route }, (performance.now() - started) / 1000);
  });
  next();
}

/** Runs fn() and measures it; `database` is the name of the database. */
export async function measureDb(database, operation, fn) {
  if (!metricsEnabled) return fn();
  const started = performance.now();
  let result = 'error';
  try {
    const value = await fn();
    result = 'ok';
    return value;
  } finally {
    dbDuration.observe({ database, operation, result }, (performance.now() - started) / 1000);
  }
}

/** A counter whose value is already kept by another module. */
export function exposeCounter(name, help, read) {
  new client.Counter({
    name,
    help,
    collect() {
      this.reset();
      this.inc(read());
    },
  });
}

/** A gauge filled at every scrape; read() returns [labels, value] pairs. */
export function exposeGauge(name, help, labelNames, read) {
  new client.Gauge({
    name,
    help,
    labelNames,
    collect() {
      this.reset();
      for (const [labels, value] of read()) this.set(labels, value);
    },
  });
}

/** Returns the started server, or null if the metrics are turned off. */
export function startMetricsServer() {
  if (!metricsEnabled) return null;
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') return res.writeHead(404).end();
    try {
      const text = await client.register.metrics();
      res.writeHead(200, { 'Content-Type': client.register.contentType }).end(text);
    } catch (err) {
      console.error(err);
      res.writeHead(500).end();
    }
  });
  return server.listen(config.metricsPort, () =>
    console.log(`Metrics: port ${config.metricsPort}, /metrics`),
  );
}
