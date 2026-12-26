import type { Request } from 'express';
import type { Storage } from '../db/storage.js';
import { AppError } from '../lib/errors.js';
import { verifyToken } from '../lib/jwt.js';
import { trackHandler } from '../request-work.js';
import type { User } from '../types/api.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
      authSessionVersion?: number;
    }
  }
}

export function toUserIdentity(user: Readonly<User>): User {
  return { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt };
}

/** Requires `Authorization: Bearer <jwt>`; attaches only the public identity. */
export function createRequireAuth(storage: Storage) {
  return trackHandler(async (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    const payload = token ? verifyToken(token) : null;
    const user = payload ? await storage.read((tx) => tx.findUserById(payload.sub)).catch((error: unknown) => {
      if (res.destroyed || res.writableEnded) return undefined;
      throw error;
    }) : undefined;
    if (res.destroyed || res.writableEnded) return;
    if (!user || (user.sessionVersion ?? 0) !== (payload?.sv ?? 0)) throw new AppError(401, 'UNAUTHORIZED', 'Your session has expired. Please sign in again.');
    req.user = toUserIdentity(user);
    req.authSessionVersion = payload?.sv ?? 0;
    // Express dispatches the next handler synchronously. Its work is registered
    // while this middleware's promise is still pending.
    next();
  });
}

/** For handlers behind `requireAuth`. */
export function currentUser(req: Request): User {
  if (!req.user) throw new AppError(401, 'UNAUTHORIZED', 'Not signed in');
  return req.user;
}
