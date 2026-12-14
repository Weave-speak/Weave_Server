// Guided accounts: making one, the one-time link that signs it in, and the phone app it uses.
//
// The account is made by an administrator on behalf of a guardian, never registered, and has
// no password anybody knows: a random one is set and thrown away, and the account signs in
// with a one-time setup link instead. A child should not be handed a password to lose, and
// a guardian should not be holding one they could be talked out of.
//
// The policy itself (what a guided account may reach and who may see it) is core/guided.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { HttpError } from '../server.js';
import { createUser, getUserById, UserError, normalise } from '../../users/index.js';
import { revokeAllForUser } from '../../auth/index.js';
import { audit as writeAudit } from '../../admin/audit.js';
import { displayCode } from '../../guided/index.js';

/** Where the phone app is served, and so where a setup link points. */
export const GUIDED_PATH = '/sis';

const WINDOW_SEC = 15 * 60;
// Per address. A code is ~50 bits and dies in a week, so guessing is hopeless at any rate;
// the limit is about not being a free oracle, not about the arithmetic.
const codeLimiter = new RateLimiterMemory({ points: 20, duration: WINDOW_SEC });

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.ogg': 'audio/ogg',
    '.mp3': 'audio/mpeg',
    '.map': 'application/json; charset=utf-8',
};

/**
 * The app's Content-Security-Policy. Its own origin for script, socket and API; images and
 * media also from https and blob:, because a pasted meme or a link preview's picture comes
 * from wherever it lives. No framing, no plugins.
 */
const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "media-src 'self' https: blob:",
    "connect-src 'self' wss: ws:",
    "font-src 'self' data:",
    "worker-src 'self'",
    // The official embed players the conversation shows inline (the client's embeds.js),
    // and nothing else may be framed.
    "frame-src https://www.youtube-nocookie.com https://platform.twitter.com https://www.instagram.com https://www.tiktok.com",
    "manifest-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
].join('; ');

