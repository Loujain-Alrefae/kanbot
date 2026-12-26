import type { Storage, WriteTx } from '../db/storage.js';
import type { EmailVerificationRow } from '../db/email-verification.js';
import { AppError } from '../lib/errors.js';
import { digest, matches, newOtp, otpDigest, otpMaxFailures, otpTtl, seal, unseal } from './challenge-secrets.js';
import type { EmailConfig } from './config.js';
import { EmailOutbox } from './outbox.js';
import { EmailDeliveryError, type EmailService } from './provider.js';
import { verificationMessage } from './templates.js';

const hour = 3_600_000;
const cooldown = 60_000;
type Account = { id: string; email: string };

const otpBinding = (user: Account, issued: number, sessionHash: string) =>
  ['account-email-otp', user.id, user.email.trim().toLowerCase(), issued, sessionHash];
const invalid = () => new AppError(400, 'VALIDATION_ERROR', 'The verification code is invalid or expired.');

function binding(row: Pick<EmailVerificationRow, 'user_id' | 'email' | 'token_hash'>) {
  return [row.user_id, row.email, row.token_hash!];
}

function closeChallenge(row: EmailVerificationRow, verifiedAt: number | null): EmailVerificationRow {
  return { ...row, verified_at: verifiedAt, token_hash: null, session_hash: null, sealed_token: null,
    delivery_status: 'closed', lease_until: null };
}

export class EmailVerification {
  private readonly outbox: EmailOutbox<EmailVerificationRow>;

  constructor(private readonly storage: Storage, email: EmailService,
    private readonly config: EmailConfig, private readonly now = Date.now) {
    this.outbox = new EmailOutbox(storage, {
      due: (tx, now) => tx.findDueEmailVerification(now),
      find: (tx, row) => tx.findEmailVerification(row.user_id),
      save: (tx, row) => tx.saveEmailVerification(row),
      scope: (row) => ({ kind: 'email', userId: row.user_id }),
      eligible: async (tx, row) => row.otp_failures != null && (await tx.findUserById(row.user_id))?.email === row.email,
      close: (row) => closeChallenge(row, null),
      retainForResend: true,
      deliver: (row) => {
        let token: string;
        try { token = unseal(row.sealed_token!, config.encryptionKey, binding(row)); }
        catch { throw new EmailDeliveryError('permanent'); }
        return email.send(verificationMessage(config.sender, { email: row.email }, token, 'account'));
      },
    }, now);
  }

  async issue(tx: WriteTx, user: Account, session: string) {
    const previous = await tx.findEmailVerification(user.id);
    if (previous?.email === user.email && previous.verified_at !== null) return;
    const now = this.now();
    const window = previous && now < previous.window_start + hour ? previous : undefined;
    const limited = () => new AppError(429, 'RATE_LIMITED', 'Please wait before requesting another verification email.');
    if (previous && now < (previous.otp_requested_at ?? previous.issued_at) + cooldown ||
        window && window.issue_count >= 5) throw limited();

    const sessionHash = digest(session);
    if (previous?.otp_failures != null && now < previous.expires_at) {
      if (!previous.token_hash || previous.issue_count >= 5 || previous.otp_sends! >= 3 || !matches(previous.session_hash, sessionHash) ||
          previous.delivery_status === 'pending' || previous.delivery_status === 'sending') throw limited();
      await tx.saveEmailVerification({ ...previous, otp_sends: previous.otp_sends! + 1, otp_requested_at: now,
        issue_count: previous.issue_count + 1, attempts: 0, delivery_status: 'pending', next_attempt_at: now });
      return;
    }

    const code = newOtp();
    const identity = { user_id: user.id, email: user.email,
      token_hash: otpDigest(this.config.otpKey, otpBinding(user, now, sessionHash), code) };
    await tx.saveEmailVerification({
      ...identity, session_hash: sessionHash, issued_at: now, expires_at: now + otpTtl,
      otp_failures: 0, otp_sends: 1, otp_requested_at: now,
      sealed_token: seal(code, this.config.encryptionKey, binding(identity)),
      window_start: window?.window_start ?? now, issue_count: (window?.issue_count ?? 0) + 1,
      verified_at: null, attempts: 0, delivery_status: 'pending', next_attempt_at: now, lease_until: null,
    });
  }

  async resend(user: Account, session: string) {
    await this.storage.write({ kind: 'email', userId: user.id }, async (tx) => {
      const current = await tx.findUserById(user.id);
      if (current?.email === user.email) await this.issue(tx, current, session);
    });
  }

  async status(user: Account) {
    const row = await this.storage.read((tx) => tx.findEmailVerification(user.id));
    return { emailVerifiedAt: row?.email === user.email && row.verified_at !== null
      ? new Date(row.verified_at).toISOString() : null };
  }

  async verify(user: Account, session: string, code: string) {
    const sessionHash = digest(session);
    const result = await this.storage.write({ kind: 'email', userId: user.id }, async (tx) => {
      const row = await tx.findEmailVerification(user.id);
      const current = await tx.findUserById(user.id);
      const now = this.now();
      if (row?.otp_failures == null || !row.token_hash || row.email !== user.email || current?.email !== row.email ||
          now >= row.expires_at || row.otp_failures >= otpMaxFailures || !matches(row.session_hash, sessionHash)) return;
      const hash = otpDigest(this.config.otpKey, otpBinding(user, row.issued_at, sessionHash), code);
      if (!matches(row.token_hash, hash)) {
        const failed = { ...row, otp_failures: row.otp_failures + 1 };
        await tx.saveEmailVerification(failed.otp_failures === otpMaxFailures ? closeChallenge(failed, null) : failed);
        return;
      }
      await tx.saveEmailVerification(closeChallenge(row, now));
      return { emailVerifiedAt: new Date(now).toISOString() };
    });
    if (!result) throw invalid();
    return result;
  }


  start() { this.outbox.start(); }
  close() { return this.outbox.close(); }
  processOne() { return this.outbox.processOne(); }
}
