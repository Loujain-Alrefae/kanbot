import type { RequestHandler } from 'express';

export const requestLogger: RequestHandler = (req, res, next) => {
  const start = performance.now();
  res.on('finish', () => {
    const ms = (performance.now() - start).toFixed(0);
    const auth = /^\/api\/auth(?:\/|$)/i.test(req.path);
    const known = /^\/api\/auth\/(?:login|register|me|email-verification(?:\/(?:resend|confirm))?|registration\/(?:start|confirm|complete))\/?$/i;
    const invite = /^\/api\/(?:me\/invitations|projects\/[^/]+\/(?:invitations|members))(?:\/|$)/i.test(req.path);
    const url = invite ? '/api/project-team' : auth ? (known.test(req.path) ? req.path : '/api/auth') : typeof req.route?.path === 'string' ? req.route.path : '/unmatched';
    console.log(`${req.method} ${url} → ${res.statusCode} (${ms}ms)`);
  });
  next();
};
