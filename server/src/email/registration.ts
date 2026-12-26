import { createHmac, randomUUID } from 'node:crypto';
import { type RegistrationChallengeRow, registrationAuthorizationTtl,
  registrationWindow } from '../db/registration-challenge.js';
import { StorageError, type Storage } from '../db/storage.js';
import { AppError } from '../lib/errors.js';
import { hashPassword } from '../lib/password.js';
import { digest, matches, newOtp, newSecret, otpDigest, otpMaxFailures, otpTtl, seal, unseal } from './challenge-secrets.js';
import type { EmailConfig } from './config.js';
import { EmailOutbox } from './outbox.js';
import { EmailDeliveryError, type EmailService } from './provider.js';
import { verificationMessage } from './templates.js';

const cooldown = 60_000;
const primaryAttempts = otpMaxFailures - 1;
export const registrationContextPattern = /^[A-Za-z0-9_-]{60}$/;
type Context = { issued: number; primary: boolean };

const contextBinding = (email: string) => ['kanbot-registration-context-v1', email];
const permitHash = (context: string, authorization: string) => digest(JSON.stringify([context, authorization]));
const invalid = () => new AppError(400, 'VALIDATION_ERROR', 'The registration proof is invalid or expired.');
const scope = (email: string) => ({ kind: 'registration', email, emailRegistration: true }) as const;
const otpBinding = (email: string, issued: number) => ['registration-otp', email, issued];
const binding = (row: Pick<RegistrationChallengeRow, 'email' | 'token_hash'>) =>
  ['kanbot-registration', row.email, row.token_hash!];

function close(row: RegistrationChallengeRow): RegistrationChallengeRow {
  return { ...row, token_hash: null, sealed_token: null, delivery_status: 'closed', lease_until: null };
}

function validAuthorization(row: RegistrationChallengeRow | undefined, hash: string, now: number): row is
  RegistrationChallengeRow & { authorized_at: number } {
  return Boolean(row && row.recovery_failed != null && row.authorized_at !== null && now < row.authorized_at + registrationAuthorizationTtl
    && matches(row.authorization_hash, hash));
}

export class EmailRegistration {
  private readonly contextKey: Buffer;
  private readonly outbox: EmailOutbox<RegistrationChallengeRow>;

  constructor(private readonly storage: Storage, email: EmailService, private readonly config: EmailConfig,
    private readonly now = Date.now) {
    this.contextKey = createHmac('sha256', config.otpKey).update('kanbot-registration-context-key-v1').digest();
    this.outbox = new EmailOutbox(storage, {
      due: (tx, now) => tx.findDueRegistration(now),
      find: (tx, row) => tx.findRegistration(row.email),
      save: (tx, row) => tx.saveRegistration(row),
      scope: (row) => scope(row.email),
      eligible: async (tx, row) => row.recovery_failed != null && !await tx.registrationEmailExists(row.email),
      close,
      // A resend reuses the active code. Unauthenticated requests cannot rotate it.
      retainForResend: true,
      deliver: (row) => {
        let token: string;
        try { token = unseal(row.sealed_token!, config.encryptionKey, binding(row)); }
        catch { throw new EmailDeliveryError('permanent'); }
        return email.send(verificationMessage(config.sender, { email: row.email }, token, 'registration'));
      },
    }, now);
  }

  private readContext(email: string, value: string): Context | undefined {
    if (!registrationContextPattern.test(value)) return;
    try {
      const payload = unseal(value, this.contextKey, contextBinding(email));
      if (!/^[01][0-9]{16}$/.test(payload)) return;
      const issued = Number(payload.slice(1));
      if (Number.isSafeInteger(issued)) return { issued, primary: payload[0] === '1' };
    } catch {
      return;
    }
  }

  private issueContext(email: string, issued: number, primary: boolean) {
    return seal((primary ? '1' : '0') + String(issued).padStart(16, '0'), this.contextKey, contextBinding(email));
  }

