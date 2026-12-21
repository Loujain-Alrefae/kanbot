import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import type { ReadTx, Storage, WriteScope } from '../db/storage.js';
import { AppError, badRequest } from '../lib/errors.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { passwordPolicy } from '../lib/password-policy.js';
import { currentUser, toUserIdentity } from '../middleware/auth.js';
import { parse } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';
import type { UserProfile } from '../types/api.js';

const optionalText = (limit: number) => z.string().trim().max(limit).nullable().transform((value) => value || null);
const profilePatch = z.strictObject({
  name: z.string().trim().min(1).max(80).optional(),
  jobTitle: optionalText(100).optional(),
  bio: optionalText(1000).optional(),
}).refine((value) => Object.keys(value).length > 0, 'At least one profile field is required.');

const changePassword = z.strictObject({ currentPassword: z.string().min(1).max(200), newPassword: passwordPolicy });
type AccountScope = Extract<WriteScope, { kind: 'account' }>;

const expired = () => new AppError(401, 'UNAUTHORIZED', 'Your session has expired. Please sign in again.');

async function account(tx: ReadTx, scope: AccountScope) {
  const user = await tx.findUserById(scope.userId);
  if (!user || (user.sessionVersion ?? 0) !== scope.sessionVersion) throw expired();
  return user;
}

async function profile(tx: ReadTx, scope: AccountScope): Promise<UserProfile> {
  const user = await account(tx, scope);
  const verification = await tx.findEmailVerification(user.id);
  return {
    ...toUserIdentity(user),
    jobTitle: user.jobTitle ?? null,
    bio: user.bio ?? null,
    emailVerified: verification?.email === user.email && verification.verified_at !== null,
  };
}

export function createProfileRouter(storage: Storage) {
  const router = Router();
  const limitPassword = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-8', legacyHeaders: false,
    keyGenerator: (req) => currentUser(req).id,
    handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many password-change attempts. Try again later.')),
  });
  const scope = (req: Parameters<typeof currentUser>[0]): AccountScope => {
    const { id } = currentUser(req);
    if (req.authSessionVersion === undefined) throw expired();
    return { kind: 'account', userId: id, sessionVersion: req.authSessionVersion };
  };

  router.use(['/profile', '/change-password'], (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/profile', trackHandler(async (req, res) => {
    res.json({ profile: await storage.read((tx) => profile(tx, scope(req))) });
  }));
  router.patch('/profile', trackHandler(async (req, res) => {
    const changes = parse(profilePatch, req.body);
    const target = scope(req);
    const updated = await storage.write(target, async (tx) => {
      if (!await tx.updateUserProfile(changes)) throw expired();
      return profile(tx, target);
    });
    res.json({ profile: updated });
  }));
  router.post('/change-password', limitPassword, trackHandler(async (req, res) => {
    const input = changePassword.safeParse(req.body);
    if (!input.success) throw badRequest('Invalid password change request. Use a new password of 8 to 200 characters.');
    const { currentPassword, newPassword } = input.data;
    const target = scope(req);
    const user = await storage.read((tx) => account(tx, target));
    if (!await verifyPassword(currentPassword, user.passwordHash)) {
      throw new AppError(403, 'FORBIDDEN', 'Incorrect current password.');
    }
    const passwordHash = await hashPassword(newPassword);
    await storage.write(target, async (tx) => {
      if (!await tx.rotateUserPassword(passwordHash)) throw expired();
    });
    res.status(204).end();
  }));
  return router;
}
