-- Invalidate pre-OTP proofs while preserving accounts, verified timestamps, and invitation state.
UPDATE registration_challenges
SET token_hash = NULL, authorization_hash = NULL, authorized_at = NULL, sealed_token = NULL,
    delivery_status = 'closed', lease_until = NULL
WHERE delivery_status <> 'closed' OR authorization_hash IS NOT NULL;

UPDATE email_verifications
SET token_hash = NULL, session_hash = NULL, sealed_token = NULL,
    delivery_status = 'closed', lease_until = NULL
WHERE delivery_status <> 'closed' AND verified_at IS NULL;

ALTER TABLE registration_challenges
    ADD COLUMN otp_failures integer CHECK (otp_failures BETWEEN 0 AND 5),
    DROP CONSTRAINT registration_challenges_times_check,
    ADD CONSTRAINT registration_challenges_times_check CHECK (
        issued_at >= 0 AND expires_at = issued_at + CASE WHEN otp_failures IS NULL THEN 900000 ELSE 600000 END
        AND last_requested_at >= issued_at
        AND next_attempt_at >= last_requested_at AND (lease_until IS NULL OR lease_until > last_requested_at)
        AND (authorized_at IS NULL OR authorized_at >= issued_at AND authorized_at < expires_at)
    );

ALTER TABLE email_verifications
    ADD COLUMN otp_failures integer CHECK (otp_failures BETWEEN 0 AND 5),
    ADD COLUMN otp_sends integer,
    ADD COLUMN otp_requested_at bigint,
    DROP CONSTRAINT email_verifications_times_check,
    DROP CONSTRAINT email_verifications_state_check,
    ADD CONSTRAINT email_verifications_times_check CHECK (
        expires_at = issued_at + CASE WHEN otp_failures IS NULL THEN 3600000 ELSE 600000 END
        AND window_start BETWEEN 0 AND issued_at
        AND next_attempt_at >= issued_at AND (lease_until IS NULL OR lease_until > issued_at)
        AND (verified_at IS NULL OR verified_at >= issued_at AND verified_at < expires_at)
    ),
    ADD CONSTRAINT email_verifications_otp_state_check CHECK (
        (otp_failures IS NULL) = (otp_sends IS NULL)
        AND (otp_failures IS NULL) = (otp_requested_at IS NULL)
        AND (otp_sends IS NULL OR otp_sends BETWEEN 1 AND 3)
        AND (otp_requested_at IS NULL OR otp_requested_at >= issued_at AND otp_requested_at < expires_at)
    ),
    ADD CONSTRAINT email_verifications_state_check CHECK (
        (token_hash IS NULL) = (session_hash IS NULL)
        AND (token_hash IS NULL) = (delivery_status = 'closed')
        AND (verified_at IS NULL OR delivery_status = 'closed')
        AND (sealed_token IS NOT NULL AND sealed_token ~ '^[A-Za-z0-9_-]+$') IS NOT DISTINCT FROM
          (CASE WHEN otp_failures IS NULL THEN delivery_status IN ('pending', 'sending') ELSE delivery_status <> 'closed' END)
        AND (lease_until IS NOT NULL) = (delivery_status = 'sending')
        AND (delivery_status <> 'sending' OR attempts > 0)
    );
