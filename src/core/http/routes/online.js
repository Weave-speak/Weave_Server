// Who is online, for somebody who has not signed in yet.
//
// A sign-in page can show who is around, which is friendly on a small private server and a
// privacy leak anywhere else: this is the one route that names people to a stranger. So it is
// OFF until an administrator turns it on, and while it is off it is not there at all.
//
// What it gives is the least that makes such a panel: a display name and a picture, for people
// connected right now. No usernames, because those are half of a sign-in; no ids, no rooms,
// no statuses. Guided accounts are never listed — they exist to be reachable by one person.

import { RateLimiterMemory } from 'rate-limiter-flexible';
import { HttpError } from '../server.js';
import { resolveAvatar, sendAvatar } from './profile.js';

export const ONLINE_LIST_SETTING = 'core.publicOnlineList';

/** Long enough that a page full of sign-in screens polling costs one roster walk. */
const CACHE_MS = 3_000;

export function registerOnlineRoutes({ router, db, config, peers, settings }) {
    // A sign-in page polls every few seconds and fetches a handful of pictures once. Counted
    // per address, with room for several people behind one.
    const limiter = new RateLimiterMemory({ points: 240, duration: 60 });

    const open = async (ip) => {
        if (settings.get(ONLINE_LIST_SETTING) !== true) throw new HttpError(404, 'Not found.');
        try {
            await limiter.consume(ip || 'unknown');
        } catch {
            throw new HttpError(429, 'Too many requests. Try again in a minute.');
        }
    };

    const guardianOf = db.prepare('SELECT guardian_id AS guardianId FROM users WHERE id = ?');

    let cached = null;
    function online() {
        if (cached && Date.now() - cached.at < CACHE_MS) return cached.people;
        const byUser = new Map();
        for (const peer of peers.all) {
            // Held for a moment after a dropped socket: still here as far as anybody knows.
            if (byUser.has(peer.userId) || guardianOf.get(peer.userId)?.guardianId) continue;
            byUser.set(peer.userId, {
                displayName: peer.displayName ?? peer.username,
                avatar: peer.avatar ?? null,
            });
        }
        const people = [...byUser.values()]
            .sort((a, b) => a.displayName.localeCompare(b.displayName));
        cached = { at: Date.now(), people };
        return people;
    }

    router.register('core', 'GET', '/api/online', async ({ ip, json }) => {
        await open(ip);
        json(200, {
            users: online().map((p) => ({
                displayName: p.displayName,
                avatarUrl: p.avatar ? `/api/online/avatars/${p.avatar}` : null,
            })),
        });
    }, { auth: 'none' });

    // Only the pictures on the list above, and only while their owner is on it. Anything else
    // is refused exactly as a picture that does not exist. Never cached by the browser: the
    // permission to see it ends when the person leaves or the setting is turned off.
    router.register('core', 'GET', '/api/online/avatars/:id', async ({ ip, params, res }) => {
        await open(ip);
        const listed = online().some((p) => p.avatar === params.id);
        const file = listed ? resolveAvatar(config.avatarsDir, params.id) : null;
        if (!file) throw new HttpError(404, 'No such picture.');
        sendAvatar(res, file, 'no-store');
    }, { auth: 'none' });
}
