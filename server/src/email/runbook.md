# Email verification and delivery

Email is opt-in. Set `EMAIL_PROVIDER=mock` for local work and use an isolated JSON file or a test PostgreSQL schema migrated through 003. For PostgreSQL, apply the existing application grants and the membership and email verification grants to the restricted application role. For `kanbot_local`, follow the [local 001–007 compatibility runbook](../db/migration/local-upgrade-001-007.md) and the separately approved upgrade plan.

Registration uses POST /api/auth/registration/confirm with email and a six-digit code. Legacy account verification uses POST /api/auth/email-verification/confirm with the code and the bearer session that requested it. Project invitation emails continue to use APP_PUBLIC_URL for their links. See secure-registration.md for OTP configuration and the migration.

The database stores only one current challenge and delivery slot per account. AES-256-GCM protects the recoverable token with a stable Backend key. The worker clears the ciphertext after a confirmed provider acceptance, permanent failure, ambiguous outcome, verification, or expiration. The digest and session digest are cleared at verification or expiry. The last issuance metadata and any successful verification timestamp stay with the account until replaced or deleted. Keep a recoverable copy of the key through the maximum one-hour challenge lifetime. After key loss, issue a new challenge. Keep the token, API key and message contents out of logs.

The worker commits a lease before contacting the provider. A confirmed throttle can be retried twice with backoff. Transport ambiguity, an unrecognized acknowledgment, or a stale lease is recorded as `unknown`. Subsequent delivery requires a manual resend from the active session, which issues a new token. An email already handed to the provider may still arrive after resend. The earlier token is invalid.

## Live Brevo check after phone verification

1. Complete Brevo phone verification, then create a Restricted API Key with Transactional Email access only.
2. Set `BREVO_API_KEY` , `EMAIL_OUTBOX_KEY` and `EMAIL_OTP_KEY` in the Backend secret environment. Configure sender name Kanbot and the verified sender `kanbotnotification@gmail.com`. Set the trusted `APP_PUBLIC_URL` for the environment.
3. Use an isolated Backend with a compatible 003 schema and select `EMAIL_PROVIDER=brevo` explicitly. Register or request a resend from an account with an email address you control.
4. Check Inbox and Spam. Verify the expected sender, subject and link. Use the same signed-in session to submit the token through the API or the future UI. Check the authenticated status endpoint.
5. Inspect the provider's delivery event and the outbox state without exposing the token, headers or message body. The API's accepted message is distinct from confirmed inbox delivery.

## Regression note

The final CP5 run during M2 excluded the test that imports the disabled seed entry point. Its result excluded that case. Use the dedicated PostgreSQL fixtures for migration and compatibility checks.
