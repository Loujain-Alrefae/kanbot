import { randomUUID } from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { env } from '../config/env.js';

export interface TokenPayload {
  sub: string; // user id
  sv?: number; // Missing means the initial session version.
}

export function signToken(userId: string, version = 0): string {
  return jwt.sign({ sub: userId, ...(version !== 0 && { sv: version }) } satisfies TokenPayload, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
    jwtid: randomUUID(),
  });
}

export function verifyToken(token: string): TokenPayload | null {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof decoded !== 'object' || typeof decoded.sub !== 'string') return null;
    if (decoded.sv === undefined) return { sub: decoded.sub };
    if (!Number.isInteger(decoded.sv) || decoded.sv < 0 || decoded.sv > 2147483647) return null;
    return { sub: decoded.sub, sv: decoded.sv };
  } catch {
    return null;
  }
}