  async startRegistration(email: string, context?: string) {
    const incoming = context ? this.readContext(email, context) : undefined;
    return this.storage.write(scope(email), async (tx) => {
      const now = this.now();
      const previous = await tx.findRegistration(email);
      const otp = previous?.recovery_failed != null ? previous : undefined;
      if (otp?.authorized_at != null && now < otp.authorized_at + registrationAuthorizationTtl) {
        return { context: this.issueContext(email, otp.issued_at, false) };
      }

      const live = otp && now < otp.expires_at ? otp : undefined;
      if (live) {
        const primary = incoming?.issued === live.issued_at && incoming.primary;
        if (live.token_hash && now >= live.last_requested_at + cooldown && live.issue_count < 3 &&
            live.delivery_status !== 'pending' && live.delivery_status !== 'sending') {
          await tx.saveRegistration({ ...live, last_requested_at: now, issue_count: live.issue_count + 1,
            attempts: 0, delivery_status: 'pending', next_attempt_at: now, lease_until: null });
        }
        // Every start receives a fresh opaque envelope. All recovery envelopes share one attempt.
        return { context: this.issueContext(email, live.issued_at, primary) };
      }

      if (otp && now < otp.last_requested_at + cooldown) {
        return { context: this.issueContext(email, otp.issued_at, false) };
      }

      const code = newOtp();
      const identity = { email, token_hash: otpDigest(this.config.otpKey, otpBinding(email, now), code) };
      await tx.saveRegistration({
        ...identity, issued_at: now, expires_at: now + otpTtl, otp_failures: 0, recovery_failed: false,
        sealed_token: seal(code, this.config.encryptionKey, binding(identity)),
        authorization_hash: null, authorized_at: null, last_requested_at: now,
        issue_count: 1, attempts: 0, delivery_status: 'pending', next_attempt_at: now, lease_until: null,
      });
      return { context: this.issueContext(email, now, true) };
    });
  }

  async confirm(email: string, code: string, context: string) {
    const proof = this.readContext(email, context);
    if (!proof) throw invalid();
    const permit = await this.storage.write(scope(email), async (tx) => {
      const row = await tx.findRegistration(email);
      const now = this.now();
      if (row?.otp_failures == null || row.recovery_failed == null || !row.token_hash ||
          row.issued_at !== proof.issued || now >= row.expires_at) return;
      const primaryFailures = row.otp_failures - Number(row.recovery_failed);
      if (proof.primary ? primaryFailures >= primaryAttempts : row.recovery_failed) return;
      const hash = otpDigest(this.config.otpKey, otpBinding(email, row.issued_at), code);
      if (!matches(row.token_hash, hash)) {
        const failed = { ...row, otp_failures: row.otp_failures + 1, recovery_failed: row.recovery_failed || !proof.primary };
        await tx.saveRegistration(failed.otp_failures === otpMaxFailures ? close(failed) : failed);
        return;
      }
      if (await tx.registrationEmailExists(email)) return;
      const authorization = newSecret();
      await tx.saveRegistration({ ...close(row), authorization_hash: permitHash(context, authorization), authorized_at: now });
      return { email, authorization, expiresInSeconds: registrationAuthorizationTtl / 1000 };
    });
    if (!permit) throw invalid();
    return permit;
  }

  async complete({ email, authorization, context, name, password }: {
    email: string; authorization: string; context: string; name: string; password: string;
  }) {
    const hash = permitHash(context, authorization);
    const candidate = await this.storage.read((tx) => tx.findRegistration(email));
    if (!validAuthorization(candidate, hash, this.now())) throw invalid();
    const passwordHash = await hashPassword(password);
    try {
      return await this.storage.write({ ...scope(email), emailVerification: true }, async (tx) => {
        const row = await tx.findRegistration(email);
        const now = this.now();
        if (!validAuthorization(row, hash, now) || await tx.registrationEmailExists(email)) throw invalid();

        const user = { id: randomUUID(), email, name, passwordHash, createdAt: new Date(now).toISOString() };
        await tx.insertUser(user);
        await tx.saveEmailVerification({
          user_id: user.id, email, issued_at: row.issued_at, expires_at: row.issued_at + registrationWindow,
          verified_at: row.authorized_at, window_start: row.issued_at, issue_count: 1,
          token_hash: null, session_hash: null, sealed_token: null, attempts: 0,
          delivery_status: 'closed', next_attempt_at: row.issued_at, lease_until: null,
        });
        await tx.saveRegistration({ ...row, authorization_hash: null, authorized_at: null });
        return user;
      });
    } catch (error) {
      if (error instanceof StorageError && error.code === 'DUPLICATE_EMAIL') throw invalid();
      throw error;
    }
  }

  start() { this.outbox.start(); }
  close() { return this.outbox.close(); }
  processOne() { return this.outbox.processOne(); }
}
