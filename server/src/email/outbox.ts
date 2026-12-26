import type { EmailVerificationRow } from '../db/email-verification.js';
import { StorageError, type ReadTx, type Storage, type WriteScope, type WriteTx } from '../db/storage.js';
import { EmailDeliveryError } from './provider.js';

type Delivery = Pick<EmailVerificationRow, 'token_hash' | 'sealed_token' | 'expires_at' |
  'delivery_status' | 'next_attempt_at' | 'lease_until' | 'attempts'>;
type Outcome = 'sent' | 'temporary' | 'permanent' | 'unknown';
export const maxDeliveryAttempts = 3;

interface Queue<Row extends Delivery> {
  due(tx: ReadTx, now: number): Promise<Row | undefined>;
  find(tx: ReadTx, row: Row): Promise<Row | undefined>;
  save(tx: WriteTx, row: Row): Promise<void>;
  scope(row: Row): WriteScope | Promise<WriteScope | undefined>;
  eligible(tx: ReadTx, row: Row): Promise<boolean>;
  close(row: Row): Row;
  deliver(row: Row): Promise<void>;
  retainForResend?: boolean;
  recoverPending?: (row: Row) => boolean;
}

export class EmailOutbox<Row extends Delivery> {
  #active: Promise<boolean> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(private readonly storage: Storage, private readonly queue: Queue<Row>, private readonly now: () => number) {}

  start() {
    if (this.#timer || this.#closed) return;
    const run = () => {
      void this.processOne().catch((error: unknown) => {
        if (error instanceof StorageError && error.code === 'COMMIT_UNKNOWN') this.stop();
        console.error('Email outbox could not complete its storage operation.');
      });
    };
    this.#timer = setInterval(run, 1000);
    this.#timer.unref();
    run();
  }

  private stop() {
    this.#closed = true;
    clearInterval(this.#timer);
  }

  async close() {
    this.stop();
    await this.#active?.catch(() => undefined);
  }

  processOne(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    return this.#active ??= this.deliverNext().finally(() => { this.#active = undefined; });
  }

  private async deliverNext() {
    const q = this.queue;
    const candidate = await this.storage.read((tx) => q.due(tx, this.now()));
    if (!candidate) return false;
    const scope = await q.scope(candidate);
    if (!scope) return true;
    const delivery = await this.storage.write(scope, async (tx) => {
      const row = await q.find(tx, candidate);
      const now = this.now();
      if (!row?.token_hash) return;
      if (row.expires_at <= now) {
        await q.save(tx, q.close(row));
        return;
      }
      if (row.delivery_status === 'sending' && row.lease_until !== null && row.lease_until <= now) {
        // A dead worker might have reached the provider before losing its lease.
        await q.save(tx, { ...row, delivery_status: 'unknown',
          sealed_token: q.retainForResend ? row.sealed_token : null, lease_until: null });
        return;
      }
      if (row.delivery_status !== 'pending' || row.next_attempt_at > now && !q.recoverPending?.(row)) return;
      if (!await q.eligible(tx, row)) {
        await q.save(tx, q.close(row));
        return;
      }
      const claimed: Row = { ...row, delivery_status: 'sending', attempts: row.attempts + 1,
        next_attempt_at: Math.min(row.next_attempt_at, now), lease_until: now + 90_000 };
      await q.save(tx, claimed);
      return claimed;
    });
    if (!delivery) return true;

    let live: boolean | undefined;
    try {
      live = await this.storage.read(async (tx) => {
        const row = await q.find(tx, delivery);
        return this.sameLease(row, delivery) && (row.lease_until ?? 0) > this.now()
          && row.expires_at > this.now() && await q.eligible(tx, row);
      });
    } catch (error) {
      if (error instanceof StorageError && error.code === 'COMMIT_UNKNOWN') throw error;
      // The provider has not been called, so a failed preflight can be retried if the lease is still ours.
    }
    if (live === false) return true;

    let outcome: Outcome = 'temporary';
    if (live) {
      try { await q.deliver(delivery); outcome = 'sent'; }
      catch (error) { outcome = error instanceof EmailDeliveryError ? error.outcome : 'unknown'; }
    }
    await this.storage.write(scope, async (tx) => {
      const row = await q.find(tx, delivery);
      if (!this.sameLease(row, delivery)) return;
      const now = this.now();
      if (row.expires_at <= now) {
        await q.save(tx, q.close(row));
        return;
      }
      const next = now + 10_000 * 3 ** (row.attempts - 1);
      const retry = outcome === 'temporary' && row.attempts < maxDeliveryAttempts && next < row.expires_at;
      await q.save(tx, { ...row, lease_until: null, sealed_token: retry || q.retainForResend ? row.sealed_token : null,
        delivery_status: retry ? 'pending' : outcome === 'sent' || outcome === 'unknown' ? outcome : 'failed',
        next_attempt_at: retry ? next : row.next_attempt_at });
    });
    return true;
  }

  private sameLease(row: Row | undefined, delivery: Row): row is Row {
    return Boolean(row && row.token_hash === delivery.token_hash && row.delivery_status === 'sending'
      && row.lease_until === delivery.lease_until && row.attempts === delivery.attempts);
  }
}
