import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PoolClient } from 'pg';
import { createPostgresReadTx } from '../db/postgres/read-operations.js';
import { todosWithAssignees } from '../services/board-views.js';
import { todo } from './storage-fixtures.js';

test('backlog and board projections use at most one SQL assignee lookup', async () => {
  for (const [count, ids] of [[0, []], [10, []], [30, ['same']],
    [30, ['one', 'two', 'missing']]] as const) {
    const calls: unknown[] = [];
    const tasks = Array.from({ length: count }, (_, index) => todo('batch item ' + index, {
      assigneeId: ids.length ? ids[index % ids.length]! : null,
    }));
    const client = {
      async query(sql: string, params: [string[]]) {
        assert.match(sql, /SELECT id, name FROM .* WHERE id=ANY/);
        calls.push(params[0]);
        return { rows: params[0].filter(id => id !== 'missing').map(id => ({ id, name: 'User ' + id })) };
      },
    } as unknown as PoolClient;
    const tx = createPostgresReadTx(client, 'offline_fixture', work => work(), true, true, true);
    const results = await todosWithAssignees(tx, tasks);
    assert.deepEqual(calls, ids.length ? [[...ids]] : []);
    assert.deepEqual(results.map(task => task.id), tasks.map(task => task.id));
    assert.deepEqual(results.map(task => task.assignee), tasks.map(({ assigneeId }) =>
      assigneeId == null || assigneeId === 'missing' ? null : { id: assigneeId, name: 'User ' + assigneeId }));
  }
});

test('project stats and sprint task reads batch IDs and skip empty input', async () => {
  const calls: { sql: string; args: unknown[] }[] = [];
  const client = {
    async query(sql: string, args: unknown[]) {
      calls.push({ sql, args });
      return { rows: [] };
    },
  } as unknown as PoolClient;
  const tx = createPostgresReadTx(client, 'offline_fixture', work => work(), true, true, true);
  await tx.listProjectStats([]);
  await tx.listSprintTodos('project-a', []);
  assert.equal(calls.length, 0);
  await tx.listProjectStats(['project-a', 'project-b']);
  await tx.listSprintTodos('project-a', ['sprint-a', 'sprint-b']);
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.sql, /GROUP BY project_id/);
  assert.deepEqual(calls[0]!.args, [['project-a', 'project-b']]);
  assert.match(calls[1]!.sql, /t\.project_id=\$1 AND t\.sprint_id=ANY/);
  assert.deepEqual(calls[1]!.args, ['project-a', ['sprint-a', 'sprint-b']]);
});
