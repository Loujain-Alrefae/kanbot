-- Temporary registration state is intentionally independent of users.
CREATE TABLE registration_challenges (
    email text COLLATE "C" PRIMARY KEY CHECK (length(email) BETWEEN 1 AND 254 AND email = lower(btrim(email))),
    token_hash text COLLATE "C" UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    authorization_hash text COLLATE "C" CHECK (authorization_hash ~ '^[0-9a-f]{64}$'),
    authorized_at bigint,
    sealed_token text,
    issued_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    last_requested_at bigint NOT NULL,
    issue_count integer NOT NULL CHECK (issue_count BETWEEN 1 AND 3),
    attempts integer NOT NULL CHECK (attempts BETWEEN 0 AND 3),
    delivery_status text COLLATE "C" NOT NULL CHECK (
        delivery_status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'closed')
    ),
    next_attempt_at bigint NOT NULL,
    lease_until bigint,
    CONSTRAINT registration_challenges_times_check CHECK (
        issued_at >= 0 AND expires_at = issued_at + 900000
        AND last_requested_at >= issued_at
        AND next_attempt_at >= last_requested_at AND (lease_until IS NULL OR lease_until > last_requested_at)
        AND (authorized_at IS NULL OR authorized_at >= issued_at AND authorized_at < expires_at)
    ),
    CONSTRAINT registration_challenges_state_check CHECK (
        (token_hash IS NULL) = (delivery_status = 'closed')
        AND (authorization_hash IS NULL) = (authorized_at IS NULL)
        AND (authorized_at IS NULL OR delivery_status = 'closed')
        AND (sealed_token IS NOT NULL AND sealed_token ~ '^[A-Za-z0-9_-]+$')
            IS NOT DISTINCT FROM (delivery_status <> 'closed')
        AND (lease_until IS NOT NULL) = (delivery_status = 'sending')
        AND (delivery_status <> 'sending' OR attempts > 0)
    )
);

CREATE INDEX registration_challenges_delivery_due ON registration_challenges
    (coalesce(lease_until, next_attempt_at), email) WHERE delivery_status IN ('pending', 'sending');
CREATE INDEX registration_challenges_expiration ON registration_challenges (expires_at, email) WHERE token_hash IS NOT NULL;

-- Look up legacy casing without modifying existing credentials or adding a constraint to legacy data.
CREATE INDEX users_registration_email_lookup ON users (lower(btrim(email, E' \t\r\n\f\013')));
