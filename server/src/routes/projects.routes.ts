import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { ProjectRecord } from '../db/records.js';
import type { Storage, WriteScope, WriteTx } from '../db/storage.js';
import { now } from '../lib/dates.js';
import { AppError, notFound } from '../lib/errors.js';
import { currentUser } from '../middleware/auth.js';
import { parse, validateRequestText } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';
import { readOwnedProject, readProjectWithStats } from '../services/board-read.service.js';

const keySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2,6}$/, 'Key must be 2–6 letters');

const createSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80),
  key: keySchema.optional(),
  description: z.string().trim().max(500).default(''),
});

const updateSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80),
  key: keySchema,
  description: z.string().trim().max(500),
}).partial();

/** "Mobile App Redesign" → "MAR", "Kanbot" → "KAN". */
function keyFromName(name: string): string {
  const words = name.toUpperCase().replace(/[^A-Z ]/g, ' ').split(/\s+/).filter(Boolean);
  const key = words.length > 1 ? words.map((w) => w[0]).join('').slice(0, 4) : (words[0] ?? '').slice(0, 3);
  return key.length >= 2 ? key : 'PRJ';
}

async function assertUniqueKey(tx: WriteTx, ownerId: string, key: string, exceptId?: string) {
  const existing = await tx.findProjectByKey(ownerId, key);
  if (existing && existing.id !== exceptId) {
    throw new AppError(409, 'CONFLICT', `You already have a project with the key "${key}".`, [
      { path: 'key', message: 'This key is already used by another project' },
    ]);
  }
}

/** Mount at /api/projects behind authentication. */
export function createProjectsRouter(storage: Storage) {
  const router = Router();

  router.post('/', trackHandler(async (req, res) => {
    const ownerId = currentUser(req).id;
    const body = parse(createSchema, req.body);
    const project = await storage.write({ kind: 'owner', ownerId }, async (tx) => {
      let key = body.key ?? keyFromName(body.name);
      if (body.key === undefined) {
        const base = key;
        for (let i = 0; await tx.findProjectByKey(ownerId, key); i++) {
          key = (base + String.fromCharCode(65 + i)).slice(0, 6);
        }
      } else {
        await assertUniqueKey(tx, ownerId, key);
      }
      const record: ProjectRecord = {
        id: randomUUID(), userId: ownerId, name: body.name, key, description: body.description,
        nextTodoNumber: 1, nextSprintNumber: 1, createdAt: now(), updatedAt: now(),
      };
      await tx.insertProject(record);
      return readProjectWithStats(tx, record);
    });
    res.status(201).json({ project });
  }));

  router.patch('/:projectId', trackHandler(async (req, res) => {
    const ownerId = currentUser(req).id;
    const { projectId } = req.params;
    if (typeof projectId !== 'string') throw notFound('Project');
    // Select the scope without moving validation errors ahead of the ownership check.
    const parsed = updateSchema.safeParse(req.body);
    const scope: WriteScope = {
      kind: parsed.success && parsed.data.key !== undefined ? 'owner' : 'project', ownerId, projectId,
    };
    const project = await storage.write(scope, async (tx) => {
      const current = await readOwnedProject(tx, ownerId, projectId);
      const body = parsed.success ? validateRequestText(parsed.data) : parse(updateSchema, req.body);
      if (body.key !== undefined) await assertUniqueKey(tx, ownerId, body.key, projectId);
      const updatedAt = now();
      // Existing todo keys keep their original prefixes.
      await tx.updateProject(projectId, { ...body, updatedAt });
      return readProjectWithStats(tx, { ...current, ...body, updatedAt });
    });
    res.json({ project });
  }));

  router.delete('/:projectId', trackHandler(async (req, res) => {
    const ownerId = currentUser(req).id;
    const { projectId } = req.params;
    if (typeof projectId !== 'string') throw notFound('Project');
    await storage.write({ kind: 'owner', ownerId, projectId }, async (tx) => {
      await readOwnedProject(tx, ownerId, projectId);
      await tx.deleteProject(projectId);
    });
    res.status(204).end();
  }));

  return router;
}
