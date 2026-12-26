import assert from 'node:assert/strict';
import { readFile, rename } from 'node:fs/promises';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { Pool } from 'pg';
import { fixtureId, insertProjectFixture, owner, project, projectScope, sprint, testFile, todo } from './storage-fixtures.js';
import { initializeJsonStorage, openJsonStorage } from '../db/json-storage.js';
import type { Storage } from '../db/storage.js';
import { createPostgresStorage } from '../db/postgres/reader.js';
import { readPostgresTestConfig, testDatabaseName } from '../db/postgres/config.js';
import { createPostgresPool, withPostgresClient } from '../db/postgres/pool.js';
import { withPostgresTestSchema } from '../db/postgres/test-database.js';
import { readMigrations, migrateTestSchema } from '../db/postgres/migrate.js';
import { verifyEmailOtpReadiness } from '../db/postgres/readiness.js';
import { grantUserProfilePrivileges } from '../db/postgres/user-profile-grants.js';
import { grantProjectMembersPrivileges } from '../db/postgres/project-members-grants.js';
import { grantEmailVerificationPrivileges } from '../db/postgres/email-verification-grants.js';
import { grantRegistrationPrivileges } from '../db/postgres/registration-grants.js';
import { grantInvitationDeliveryPrivileges } from '../db/postgres/invitation-delivery-grants.js';
import { grantNotificationPrivileges } from '../db/postgres/notification-grants.js';
import { ProjectTeams } from '../services/project-teams.js';
import { assignTask } from '../services/task-assignment.js';
import { ReminderWorker } from '../services/reminder-worker.js';
import { signToken } from '../lib/jwt.js';
import { createRequireAuth } from '../middleware/auth.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { createTodosRouter } from '../routes/todos.routes.js';
import { createBoardReadRouter } from '../routes/board-read.routes.js';
import { createNotificationsRouter } from '../routes/notifications.routes.js';
import { createInvitationOutbox } from '../email/project-invitations.js';
import { createNotificationOutbox } from '../email/notification-outbox.js';
import { EmailService, MockEmailProvider } from '../email/provider.js';

const admin = { ...owner, id: fixtureId('m71-admin'), email: 'admin@example.test', name: 'Admin' };
const member = { ...owner, id: fixtureId('m71-member'), email: 'member@example.test', name: 'Member' };
const outsider = { ...owner, id: fixtureId('m71-outsider'), email: 'outsider@example.test' };
const task = todo('assignment', { dueDate: '2026-04-04' });
const active = sprint('m71', { status: 'active', endDate: '2026-04-04' });
const clock = Date.parse('2026-04-04T12:00:00Z');

