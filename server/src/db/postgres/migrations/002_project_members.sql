ALTER TABLE projects ADD CONSTRAINT projects_id_owner_key UNIQUE (id, user_id);

CREATE TABLE project_members (
    project_id text COLLATE "C" NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id text COLLATE "C" NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    role text COLLATE "C" NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    joined_at timestamptz NOT NULL CHECK (isfinite(joined_at)),
    owner_user_id text COLLATE "C" GENERATED ALWAYS AS (
        CASE WHEN role = 'owner' THEN user_id END
    ) STORED,
    PRIMARY KEY (project_id, user_id),
    CONSTRAINT project_members_owner_key UNIQUE (project_id, owner_user_id),
    CONSTRAINT project_members_owner_matches_project FOREIGN KEY (project_id, owner_user_id)
        REFERENCES projects(id, user_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX project_members_by_user ON project_members (user_id, project_id);

-- A timezone-bearing ISO timestamp has the same meaning in every session.
-- Reject ambiguous legacy text before attempting the cast.
DO $$
BEGIN
    IF EXISTS (
        SELECT FROM projects
        WHERE created_at !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,6})?(Z|[+-](0[0-9]|1[0-4]):[0-5][0-9])$'
    ) THEN
        RAISE EXCEPTION 'Project creation dates must be ISO timestamps with a timezone';
    END IF;
END
$$;

INSERT INTO project_members (project_id, user_id, role, joined_at)
SELECT id, user_id, 'owner', created_at::timestamptz FROM projects;

-- Every surviving project must have the matching owner row at commit.
ALTER TABLE projects ADD CONSTRAINT projects_require_owner_membership
    FOREIGN KEY (id, user_id) REFERENCES project_members(project_id, owner_user_id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE project_invitations (
    id text COLLATE "C" PRIMARY KEY,
    project_id text COLLATE "C" NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    email_normalized text COLLATE "C" NOT NULL CHECK (
        email_normalized <> '' AND email_normalized = lower(email_normalized)
        AND email_normalized !~ '[[:space:]]'
    ),
    role text COLLATE "C" NOT NULL CHECK (role IN ('admin', 'member')),
    invited_by_user_id text COLLATE "C" NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    claimed_by_user_id text COLLATE "C" REFERENCES users(id) ON DELETE RESTRICT,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    status text COLLATE "C" NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'revoked', 'expired')),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    resolved_at timestamptz,
    CONSTRAINT project_invitations_timestamps_check CHECK (
        isfinite(created_at) AND isfinite(expires_at)
        AND expires_at = created_at + interval '168 hours'
        AND (resolved_at IS NULL OR (isfinite(resolved_at) AND resolved_at >= created_at))
    ),
    CONSTRAINT project_invitations_resolution_check CHECK (
        (status = 'pending') = (resolved_at IS NULL)
        AND (status NOT IN ('accepted', 'declined') OR
             (claimed_by_user_id IS NOT NULL AND resolved_at < expires_at))
        AND (status <> 'expired' OR resolved_at >= expires_at)
    )
);

CREATE UNIQUE INDEX project_invitations_one_pending_email
    ON project_invitations (project_id, email_normalized) WHERE status = 'pending';
CREATE INDEX project_invitations_by_project
    ON project_invitations (project_id, status, created_at, id);
CREATE INDEX project_invitations_by_recipient
    ON project_invitations (claimed_by_user_id, status, expires_at, id);
CREATE INDEX project_invitations_by_inviter
    ON project_invitations (invited_by_user_id, project_id, status);
