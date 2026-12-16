import type { PoolClient } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import type { Data } from '../records.js';
import { projectRow, sprintRow, todoRow, userRow } from '../postgres/read-rows.js';
import { collectionFields, collections, counts } from './preflight.js';

function column(field: string) {
  return field === 'order' ? 'todo_order' : field.replace(/[A-Z]/g, (char) => '_' + char.toLowerCase());
}

const mappers = { users: userRow, projects: projectRow, sprints: sprintRow, todos: todoRow };
const important = {
  relationship: ['userId','projectId','sprintId'],
  counter: ['nextTodoNumber','nextSprintNumber'],
  order: ['order','createdAt','updatedAt','completedAt','status'],
  historical: ['summary','completedStats'],
};

export async function compare(client: PoolClient, schema: string, expected: Data) {
  const differences: { table: keyof Data; kind: string; index?: number; field?: string }[] = [];
  const actual = { users: [], projects: [], sprints: [], todos: [] } as Data;
  for (const table of collections) {
    const fields = collectionFields[table];
    const select = fields.map(column).map((field) => ['next_todo_number','next_sprint_number','todo_order'].includes(field)
      ? `${field}::text AS ${field}` : field);
    const { rows } = await client.query<Record<string, unknown>>(
      `SELECT ${select.join(', ')} FROM "${schema}".${table} ORDER BY ${table === 'users' ? 'id' : 'insertion_ordinal'}`,
    );
    const decoded: Data[keyof Data][number][] = [];
    for (const [index, raw] of rows.entries()) {
      const parsed = mappers[table].safeParse(raw);
      if (parsed.success) decoded.push(parsed.data);
      else differences.push({ table, kind: 'invalid-row-shape', index });
    }
    Object.assign(actual, { [table]: decoded });
    const actualById = new Map(decoded.map((record) => [record.id, record]));
    const sourceIds = new Set(expected[table].map(({ id }) => id));
    expected[table].forEach((source, index) => {
      const row = actualById.get(source.id);
      if (!row) { differences.push({ table, kind: 'missing', index }); return; }
      if (table !== 'users' && decoded[index]?.id !== source.id) differences.push({ table, kind: 'insertion-order', index });
      for (const field of fields) {
        const key = String(field);
        if (!isDeepStrictEqual(Reflect.get(source, key), Reflect.get(row, key))) {
          const kind = Object.entries(important).find(([, list]) => list.includes(key))?.[0] ?? 'field';
          differences.push({ table, index, field: key, kind });
        }
      }
    });
    decoded.forEach(({ id }, index) => {
      if (!sourceIds.has(id)) differences.push({ table, kind: 'extra', index });
    });
  }
  return { counts: counts(actual), differences };
}

export async function insertRows(client: PoolClient, schema: string, data: Data, onStage?: (stage: string) => void) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid migration schema.');

  // ALTER TABLE cannot run with pending deferred FK triggers. Restart
  // identities while the locked tables are still empty; inserts use explicit ordinals.
  for (const name of collections) {
    if (name === 'users') continue;
    onStage?.(`identity:${name}`);
    await client.query(
      `ALTER TABLE "${schema}".${name} ALTER COLUMN insertion_ordinal RESTART WITH ${data[name].length + 1}`,
    );
  }
  for (const name of collections) {
    onStage?.(`insert:${name}`);
    const fields = collectionFields[name];
    const columns = fields.map(column);
    if (name !== 'users') columns.push('insertion_ordinal');
    const params = columns.map((_, i) => `$${i + 1}`);
    for (const [index, row] of data[name].entries()) {
      const values: unknown[] = fields.map((field) => Reflect.get(row, field));
      if (name !== 'users') values.push(index + 1);
      await client.query(`INSERT INTO "${schema}".${name} (${columns.join(', ')}) VALUES (${params.join(', ')})`, values);
    }
  }
}
