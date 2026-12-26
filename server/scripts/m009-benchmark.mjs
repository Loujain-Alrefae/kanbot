import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { auditStage, check, connectAudit, failure, newRun, preflight, register, report, withAuditPool } from './m009-integration.mjs';

const samples = 30;
const idleMs = 11_000;
const sizes = [0, 10, 30];

function summary(values) {
  check(values.length >= samples && values.every(value => Number.isFinite(value) && value >= 0),
    'INCOMPLETE_MEASUREMENT');
  const ordered = [...values].sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  const median = ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2;
  return { n: ordered.length, median_ms: +median.toFixed(3),
    p95_ms: +ordered[Math.ceil(ordered.length * 0.95) - 1].toFixed(3) };
}

async function collect(read) {
  const values = [];
  for (let i = 0; i < samples; i++) values.push(await read(i));
  return values;
}

function measured(label, values, fields = {}) {
  report('PASS', label, { evidence: 'direct', ...summary(values), ...fields });
}

async function database(ctx) {
  const newConnections = await collect(async () => {
    const pool = ctx.newPool();
    try {
      const start = performance.now();
      const client = await pool.connect();
      try { return performance.now() - start; } finally { client.release(); }
    } finally { await pool.end(); }
  });
  measured('reader fresh physical connection including TCP TLS and authentication', newConnections);

  const pool = ctx.newPool();
  let created = 0;
  let reused = 0;
  const releases = new Set();
  const pids = new Set();
  pool.on('connect', () => { created++; });
  const acquisitions = [];
  try {
    const warmup = await pool.connect();
    warmup.release();
    releases.add(warmup);
    const roundTrips = await collect(async () => {
      const start = performance.now();
      const client = await pool.connect();
      acquisitions.push(performance.now() - start);
      try {
        if (releases.has(client)) reused++;
        const queryStart = performance.now();
        const result = await client.query('SELECT pg_catalog.pg_backend_pid() AS pid');
        const elapsed = performance.now() - queryStart;
        pids.add(result.rows[0].pid);
        return elapsed;
      } finally {
        releases.add(client);
        client.release();
      }
    });
    measured('reader warm pool lease acquisition', acquisitions,
      { physicalConnectionsCreatedIncludingWarmup: created, reusedLeases: reused, backendPidCount: pids.size });
    measured('reader warm minimal SQL round trip including driver and server', roundTrips);
    const transactions = await collect(async () => {
      const client = await pool.connect();
      const started = performance.now();
      let completed = false;
      try {
        await client.query('BEGIN');
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        await client.query('SELECT pg_catalog.pg_current_snapshot()');
        await client.query('SELECT 1');
        await client.query('COMMIT');
        completed = true;
        return performance.now() - started;
      } finally { client.release(!completed); }
    });
    measured('reader synthetic read transaction including begin through commit', transactions);
  } finally { await pool.end(); }
}

async function explain(ctx, projectId, count) {
  // Same filter and ordering as listProjectTodos(backlog). The table projection is a diagnostic approximation.
  const table = ctx.table('todos');
  const results = await collect(async () => {
    const { rows } = await ctx.pool.query(
      'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT t.* FROM ' + table +
      ' t WHERE t.project_id=$1 AND t.sprint_id IS NULL ORDER BY t.insertion_ordinal', [projectId]);
    const plan = rows[0]['QUERY PLAN'][0];
    check(plan.Plan['Actual Rows'] === count, 'SQL_FIXTURE_COUNT_MISMATCH');
    return { execution: plan['Execution Time'], planning: plan['Planning Time'],
      node: plan.Plan['Node Type'] };
  });
  const fields = { todos: count, planRootNodes: [...new Set(results.map(r => r.node))] };
  measured('server backlog EXPLAIN execution time', results.map(r => r.execution), fields);
  measured('server backlog EXPLAIN planning time', results.map(r => r.planning), fields);
}

async function scale(ctx, token, project, ids) {
  const path = '/api/projects/' + project.id + '/todos?sprintId=backlog';
  const read = async (assigned) => {
    const result = await ctx.request('benchmark backlog', path, { token });
    check(result.data.todos.length === ids.length &&
      result.data.todos.every(todo => Boolean(todo.assignee) === assigned), 'API_FIXTURE_COUNT_OR_ASSIGNMENT_MISMATCH');
    return result;
  };
  await read(false);
  await explain(ctx, project.id, ids.length);
  const unassigned = await collect(() => read(false));
  measured('warm API backlog without assignments', unassigned.map(r => r.ms),
    { todos: ids.length, responseBytes: unassigned[0].bytes });
  if (!ids.length) return;
  for (const id of ids) {
    const result = await ctx.api('benchmark self-assignment', '/todos/' + id + '/assignee',
      { method: 'PATCH', token, body: { assigneeId: project.ownerId } });
    check(result.changed && result.assignee?.id === project.ownerId, 'BENCHMARK_ASSIGNMENT_MISMATCH');
  }
  await read(true);
  const assigned = await collect(() => read(true));
  measured('warm API backlog after assigning the same records to one user', assigned.map(r => r.ms),
    { todos: ids.length, responseBytes: assigned[0].bytes });
  report('PASS', 'one batch lookup for assigned backlog according to board-views.ts',
    { evidence: 'code review', todos: ids.length, expectedAssigneeQueries: 1 });
}

