import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { aiSource, chat, generateTodos, planSprint, summarizeSprint } from '../ai/assistant.service.js';
import { readProjectContext, readSprintContext, readSummarizableSprint } from '../ai/context.js';
import { env } from '../config/env.js';
import type { Storage } from '../db/storage.js';
import { now } from '../lib/dates.js';
import { aiError, AppError, notFound } from '../lib/errors.js';
import { invalidStorageText } from '../lib/storage-text.js';
import { currentUser } from '../middleware/auth.js';
import { parse } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';
import { forbidden, requireProjectPermission, writeAuthorizedProject, type ProjectPermission } from '../services/project-authorization.js';
import { readSprintWithStats } from '../services/board-read.service.js';
import type {
  AiStatusResponse,
  ChatResponse,
  GenerateTodosResponse,
  PlanSprintResponse,
  SprintSummaryResponse,
} from '../types/api.js';

const generateSchema = z.object({
  prompt: z.string().trim().min(3, 'Describe what you want to build').max(2000),
  count: z.number().int().min(1).max(10).default(5),
});

const planSchema = z.object({
  capacity: z.number().int('Capacity must be a whole number').min(1).max(200),
  focus: z.string().trim().max(300).optional(),
});

const chatSchema = z.object({
  operation: z.enum(['estimate', 'standup']).optional(),
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(4000) }))
    .min(1)
    .max(30)
    .refine((m) => m.at(-1)?.role === 'user', 'The last message must be from the user'),
});

/** Mount at /api behind authentication. */
export function createAiRouter(storage: Storage, summarize = summarizeSprint) {
  const router = Router();

  // Free AI tiers have low limits; this keeps a stuck useEffect loop from burning them.
  const aiLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => req.user?.id ?? 'anonymous',
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many AI requests. Wait a minute and try again.')),
  });

  async function requireUnchangedAccess(actor: string, project: string | string[] | undefined,
    permission: ProjectPermission, previous: string, resource = 'Project') {
    const current = await storage.read((tx) => requireProjectPermission(tx, actor, project, permission, resource));
    if (current.authorizationVersion !== previous) throw forbidden('Project access changed while AI was running.');
  }

  router.get('/ai/status', (_req, res) => {
    res.json({ mode: aiSource(), model: env.aiEnabled ? env.AI_MODEL : null } satisfies AiStatusResponse);
  });

  router.post('/projects/:projectId/ai/generate-todos', aiLimiter, trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const { context, body, authorizationVersion } = await storage.read(async (tx) => {
      const { project, authorizationVersion } = await requireProjectPermission(tx, actorId, req.params.projectId, 'aiGenerate');
      const body = parse(generateSchema, req.body);
      return { context: await readProjectContext(tx, project), body, authorizationVersion };
    });
    const todos = await generateTodos(context, body.prompt, body.count);
    await requireUnchangedAccess(actorId, req.params.projectId, 'aiGenerate', authorizationVersion);
    res.json({ todos, source: aiSource() } satisfies GenerateTodosResponse);
  }));

  router.post('/projects/:projectId/ai/plan-sprint', aiLimiter, trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const { context, body, authorizationVersion } = await storage.read(async (tx) => {
      const { project, authorizationVersion } = await requireProjectPermission(tx, actorId, req.params.projectId, 'aiPlan');
      const body = parse(planSchema, req.body);
      return { context: await readProjectContext(tx, project), body, authorizationVersion };
    });
    const plan = await planSprint(context, body.capacity, body.focus || undefined);
    await requireUnchangedAccess(actorId, req.params.projectId, 'aiPlan', authorizationVersion);
    res.json({ ...plan, source: aiSource() } satisfies PlanSprintResponse);
  }));

  router.post('/sprints/:sprintId/ai/summary', aiLimiter, trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const sprintId = String(req.params.sprintId);
    const { context, authorizationVersion } = await storage.read(async (tx) => {
      const projectId = await tx.findSprintProject(sprintId);
      const { project, authorizationVersion } = await requireProjectPermission(tx, actorId, projectId, 'aiSummary', 'Sprint');
      return { context: await readSprintContext(tx, project.userId, sprintId), authorizationVersion };
    });
    const content = await summarize(context);
    if (invalidStorageText(content)) throw aiError('The AI returned text that cannot be saved.');
    const summary = { content, source: aiSource(), generatedAt: now() };
    const projectId = context.project.id;

    const result = await writeAuthorizedProject(storage, actorId, projectId, 'aiSummary', async (tx, { project, authorizationVersion: current }) => {
      if (current !== authorizationVersion) throw forbidden('Project access changed while AI was running.');
      const owned = await readSummarizableSprint(tx, project.userId, sprintId);
      if (owned.project.id !== projectId) throw notFound('Sprint');
      const patch = { summary, updatedAt: now() };
      await tx.updateSprint(sprintId, patch);
      const sprint = await readSprintWithStats(tx, { ...owned.sprint, ...patch });
      return { sprint, summary } satisfies SprintSummaryResponse;
    }, 'Sprint');
    await requireUnchangedAccess(actorId, projectId, 'aiSummary', authorizationVersion, 'Sprint');
    res.json(result);
  }));

  router.post('/projects/:projectId/ai/chat', aiLimiter, trackHandler(async (req, res) => {
    const actorId = currentUser(req).id;
    const operation = req.body?.operation;
    const permission = operation === 'estimate' ? 'aiEstimate' : operation === 'standup' ? 'aiStandup' : 'aiChat';
    const { context, body, authorizationVersion } = await storage.read(async (tx) => {
      const { project, authorizationVersion } = await requireProjectPermission(tx, actorId, req.params.projectId, permission);
      const body = parse(chatSchema, req.body);
      return { context: await readProjectContext(tx, project), body, authorizationVersion };
    });
    const content = await chat(context, body.messages);
    await requireUnchangedAccess(actorId, req.params.projectId, permission, authorizationVersion);
    res.json({ message: { role: 'assistant', content }, source: aiSource() } satisfies ChatResponse);
  }));

  return router;
}