export function registerGuidedRoutes({ router, db, log, config, auth, guided, peers, ws }) {
    if (!guided) return;

    const admin = (method, pattern, handler, opts = {}) =>
        router.register('core', method, pattern, handler, { ...opts, auth: 'admin' });
    const audit = (session, action, target, detail) =>
        writeAudit(db, { actorId: session.userId, action, target, detail });

    /** The link a guardian sends. Origin from config where set, else the request's host. */
    const linkFor = (req, code) => {
        const origin = config.publicUrl
            ?? `${config.behindTls ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`;
        return `${origin}${GUIDED_PATH}/#setup=${code}`;
    };

    const ward = (id) => {
        const row = db.prepare('SELECT id, guardian_id AS guardianId FROM users WHERE id = ?').get(id);
        if (!row?.guardianId) throw new HttpError(404, 'No such guided account.');
        return row;
    };

    /** Disconnect every socket the account holds: it was signed out or changed underneath. */
    const dropSockets = (userId) => {
        for (const peer of peers?.forUser?.(userId) ?? []) {
            try { peer.ws.close(4005, 'signed out'); } catch { /* already going */ }
        }
    };

    // ── administration ───────────────────────────────────────────────────────

    admin('GET', '/api/admin/guided', ({ json }) => {
        const rows = db.prepare(`
            SELECT u.id, u.username, u.display_name AS displayName, u.created_at AS createdAt,
                   g.id AS guardianId, g.username AS guardianUsername, g.display_name AS guardianName,
                   (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id) AS sessions,
                   (SELECT COUNT(*) FROM push_subscriptions p WHERE p.user_id = u.id) AS devices,
                   (SELECT MAX(expires_at) FROM guided_setup_codes c
                     WHERE c.user_id = u.id AND c.used_at IS NULL) AS linkExpiresAt
            FROM users u JOIN users g ON g.id = u.guardian_id
            ORDER BY u.username_lower`).all();
        json(200, {
            accounts: rows.map((r) => ({
                id: r.id,
                username: r.username,
                displayName: r.displayName,
                createdAt: r.createdAt,
                guardian: { id: r.guardianId, username: r.guardianUsername, displayName: r.guardianName },
                online: (peers?.forUser?.(r.id) ?? []).length > 0,
                sessions: r.sessions,
                devices: r.devices,
                linkExpiresAt: r.linkExpiresAt && r.linkExpiresAt > Date.now() ? r.linkExpiresAt : null,
            })),
        });
    });

    // Make one. The guardian is named by username, since that is what an admin knows.
    admin('POST', '/api/admin/guided', async ({ req, body, session, json }) => {
        const guardian = db.prepare('SELECT id, guardian_id AS guardianId, is_disabled AS disabled FROM users WHERE username_lower = ?')
            .get(normalise(String(body?.guardian ?? '')));
        if (!guardian || guardian.disabled) throw new HttpError(400, 'No such guardian account.', { field: 'guardian' });
        if (guardian.guardianId) throw new HttpError(400, 'A guided account cannot be somebody\'s guardian.', { field: 'guardian' });

        let user;
        try {
            user = await createUser(db, {
                username: body?.username,
                displayName: body?.displayName,
                // Nobody ever learns this. The account signs in by setup link only.
                password: crypto.randomBytes(24).toString('base64url'),
            });
        } catch (err) {
            if (err instanceof UserError) throw new HttpError(400, err.message, err.field ? { field: err.field } : undefined);
            throw err;
        }
        db.prepare('UPDATE users SET guardian_id = ? WHERE id = ?').run(guardian.id, user.id);
        guided.reload();

        const { code, expiresAt } = guided.issueCode(user.id);
        audit(session, 'guided.create', user.username, `guardian ${body.guardian}`);
        log.info({ evt: 'guided.created', by: session.username, user: user.username }, `${session.username} made a guided account`);
        json(201, {
            account: { id: user.id, username: user.username, displayName: user.displayName },
            link: linkFor(req, code), code: displayCode(code), expiresAt,
        });
    }, { maxBytes: 2_000 });

    // A new link: the old unused one stops working.
    admin('POST', '/api/admin/guided/:id/link', ({ req, params, session, json }) => {
        const row = ward(params.id);
        const { code, expiresAt } = guided.issueCode(row.id);
        audit(session, 'guided.link', getUserById(db, row.id)?.username ?? row.id);
        json(200, { link: linkFor(req, code), code: displayCode(code), expiresAt });
    });

    // Sign the account out everywhere: a lost phone. Its push subscriptions go with the
    // sessions (foreign key), so the lost phone also stops ringing.
    admin('POST', '/api/admin/guided/:id/sign-out', ({ params, session, json }) => {
        const row = ward(params.id);
        const removed = revokeAllForUser(db, row.id);
        dropSockets(row.id);
        audit(session, 'guided.sign_out', getUserById(db, row.id)?.username ?? row.id);
        json(200, { ok: true, removed });
    });

    admin('DELETE', '/api/admin/guided/:id', ({ params, session, json }) => {
        const row = ward(params.id);
        const name = getUserById(db, row.id)?.username ?? row.id;
        dropSockets(row.id);
        db.prepare('DELETE FROM users WHERE id = ?').run(row.id);
        guided.reload();
        audit(session, 'guided.delete', name);
        json(200, { ok: true });
    });

    // ── the setup link ───────────────────────────────────────────────────────

    const throttle = async (ip) => {
        try {
            await codeLimiter.consume(ip || 'unknown');
        } catch {
            throw new HttpError(429, 'Too many tries. Wait a few minutes and try again.');
        }
    };

    // Would this code work? Asked by the install page in Safari, which must NOT spend it:
    // a home-screen app on iOS has its own storage, separate from Safari's, so a session
    // made in Safari would be stranded there. The installed app spends it.
    router.register('core', 'POST', '/api/guided/check', async ({ body, ip, json }) => {
        await throttle(ip);
        const found = guided.peekCode(body?.code);
        json(200, found ? { ok: true, guardian: found.guardianName } : { ok: false });
    }, { auth: 'none', maxBytes: 500 });

    router.register('core', 'POST', '/api/guided/redeem', async ({ req, body, ip, json }) => {
        await throttle(ip);
        const userId = guided.redeemCode(body?.code);
        if (!userId) throw new HttpError(400, 'That link has been used or has expired. Ask for a new one.');
        const token = auth.issue(userId, 'client', req.headers['user-agent']);
        const user = getUserById(db, userId);
        const guardian = getUserById(db, guided.guardianOf(userId));
        log.info({ evt: 'guided.redeemed', user: user.username }, `${user.username} signed in with a setup link`);
        json(200, {
            token,
            user: { id: user.id, username: user.username, displayName: user.displayName, avatar: user.avatar },
            guardian: guardian ? {
                id: guardian.id, username: guardian.username, displayName: guardian.displayName, avatar: guardian.avatar,
            } : null,
        });
    }, { auth: 'none', maxBytes: 500 });

    // Who am I talking to: the app's first question on every open.
    router.register('core', 'GET', '/api/guided/me', ({ session, json }) => {
        const guardianId = guided.guardianOf(session.userId);
        if (!guardianId) throw new HttpError(404, 'This is not a guided account.');
        const g = getUserById(db, guardianId);
        json(200, {
            guardian: { id: g.id, username: g.username, displayName: g.displayName, avatar: g.avatar },
            online: (peers?.forUser?.(g.id) ?? []).length > 0,
        });
    });

    // ── the phone app ────────────────────────────────────────────────────────

    const root = config.guidedWebDir ? path.resolve(config.guidedWebDir) : null;
    const serve = (relative, res) => {
        if (!root) throw new HttpError(404, 'Not found.');
        const file = path.resolve(root, relative);
        if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(403, 'Forbidden.');
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found.');
        const ext = path.extname(file);
        const hashed = relative.startsWith('assets' + path.sep) || relative.startsWith('assets/');
        res.writeHead(200, {
            'Content-Type': TYPES[ext] ?? 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': CSP,
            'Referrer-Policy': 'no-referrer',
            // Microphone and camera for calls; nothing else this page needs.
            'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=()',
            // Vite's hashed assets never change under one name; everything else (the shell,
            // the service worker, the manifest) must be re-checked, or an update never lands.
            'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
            ...(relative === 'sw.js' ? { 'Service-Worker-Allowed': `${GUIDED_PATH}/` } : {}),
        });
        fs.createReadStream(file).pipe(res);
    };

    if (root && !fs.existsSync(path.join(root, 'index.html'))) {
        log.warn({ evt: 'guided.web_missing', root }, `WEAVE_GUIDED_WEB_DIR has no index.html; ${GUIDED_PATH}/ will 404`);
    }

    // One route for both spellings: the router matches `/sis` with or without the slash.
    // Without it, every relative asset path in the app would resolve from the wrong place.
    router.register('core', 'GET', GUIDED_PATH, ({ req, res }) => {
        if (req.url.split('?')[0].endsWith('/')) return serve('index.html', res);
        res.writeHead(301, { Location: `${GUIDED_PATH}/` });
        res.end();
    }, { auth: 'none' });
    router.register('core', 'GET', `${GUIDED_PATH}/:file`, ({ params, res }) => serve(params.file, res), { auth: 'none' });
    router.register('core', 'GET', `${GUIDED_PATH}/:dir/:file`, ({ params, res }) =>
        serve(path.join(params.dir, params.file), res), { auth: 'none' });
}
