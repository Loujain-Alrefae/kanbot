CREATE TABLE project_invitation_deliveries (
    invitation_id text COLLATE "C" PRIMARY KEY REFERENCES project_invitations(id) ON DELETE CASCADE,
    sealed_token text,
    delivery_status text COLLATE "C" NOT NULL CHECK (
        delivery_status IN ('pending', 'sending', 'sent', 'failed', 'unknown', 'closed')
    ),
    next_attempt_at bigint NOT NULL CHECK (next_attempt_at >= 0),
    lease_until bigint,
    attempts integer NOT NULL CHECK (attempts BETWEEN 0 AND 3),
    CONSTRAINT project_invitation_deliveries_state_check CHECK (
        (lease_until IS NOT NULL) = (delivery_status = 'sending')
        AND (delivery_status <> 'sending' OR (attempts > 0 AND lease_until > next_attempt_at))
        AND (sealed_token IS NOT NULL AND sealed_token ~ '^[A-Za-z0-9_-]+$')
            IS NOT DISTINCT FROM (delivery_status IN ('pending', 'sending'))
    )
);

CREATE INDEX project_invitation_deliveries_due
    ON project_invitation_deliveries (coalesce(lease_until, next_attempt_at), invitation_id)
    WHERE delivery_status IN ('pending', 'sending');
