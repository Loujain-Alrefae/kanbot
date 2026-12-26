import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { buildProductionDemo } from '../production-demo-data.js';
import { StorageError, type ReadTx, type WriteTx } from '../storage.js';
import { withPostgresClient } from './pool.js';
import { assertProductionIdentity, operateProduction, production, type ProductionTarget } from './production.js';
import { createPostgresReadTx } from './read-operations.js';
import { createPostgresWriteTx } from './write-operations.js';
import { runPostgresWrite } from './write-transaction.js';

function projectId(owner: string, key: string) {
  const hash = createHash('sha256').update('kanbot:production:demo:v1:' + key + ':' + owner).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

type DemoRead = Pick<ReadTx, 'findUserById' | 'findEmailVerification' | 'findProject' | 'findProjectByKey'>;
type DemoWrite = Pick<WriteTx, 'insertProject' | 'insertSprint' | 'insertTodo'>;

/** Called under the owner write lock, with every project operation on the same connection. */
export async function insertProductionDemo(read: DemoRead, writeFor: (id: string) => DemoWrite, ownerId: string) {
  const owner = await read.findUserById(ownerId);
  const verification = await read.findEmailVerification(ownerId);
  if (!owner || !verification || verification.email !== owner.email || verification.verified_at === null) {
    throw new Error('PRODUCTION_DEMO_OWNER_NOT_VERIFIED');
  }
  const demo = buildProductionDemo(ownerId, [projectId(ownerId, 'KAN'), projectId(ownerId, 'PORT')]);
  const existing = [];
  for (const project of demo.projects) {
    const sameId = await read.findProject(project.id);
    const sameKey = await read.findProjectByKey(ownerId, project.key);
    if ((sameKey && sameKey.id !== project.id) || (sameId && sameId.userId !== ownerId)) {
      throw new Error('PRODUCTION_DEMO_CONFLICT');
    }
    if (sameId) existing.push(sameId);
  }
  if (existing.length === demo.projects.length) return 'already-present';
  if (existing.length) throw new Error('PRODUCTION_DEMO_PARTIAL');
  for (const project of demo.projects) {
    const write = writeFor(project.id);
    await write.insertProject(project);
    for (const sprint of demo.sprints.filter((item) => item.projectId === project.id)) await write.insertSprint(sprint);
    for (const todo of demo.todos.filter((item) => item.projectId === project.id)) await write.insertTodo(todo);
  }
  return 'inserted';
}

export async function seedProductionDemo(pool: Pool, target: ProductionTarget, ownerId: string) {
  if (target.role !== 'app' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(ownerId)) {
    throw new Error('PRODUCTION_DEMO_TARGET');
  }
  await operateProduction(pool, target, 'verify');
  const scope = { kind: 'owner', ownerId } as const;
  const perform = <T>(work: () => Promise<T>) => work();
  return withPostgresClient(pool, (client) => runPostgresWrite(client, production.schema, scope, () => {},
    () => new StorageError('COMMIT_UNKNOWN', 'Reconcile the demo write before running the seed again.'), async () => {
      await assertProductionIdentity(client, target);
      const read = createPostgresReadTx(client, production.schema, perform, true, true, true);
      return insertProductionDemo(read, (projectId) => createPostgresWriteTx(
        client, production.schema, { ...scope, projectId }, perform, () => {}, true, true, true,
      ), ownerId);
    }));
}
