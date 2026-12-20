-- Skin packs. The server stores only the packs and which one is the server default;
-- which theme any person uses is decided on their own device and never sent here.
CREATE TABLE themes (
    id          TEXT    PRIMARY KEY,
    name        TEXT    NOT NULL,
    author      TEXT    NOT NULL DEFAULT '',
    scheme      TEXT    NOT NULL,
    targets     TEXT    NOT NULL,          -- JSON array: "desktop", "phone"
    rev         TEXT    NOT NULL,          -- first 16 hex of the cleaned zip's SHA-256
    bytes       INTEGER NOT NULL,
    swatch      TEXT    NOT NULL,          -- JSON array of five colours
    preview     TEXT,                      -- path of preview.* inside the pack, or NULL
    has_scripts INTEGER NOT NULL DEFAULT 0,
    warnings    TEXT    NOT NULL DEFAULT '[]',
    uploaded_by TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
