import type { Db } from '../db/index.js';
import type { HighLevelClient } from '../highlevel/types.js';
import type { Logger } from '../obs/logger.js';
import { captureCheckpoint, failCheckpoint } from '../snapshots/capture.js';
import { finishLocation, revertLocation } from '../snapshots/revert.js';
import type { JobQueue } from './queue.js';
import type { Handler } from './worker.js';

export function buildHandlers(deps: { db: Db; hl: HighLevelClient; log: Logger; queue: JobQueue }): Record<string, Handler> {
  return {
    'checkpoint.capture': {
      run: (job, ctx) => captureCheckpoint(deps.db, deps.hl, String(job.payload.checkpointId), ctx),
      onDead: (job, error) => failCheckpoint(deps.db, String(job.payload.checkpointId), error),
    },
    'revert.location': {
      run: (job, ctx) => revertLocation(deps, String(job.payload.revertId), String(job.payload.locationId), ctx, () => deps.queue.resetAttempts(deps.db, job.id, ctx.workerId)),
      // One sub-account failing does not stop the others; the revert rolls up to "failed" with the reason.
      onDead: (job, error) => finishLocation(deps.db, String(job.payload.revertId), String(job.payload.locationId), 'failed', error),
    },
  };
}
