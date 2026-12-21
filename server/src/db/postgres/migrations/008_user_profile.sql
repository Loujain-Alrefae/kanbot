ALTER TABLE users
    ADD COLUMN job_title text CHECK (char_length(job_title) <= 100),
    ADD COLUMN bio text CHECK (char_length(bio) <= 1000),
    ADD COLUMN session_version integer NOT NULL DEFAULT 0 CHECK (session_version >= 0);
