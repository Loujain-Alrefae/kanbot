import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { invitedRole } from '../db/project-team.js';
import { normalizeEmail } from '../db/registration-challenge.js';
import { secretPattern } from '../email/challenge-secrets.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { currentUser } from '../middleware/auth.js';
import { validateRequestText } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';
import type { ProjectTeams } from '../services/project-teams.js';

const roleBody = z.strictObject({ role: invitedRole });
const createBody = z.strictObject({ role: invitedRole, email: z.string().transform(normalizeEmail).pipe(z.email().max(254)) });
const claimBody = z.strictObject({ token: z.string().regex(secretPattern) });
const empty = z.strictObject({}).optional();

function body<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequest('Invalid team request.');
  return validateRequestText(result.data);
}

function id(value: string | string[] | undefined) {
  if (typeof value !== 'string' || value.length > 200) throw notFound('Resource');
  return validateRequestText(value);
}

export function createProjectTeamsRouter(teams: ProjectTeams) {
  const router = Router();
  const members = '/projects/:projectId/members';
  const invites = '/projects/:projectId/invitations';
  const mine = '/me/invitations';
  const limit = rateLimit({
    windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false,
    keyGenerator: (req) => currentUser(req).id,
    handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many team requests.')),
  });

  router.use([members, invites, mine], (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get(members, trackHandler(async (req, res) => {
    res.json({ members: await teams.listMembers(currentUser(req).id, id(req.params.projectId)) });
  }));
  router.patch(members + '/:userId', limit, trackHandler(async (req, res) => {
    const { role } = body(roleBody, req.body);
    res.json({ member: await teams.changeRole(currentUser(req).id, id(req.params.projectId), id(req.params.userId), role) });
  }));
  router.delete(members + '/:userId', limit, trackHandler(async (req, res) => {
    await teams.removeMember(currentUser(req).id, id(req.params.projectId), id(req.params.userId));
    res.status(204).end();
  }));
  router.get(invites, trackHandler(async (req, res) => {
    res.json({ invitations: await teams.listInvitations(currentUser(req).id, id(req.params.projectId)) });
  }));
  router.post(invites, limit, trackHandler(async (req, res) => {
    const { email, role } = body(createBody, req.body);
    res.status(201).json({ invitation: await teams.invite(currentUser(req).id, id(req.params.projectId), email, role) });
  }));
  router.post(invites + '/:invitationId/revoke', limit, trackHandler(async (req, res) => {
    body(empty, req.body);
    res.json({ invitation: await teams.revoke(currentUser(req).id, id(req.params.projectId), id(req.params.invitationId)) });
  }));
  router.post(mine + '/claim', limit, trackHandler(async (req, res) => {
    const { token } = body(claimBody, req.body);
    res.json({ invitation: await teams.claim(currentUser(req).id, token) });
  }));
  router.get(mine, trackHandler(async (req, res) => {
    res.json({ invitations: await teams.mine(currentUser(req).id) });
  }));
  for (const [action, status] of [['accept', 'accepted'], ['decline', 'declined']] as const) {
    router.post(mine + '/:invitationId/' + action, limit, trackHandler(async (req, res) => {
      body(empty, req.body);
      res.json({ invitation: await teams.respond(currentUser(req).id, id(req.params.invitationId), status) });
    }));
  }
  router.use([members, invites, mine], (_req, _res, next) => next(notFound('Team route')));
  return router;
}
