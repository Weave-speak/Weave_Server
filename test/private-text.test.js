// Unsaved text in private rooms, and the public online list.
//
// Both are switches that loosen something the server otherwise keeps to itself, so what is
// tested is the edge of each: off means exactly as before, on means no further than it says.
// For private text that is two properties. Only members ever receive a frame, and nothing
// said is written down.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import { freePort, startWithRetry } from './helpers.js';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function launch() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-privtext-'));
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
        };
    });

    const base = `http://127.0.0.1:${httpPort}`;
    const call = async (method, url, { body, token, raw } = {}) => {
        const res = await fetch(base + url, {
            method,
            headers: {
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(raw ? { 'Content-Type': 'image/png' } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: raw ?? (body ? JSON.stringify(body) : undefined),
        });
        const text = await res.text();
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
        return { status: res.status, body: parsed, type: res.headers.get('content-type') };
    };

    const code = fs.readFileSync(path.join(dir, 'data', 'setup-token'), 'utf8').trim();
    const admin = await call('POST', '/api/setup', {
        body: { code, username: 'admin', password: 'a-long-enough-password' },
    });
    const mint = async (name) => {
        const invite = await call('POST', '/api/invites', { token: admin.body.token, body: {} });
        const user = await call('POST', '/api/auth/register', {
            body: { inviteCode: invite.body.invite.code, username: name, password: 'a-long-enough-password' },
        });
        assert.equal(user.status, 201);
        return user.body;
    };

    const sockets = [];
    const connect = async (token) => {
        const ws = new WebSocket(`ws://127.0.0.1:${httpPort}`);
        sockets.push(ws);
        const seen = [];
        const waiters = [];
        ws.on('message', (raw) => {
            const msg = JSON.parse(raw);
            seen.push(msg);
            const i = waiters.findIndex((w) => w.type === msg.type);
            if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(msg); }
        });
        const next = (type, ms = 5000) => new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}; saw ${seen.map((m) => m.type)}`)), ms);
            waiters.push({ type, resolve, timer });
        });
        const send = (type, payload = {}) => ws.send(JSON.stringify({ type, ...payload }));
        /** Everything the server had to say before this moment has been said. */
        const settle = async () => { const p = next('pong'); send('ping'); await p; };
        const hello = next('hello');
        await new Promise((r) => ws.once('open', r));
        await hello;
        const joined = next('joined');
        send('join', { token, protocol: 1 });
        await joined;
        return { ws, next, send, settle, seen };
    };

    const set = (body) => call('PUT', '/api/admin/settings', { token: admin.body.token, body });

    return {
        dir, call, mint, connect, set,
        adminToken: admin.body.token,
        stop: () => { sockets.forEach((s) => { try { s.close(); } catch { /* closing */ } }); return app.stop(); },
    };
}

const roomIn = async (h, token, id) =>
    (await h.call('GET', '/api/channels', { token })).body.channels.find((c) => c.id === id);

test('with the setting off, a private room takes no text, even from a member', async (t) => {
    const h = await launch();
    t.after(() => h.stop());
    const kes = await h.mint('kestrel');
    const made = await h.call('POST', '/api/channels', { token: kes.token, body: { name: 'plot', private: true } });
    const room = made.body.channel;
    assert.equal(room.allowText, false);

    const a = await h.connect(kes.token);
    const refused = a.next('error');
    a.send('text-chat:send', { channelId: room.id, body: 'hello?' });
    assert.equal((await refused).code, 'text_not_allowed');
});

test('with it on, members hear each other, nobody else does, and nothing is stored', async (t) => {
    const h = await launch();
    t.after(() => h.stop());
    const [kes, moth, wren] = [await h.mint('kestrel'), await h.mint('moth'), await h.mint('wren')];
    const made = await h.call('POST', '/api/channels', { token: kes.token, body: { name: 'plot', private: true } });
    const id = made.body.channel.id;
    await h.call('POST', `/api/channels/${id}/members`, { token: kes.token, body: { userId: moth.user.id } });

    const [a, b, outsider] = [await h.connect(kes.token), await h.connect(moth.token), await h.connect(wren.token)];

    // Turning it on tells everybody connected, so nobody has to sign in again for it.
    const told = a.next('channels');
    assert.equal((await h.set({ 'core.privateRoomText': true })).status, 200);
    assert.equal((await told).channels.find((c) => c.id === id).allowText, true);
    assert.equal((await roomIn(h, kes.token, id)).allowText, true);
    assert.equal((await roomIn(h, wren.token, id)).allowText, false, 'an outsider is not told there is a conversation');

    const secret = 'the cake is hidden in the shed @wren';
    const heard = b.next('text-chat:message');
    a.send('text-chat:send', { channelId: id, body: secret });
    const { message } = await heard;
    assert.equal(message.body, secret);
    assert.equal(message.unsaved, true, 'clients are told it will not be there later');

    const typed = b.next('text-chat:typing');
    a.send('text-chat:typing', { channelId: id });
    await typed;

    const rolled = b.next('slash-commands:result');
    a.send('slash-commands:run', { channelId: id, command: 'roll', args: ['20'] });
    assert.equal((await rolled).channelId, id);

    // The outsider: cannot speak, and received none of the above.
    for (const [type, payload] of [
        ['text-chat:send', { channelId: id, body: 'let me in' }],
        ['slash-commands:run', { channelId: id, command: 'roll', args: [] }],
    ]) {
        const refused = outsider.next('error');
        outsider.send(type, payload);
        assert.equal((await refused).code, 'not_a_member');
    }
    outsider.send('text-chat:typing', { channelId: id });
    await outsider.settle();
    assert.deepEqual(
        outsider.seen.filter((m) => /^(text-chat|slash-commands):/.test(m.type)), [],
        'not one frame about the conversation reached somebody outside it');

    // Nothing written down: not the message, not the mention, not the words anywhere.
    const history = await h.call('GET', `/api/chat/${id}/messages`, { token: kes.token });
    assert.deepEqual(history.body.messages, []);
    const db = new Database(path.join(h.dir, 'data', 'weave.db'), { readonly: true });
    t.after(() => db.close());
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    for (const { name } of tables) {
        const rows = JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all());
        assert.ok(!rows.includes('hidden in the shed'), `the words are in ${name}`);
    }
    const reads = await h.call('GET', '/api/chat/reads', { token: kes.token });
    assert.ok(!reads.body.channels.some((c) => c.channelId === id), 'no unread count for something unsaved');

    // Public chat is untouched by any of it.
    const pub = (await h.call('GET', '/api/channels', { token: kes.token })).body.channels.find((c) => !c.private && c.allowText);
    const open = outsider.next('text-chat:message');
    a.send('text-chat:send', { channelId: pub.id, body: 'morning all' });
    const said = (await open).message;
    assert.equal(said.unsaved, undefined);
    assert.equal((await h.call('GET', `/api/chat/${pub.id}/messages`, { token: wren.token })).body.messages.length, 1);

    // And off again means off at once.
    await h.set({ 'core.privateRoomText': false });
    const closed = a.next('error');
    a.send('text-chat:send', { channelId: id, body: 'still there?' });
    assert.equal((await closed).code, 'text_not_allowed');
});

test('an administrator cannot turn text on for a private room by editing it', async (t) => {
    const h = await launch();
    t.after(() => h.stop());
    const kes = await h.mint('kestrel');
    const made = await h.call('POST', '/api/channels', { token: kes.token, body: { name: 'plot', private: true } });
    const edited = await h.call('PUT', `/api/channels/${made.body.channel.id}`, {
        token: h.adminToken, body: { allowText: true },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.channel.allowText, false);
});

test('the online list is not there until it is switched on', async (t) => {
    const h = await launch();
    t.after(() => h.stop());
    const kes = await h.mint('kestrel');
    await h.connect(kes.token);
    assert.equal((await h.call('GET', '/api/online')).status, 404);
    assert.ok(!(await h.call('GET', '/api/server-info')).body.features.includes('online.public'));
});

test('the online list names who is here, shows only their pictures, and nothing else', async (t) => {
    const h = await launch();
    t.after(() => h.stop());
    const kes = await h.mint('kestrel');
    const moth = await h.mint('moth');
    const picture = await h.call('POST', '/api/me/avatar', { token: kes.token, raw: PNG });
    const away = await h.call('POST', '/api/me/avatar', { token: moth.token, raw: PNG });
    assert.equal(picture.status, 201, JSON.stringify(picture.body));

    // A guided account is reachable by one person, so a page for strangers never names it.
    const guided = await h.call('POST', '/api/admin/guided', {
        token: h.adminToken, body: { username: 'little-one', displayName: 'Little One', guardian: 'kestrel' },
    });

    assert.equal(guided.status, 201, JSON.stringify(guided.body));
    const ward = await h.call('POST', '/api/guided/redeem', { body: { code: guided.body.code } });
    await h.connect(ward.body.token);

    await h.set({ 'core.publicOnlineList': true });
    assert.ok((await h.call('GET', '/api/server-info')).body.features.includes('online.public'));

    // Twice, on two devices: one person.
    await h.connect(kes.token);
    await h.connect(kes.token);

    const list = await h.call('GET', '/api/online');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, {
        users: [{ displayName: 'kestrel', avatarUrl: `/api/online/avatars/${picture.body.avatar}` }],
    }, 'a name and a picture, once, and nobody who is away');

    const shown = await h.call('GET', `/api/online/avatars/${picture.body.avatar}`);
    assert.equal(shown.status, 200);
    assert.equal(shown.type, 'image/png');
    assert.equal((await h.call('GET', `/api/online/avatars/${away.body.avatar}`)).status, 404,
        'a picture of somebody who is not online is not public');
    assert.equal((await h.call('GET', `/api/avatars/${picture.body.avatar}`)).status, 401,
        'the ordinary picture route still wants a sign-in');

    await h.set({ 'core.publicOnlineList': false });
    assert.equal((await h.call('GET', '/api/online')).status, 404);
    assert.equal((await h.call('GET', `/api/online/avatars/${picture.body.avatar}`)).status, 404);
});