async function setVerified(store: Storage, user: typeof owner, verified: boolean) {
  const issued = Math.floor(Date.now()) - 1000;
  await store.write({ kind: 'email', userId: user.id }, (tx) => tx.saveEmailVerification({
    user_id: user.id, email: user.email, token_hash:null, session_hash:null, sealed_token:null, issued_at:issued,
    expires_at:issued+3600000, verified_at:verified ? issued : null, window_start:issued, issue_count:1, attempts:0,
    delivery_status:'closed', next_attempt_at:issued, lease_until:null,
  }));
}
async function exercise(t: TestContext, store: Storage) {
  await insertProjectFixture(store);
  for (const user of [admin, member, outsider]) {
    await store.write({ kind: 'registration', email: user.email }, (tx) => tx.insertUser(user));
  }
  await setVerified(store, admin, true);
  await setVerified(store, member, true);
  await store.write(projectScope, async (tx) => {
    await tx.addProjectMember({ userId: admin.id, projectId: project.id, role: 'admin', joinedAt: owner.createdAt });
    await tx.addProjectMember({ userId: member.id, projectId: project.id, role: 'member', joinedAt: owner.createdAt });
    await tx.insertTodo(task);
    await tx.insertSprint(active);
  });

  await t.test('claim creates exactly one invitation alert and a pending invite grants no assignment', async () => {
    await setVerified(store, owner, true);
    await setVerified(store, outsider, true);
    const teams = new ProjectTeams(store, Buffer.alloc(32, 7), Date.now, true);
    await teams.invite(owner.id, project.id, outsider.email, 'member');
    await assert.rejects(assignTask(store, owner.id, task.id, outsider.id), { status: 400 });
    const provider = new MockEmailProvider();
    const settings = { provider:'mock' as const, sender:{email:'mock@example.test'}, publicUrl:new URL('http://127.0.0.1'),
      encryptionKey:Buffer.alloc(32, 7), otpKey:Buffer.alloc(32, 8), timeoutMs:500, apiKey:'' };
    const mail = createInvitationOutbox(store, new EmailService(provider, 500), settings);
    await mail.processOne();
    const secret = provider.messages[0]?.text.match(/#token=([A-Za-z0-9_-]+)/)?.[1];
    assert.ok(secret);
    const at = Date.now();
    const alerts = () => store.read((tx) => tx.listNotifications(outsider.id, { now: at, limit: 30 }));
    assert.equal((await alerts()).length, 0);
    await teams.claim(outsider.id, secret);
    await teams.claim(outsider.id, secret);
    assert.deepEqual((await alerts()).map((n) => n.type), ['project_invitation']);
    await mail.close();
  });

  await t.test('role matrix, pending outsider restriction and no duplicate on no-op', async () => {
    await assert.rejects(assignTask(store, owner.id, task.id, outsider.id), { status: 400 });
    await assert.rejects(assignTask(store, outsider.id, task.id, outsider.id), { status: 404 });
    await assert.rejects(assignTask(store, member.id, task.id, admin.id), { status: 403 });
    assert.equal((await assignTask(store, member.id, task.id, member.id)).changed, true);
    assert.equal((await assignTask(store, member.id, task.id, member.id)).changed, false);
    assert.equal(await store.read((tx) => tx.unreadNotifications(member.id, Date.now())), 1);
    await assignTask(store, member.id, task.id, null);
    await assignTask(store, admin.id, task.id, admin.id);
    await assert.rejects(assignTask(store, member.id, task.id, member.id), { status: 403 });
    await assignTask(store, owner.id, task.id, member.id);
  });

  await t.test('HTTP uses session isolation, filtered task projections and repeatable read actions', async () => {
    const app = express();
    app.use(express.json(), createRequireAuth(store), createTodosRouter(store, true),
      createBoardReadRouter(store, true), createNotificationsRouter(store), errorHandler);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const request = (id: string, url: string, method = 'GET', body?: unknown) => fetch(
      'http://127.0.0.1:' + address.port + url, {
        method, headers: { authorization: 'Bearer ' + signToken(id), 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    try {
      const feed = await request(member.id, '/me/notifications?limit=1&unread=true');
      assert.equal(feed.status, 200);
      const result = await feed.json() as { notifications: { id: string }[]; nextCursor: string };
      assert.equal(result.notifications.length, 1);
      assert.ok(result.nextCursor);
      const second = await request(member.id, '/me/notifications?limit=1&cursor=' + result.nextCursor);
      assert.equal(second.status, 200);
      const secondPage = await second.json() as typeof result;
      assert.notEqual(secondPage.notifications[0]?.id, result.notifications[0]?.id);
      const readUrl = '/me/notifications/' + result.notifications[0]!.id + '/read';
      assert.equal((await request(owner.id, readUrl, 'PATCH')).status, 404);
      assert.equal((await request(member.id, readUrl, 'PATCH')).status, 204);
      assert.equal((await request(member.id, readUrl, 'PATCH')).status, 204);
      assert.equal((await request(member.id, '/me/notifications/read-all','POST')).status, 204);
      assert.deepEqual(await (await request(member.id,'/me/notifications/unread-count')).json(), { count: 0 });
      const response = await request(member.id, '/projects/' + project.id + '/todos?assignee=me');
      assert.equal(response.status, 200);
      const list = await response.json() as { todos: { id: string; assignee: unknown }[] };
      assert.deepEqual(list.todos.map(({ id, assignee }) => ({ id, assignee })), [{ id: task.id, assignee: { id: member.id, name: member.name } }]);
      assert.equal((await request(member.id, '/me/notification-preferences', 'PATCH',{ task_assigned:true })).status, 200);
      assert.equal((await request(member.id, '/me/notification-preferences', 'PATCH',{ otp:false })).status, 400);
      assert.equal((await request(owner.id, '/todos/' + task.id + '/assignee','PATCH',{ assigneeId:member.id })).status, 200);
    } finally { await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())); }
  });

  await t.test('mock email is suppressed before verification and delivered once with concurrent workers', async () => {
    await setVerified(store, member, false);
    await assignTask(store, owner.id, task.id, null);
    await assignTask(store, owner.id, task.id, member.id);
    assert.equal(await store.read((tx) => tx.dueNotificationDelivery(Date.now())), undefined);
    const issued = Math.floor(Date.now()) - 1000;
    await store.write({ kind: 'email', userId: member.id }, (tx) => tx.saveEmailVerification({
      user_id: member.id, email: member.email, token_hash:null, session_hash:null, sealed_token:null, issued_at:issued,
      expires_at:issued+3600000, verified_at:issued, window_start:issued, issue_count:1, attempts:0,
      delivery_status:'closed', next_attempt_at:issued, lease_until:null,
    }));
    await assignTask(store, owner.id, task.id, null);
    await assignTask(store, owner.id, task.id, member.id);
    const provider = new MockEmailProvider();
    const config = { provider:'mock' as const, sender:{email:'mock@example.test'}, publicUrl:new URL('http://127.0.0.1'),
      encryptionKey:randomBytes(32), otpKey:randomBytes(32), timeoutMs:500, apiKey:'' };
    const mail = new EmailService(provider, 500);
    const a = createNotificationOutbox(store, mail, config);
    const b = createNotificationOutbox(store, mail, config);
    await Promise.all([a.processOne(), b.processOne()]);
    assert.equal(provider.messages.length, 1);
    assert.equal(provider.messages[0]?.recipient.email, member.email);
    await Promise.all([a.close(),b.close()]);
  });

  await t.test('clock-driven reminders, deduplication and assignment cleared with membership deletion', async () => {
    // Dates, status and current membership must be checked again after the original snapshot.
    const extra = todo('changed deadline', { dueDate: '2026-04-04' });
    const completed = todo('completed fixture', { dueDate: '2026-04-04', status: 'done' });
    const removed = todo('deleted fixture', { dueDate: '2026-04-04' });
    await store.write(projectScope, async (tx) => {
      for (const row of [extra, completed, removed]) await tx.insertTodo(row);
      await tx.deleteTodo(removed.id);
    });
    await assignTask(store, owner.id, extra.id, admin.id);
    await assignTask(store, owner.id, extra.id, member.id);
    await assignTask(store, owner.id, completed.id, member.id);
    await store.write(projectScope, (tx) => tx.updateTodo(extra.id, { dueDate: '2026-04-05' }));
    let now = clock;
    const worker = new ReminderWorker(store, Date.parse('2026-04-01'), () => now);
    await Promise.all([worker.runOnce(), new ReminderWorker(store, Date.parse('2026-04-01'), () => now).runOnce()]);
    const feed = () => store.read((tx) => tx.listNotifications(member.id, { now, limit:100 }));
    for (const type of ['task_due_soon','sprint_ending_soon']) assert.equal((await feed()).filter((r) => r.type === type).length, 1);
    assert.equal((await feed()).some((r) => r.type === 'task_due_soon' && [extra.id, completed.id, removed.id].includes(r.todo_id ?? '')), false);
    now += 86_400_000;
    await worker.runOnce();
    assert.equal((await feed()).filter((r) => r.type === 'task_overdue').length, 1);
    assert.equal((await feed()).some((r) => r.type === 'task_due_soon' && r.todo_id === extra.id), true);
    const oldAssigneeFeed = await store.read((tx) => tx.listNotifications(admin.id, { now, limit: 100 }));
    assert.equal(oldAssigneeFeed.some((r) => r.type === 'task_due_soon' && r.todo_id === extra.id), false);

    await Promise.allSettled([assignTask(store, owner.id, task.id, member.id),
      store.write(projectScope, (tx) => tx.removeProjectMember(project.id, member.id))]);
    assert.equal((await store.read((tx) => tx.findTodoInProject(project.id, task.id)))?.assigneeId, null);
    assert.equal((await feed()).length, 0);
    await worker.close();
  });
}

test('JSON M7.1', async (t) => {
  const { file } = await testFile(t);
  const store = await initializeJsonStorage(file);
  try { await exercise(t, store); } finally { await store.close(); }
});

test('PostgreSQL M7.1 restricted app and populated 007 upgrade', async (t) => {
  const config = readPostgresTestConfig();
  const control = createPostgresPool(config);
  t.after(() => control.end());
  const migrations = (await readMigrations()).slice(0,9);
  const role = 'kanbot_m2_app';
  const restricted = () => new Pool({ ...config, options:'-c role=' + role + ' -c search_path=pg_catalog' });
  await withPostgresTestSchema(control, config, async (target) => {
    await migrateTestSchema(target, migrations.slice(0,7));
    const schema = '"' + target.name + '"';
    const old = createPostgresStorage(createPostgresPool(config), target.name, { ownerMembership:true });
    try {
      const person = { ...owner, id:fixtureId('older-owner'), email:'older@example.test' };
      const previous = { ...project, id:fixtureId('older-project'), userId:person.id };
      await old.write({ kind:'registration', email:person.email }, (tx) => tx.insertUser(person));
      await old.write({ kind:'owner', ownerId:person.id }, (tx) => tx.insertProject(previous));
      await old.write({ kind:'project', ownerId:person.id, projectId:previous.id }, (tx) =>
        tx.insertTodo(todo('legacy', { projectId:previous.id })));
    } finally { await old.close(); }
    assert.deepEqual(await migrateTestSchema(target, migrations), [8,9]);
    const oldRows = await control.query('SELECT title, assignee_id FROM ' + schema + '.todos');
    assert.deepEqual(oldRows.rows, [{ title:'legacy', assignee_id:null }]);
    await withPostgresClient(control, async (client) => {
      await client.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + role);
      await client.query('GRANT SELECT ON ' + ['schema_migrations','users','projects','sprints','todos']
        .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
      await client.query('GRANT INSERT ON ' + schema + '.users TO ' + role);
      await client.query('GRANT INSERT, UPDATE, DELETE ON ' + ['projects','sprints','todos']
        .map((table) => schema + '.' + table).join(', ') + ' TO ' + role);
      await grantProjectMembersPrivileges(client,target.name,role);
      await grantEmailVerificationPrivileges(client,target.name,role,true);
      await grantRegistrationPrivileges(client,target.name,role,'context');
      await grantInvitationDeliveryPrivileges(client,target.name,role);
      await grantUserProfilePrivileges(client,target.name,role);
      await grantNotificationPrivileges(client,target.name,role);
    });
    const pool = restricted();
    const store = createPostgresStorage(pool,target.name,{ ownerMembership:true,userProfile:true,taskAssignment:true });
    try {
      await verifyEmailOtpReadiness(pool,target.name,testDatabaseName,true,true);
      await assert.rejects(pool.query('UPDATE ' + schema + '.notifications SET user_id=user_id'), { code:'42501' });
      await exercise(t,store);
    } finally { await store.close(); }
  });
});

test('JSON assignment and its notification share rollback and unknown outcome fencing', async (t) => {
  const { file } = await testFile(t);
  const initial = await initializeJsonStorage(file);
  await insertProjectFixture(initial);
  await initial.write(projectScope, (tx) => tx.insertTodo(task));
  await initial.close();
  const staged = await openJsonStorage(file, {
    async replace(source, target) {
      await rename(source, target);
      throw new Error('test acknowledgement was lost');
    },
  });
  try {
    await assert.rejects(assignTask(staged, owner.id, task.id, owner.id), { code: 'COMMIT_UNKNOWN' });
    await assert.rejects(assignTask(staged, owner.id, task.id, null), { code: 'COMMIT_UNKNOWN' });
  } finally { await staged.close(); }
  const written = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(written.todos[0].assigneeId, owner.id);
  assert.equal(written.notifications.length, 1);
  assert.equal(written.notifications[0].todo_id, task.id);
});

test('JSON scoped M009 reminder waits for assignment, excludes sibling tasks and expires at midnight', async t => {
  const { file } = await testFile(t);
  const store = await initializeJsonStorage(file);
  let now = clock;
  const day = '2026-04-04';
  const scoped = todo('scoped reminder fixture', { dueDate: day });
  const unrelated = todo('unrelated reminder fixture', { dueDate: day });
  const worker = new ReminderWorker(store, Date.parse(day), () => now, { taskId: scoped.id, utcDay: day });
  try {
    await insertProjectFixture(store);
    await store.write(projectScope, async tx => {
      await tx.insertTodo(scoped);
      await tx.insertTodo({ ...unrelated, assigneeId: owner.id });
    });
    assert.equal(await worker.runOnce(), 0);
    await store.write(projectScope, tx => tx.updateTodo(scoped.id, { assigneeId: owner.id }));
    assert.equal(await worker.runOnce(), 1);
    assert.equal(await worker.runOnce(), 0);
    const feed = await store.read(tx => tx.listNotifications(owner.id, { now, limit: 100 }));
    assert.deepEqual(feed.map(row => [row.type, row.todo_id]), [['task_due_soon', scoped.id]]);
    now += 86_400_000;
    assert.equal(await worker.runOnce(), 0);
  } finally {
    await worker.close();
    await store.close();
  }
});
