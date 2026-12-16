import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { invalidStorageText } from '../../lib/storage-text.js';
import { parseJsonData } from '../json-data.js';
import type { Data } from '../records.js';

export const collectionFields = {
  users: ['id','name','email','passwordHash','createdAt'],
  projects: ['id','userId','name','key','description','nextTodoNumber','nextSprintNumber','createdAt','updatedAt'],
  sprints: ['id','projectId','name','goal','startDate','endDate','status','startedAt','completedAt','completedStats','summary','createdAt','updatedAt'],
  todos: ['id','projectId','sprintId','key','title','description','type','status','priority','storyPoints','labels','dueDate','order','createdAt','updatedAt','completedAt'],
} as const satisfies { [K in keyof Data]: readonly (keyof Data[K][number])[] };

export const collections = Object.keys(collectionFields) as (keyof Data)[];
const safeFields = new Set<string>([...collections, ...Object.values(collectionFields).flat(),
  'content','source','generatedAt','totalTodos','doneTodos','totalPoints','donePoints','carriedOver','byStatus',
  'todo','in_progress','in_review','done']);

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export function counts(data: Data) {
  return {
    users: data.users.length, projects: data.projects.length, sprints: data.sprints.length, todos: data.todos.length,
    summaries: data.sprints.filter((s) => s.summary !== null).length,
    completedSnapshots: data.sprints.filter((s) => s.completedStats !== null).length,
    backlog: data.todos.filter((t) => t.sprintId === null).length,
  };
}
type Issue = { code: string; path: string };
const pathFor = (path: string, field: string) => `${path}.${safeFields.has(field) ? field : '<key>'}`;

// Compare decimal spellings without converting their significant digits to binary floats.
function decimal(value: string) {
  const [whole = '', power = '0'] = value.toLowerCase().split('e');
  const [first = '', fraction = ''] = whole.split('.');
  const sign = whole.startsWith('-') ? '-' : '';
  const digits = (first.replace('-', '') + fraction).replace(/^0+/, '');
  if (!digits) return sign + '0';
  const trimmed = digits.replace(/0+$/, '');
  return `${sign}${trimmed}e${BigInt(power) - BigInt(fraction.length) + BigInt(digits.length - trimmed.length)}`;
}

function inspectJsonTokens(text: string, issue: (code: string, path: string) => void) {
  const tokens = /\s+|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\]:,]/gy;
  function next(): string {
    let token: string | undefined;
    do { token = tokens.exec(text)?.[0]; } while (token && /^\s/.test(token));
    if (!token) throw new Error('Unrecognized JSON token');
    return token;
  }
  function scan(token: string, path: string, depth: number) {
    if (depth > 256) throw new Error('JSON nesting limit exceeded');
    if (token === '{') {
      const keys = new Set<string>();
      let key = next();
      while (key !== '}') {
        const name = JSON.parse(key) as string;
        const child = pathFor(path, name);
        if (keys.has(name)) issue('DUPLICATE_JSON_KEY', child);
        if (invalidStorageText(name)) issue('UNREPRESENTABLE_TEXT_KEY', child);
        keys.add(name);
        next(); // colon, already checked by JSON.parse
        scan(next(), child, depth + 1);
        key = next();
        if (key === ',') key = next();
      }
    } else if (token === '[') {
      let item = next();
      let index = 0;
      while (item !== ']') {
        scan(item, `${path}[${index++}]`, depth + 1);
        item = next();
        if (item === ',') item = next();
      }
    } else if (token.startsWith('"')) {
      if (invalidStorageText(JSON.parse(token))) issue('UNREPRESENTABLE_TEXT', path);
    } else if (/^-?\d/.test(token)) {
      const numeric = Number(token);
      if (!Number.isFinite(numeric) || (Number.isInteger(numeric) && !Number.isSafeInteger(numeric)) ||
          decimal(token) !== decimal(String(numeric))) issue('NUMERIC_PRECISION', path);
    }
  }
  scan(next(), '$', 0);
}

