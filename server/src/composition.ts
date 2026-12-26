import { assertNeon009Privileges, assertNeon009Schema } from './db/postgres/neon-staging-009.js';
import { readNeon009RuntimeSettings, withNeon009Inbox } from './db/postgres/neon-staging-009-runtime.js';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { openJsonStorage } from './db/json-storage.js';
import { readRuntimePostgresConfig, readStorageMode, testDatabaseName } from './db/postgres/config.js';
import { createPostgresPool, withPostgresClient } from './db/postgres/pool.js';
import { production, readProductionTarget, verifyProductionApplicationReadiness, type ProductionTarget } from './db/postgres/production.js';
import { createPostgresReader, createPostgresStorage } from './db/postgres/reader.js';
import { verifyNeon009ApplicationReadiness, verifyProjectTeamsReadiness, verifyEmailOtpReadiness, verifyLocalCutoverApplicationReadiness, verifyLocalFinalReadiness, verifyPostgresReadiness, verifyRealRehearsalReadiness } from './db/postgres/readiness.js';
import { readRealRehearsalConfig, realRehearsal } from './db/postgres/real-rehearsal.js';
import { localFinal, readLocalFinalConfig } from './db/postgres/local-final.js';
import { assertLocalCutoverConfig, isLocalCutoverTarget } from './db/postgres/local-cutover.js';
import { assertNeonStagingGrants, assertNeonStagingIdentity, readNeonStagingTarget } from './db/postgres/neon-staging.js';
import type { PostgresConfig } from './db/postgres/config.js';
import { isOwnedPostgresTestSchema, type PostgresTestSchema } from './db/postgres/test-database.js';
import { StorageError, type Storage } from './db/storage.js';
import type { ApplicationResources } from './http-lifecycle.js';
import { createRequireAuth } from './middleware/auth.js';
import { createAiRouter } from './routes/ai.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createBoardReadRouter } from './routes/board-read.routes.js';
import { createProfileRouter } from './routes/profile.routes.js';
import { createProjectsRouter } from './routes/projects.routes.js';
import { createSprintsRouter } from './routes/sprints.routes.js';
import { createNotificationsRouter } from './routes/notifications.routes.js';
import { createTodosRouter } from './routes/todos.routes.js';
import { readEmailConfig, type EmailConfig } from './email/config.js';
import { EmailJsProvider } from './email/emailjs.js';
import { BrevoEmailProvider, EmailService, MockEmailProvider, type EmailProvider } from './email/provider.js';
import { createNotificationOutbox } from './email/notification-outbox.js';
import { ReminderWorker } from './services/reminder-worker.js';
import { createInvitationOutbox } from './email/project-invitations.js';
import { createProjectTeamsRouter } from './routes/project-teams.routes.js';
import { ProjectTeams } from './services/project-teams.js';
import { EmailRegistration } from './email/registration.js';
import { EmailVerification } from './email/verification.js';

