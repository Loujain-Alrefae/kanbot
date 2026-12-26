-- Invalidate registrations issued before context binding. Existing accounts and verification are unaffected.
UPDATE registration_challenges
SET token_hash = NULL, authorization_hash = NULL, authorized_at = NULL, sealed_token = NULL,
    delivery_status = 'closed', lease_until = NULL
WHERE delivery_status <> 'closed' OR authorization_hash IS NOT NULL;

ALTER TABLE registration_challenges
    ADD COLUMN recovery_failed boolean,
    ADD CONSTRAINT registration_challenges_recovery_budget_check CHECK (
        recovery_failed IS NULL OR (
            otp_failures IS NOT NULL AND otp_failures - recovery_failed::integer BETWEEN 0 AND 4
        )
    );