export function auditSnapshot(bytes: Uint8Array, expectedSha256: string) {
  const hash = sha256(bytes);
  const issues: Issue[] = [];
  const issue = (code: string, path: string) => issues.push({ code, path });
  let data: Data | undefined;
  let nullFields = 0;
  let historicalExtensions = 0;
  let optionalCollections = 0;
  if (!/^[\da-f]{64}$/i.test(expectedSha256) || hash !== expectedSha256.toLowerCase()) issue('SOURCE_CHECKSUM', '$');
  let raw: unknown;
  let text: string | undefined;
  if (!issues.length) {
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { issue('INVALID_UTF8', '$'); }
  }
  if (text !== undefined) {
    try {
      raw = JSON.parse(text);
      inspectJsonTokens(text, issue);
    } catch { issue('INVALID_JSON', '$'); }
    if (raw !== undefined) {
      try { data = parseJsonData(text); } catch { issue('INVALID_SHAPE', '$'); }
    }
  }
  if (data && raw && typeof raw === 'object') {
    const root = new Set(Object.keys(raw));
    for (const key of root) if (!collections.some((name) => name === key)) issue('UNMAPPED_COLLECTION', '$.<key>');
    for (const table of collections) {
      if (!root.has(table)) optionalCollections++;
      const fields = new Set<string>(collectionFields[table]);
      data[table].forEach((row, i) => {
        const path = `$.${table}[${i}]`;
        for (const [field, value] of Object.entries(row)) {
          if (!fields.has(field)) issue('UNMAPPED_FIELD', pathFor(path, field));
          if (value === null) nullFields++;
        }
      });
    }
    // Detect parser transformations, while allowing documented absent collections to default to empty.
    if (!isDeepStrictEqual({ users: [], projects: [], sprints: [], todos: [], ...raw }, data)) issue('PARSER_CHANGED_SOURCE', '$');
    const unique = <T>(rows: T[], key: (row: T) => string, collection: string, field: string) => {
      const seen = new Set<string>();
      rows.forEach((row, index) => {
        const value = key(row);
        if (seen.has(value)) issue('DUPLICATE_VALUE', `$.${collection}[${index}].${field}`);
        seen.add(value);
      });
    };
    for (const table of collections) unique([...data[table]], (row) => row.id, table, 'id');
    unique(data.users, (u) => u.email, 'users', 'email');
    unique(data.projects, (p) => JSON.stringify([p.userId, p.key]), 'projects', 'key');
    const users = new Set(data.users.map(({ id }) => id));
    const projects = new Set(data.projects.map(({ id }) => id));
    const sprints = new Map(data.sprints.map((s) => [s.id, s.projectId]));
    const active = new Set<string>();
    data.projects.forEach((p, i) => { if (!users.has(p.userId)) issue('MISSING_OWNER', `$.projects[${i}].userId`); });
    data.sprints.forEach((s, i) => {
      if (!projects.has(s.projectId)) issue('MISSING_PROJECT', `$.sprints[${i}].projectId`);
      if (s.status === 'active') {
        if (active.has(s.projectId)) issue('MULTIPLE_ACTIVE_SPRINTS', `$.sprints[${i}].status`);
        active.add(s.projectId);
      }
      if (s.summary) historicalExtensions += Object.keys(s.summary).filter((key) => !['content','source','generatedAt'].includes(key)).length;
      if (s.completedStats) historicalExtensions += Object.keys(s.completedStats).filter((key) =>
        !['totalTodos','doneTodos','totalPoints','donePoints','carriedOver','byStatus'].includes(key)).length;
    });
    data.todos.forEach((t, i) => {
      if (!projects.has(t.projectId)) issue('MISSING_PROJECT', `$.todos[${i}].projectId`);
      if (t.sprintId !== null && sprints.get(t.sprintId) !== t.projectId) issue('INVALID_SPRINT_RELATION', `$.todos[${i}].sprintId`);
    });
  }
  const report = { sha256: hash, bytes: bytes.byteLength, counts: data && counts(data), nullFields,
    optionalCollections, historicalExtensions, issues };
  return { report, data: issues.length ? undefined : data };
}