const serverDirectory = fileURLToPath(new URL('../', import.meta.url));
const projectDirectory = dirname(resolve(serverDirectory));
const protectedDirectories = [join(serverDirectory, 'data'), join(dirname(projectDirectory), 'kanbot-backups')];

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function inside(directory: string, location: string) {
  const difference = relative(directory, location);
  return !isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${sep}`);
}

function unsafeTarget() {
  return Object.assign(new Error('Choose an isolated JSON target outside the Kanbot data and backup directories.'), {
    code: 'STORAGE_TARGET_NOT_ISOLATED',
  });
}

async function verifyTarget(file: string) {
  const requested = resolve(file);
  const directory = await realpath(dirname(requested)).catch((error: unknown) => {
    if (missing(error)) throw new StorageError('JSON_TARGET_MISSING', 'The JSON storage target does not exist.');
    throw error;
  });
  const target = join(directory, basename(requested));
  for (const protectedDirectory of protectedDirectories) {
    const canonical = await realpath(protectedDirectory).catch((error: unknown) => {
      if (missing(error)) return protectedDirectory;
      throw error;
    });
    if (inside(protectedDirectory, requested) || inside(canonical, target)) throw unsafeTarget();
  }
  const info = await lstat(target).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (info && (!info.isFile() || info.nlink !== 1)) throw unsafeTarget();

  const legacyCandidate = `${basename(target)}.tmp`.toLowerCase();
  if ((await readdir(directory)).some((name) => name.toLowerCase() === legacyCandidate)) {
    throw new StorageError('JSON_RECOVERY_REQUIRED', 'Legacy JSON recovery evidence requires manual reconciliation.');
  }
  return target;
}

interface ApplicationConfig {
  dataFile?: string;
  listen?: ApplicationResources['listen'];
  storage?: string;
  postgresTest?: PostgresTestSchema;
  observeTestPool?: (pool: Pool) => void;
  testEmailProvider?: EmailProvider;
  legacyTeamTestProfile?: true;
}

async function openPostgres(target: PostgresTestSchema | undefined, emailProvider: EmailConfig['provider'] | undefined, teamsEnabled: boolean, userProfile: boolean, taskAssignment: boolean, observe?: (pool: Pool) => void) {
  if (target && (env.NODE_ENV !== 'test' || !isOwnedPostgresTestSchema(target))) {
    throw new Error('An isolated PostgreSQL test target is required.');
  }
  if (env.NODE_ENV === 'test' && !target) {
    throw new Error('PostgreSQL test startup requires an owned test schema.');
  }
  const verificationEnabled = emailProvider !== undefined;
  let productionTarget: ProductionTarget | undefined;
  const { schema, database, pool, localCutover } = target
    ? { schema: target.name, database: testDatabaseName, pool: target.openApplicationPool(), localCutover: false }
    : (() => {
      const { connection, schema } = readRuntimePostgresConfig(env.DATABASE_URL, env.POSTGRES_SCHEMA);
      if (schema === production.schema) {
        if (env.NODE_ENV !== 'production' || !verificationEnabled || !userProfile || !taskAssignment) {
          throw Object.assign(new Error('Production PostgreSQL requires the full application profile.'),
            { code: 'POSTGRES_PRODUCTION_PROFILE' });
        }
        productionTarget = readProductionTarget('app', { ...process.env,
          NEON_PROD_SCHEMA: schema, NEON_PROD_APP_URL: env.DATABASE_URL });
        return { schema, database: production.database, pool: createPostgresPool(productionTarget.connection), localCutover: false };
      }
      const localCutover = isLocalCutoverTarget(connection, schema);
      if (localCutover) {
        assertLocalCutoverConfig(connection, schema);
        if ((verificationEnabled || teamsEnabled) && emailProvider !== 'mock') {
          throw Object.assign(new Error('Upgraded local PostgreSQL requires EMAIL_PROVIDER=mock.'),
            { code: 'POSTGRES_LOCAL_MOCK_EMAIL_REQUIRED' });
        }
      }
      return { schema, database: connection.database, pool: createPostgresPool(connection), localCutover };
    })();
  try {
    if (target) observe?.(pool);
    if (productionTarget) await verifyProductionApplicationReadiness(pool, productionTarget);
    else if (localCutover) await verifyLocalCutoverApplicationReadiness(pool, taskAssignment ? 9 : userProfile ? 8 : verificationEnabled ? 7 : 1);
    else if (verificationEnabled) await verifyEmailOtpReadiness(pool, schema, database, userProfile, taskAssignment);
    else if (teamsEnabled) await verifyProjectTeamsReadiness(pool, schema, database);
    else await verifyPostgresReadiness(pool, schema, database);
    return { storage: createPostgresStorage(pool, schema, { ownerMembership: verificationEnabled || teamsEnabled, userProfile, taskAssignment }), localCutover };
  } catch (error) {
    const startup = error instanceof Error && 'code' in error && typeof error.code === 'string' &&
      error.code.startsWith('POSTGRES_') ? error :
      Object.assign(new Error('PostgreSQL connection or readiness check failed.'), { code: 'POSTGRES_STARTUP_FAILED' });
    try { await pool.end(); }
    catch { throw new AggregateError([startup, new Error('PostgreSQL pool cleanup failed.')], 'PostgreSQL startup and cleanup failed.'); }
    throw startup;
  }
}

/** The lifecycle owns the returned storage as soon as preparation succeeds. */
export async function prepareApplication(
  { dataFile, listen = { port: env.PORT }, storage: selection = env.STORAGE, postgresTest, observeTestPool, testEmailProvider, legacyTeamTestProfile }: ApplicationConfig = {},
  openStorage: (file: string) => Promise<Storage> = openJsonStorage,
): Promise<ApplicationResources> {
  const mode = readStorageMode(selection);
  const taskAssignment = process.env.TASK_ASSIGNMENT === 'true';
  const reminderFrom = taskAssignment && process.env.TASK_REMINDERS_FROM ? Date.parse(process.env.TASK_REMINDERS_FROM) : Date.now();
  if (!Number.isFinite(reminderFrom) || reminderFrom < 0) throw new Error('Invalid TASK_REMINDERS_FROM.');
  const email = readEmailConfig(process.env, env.NODE_ENV);
  if (taskAssignment && email?.provider === 'brevo') throw new Error('Task notifications require Mock or EmailJS.');
  if (testEmailProvider && (env.NODE_ENV !== 'test' || email?.provider !== 'mock')) {
    throw new Error('Injecting an email provider requires test mode and EMAIL_PROVIDER=mock.');
  }
  if (legacyTeamTestProfile && (env.NODE_ENV !== 'test' || !postgresTest)) throw new Error('An isolated historical fixture is required.');
  if (mode === 'postgres') {
    const teams = !legacyTeamTestProfile && (Boolean(email) || process.env.PROJECT_TEAMS === 'true');
    const userProfile = process.env.USER_PROFILE === 'true';
    if (taskAssignment && !userProfile) throw Object.assign(new Error('Task assignment requires the user profile migration.'), { code: 'POSTGRES_PROFILE_REQUIRED' });
    if (userProfile && (!email || !teams)) throw Object.assign(new Error('PostgreSQL user profiles require the OTP and team profile.'),
      { code: 'POSTGRES_PROFILE_REQUIRES_OTP' });
    if (taskAssignment && !email) throw new Error('Task notifications require email to be configured.');
    const { storage, localCutover } = await openPostgres(postgresTest, email?.provider, teams, userProfile, taskAssignment, observeTestPool);
    return applicationResources(storage, localCutover ? { ...listen, host: localFinal.host } : listen, email, testEmailProvider, teams, userProfile, taskAssignment, reminderFrom);
  }
  if (dataFile === undefined && env.NODE_ENV === 'test' && !process.env.DATA_FILE?.trim()) throw unsafeTarget();
  const storage = await openStorage(await verifyTarget(dataFile ?? env.DATA_FILE));
  return applicationResources(storage, listen, email, testEmailProvider, true, true, taskAssignment, reminderFrom);
}

/** Separate entry point for the approved loopback rehearsals. Never selected by STORAGE. */
export async function prepareRealRehearsalApplication(readerUrl: string): Promise<ApplicationResources> {
  return prepareMigrationReader(readRealRehearsalConfig(readerUrl, 'reader'), realRehearsal, verifyRealRehearsalReadiness);
}

export async function prepareLocalFinalReadApplication(readerUrl: string): Promise<ApplicationResources> {
  return prepareMigrationReader(readLocalFinalConfig(readerUrl, 'reader'), localFinal, verifyLocalFinalReadiness);
}

export async function prepareNeonStagingApplication(): Promise<ApplicationResources> {
  if (env.NODE_ENV !== 'test' || env.aiEnabled) throw new Error('NEON_STAGING_MOCK_AI_REQUIRED');
  const target = readNeonStagingTarget('app');
  const pool = createPostgresPool(target.connection);
  try {
    await withPostgresClient(pool, async (client) => {
      await assertNeonStagingIdentity(client, target);
      await assertNeonStagingGrants(client, target);
    });
    await verifyPostgresReadiness(pool, target.schema, target.connection.database);
    return applicationResources(createPostgresStorage(pool, target.schema), { host: '127.0.0.1', port: 0 });
  } catch (error) {
    await pool.end();
    throw error;
  }
}

export async function prepareNeon009Application(): Promise<ApplicationResources> {
  if (env.NODE_ENV !== 'test' || env.aiEnabled || env.STORAGE !== 'postgres' || env.DATABASE_URL) {
    throw new Error('NEON_STAGING_M009_RUNTIME_ISOLATION');
  }
  const settings = readNeon009RuntimeSettings();
  const target = readNeonStagingTarget('app', process.env, 9);
  const pool = createPostgresPool(target.connection);
  try {
    await verifyNeon009ApplicationReadiness(pool, target.schema, target.connection.database, async (client) => {
      await assertNeonStagingIdentity(client, target);
      await assertNeon009Schema(client, target);
      await assertNeon009Privileges(client, target, 'app');
    });
    const mock = new MockEmailProvider();
    const storage = createPostgresStorage(pool, target.schema, { ownerMembership: true, userProfile: true, taskAssignment: true });
    const reminder = settings.reminderTest;
    if (reminder) {
      const fixture = await storage.read(async tx => {
        const projectId = await tx.findTodoProject(reminder.taskId);
        if (!projectId) return false;
        const project = await tx.findProject(projectId);
        const task = await tx.findTodoInProject(projectId, reminder.taskId);
        const owner = project && await tx.findUserById(project.userId);
        const run = project?.name.match(/^M009 reminder ([a-f0-9]{20})$/)?.[1];
        return !!run && owner?.email === 'm009-' + run + '-reminder-owner@example.test' &&
          task?.title === project?.name + ' task' && (task.assigneeId == null || task.assigneeId === owner.id) &&
          task.dueDate === reminder.utcDay && task.status !== 'done';
      });
      if (!fixture) throw new Error('NEON_STAGING_M009_REMINDER_FIXTURE');
    }
    const resources = applicationResources(storage, { host: '127.0.0.1', port: settings.port },
      settings.email, mock, true, true, true, reminder?.beginning ?? Date.now(), true, reminder);
    return {
      ...resources,
      async createApp() {
        return withNeon009Inbox(await resources.createApp(), mock, settings.inboxKey);
      },
    };
  } catch (error) {
    await pool.end().catch(() => { throw new Error('NEON_STAGING_M009_CLEANUP'); });
    throw error;
  }
}

async function prepareMigrationReader(connection: PostgresConfig, { schema, host }: { schema: string; host: string },
  verify: (pool: Pool) => Promise<void>): Promise<ApplicationResources> {
  if (env.NODE_ENV !== 'test' || env.aiEnabled) throw new Error('The rehearsal application requires test mode with the local mock AI.');
  const pool = createPostgresPool(connection);
  try {
    await verify(pool);
    const rehearsalReader = createPostgresReader(pool, schema);
    const storage: Storage = {
      read: rehearsalReader.read,
      close: rehearsalReader.close,
      async write() { throw new Error('Rehearsal storage is read-only.'); },
    };
    return applicationResources(storage, { host, port: 0 });
  } catch (error) {
    try { await pool.end(); } catch { /* Do not expose connection details. */ }
    throw new Error('The rehearsal application reader failed its readiness checks.');
  }
}

function applicationResources(storage: Storage, listen: ApplicationResources['listen'],
  email?: EmailConfig, providerOverride?: EmailProvider, teamsEnabled = false, userProfile = false, taskAssignment = false, reminderFrom = Date.now(), sanitizeErrors = false,
  reminderTest?: { taskId: string; utcDay: string }): ApplicationResources {
  const reminders = taskAssignment ? new ReminderWorker(storage, reminderFrom, Date.now, reminderTest) : undefined;
  const emailService = email && new EmailService(providerOverride ??
    (email.emailJs ? new EmailJsProvider(email.emailJs) :
      email.provider === 'mock' ? new MockEmailProvider() : new BrevoEmailProvider(email.apiKey)), email.timeoutMs);
  const verification = email && emailService && new EmailVerification(storage, emailService, email);
  const registration = email && emailService && new EmailRegistration(storage, emailService, email);
  const invitationConfig = teamsEnabled && (email?.provider === 'mock' || email?.provider === 'emailjs') ? email : undefined;
  const invitationOutbox = invitationConfig && emailService && createInvitationOutbox(storage, emailService, invitationConfig);
  const notificationOutbox = taskAssignment && email && emailService ? createNotificationOutbox(storage, emailService, email) : undefined;
  const teams = teamsEnabled ? createProjectTeamsRouter(new ProjectTeams(storage, invitationConfig?.encryptionKey, Date.now, taskAssignment)) : undefined;
  return {
    listen,
    close: async () => {
      const results = await Promise.allSettled([verification?.close(), registration?.close(), invitationOutbox?.close(),
        reminders?.close(), notificationOutbox?.close()]);
      await storage.close();
      if (results.some((result) => result.status === 'rejected')) throw new Error('Application worker shutdown failed.');
    },
    createApp: () => {
      const app = createApp({
        requireAuth: createRequireAuth(storage),
        auth: createAuthRouter(storage, verification, registration),
        board: createBoardReadRouter(storage, taskAssignment),
        projects: createProjectsRouter(storage),
        sprints: createSprintsRouter(storage),
        todos: createTodosRouter(storage, taskAssignment),
        ...(taskAssignment && { notifications: createNotificationsRouter(storage) }),
        ai: createAiRouter(storage),
        ...(teams && { teams }),
        ...(userProfile && { profile: createProfileRouter(storage) }),
      }, { sanitizeErrors });
      verification?.start();
      registration?.start();
      invitationOutbox?.start();
      reminders?.start();
      notificationOutbox?.start();
      return app;
    },
  };
}
