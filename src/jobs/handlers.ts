import { finishImport, runImport, type RunDeps } from '../importer/run.js';
import type { Handler } from './worker.js';

export function buildHandlers(deps: RunDeps): Record<string, Handler> {
  return {
    'import.run': {
      run: (job, ctx) => runImport(deps, String(job.payload.importId), job, ctx),
      // Surface the reason on the import instead of leaving it stuck in "running".
      onDead: async (job, error) => { await finishImport(deps.db, String(job.payload.importId), 'failed', error); },
    },
  };
}
