// Guided accounts: one person, one conversation.
//
// A guided account belongs to somebody who should be able to reach exactly one other person
// on the server — its guardian — and nothing else: not the rooms, not the members, not
// anyone's messages. And the rest of the server should not be able to see that it exists.
// Made for a parent or older sibling bringing a child onto Weave from a phone.
//
// The restriction is enforced HERE, at the server's own boundaries, and nowhere in a client.
// The slim phone app that goes with it shows only the one conversation because that is all
// it is ever told about, not because it chooses to hide the rest: the same account signed
// into the full desktop client must see the same nothing. So this file is the single policy,
// and three choke points consult it:
//
//   http/server.js   every route a guided session may reach      (allowHttp)
//   ws/server.js     every frame a guided socket may send         (allowInbound)
//                    every frame ANY socket is sent               (outbound)
//
// Outbound filtering is the part that keeps the account invisible, and it is done at send
// time, per recipient, for the same reason private rooms are masked there (peers/visibility):
// one event can then go out to everyone and each recipient learns only what they may. It
// also means a module written tomorrow that broadcasts a roster-shaped frame is covered
// without knowing this file exists.
//
// What was ruled out: a flag checked inside each handler. There are dozens of handlers across
// core and modules, the next one added would forget, and "forgot" here means a child's
// account shows up in a stranger's member list. An allowlist at the boundary fails closed.

import crypto from 'node:crypto';

/**
 * The routes a guided session may use, as `METHOD pattern` exactly as registered. Anything
 * not here is refused with a 403, including every route a module adds later.
 *
 * Routes that also need to know WHO is on the other end (opening a thread, a profile card)
 * check that themselves with `canTalk`; this list only says the route itself is fine.
 */
const HTTP_ALLOW = new Set([
    'GET /api/me',
    'GET /api/guided/me',
    'POST /api/auth/logout',
    'GET /api/push/key',
    'PUT /api/push/subscription',
    'DELETE /api/push/subscription',
    'GET /api/dm/threads',
    'POST /api/dm/threads',
    'GET /api/dm/threads/:id/messages',
    'POST /api/dm/threads/:id/call/decline',
    'POST /api/uploads',
    'GET /api/uploads/:id',
    'GET /api/link-preview',
    'GET /api/avatars/:id',
    'GET /api/users/:id',
]);

/**
 * Core socket frames a guided socket may send: staying connected, and the media plumbing a
 * call needs. `move` is allowed because answering a call is a move — the handler itself
 * only lets a guided account into a call room it belongs to.
 */
const WS_CORE_ALLOW = new Set([
    'join', 'ping', 'leave', 'move', 'setMute',
    'createTransport', 'connectTransport', 'restartIce',
    'produce', 'closeProducer', 'pauseProducer',
    'consume', 'resumeConsumer', 'closeConsumer',
]);

/** Modules whose frames a guided socket may send and receive. Everything else is dropped. */
const MODULE_ALLOW = new Set(['dm']);

/** Core frames a guided socket is never sent: the room list, whoever asks. */
const CORE_DENY_OUT = new Set(['channels']);

/** Setup links: how long one lasts, and its alphabet (Crockford base32 — no I, L, O, U). */
export const SETUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10;

const hashCode = (code) => crypto.createHash('sha256').update(code).digest('hex');

/**
 * A setup code as somebody might type it back: any case, with or without the dash, with
 * the letters people confuse for digits read as the digits. Null if it cannot be one.
 */
export function normaliseCode(raw) {
    const code = String(raw ?? '').toUpperCase()
        .replace(/[\s-]/g, '')
        .replace(/[IL]/g, '1')
        .replace(/O/g, '0');
    if (code.length !== CODE_LENGTH) return null;
    for (const ch of code) if (!CODE_ALPHABET.includes(ch)) return null;
    return code;
}

/** "ABCDE-FGHJK": the code as it is shown, so it can be read aloud or typed. */
export const displayCode = (code) => `${code.slice(0, 5)}-${code.slice(5)}`;

function newCode() {
    // Rejection-free: 32 divides 256, so every byte maps onto the alphabet without bias.
    const bytes = crypto.randomBytes(CODE_LENGTH);
    let out = '';
    for (const b of bytes) out += CODE_ALPHABET[b % 32];
    return out;
}

/**
 * Whether two accounts may deal with each other at all, straight from the database.
 *
 * For callers outside the live policy object (modules), and for anything that must be true
 * at the moment it is asked rather than as of the last reload.
 */
export function canTalk(db, a, b) {
    if (a === b) return true;
    const rows = db.prepare('SELECT id, guardian_id AS guardianId FROM users WHERE id IN (?, ?)').all(a, b);
    const guardianOf = Object.fromEntries(rows.map((r) => [r.id, r.guardianId]));
    if (guardianOf[a] && guardianOf[a] !== b) return false;
    if (guardianOf[b] && guardianOf[b] !== a) return false;
    return true;
}

