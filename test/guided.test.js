// Guided accounts: one person, one conversation, invisible to everyone else.
//
// The promise is made to a parent about a child, so every boundary is tested from BOTH
// sides: what the guided account cannot reach, and what nobody but its guardian can learn
// about it. Against a running server over real sockets, because the restriction lives at the
// HTTP and socket boundaries and a test that called the policy directly would not notice a
// boundary that forgot to ask it. The policy's own edge cases (codes, expiry, the shapes a
// roster frame takes) are checked directly at the end, and the DM module's additions through
// the module harness.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import Database from 'better-sqlite3';
import { freePort, startWithRetry } from './helpers.js';
import { moduleHarness, quiet } from './module-harness.js';
import { migrateCore } from '../src/db/index.js';
import { createGuided, normaliseCode, SETUP_TTL_MS, canTalk } from '../src/core/guided/index.js';

async function launch(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-guided-'));
    const web = path.join(dir, 'web');
    fs.mkdirSync(path.join(web, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>sis</title>');
    fs.writeFileSync(path.join(web, 'sw.js'), '// sw');
    fs.writeFileSync(path.join(web, 'assets', 'app-abc.js'), '// app');
    let httpPort;

    const app = await startWithRetry(async () => {
        httpPort = await freePort();
        return {
            WEAVE_HTTP_PORT: String(httpPort),
            WEAVE_HTTP_BIND: '127.0.0.1',
            WEAVE_MEDIA_PORT: String(await freePort()),
            WEAVE_ANNOUNCED_ADDRESS: '127.0.0.1',
            WEAVE_DATA_DIR: path.join(dir, 'data'),
            WEAVE_LOG_DIR: path.join(dir, 'logs'),
            WEAVE_LOG_LEVEL: 'silent',
            WEAVE_GUIDED_WEB_DIR: web,
        };
    });

    const base = `http://127.0.0.1:${httpPort}`;
    const call = async (method, url, { body, token } = {}) => {
        const res = await fetch(base + url, {
            method,
            redirect: 'manual',
            headers: {
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
        return { status: res.status, body: parsed, headers: res.headers };
    };

    const code = fs.readFileSync(path.join(dir, 'data', 'setup-token'), 'utf8').trim();
    const admin = await call('POST', '/api/setup', {
        body: { code, username: 'admin', password: 'a-long-enough-password' },
    });
    assert.equal(admin.status, 201);

    const mint = async (name) => {
        const invite = await call('POST', '/api/invites', { token: admin.body.token, body: {} });
        const user = await call('POST', '/api/auth/register', {
            body: { inviteCode: invite.body.invite.code, username: name, password: 'a-long-enough-password' },
        });
        assert.equal(user.status, 201, JSON.stringify(user.body));
        return user.body;
    };

    const sockets = [];
    const connect = async (token, extra = {}) => {
        const ws = new WebSocket(`ws://127.0.0.1:${httpPort}`);
        sockets.push(ws);
        const inbox = [];
        const waiters = [];
        ws.on('message', (raw) => {
            const msg = JSON.parse(raw);
            const i = waiters.findIndex((w) => w.type === msg.type);
            if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(msg); }
            else inbox.push(msg);
        });
        const expect = (type, ms = 5000) => {
            const found = inbox.findIndex((m) => m.type === type);
            if (found >= 0) return Promise.resolve(inbox.splice(found, 1)[0]);
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}; saw ${inbox.map((m) => m.type)}`)), ms);
                waiters.push({ type, resolve, timer });
            });
        };
        await new Promise((r) => ws.once('open', r));
        await expect('hello');
        ws.send(JSON.stringify({ type: 'join', token, protocol: 1, ...extra }));
        const joined = await expect('joined');
        return {
            ws, expect, joined, inbox,
            send: (type, payload = {}) => ws.send(JSON.stringify({ type, ...payload })),
            /** Everything received so far, after letting the server finish talking. */
            settle: (ms = 400) => new Promise((r) => setTimeout(() => r(inbox), ms)),
        };
    };

    // The cast: a guardian, a stranger, and the guided account made for the guardian.
    const guardian = await mint('guardian');
    const stranger = await mint('stranger');
    const made = await call('POST', '/api/admin/guided', {
        token: admin.body.token,
        body: { guardian: 'guardian', username: 'sis', displayName: 'Sis' },
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const h = {
        app, call, connect, base, admin: admin.body, guardian, stranger, made: made.body,
        stop: () => { sockets.forEach((s) => { try { s.close(); } catch { /* closing */ } }); return app.stop(); },
    };
    t.after(() => h.stop());
    return h;
}

const codeOf = (link) => new URL(link).hash.replace('#setup=', '');

async function signInSis(h) {
    const res = await h.call('POST', '/api/guided/redeem', { body: { code: codeOf(h.made.link) } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
}

test('a setup link can be checked without spending it, then signs in exactly once', async (t) => {
    const h = await launch(t);
    assert.match(h.made.link, /\/sis\/#setup=[0-9A-Z]{10}$/);
    assert.match(h.made.code, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);

    const checked = await h.call('POST', '/api/guided/check', { body: { code: h.made.code.toLowerCase() } });
    assert.deepEqual(checked.body, { ok: true, guardian: 'guardian' }, 'typed back with a dash, in lower case');
    const again = await h.call('POST', '/api/guided/check', { body: { code: codeOf(h.made.link) } });
    assert.equal(again.body.ok, true, 'checking did not spend it');

    const sis = await signInSis(h);
    assert.equal(sis.user.username, 'sis');
    assert.equal(sis.guardian.id, h.guardian.user.id);

    const twice = await h.call('POST', '/api/guided/redeem', { body: { code: codeOf(h.made.link) } });
    assert.equal(twice.status, 400, 'single use');
    const spent = await h.call('POST', '/api/guided/check', { body: { code: codeOf(h.made.link) } });
    assert.deepEqual(spent.body, { ok: false });
});

test('a new link replaces the old one, and only an administrator can make either', async (t) => {
    const h = await launch(t);
    const id = h.made.account.id;
    const notAdmin = await h.call('POST', `/api/admin/guided/${id}/link`, { token: h.guardian.token });
    assert.equal(notAdmin.status, 403);

    const fresh = await h.call('POST', `/api/admin/guided/${id}/link`, { token: h.admin.token });
    assert.equal(fresh.status, 200);
    const old = await h.call('POST', '/api/guided/check', { body: { code: codeOf(h.made.link) } });
    assert.equal(old.body.ok, false, 'the old link stopped working');
    const now = await h.call('POST', '/api/guided/redeem', { body: { code: codeOf(fresh.body.link) } });
    assert.equal(now.status, 200);
});

test('a guided account reaches its guardian and no other route or person', async (t) => {
    const h = await launch(t);
    const sis = await signInSis(h);
    const as = (method, url, body) => h.call(method, url, { token: sis.token, body });

    for (const [method, url] of [
        ['GET', '/api/channels'],
        ['GET', '/api/users'],
        ['GET', '/api/invites'],
        ['GET', '/api/bubbles'],
        ['GET', `/api/admin/guided`],
    ]) {
        const res = await as(method, url);
        assert.ok([403, 404].includes(res.status), `${method} ${url} answered ${res.status}`);
        assert.ok(!Array.isArray(res.body?.channels) && !Array.isArray(res.body?.users), `${url} leaked a list`);
    }

    assert.equal((await as('GET', `/api/users/${h.stranger.user.id}`)).status, 404, 'a stranger is nobody');
    assert.equal((await as('GET', `/api/users/${h.guardian.user.id}`)).status, 200, 'the guardian is somebody');
    assert.equal((await as('POST', '/api/dm/threads', { userId: h.stranger.user.id })).status, 404);

    const thread = await as('POST', '/api/dm/threads', { userId: h.guardian.user.id });
    assert.equal(thread.status, 201);
    const threads = await as('GET', '/api/dm/threads');
    assert.deepEqual(threads.body.threads.map((x) => x.other.id), [h.guardian.user.id]);

    const me = await as('GET', '/api/guided/me');
    assert.equal(me.body.guardian.id, h.guardian.user.id);
});

test('nobody but the guardian can see the guided account or start a conversation with it', async (t) => {
    const h = await launch(t);
    const sisId = h.made.account.id;

    const listed = await h.call('GET', '/api/users', { token: h.stranger.token });
    assert.ok(!listed.body.users.some((u) => u.id === sisId), 'not in a stranger\'s member list');
    assert.equal((await h.call('GET', `/api/users/${sisId}`, { token: h.stranger.token })).status, 404);
    const dm = await h.call('POST', '/api/dm/threads', { token: h.stranger.token, body: { userId: sisId } });
    assert.equal(dm.status, 404, 'a stranger cannot open a conversation with her');

    const mine = await h.call('GET', '/api/users', { token: h.guardian.token });
    assert.ok(mine.body.users.some((u) => u.id === sisId), 'her guardian sees her');
    const ok = await h.call('POST', '/api/dm/threads', { token: h.guardian.token, body: { userId: sisId } });
    assert.equal(ok.status, 201);
});

test('on the socket: she stands nowhere, sees only her guardian, and strangers never see her', async (t) => {
    const h = await launch(t);
    const sis = await signInSis(h);

    const guardian = await h.connect(h.guardian.token);
    const stranger = await h.connect(h.stranger.token);
    const her = await h.connect(sis.token);

    assert.equal(her.joined.channel, null, 'not dropped into the default room');
    assert.deepEqual(her.joined.peers.map((p) => p.userId), [h.guardian.user.id], 'only her guardian is online, as far as she knows');

    const toGuardian = await guardian.settle();
    assert.ok(toGuardian.some((m) => m.type === 'peer_joined' && m.peer.userId === h.made.account.id),
        'her guardian sees her arrive');
    const seenByStranger = await stranger.settle();
    assert.ok(!seenByStranger.some((m) => m.peer?.userId === h.made.account.id || m.userId === h.made.account.id),
        'a stranger hears nothing about her');

    // A stranger arriving after her finds a roster without her in it.
    const late = await h.connect(h.stranger.token);
    assert.ok(!late.joined.peers.some((p) => p.userId === h.made.account.id));

    // And she hears nothing of the stranger's arrival either.
    const heard = await her.settle();
    assert.ok(!heard.some((m) => m.peer?.userId === h.stranger.user.id || m.userId === h.stranger.user.id));

    // Leaving: her guardian is told, the stranger is not.
    her.ws.close(4000);
    const left = await guardian.settle(800);
    assert.ok(left.some((m) => m.type === 'peer_left' && m.userId === h.made.account.id), 'her guardian sees her go');
    const after = await stranger.settle();
    assert.ok(!after.some((m) => m.type === 'peer_left' && m.userId === h.made.account.id));
});

test('on the socket: she can send what a DM needs and nothing else', async (t) => {
    const h = await launch(t);
    const sis = await signInSis(h);
    const her = await h.connect(sis.token);

    her.send('text-chat:send', { channelId: 'anything', body: 'hello everyone' });
    assert.equal((await her.expect('error')).code, 'forbidden', 'channel chat refused');

    const channels = await h.call('GET', '/api/channels', { token: h.admin.token });
    const general = channels.body.channels[0];
    her.send('move', { channelId: general.id });
    const refused = await her.expect('error');
    assert.equal(refused.code, 'no_channel', 'answered as though the room did not exist');
    assert.ok(!refused.message.includes(general.name), 'and without naming it');

    // The conversation itself works, both ways.
    const thread = await h.call('POST', '/api/dm/threads', { token: sis.token, body: { userId: h.guardian.user.id } });
    const guardian = await h.connect(h.guardian.token);
    her.send('dm:send', { threadId: thread.body.thread.id, body: 'hi!' });
    assert.ok(await her.expect('dm:accepted'));
    const got = await guardian.expect('dm:message');
    assert.equal(got.message.body, 'hi!');
});

test('the phone app is served from /sis/, with its service worker allowed to cover it', async (t) => {
    const h = await launch(t);
    const bare = await h.call('GET', '/sis');
    assert.equal(bare.status, 301);
    assert.equal(bare.headers.get('location'), '/sis/');

    const shell = await h.call('GET', '/sis/');
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-type'), /text\/html/);
    assert.match(shell.headers.get('content-security-policy'), /frame-ancestors 'none'/);

    const sw = await h.call('GET', '/sis/sw.js');
    assert.equal(sw.headers.get('service-worker-allowed'), '/sis/');
    assert.equal(sw.headers.get('cache-control'), 'no-cache');

    const asset = await h.call('GET', '/sis/assets/app-abc.js');
    assert.match(asset.headers.get('cache-control'), /immutable/);
    assert.equal((await h.call('GET', '/sis/..%2F..%2Fdata%2Fweave.db')).status >= 400, true, 'contained');
});

/* ── the policy, directly ───────────────────────────────────────────────────── */

function policyDb() {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrateCore(db, quiet);
    const add = db.prepare(`INSERT INTO users (id, username, username_lower, display_name, password_hash, guardian_id)
                            VALUES (?, ?, ?, ?, 'x', ?)`);
    add.run('g', 'g', 'g', 'G', null);
    add.run('s', 's', 's', 'S', null);
    add.run('w', 'w', 'w', 'W', 'g');
    return db;
}

test('the outbound mask recognises every shape a roster frame takes', () => {
    const guided = createGuided({ db: policyDb() });
    const ward = { userId: 'w' };
    const stranger = { userId: 's' };

    // What a stranger may learn about the ward: nothing, in any shape.
    assert.equal(guided.outbound('s', 'peer_joined', { peer: ward }), null);
    assert.equal(guided.outbound('s', 'peer_left', { cid: 'c', userId: 'w' }), null);
    assert.equal(guided.outbound('s', 'peer_profile_changed', { userId: 'w', displayName: 'W' }), null);
    assert.deepEqual(guided.outbound('s', 'joined', { peers: [ward, stranger] }).peers, [stranger]);

    // What the ward may receive: its guardian, its DMs, and no module's frames but those.
    assert.ok(guided.outbound('w', 'peer_joined', { peer: { userId: 'g' } }));
    assert.equal(guided.outbound('w', 'peer_joined', { peer: stranger }), null);
    assert.equal(guided.outbound('w', 'text-chat:message', { message: {} }), null);
    assert.equal(guided.outbound('w', 'bubbles:new', {}), null);
    assert.equal(guided.outbound('w', 'channels', { channels: [] }), null);
    assert.ok(guided.outbound('w', 'dm:message', { message: {} }));
    assert.ok(guided.outbound('w', 'producer_new', { producerId: 'p' }));

    // Everyone else, with each other, is untouched — the same object, not a copy.
    const frame = { peers: [stranger, { userId: 'g' }] };
    assert.equal(guided.outbound('g', 'joined', frame), frame);
});

test('with no guided accounts the mask hands every payload straight back', () => {
    const db = new Database(':memory:');
    migrateCore(db, quiet);
    const guided = createGuided({ db });
    const frame = { peer: { userId: 'anyone' } };
    assert.equal(guided.outbound('x', 'peer_joined', frame), frame);
    assert.equal(guided.outbound('x', 'text-chat:message', frame), frame);
});

test('setup codes: normalised as typed, single use, dead after a week', () => {
    const db = policyDb();
    const guided = createGuided({ db });
    const t0 = Date.UTC(2026, 11, 14);

    assert.equal(normaliseCode('abcde-fghjk'), 'ABCDEFGHJK');
    assert.equal(normaliseCode('o1l1i'), null, 'too short');
    assert.equal(normaliseCode('OOOOO-LLLLL'), '0000011111', 'look-alike letters read as digits');
    assert.equal(normaliseCode('ABCDE-FGHJU'), null, 'U is not in the alphabet');

    const { code } = guided.issueCode('w', t0);
    assert.ok(guided.peekCode(code, t0 + SETUP_TTL_MS - 1));
    assert.equal(guided.peekCode(code, t0 + SETUP_TTL_MS + 1), null, 'expired');
    assert.equal(guided.redeemCode(code, t0 + 1), 'w');
    assert.equal(guided.redeemCode(code, t0 + 2), null, 'single use');

    // A code for an account that is no longer guided signs nobody in.
    const second = guided.issueCode('w', t0);
    db.prepare('UPDATE users SET guardian_id = NULL WHERE id = ?').run('w');
    assert.equal(guided.redeemCode(second.code, t0 + 1), null);
});

test('canTalk: a guided account and its guardian, and nobody else across that line', () => {
    const db = policyDb();
    assert.equal(canTalk(db, 'w', 'g'), true);
    assert.equal(canTalk(db, 'g', 'w'), true);
    assert.equal(canTalk(db, 'w', 's'), false);
    assert.equal(canTalk(db, 's', 'w'), false);
    assert.equal(canTalk(db, 's', 'g'), true, 'everyone else is unaffected');
});

/* ── the DM module's part ───────────────────────────────────────────────────── */

test('a DM reaches the recipient\'s phone by push, and a stranger cannot reach a guided account', async (t) => {
    const h = await moduleHarness('dm');
    t.after(() => h.stop());
    h.db.prepare('UPDATE users SET guardian_id = ? WHERE id = ?').run('u-ana', 'u-kes');

    const blocked = await h.route('POST', '/api/dm/threads', { userId: 'u-moth', body: { userId: 'u-kes' } });
    assert.equal(blocked.status, 404, 'Moth cannot open a thread with Ana\'s ward');

    const { body } = await h.route('POST', '/api/dm/threads', { userId: 'u-ana', body: { userId: 'u-kes' } });
    const ana = h.connect('u-ana');
    ana.send('dm:send', { threadId: body.thread.id, body: 'dinner is ready' });

    const [push] = h.pushesFor('u-kes');
    assert.equal(push.payload.kind, 'message');
    assert.equal(push.payload.preview, 'dinner is ready');
    assert.equal(push.payload.threadId, body.thread.id);
    assert.deepEqual(push.payload.from, { username: 'ana', displayName: 'Ana' });
    assert.equal(push.opts.urgency, 'high');
    assert.equal(h.pushesFor('u-ana').length, 0, 'never the author');
});

test('a device that arrives while it is being rung hears the ring', async (t) => {
    const h = await moduleHarness('dm');
    t.after(() => h.stop());
    const { body } = await h.route('POST', '/api/dm/threads', { userId: 'u-ana', body: { userId: 'u-kes' } });
    const ana = h.connect('u-ana', h.general.id);
    ana.send('dm:call', { threadId: body.thread.id });

    // Kes's phone opens the app from the push, on a brand-new socket.
    const phone = h.connect('u-kes');
    const [ring] = phone.frames('dm:ring');
    assert.ok(ring, 'the new socket is rung');
    assert.equal(ring.threadId, body.thread.id);

    // A resumed socket never stopped listening, and is not rung twice.
    const resumed = h.connect('u-kes', null, { resumed: true });
    assert.equal(resumed.frames('dm:ring').length, 0);
});
