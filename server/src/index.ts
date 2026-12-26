import { prepareApplication } from './composition.js';
import { runApplication } from './http-lifecycle.js';

let reportedFailure = false;

function errorKinds(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(errorKinds).join(', ');
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code;
  return error instanceof Error ? error.name : 'Unknown error';
}

function reportFailure(error: unknown) {
  if (reportedFailure) return;
  reportedFailure = true;
  process.exitCode = 1;
  console.error(`Kanbot startup or shutdown failed (${errorKinds(error)}).`);
}

const runtime = runApplication(prepareApplication, { signals: true, onShutdownError: reportFailure });
void runtime.ready.then((server) => {
  const address = server?.address();
  if (address && typeof address !== 'string') console.log(`Kanbot API listening on http://localhost:${address.port}/api`);
}, reportFailure);