async function idleComparison(ctx, project, token) {
  const idle = [];
  const warm = [];
  for (let i = 0; i < samples; i++) {
    await sleep(idleMs);
    const path = '/api/projects/' + project.id;
    idle.push((await ctx.request('post-idle project API', path, { token })).ms);
    warm.push((await ctx.request('immediate repeat project API', path, { token })).ms);
    if ((i + 1) % 10 === 0) report('PASS', 'post-idle pairs collected', { completed: i + 1 });
  }
  measured('project API after client-side idle gap', idle, { idleMs });
  measured('project API immediate paired repeat', warm);
  report('SKIP', 'true Neon compute cold start and active Backend pool reuse require telemetry or controlled idle');
}

async function additionalWarmRoutes(ctx, project, token, ids) {
  const projectPath = '/projects/' + project.id;
  const sprints = [];
  for (let i = 0; i < 3; i++) {
    const { sprint } = await ctx.api('create benchmark sprint', projectPath + '/sprints', {
      method: 'POST', status: 201, token, body: { name: 'Benchmark sprint ' + (i + 1), todoIds: ids.slice(i * 3, i * 3 + 3) },
    });
    sprints.push(sprint);
  }
  for (const [label, path, size] of [
    ['project list', '/projects', { projects: 3 }],
    ['sprint list', projectPath + '/sprints', { sprints: 3 }],
    ['assigned sprint board', '/sprints/' + sprints[0].id + '/todos', { todos: 3 }],
  ]) {
    await ctx.request('warmup ' + label, '/api' + path, { token });
    measured('warm API ' + label,
      await collect(async () => (await ctx.request('benchmark ' + label, '/api' + path, { token })).ms),
      { ...size, baselineAvailable: false });
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === 'preflight') return preflight();
  const focused = process.argv.length === 3 && process.argv[2] === 'focused';
  check(process.argv.length === 2 || focused, 'USAGE node server/scripts/m009-benchmark.mjs [preflight|focused]');
  const ctx = await connectAudit();
  await withAuditPool(ctx, async () => {
    if (!focused) {
      await ctx.request('HTTP warmup', '/api/health');
      measured('warm loopback health HTTP full response',
        await collect(async () => (await ctx.request('benchmark health', '/api/health')).ms));
      await auditStage('reader-benchmark', () => database(ctx));
    }

    const run = newRun();
    report('PASS', 'benchmark synthetic namespace selected', { run, scales: sizes });
    const owner = await register(ctx, run, 'bench', randomBytes(24).toString('base64url'));
    const token = owner.token;
    let lastProject;
    let lastIds;
    for (const count of sizes) {
      const name = 'M009 benchmark ' + run + ' ' + count;
      const key = 'BENCH' + String.fromCharCode(65 + sizes.indexOf(count));
      const { project } = await ctx.api('create benchmark project', '/projects',
        { method: 'POST', status: 201, token, body: { name, key } });
      check((await ctx.pool.query('SELECT id FROM ' + ctx.table('projects') + ' WHERE id=$1 AND user_id=$2 AND name=$3',
        [project.id, owner.user.id, name])).rowCount === 1, 'BENCHMARK_PROJECT_IDENTITY_MISMATCH');
      const ids = [];
      if (count) {
        const { todos } = await ctx.api('bulk create benchmark backlog', '/projects/' + project.id + '/todos/bulk',
          { method: 'POST', status: 201, token,
            body: { todos: Array.from({ length: count }, (_, i) => ({ title: name + ' item ' + (i + 1) })) } });
        check(todos.length === count && todos.every(todo => todo.projectId === project.id && !todo.assigneeId),
          'BENCHMARK_TASK_FIXTURE_MISMATCH');
        ids.push(...todos.map(todo => todo.id));
      }
      lastProject = project;
      lastIds = ids;
      await auditStage('api-scaling', () => scale(ctx, token, { ...project, ownerId: owner.user.id }, ids));
    }
    if (!focused) await auditStage('api-idle-comparison', () => idleComparison(ctx, lastProject, token));
    else {
      report('SKIP', 'focused run excludes cold connections and idle-gap measurements');
      await auditStage('additional-warm-routes', () => additionalWarmRoutes(ctx, lastProject, token, lastIds));
    }
    report('SKIP', 'React rendering requires browser instrumentation');
    report('PASS', 'benchmark complete', { run });
  });
}

await main().catch(failure);
