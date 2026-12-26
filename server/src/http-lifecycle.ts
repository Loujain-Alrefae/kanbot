import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http';
import type { ListenOptions } from 'node:net';
import { trackRequest } from './request-work.js';

export interface ApplicationResources {
  createApp(): RequestListener | Promise<RequestListener>;
  close(): Promise<void>;
  listen: Omit<ListenOptions, 'signal'>;
}

interface LifecycleOptions {
  signals?: boolean;
  onShutdownError?(error: unknown): void;
}

function startListening(server: Server, options: ApplicationResources['listen'], signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    function clear() {
      server.off('listening', listening);
      server.off('error', failed);
      signal.removeEventListener('abort', aborted);
    }
    function listening() { clear(); resolve(true); }
    function failed(error: unknown) { clear(); reject(error); }
    function aborted() { clear(); resolve(false); }

    server.once('listening', listening);
    server.once('error', failed);
    signal.addEventListener('abort', aborted, { once: true });
    try { server.listen({ ...options, signal }); }
    catch (error) { failed(error); }
  });
}

function closeHttp(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve(); });
  });
}

export function runApplication(prepare: () => Promise<ApplicationResources>, options: LifecycleOptions = {}) {
  let stopping = false;
  let resources: ApplicationResources | undefined;
  let server: Server | undefined;
  let stop: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let abortListen: AbortController | undefined;
  const activeResponses = new Set<ServerResponse>();
  const activeHandlers = new Set<Promise<void>>();

  const startup = Promise.resolve().then(async () => {
    if (stopping) return undefined;
    resources = await prepare();
    if (stopping) return undefined;
    const app = await resources.createApp();
    if (stopping) return undefined;

    server = createServer((req, res) => {
      if (stopping) {
        res.writeHead(503, { Connection: 'close' }).end();
        return;
      }

      activeResponses.add(res);
      const done = () => {
        res.off('finish', done);
        res.off('close', done);
        activeResponses.delete(res);
      };
      res.once('finish', done);
      res.once('close', done);
      trackRequest(req, (work) => {
        activeHandlers.add(work);
        const settled = () => { activeHandlers.delete(work); };
        void work.then(settled, settled);
      });
      app(req, res);
    });

    abortListen = new AbortController();
    try {
      const listening = await startListening(server, resources.listen, abortListen.signal);
      return listening && !stopping ? server : undefined;
    } finally {
      abortListen = undefined;
    }
  });

  function release() {
    cleanup ??= (async () => {
      const errors: unknown[] = [];
      try {
        if (server?.listening) {
          for (const response of activeResponses) response.shouldKeepAlive = false;
          try { await closeHttp(server); }
          catch (error) { errors.push(error); }
        }
        await Promise.allSettled(activeHandlers);
        try { await resources?.close(); }
        catch (error) { errors.push(error); }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'Application shutdown failed.');
      } finally {
        if (options.signals) {
          process.off('SIGINT', onSignal);
          process.off('SIGTERM', onSignal);
        }
      }
    })();
    return cleanup;
  }

  const ready = startup.catch(async (error: unknown) => {
    stopping = true;
    try { await release(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Application startup and cleanup failed.'); }
    throw error;
  });

  function shutdown(): Promise<void> {
    stopping = true;
    abortListen?.abort();
    stop ??= ready.then(release);
    return stop;
  }

  function onSignal() {
    if (stopping) return;
    void shutdown().catch((error: unknown) => { options.onShutdownError?.(error); });
  }

  if (options.signals) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }

  return { ready, shutdown };
}
