import type { IncomingMessage } from 'node:http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { validateRequestText } from './middleware/validate.js';

const trackers = new WeakMap<IncomingMessage, (work: Promise<void>) => void>();

export function trackRequest(req: IncomingMessage, track: (work: Promise<void>) => void) {
  trackers.set(req, track);
}

/** Express handles the rejection. Shutdown waits for settlement even after disconnect. */
export function trackHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    if (res.destroyed || res.writableEnded) return;
    validateRequestText(req.params);
    const work = handler(req, res, next);
    trackers.get(req)?.(work);
    return work;
  };
}
