import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import type { UserRecord } from '../db/records.js';
import { StorageError, type Storage } from '../db/storage.js';
import { AppError } from '../lib/errors.js';
import { signToken } from '../lib/jwt.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { currentUser, createRequireAuth, toUserIdentity } from '../middleware/auth.js';
import { parseShape, validateRequestText } from '../middleware/validate.js';
import { trackHandler } from '../request-work.js';
import type { AuthResponse, MeResponse } from '../types/api.js';

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many attempts. Try again in a few minutes.')),
});

const email = z.email('Enter a valid email address').trim().toLowerCase();

const registerSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80),
  email,
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

const loginSchema = z.object({
  email,
  password: z.string().min(1, 'Password is required'),
});

function duplicateEmail() {
  const message = 'An account with this email already exists.';
  return new AppError(409, 'CONFLICT', message, [{ path: 'email', message }]);
}

export function createAuthRouter(storage: Storage) {
  const router = Router();

  router.post('/register', authLimiter, trackHandler(async (req, res) => {
    const body = parseShape(registerSchema, req.body);
    validateRequestText({ name: body.name, email: body.email });
    if (await storage.read((tx) => tx.findUserByEmail(body.email))) throw duplicateEmail();

    const id = randomUUID();
    const user: UserRecord = {
      id,
      name: body.name,
      email: body.email,
      passwordHash: await hashPassword(body.password),
      createdAt: new Date().toISOString(),
    };
    const identity = await storage.write({ kind: 'registration', email: user.email }, async (tx) => {
      if (await tx.findUserByEmail(user.email)) throw duplicateEmail();
      await tx.insertUser(user);
      return toUserIdentity(user);
    }).catch((error: unknown) => {
      if (error instanceof StorageError && error.code === 'DUPLICATE_EMAIL') throw duplicateEmail();
      throw error;
    });

    res.status(201).json({ token: signToken(identity.id), user: identity } satisfies AuthResponse);
  }));

  router.post('/login', authLimiter, trackHandler(async (req, res) => {
    const body = parseShape(loginSchema, req.body);
    validateRequestText({ email: body.email });
    const user = await storage.read((tx) => tx.findUserByEmail(body.email));
    if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
      // Same message for both cases so emails can't be enumerated.
      throw new AppError(401, 'UNAUTHORIZED', 'Incorrect email or password.');
    }
    res.json({ token: signToken(user.id), user: toUserIdentity(user) } satisfies AuthResponse);
  }));

  router.get('/me', createRequireAuth(storage), (req, res) => {
    res.json({ user: currentUser(req) } satisfies MeResponse);
  });
  return router;
}
