import type { PoolClient } from 'pg';
import type { Data, ProjectRecord, SprintRecord, TodoRecord, UserRecord } from '../db/records.js';
import { later, now, owner, project, sprint, todo } from './storage-fixtures.js';

const other: UserRecord = { ...owner, id: 'legacy-owner', name: 'مستخدم آخر', email: 'other@example.test' };
const main: ProjectRecord = { ...project, nextTodoNumber: 2147483648, name: 'خطة Élan' };
const tied = { ...project, id: 'A-tied-project', key: 'TIE', name: 'Empty tied project' };
const newest = { ...project, id: 'newest-project', key: 'NEW', updatedAt: later };
const foreign = { ...project, id: 'foreign-project', userId: other.id };
const foreignEmpty = { ...foreign, id: 'foreign-empty', key: 'EMPTY' };
const active = sprint('Running', { status: 'active', startDate: '2026-03-01', startedAt: now });
const next = sprint('Next');
const plannedTie = sprint('Tied planned sprint', { id: 'A-planned-sprint' });
const historic = sprint('مكتمل', {
  status: 'completed', completedAt: '2026-01-03T08:13:52.090+03:00',
  summary: { content: '## نتائج Élan', source: 'mock', generatedAt: later },
  completedStats: { totalTodos: 3, doneTodos: 2, totalPoints: 8, donePoints: 5, carriedOver: 1,
    byStatus: { todo: 1, in_progress: 0, in_review: 0, done: 2 } },
});
const completedNull = sprint('Archived χωρίς ملخص', { status: 'completed' });
const foreignSprint = sprint('Foreign', { projectId: foreign.id, status: 'active' });
const first = todo('ÉLAN %_ مراجعة', { id: 'z-first', labels: ['İstanbul', 'اختبار', 'literal_%'], order: 2 });
const second = todo('Second tie', { id: 'a-second', labels: [], order: 2 });
const early = todo('Different date', { order: 2, createdAt: 'é-legacy' });
const waiting = todo('Waiting to start', { sprintId: active.id, order: 1 });
const doing = todo('مهمة جارية', { sprintId: active.id, status: 'in_progress', storyPoints: 3, order: 1 });
const reviewing = todo('Ready for review', { sprintId: active.id, status: 'in_review', order: 1 });
const done = todo('مهمة مكتملة', { sprintId: active.id, status: 'done', storyPoints: 5, order: 1, completedAt: later });
const historicTodo = todo('Delivered task', { sprintId: historic.id, status: 'done', storyPoints: 2 });
const plannedTodo = todo('Planned task', { sprintId: next.id, order: Number.MAX_SAFE_INTEGER, dueDate: '2026-04-04' });
const foreignTodo = todo('Foreign search literal_%', { projectId: foreign.id, sprintId: foreignSprint.id });

export const readFixture = {
  other, main, tied, newest, foreign, foreignEmpty, active, next, plannedTie, historic, completedNull,
  foreignSprint, first, second, early, waiting, doing, reviewing, done, historicTodo, plannedTodo, foreignTodo,
};

export const readFixtureData: Data = {
  users: [owner, other],
  projects: [main, tied, newest, foreign, foreignEmpty],
  sprints: [historic, next, active, plannedTie, completedNull, foreignSprint],
  todos: [first, second, early, done, reviewing, doing, waiting, historicTodo, plannedTodo, foreignTodo],
};

export async function insertReadFixture(client: PoolClient) {
  for (const u of readFixtureData.users) {
    await client.query('INSERT INTO users (id,name,email,password_hash,created_at) VALUES ($1,$2,$3,$4,$5)',
      [u.id, u.name, u.email, u.passwordHash, u.createdAt]);
  }
  for (const p of readFixtureData.projects) {
    await client.query(`INSERT INTO projects (id,user_id,name,key,description,next_todo_number,next_sprint_number,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [p.id, p.userId, p.name, p.key, p.description, p.nextTodoNumber, p.nextSprintNumber, p.createdAt, p.updatedAt]);
  }
  for (const s of readFixtureData.sprints) {
    await client.query(`INSERT INTO sprints (id,project_id,name,goal,start_date,end_date,status,started_at,completed_at,completed_stats,summary,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [s.id,s.projectId,s.name,s.goal,s.startDate,s.endDate,s.status,s.startedAt,s.completedAt,s.completedStats,s.summary,s.createdAt,s.updatedAt]);
  }
  for (const t of readFixtureData.todos) {
    await client.query(`INSERT INTO todos (id,project_id,sprint_id,key,title,description,type,status,priority,story_points,labels,due_date,todo_order,created_at,updated_at,completed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [t.id,t.projectId,t.sprintId,t.key,t.title,t.description,t.type,t.status,t.priority,t.storyPoints,t.labels,t.dueDate,t.order,t.createdAt,t.updatedAt,t.completedAt]);
  }
}
