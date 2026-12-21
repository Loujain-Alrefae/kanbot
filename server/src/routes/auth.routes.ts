import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { normalizeEmail } from '../db/registration-challenge.js';
import type { UserRecord } from '../db/records.js';
import { otpPattern, secretPattern } from '../email/challenge-secrets.js';
import { registrationContextPattern, type EmailRegistration } from '../email/registration.js';
import type { EmailVerification } from '../email/verification.js';
import { StorageError, type Storage } from '../db/storage.js';
import { AppError, badRequest } from '../lib/errors.js';
import { signToken } from '../lib/jwt.js';
import { passwordPolicy } from '../lib/password-policy.js';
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

const email = z.string().transform(normalizeEmail).pipe(z.email('Enter a valid email address'));
const registrationEmail = email.pipe(z.string().max(254));

const registerSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80),
  email,
  password: passwordPolicy,
});

const loginSchema = z.object({
  email,
  password: z.string().min(1, 'Password is required'),
});

function parseRegistrationBody<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw badRequest('Invalid registration request.');
  return result.data;
}

async function registrationWork<T>(operation: () => Promise<T>) {
  try { return await operation(); }
  catch (error) {
    if (error instanceof AppError || error instanceof StorageError && error.code === 'COMMIT_UNKNOWN') throw error;
    throw new Error('Secure registration operation failed.');
  }
}

function duplicateEmail() {
  const message = 'An account with this email already exists.';
  return new AppError(409, 'CONFLICT', message, [{ path: 'email', message }]);
}

export function createAuthRouter(storage: Storage, verification?: EmailVerification, registration?: EmailRegistration) {
  const router = Router();
  if (verification && !registration) throw new Error('Email verification requires secure registration.');
  if (registration) {
    const route = '/registration';
    const secret = z.string().regex(secretPattern, 'Invalid registration proof');
    const context = z.string().regex(registrationContextPattern);
    const startSchema = z.strictObject({ email: registrationEmail, context: context.optional() });
    const confirmSchema = z.strictObject({ email: registrationEmail, code: z.string().regex(otpPattern), context });
    const completeSchema = z.strictObject({ ...registerSchema.shape, email: registrationEmail, authorization: secret, context });
    const limit = rateLimit({
      windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false,
      handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many registration requests.')),
    });
    router.use(route, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, limit);
    router.get(route + '/confirm', (_req, res) => { res.status(405).set('Allow', 'POST').end(); });
    router.post(route + '/start', trackHandler(async (req, res) => {
      const { email, context } = parseRegistrationBody(startSchema, req.body);
      validateRequestText({ email });
      res.status(202).json(await registrationWork(() => registration.startRegistration(email, context)));
    }));
    router.post(route + '/confirm', trackHandler(async (req, res) => {
      const { email, code, context } = parseRegistrationBody(confirmSchema, req.body);
      validateRequestText({ email });
      res.json(await registrationWork(() => registration.confirm(email, code, context)));
    }));
    router.post(route + '/complete', trackHandler(async (req, res) => {
      const body = parseRegistrationBody(completeSchema, req.body);
      validateRequestText({ name: body.name, email: body.email });
      const user = await registrationWork(() => registration.complete(body));
      res.status(201).json({ token: signToken(user.id), user: toUserIdentity(user) } satisfies AuthResponse);
    }));
  }

  router.post('/register', authLimiter, trackHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (registration) throw new AppError(400, 'VALIDATION_ERROR', 'Email verification is required to register.');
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

    res.set('Cache-Control', 'no-store').status(201).json({ token: signToken(user.id), user: identity } satisfies AuthResponse);
  }));

  router.post('/login', authLimiter, trackHandler(async (req, res) => {
    const body = parseShape(loginSchema, req.body);
    validateRequestText({ email: body.email });
    const user = await storage.read((tx) => tx.findUserByEmail(body.email));
    if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
      // Same message for both cases so emails can't be enumerated.
      throw new AppError(401, 'UNAUTHORIZED', 'Incorrect email or password.');
    }
    res.set('Cache-Control', 'no-store').json({ token: signToken(user.id, user.sessionVersion), user: toUserIdentity(user) } satisfies AuthResponse);
  }));

  router.get('/me', createRequireAuth(storage), (req, res) => {
    res.json({ user: currentUser(req) } satisfies MeResponse);
  });
  if (verification) {
    const route = '/email-verification';
    const limit = rateLimit({
      windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false,
      handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many verification requests.')),
    });
    const codeSchema = z.strictObject({ code: z.string().regex(otpPattern) });
    const emptyBody = z.strictObject({}).optional();
    router.use(route, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, limit, createRequireAuth(storage));
    router.get(route, trackHandler(async (req, res) => {
      res.json(await verification.status(currentUser(req)));
    }));
    router.post(`${route}/resend`, trackHandler(async (req, res) => {
      if (!emptyBody.safeParse(req.body).success) throw badRequest('Expected an empty request body.');
      await verification.resend(currentUser(req), req.headers.authorization!.slice(7));
      res.status(202).end();
    }));
    router.post(`${route}/confirm`, trackHandler(async (req, res) => {
      const body = codeSchema.safeParse(req.body);
      if (!body.success) throw badRequest('Invalid verification code.', 'code');
      const result = await verification.verify(currentUser(req), req.headers.authorization!.slice(7), body.data.code);
      res.json(result);
    }));
  }
  return router;
}
