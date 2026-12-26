ALTER TABLE users ADD CONSTRAINT users_id_email_key UNIQUE (id, email);

-- One current challenge and one durable delivery slot per account.
-- All times are Unix milliseconds, shared with the JSON adapter.
CREATE TABLE email_verifications (
    user_id text COLLATE "C" PRIMARY KEY,
    email text COLLATE "C" NOT NULL,
    token_hash text COLLATE "C" UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    session_hash text COLLATE "C" CHECK (session_hash ~ '^[0-9a-f]{64}$'),
    sealed_token text,
    issued_at bigint NOT NULL CHECK (issued_at >= 0),
    expires_at bigint NOT NULL,
    verified_at bigint,
    window_start bigint NOT NULL,
    issue_count integer NOT NULL CHECK (issue_count BETWEEN 1 AND 5),
    attempts integer NOT NULL CHECK (attempts BETWEEN 0 AND 3),
    delivery_status text COLLATE "C" NOT NULL CHECK (
        delivery_status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'closed')
    ),
    next_attempt_at bigint NOT NULL,
    lease_until bigint,
    CONSTRAINT email_verifications_account_fkey FOREIGN KEY (user_id, email)
        REFERENCES users(id, email) ON DELETE CASCADE,
    CONSTRAINT email_verifications_times_check CHECK (
        expires_at = issued_at + 3600000 AND window_start BETWEEN 0 AND issued_at
        AND next_attempt_at >= issued_at AND (lease_until IS NULL OR lease_until > issued_at)
        AND (verified_at IS NULL OR verified_at >= issued_at AND verified_at < expires_at)
    ),
    CONSTRAINT email_verifications_state_check CHECK (
        (token_hash IS NULL) = (session_hash IS NULL)
        AND (token_hash IS NULL) = (delivery_status = 'closed')
        AND (verified_at IS NULL OR delivery_status = 'closed')
        AND (sealed_token IS NOT NULL AND sealed_token ~ '^[A-Za-z0-9_-]+$')
            IS NOT DISTINCT FROM (delivery_status IN ('pending', 'sending'))
        AND (lease_until IS NOT NULL) = (delivery_status = 'sending')
        AND (delivery_status <> 'sending' OR attempts > 0)
    )
);

CREATE INDEX email_verifications_delivery_due ON email_verifications
    (coalesce(lease_until, next_attempt_at), user_id)
    WHERE delivery_status IN ('pending', 'sending');
CREATE INDEX email_verifications_expiration ON email_verifications (expires_at, user_id)
    WHERE token_hash IS NOT NULL;