export function createGuided({ db }) {
    // guided userId -> guardian userId. Small (a handful of rows at most) and read on every
    // outbound frame, so it lives in memory and is reloaded whenever an admin route changes
    // it. Empty is the overwhelmingly common case and costs one size check per frame.
    let wards = new Map();

    const reload = () => {
        wards = new Map(db.prepare('SELECT id, guardian_id AS guardianId FROM users WHERE guardian_id IS NOT NULL')
            .all().map((r) => [r.id, r.guardianId]));
        return wards.size;
    };
    reload();

    const guardianOf = (userId) => (userId ? wards.get(userId) ?? null : null);
    const isGuided = (userId) => Boolean(guardianOf(userId));

    /** May `viewer` know that `subject` exists? Always yes unless one of them is guided. */
    const sees = (viewer, subject) => {
        if (!subject || viewer === subject) return true;
        const subjectGuardian = guardianOf(subject);
        if (subjectGuardian && viewer !== subjectGuardian) return false;
        const viewerGuardian = guardianOf(viewer);
        if (viewerGuardian && subject !== viewerGuardian) return false;
        return true;
    };

    const allowHttp = (session, method, pattern) => {
        if (!session || !isGuided(session.userId)) return true;
        // The admin console's cookie session is not something a guided account should
        // have, but if it ever did, it gets the same allowlist.
        return HTTP_ALLOW.has(`${method.toUpperCase()} ${pattern}`);
    };

    const allowInbound = (session, owner, type) => {
        if (!session || !isGuided(session.userId)) return true;
        return owner === 'core' ? WS_CORE_ALLOW.has(type) : MODULE_ALLOW.has(owner);
    };

    /**
     * The payload as this recipient may receive it, or null to send nothing.
     *
     * Recognises the three shapes a roster frame takes across the server — `peer` (an
     * arrival), `peers` (a snapshot), and a bare `userId` (a departure, a profile change, a
     * force-mute) — rather than listing frame names, so a new frame in one of those shapes
     * is masked without anyone remembering to add it.
     */
    const outbound = (viewer, type, payload) => {
        if (wards.size === 0 || !viewer) return payload;

        if (isGuided(viewer)) {
            const colon = type.indexOf(':');
            if (colon >= 0 ? !MODULE_ALLOW.has(type.slice(0, colon)) : CORE_DENY_OUT.has(type)) return null;
        }

        if (!payload || typeof payload !== 'object') return payload;
        if (typeof payload.userId === 'string' && !sees(viewer, payload.userId)) return null;
        if (payload.peer && typeof payload.peer === 'object' && !sees(viewer, payload.peer.userId)) return null;
        if (Array.isArray(payload.peers)) {
            const peers = payload.peers.filter((p) => !p || typeof p !== 'object' || sees(viewer, p.userId));
            if (peers.length !== payload.peers.length) return { ...payload, peers };
        }
        return payload;
    };

    /** Where a guided join may land: a call room it belongs to, or nowhere. */
    const mayStandIn = (userId, channel, isMember) =>
        !isGuided(userId) || Boolean(channel?.system && channel.private && isMember);

    /* ── setup links ─────────────────────────────────────────────────────────── */

    /** A fresh one-time code for a guided account. Any earlier unused code stops working. */
    const issueCode = (userId, now = Date.now()) => {
        const code = newCode();
        db.transaction(() => {
            db.prepare('DELETE FROM guided_setup_codes WHERE user_id = ? AND used_at IS NULL').run(userId);
            db.prepare(`INSERT INTO guided_setup_codes (code_hash, user_id, created_at, expires_at)
                        VALUES (?, ?, ?, ?)`).run(hashCode(code), userId, now, now + SETUP_TTL_MS);
        })();
        return { code, expiresAt: now + SETUP_TTL_MS };
    };

    const lookup = (raw, now) => {
        const code = normaliseCode(raw);
        if (!code) return null;
        const row = db.prepare(`
            SELECT c.code_hash AS codeHash, c.user_id AS userId, c.expires_at AS expiresAt, c.used_at AS usedAt,
                   u.guardian_id AS guardianId, u.is_disabled AS isDisabled
            FROM guided_setup_codes c JOIN users u ON u.id = c.user_id
            WHERE c.code_hash = ?`).get(hashCode(code));
        if (!row || row.usedAt || row.expiresAt < now || row.isDisabled || !row.guardianId) return null;
        return row;
    };

    /** Whether a code would work, without spending it: the install page's question. */
    const peekCode = (raw, now = Date.now()) => {
        const row = lookup(raw, now);
        if (!row) return null;
        const guardian = db.prepare('SELECT display_name AS displayName FROM users WHERE id = ?').get(row.guardianId);
        return { guardianName: guardian?.displayName ?? null };
    };

    /** Spend a code. Returns the account it signs in, or null. Single use, atomically. */
    const redeemCode = (raw, now = Date.now()) => {
        const row = lookup(raw, now);
        if (!row) return null;
        const spent = db.prepare('UPDATE guided_setup_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
            .run(now, row.codeHash).changes;
        return spent === 1 ? row.userId : null;
    };

    return {
        reload, guardianOf, isGuided, sees, allowHttp, allowInbound, outbound, mayStandIn,
        issueCode, peekCode, redeemCode,
        get wards() { return new Map(wards); },
    };
}
