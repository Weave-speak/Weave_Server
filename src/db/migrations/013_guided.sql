-- Guided accounts: an account that may talk to exactly one other person, its guardian.
--
-- Made for a child on a phone. The account sees its guardian and nothing else — no rooms, no
-- members, no other conversations — and nobody but the guardian sees it. A column on users
-- rather than a module, because the restriction has to hold at the core's own boundaries
-- (every HTTP route, every socket frame in both directions), which a module cannot reach.
--
-- ON DELETE SET NULL would quietly turn a locked-down account into an ordinary one if its
-- guardian were deleted, so it is CASCADE: a guided account does not outlive the person
-- it exists to talk to.
ALTER TABLE users ADD COLUMN guardian_id TEXT REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX idx_users_guardian ON users(guardian_id);

-- One-time setup links. The code is a bearer secret that signs someone in, so only its hash
-- is kept, like a session token. Single use, short-lived, and replaced by issuing another.
CREATE TABLE guided_setup_codes (
    code_hash   TEXT    PRIMARY KEY,
    user_id     TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    used_at     INTEGER
);
CREATE INDEX idx_guided_codes_user ON guided_setup_codes(user_id);
