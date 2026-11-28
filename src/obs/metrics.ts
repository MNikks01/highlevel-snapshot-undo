import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const checkpointsTotal = new client.Counter({
  name: 'checkpoints_total', help: 'Checkpoints captured by kind and status', labelNames: ['kind', 'status'] as const, registers: [registry],
});

export const revertStepsTotal = new client.Counter({
  name: 'revert_steps_total', help: 'Revert steps by asset type, action and status', labelNames: ['asset_type', 'action', 'status'] as const, registers: [registry],
});

export const revertLocationsTotal = new client.Counter({
  name: 'revert_locations_total', help: 'Sub-account reverts by final status', labelNames: ['status', 'dry_run'] as const, registers: [registry],
});

export const locationDuration = new client.Histogram({
  name: 'location_job_duration_seconds', help: 'Wall time of one capture or revert attempt for one sub-account', labelNames: ['kind'] as const,
  buckets: [0.05, 0.1, 0.5, 1, 2, 5, 10, 30, 60], registers: [registry],
});

export const remoteRequests = new client.Counter({
  name: 'remote_requests_total', help: 'Calls to HighLevel (or the sandbox) by operation and result', labelNames: ['api', 'op', 'result'] as const, registers: [registry],
});

export const rateLimitDeferrals = new client.Counter({
  name: 'rate_limit_deferrals_total', help: 'Jobs parked until a rate limit window resets', labelNames: ['api'] as const, registers: [registry],
});

export const jobAttempts = new client.Counter({
  name: 'job_attempts_total', help: 'Job attempts by kind and outcome', labelNames: ['kind', 'outcome'] as const, registers: [registry],
});

export const queueDepth = new client.Gauge({
  name: 'job_queue_depth', help: 'Jobs by status (sampled on scrape)', labelNames: ['status'] as const, registers: [registry],
});
