import cors from 'cors';
import express, { type RequestHandler, type Router } from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { createErrorHandler, errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestLogger } from './middleware/requestLogger.js';
import type { HealthResponse } from './types/api.js';

interface ApplicationRoutes {
  requireAuth: RequestHandler;
  auth: Router;
  board: Router;
  projects: Router;
  todos: Router;
  sprints: Router;
  ai: Router;
  teams?: Router;
  notifications?: Router;
  profile?: Router;
}

export function createApp(routes: ApplicationRoutes, { sanitizeErrors = false } = {}) {
  const app = express();

  app.use(helmet());
  app.use(cors({ origin: env.clientOrigins }));
  app.use(['/api/me/invitations', '/api/projects/:projectId/invitations', '/api/projects/:projectId/members'],
    (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(express.json({ limit: '1mb' }));
  app.use((_req, res, next) => { if (!res.destroyed) next(); });
  if (env.NODE_ENV !== 'test') app.use(requestLogger);

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', version: '1.0.0', time: new Date().toISOString() } satisfies HealthResponse);
  });

  app.use('/api/auth', routes.auth);
  app.use('/api', routes.requireAuth);
  if (routes.profile) app.use('/api/me', routes.profile);
  if (routes.notifications) app.use('/api', routes.notifications);
  if (routes.teams) app.use('/api', routes.teams);
  app.use('/api/projects', routes.projects);
  app.use('/api', routes.board, routes.todos, routes.sprints, routes.ai);

  app.use(notFoundHandler);
  app.use(sanitizeErrors ? createErrorHandler(true) : errorHandler);
  return app;
}
