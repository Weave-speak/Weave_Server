// Signalling and media negotiation, driven over a real WebSocket against a real
// mediasoup worker.
//
// A genuine two-party call needs browsers and is verified at deploy time. What is
// verified here is everything the server is solely responsible for: that it refuses
// what it should refuse, that ICE offers both transports, and that channel isolation
// holds against a forged message rather than only against a well-behaved client.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { freePort, startWithRetry } from './helpers.js';

/** A tiny client that awaits specific message types, so tests read as a conversation. */
function client(url) {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];

    const deliver = (msg) => {
        const i = waiters.findIndex((w) => w.match(msg));
        if (i >= 0) {
            const [w] = waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(msg);
        } else {
            inbox.push(msg);
        }
    };

    ws.on('message', (raw) => deliver(JSON.parse(raw)));

    return {
        ws,
        open: () => new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); }),
        send: (type, payload = {}) => ws.send(JSON.stringify({ type, ...payload })),
        /** Wait for the next message matching `type` (or a predicate). */
        expect(type, timeoutMs = 5000) {
            const match = typeof type === 'function' ? type : (m) => m.type === type;
            const found = inbox.findIndex(match);
            if (found >= 0) return Promise.resolve(inbox.splice(found, 1)[0]);

            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(`Timed out waiting for "${type}". Saw: ${inbox.map((m) => m.type).join(', ') || '(nothing)'}`));
                }, timeoutMs);
                waiters.push({ match, resolve, timer });
            });
        },
        close: () => ws.close(),
        /** Everything received and not yet awaited, for asserting that nothing happened. */
        get inbox() { return inbox; },
    };
}

async function launch() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-sig-'));
    let httpPort;
    let mediaPort;

    const app = await startWithRetry(async () => {
        httpPort = await freePort();
        mediaPort = await freePort();
        return {
            WEAVE_HTTP_PORT: String(httpPort),
            WEAVE_HTTP_BIND: '127.0.0.1',
            WEAVE_MEDIA_PORT: String(mediaPort),
            WEAVE_ANNOUNCED_ADDRESS: '127.0.0.1',
            WEAVE_DATA_DIR: path.join(dir, 'data'),
            WEAVE_LOG_DIR: path.join(dir, 'logs'),
            WEAVE_LOG_LEVEL: 'silent',
        };
    });

    const base = `http://127.0.0.1:${httpPort}`;
    const wsUrl = `ws://127.0.0.1:${httpPort}`;

    const call = async (method, url, { body, token } = {}) => {
        const res = await fetch(base + url, {
            method,
            headers: {
                ...(body ? { 'Content-Type': 'application/json' } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    const setupCode = fs.readFileSync(path.join(dir, 'data', 'setup-token'), 'utf8').trim();
    const admin = await call('POST', '/api/setup', {
        body: {
            code: setupCode,
            username: 'admin',
            password: 'a-long-enough-password',
            recoveryPhrase: 'three brass hinges on a door',
        },
    });
    assert.equal(admin.status, 201, JSON.stringify(admin.body));

    const channels = (await call('GET', '/api/channels', { token: admin.body.token })).body.channels;

    /** Make a second account so two peers can be tested against each other. */
    const makeMember = async (username) => {
        const invite = await call('POST', '/api/invites', { token: admin.body.token, body: { maxUses: 1 } });
        const reg = await call('POST', '/api/auth/register', {
            body: { inviteCode: invite.body.invite.code, username, password: 'another-long-password' },
        });
        assert.equal(reg.status, 201, JSON.stringify(reg.body));
        return reg.body.token;
    };

    const sockets = [];
    const connect = async () => {
        const c = client(wsUrl);
        await c.open();
        sockets.push(c);
        return c;
    };

    return {
        app, call, connect, channels, makeMember,
        adminToken: admin.body.token,
        cleanup: async () => {
            for (const c of sockets) { try { c.close(); } catch { /* already gone */ } }
            await app.stop('test');
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

/** Join and return the `joined` payload. */
async function join(c, token, channelId) {
    await c.expect('hello');
    c.send('join', { token, channelId, protocol: { min: 1, max: 1 } });
    return c.expect('joined');
}

test('a new connection is greeted with a quotable correlation id', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    const hello = await c.expect('hello');

    // Six Crockford characters — no I, L, O or U, so it survives being read aloud.
    assert.match(hello.cid, /^[0-9A-HJKMNP-TV-Z]{6}$/);
});

test('an unknown message type is refused explicitly, not silently dropped', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await c.expect('hello');
    c.send('nonsense');

    const err = await c.expect('error');
    assert.equal(err.code, 'unknown_type');
    // The hint matters: when a module is disabled this is how a client learns the
    // feature is unavailable rather than broken.
    assert.match(err.detail.hint, /disabled/);
});

test('signalling is refused before joining', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await c.expect('hello');
    c.send('createTransport', { direction: 'send' });

    assert.equal((await c.expect('error')).code, 'unauthenticated');
});

test('joining with a bad token is refused', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await c.expect('hello');
    c.send('join', { token: 'not-a-real-token', protocol: { min: 1, max: 1 } });

    assert.equal((await c.expect('error')).code, 'unauthenticated');
});

test('joining succeeds and returns what a client needs to start', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    const joined = await join(c, h.adminToken);

    assert.equal(joined.protocol, 1);
    assert.equal(joined.self.username, 'admin');
    assert.ok(joined.channel.id, 'landed in a channel');
    assert.ok(Array.isArray(joined.peers), 'told who else is here');

    // Without RTP capabilities the client cannot decide what it is able to send.
    const codecs = joined.rtpCapabilities.codecs.map((x) => x.mimeType);
    assert.ok(codecs.includes('audio/opus'));
    assert.ok(codecs.some((m) => m === 'video/H264'), 'H264 offered for hardware encode');
});

test('a client from the future is told which side is too old', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await c.expect('hello');
    c.send('join', { token: h.adminToken, protocol: { min: 99, max: 99 } });

    const err = await c.expect('error');
    assert.equal(err.code, 'protocol_mismatch');
    // Range negotiation, and the message says who should update rather than just
    // "mismatch" with no numbers.
    assert.match(err.message, /server is too old/i);
    assert.equal(err.detail.serverMax, 1);
});

test('a transport offers both UDP and TCP candidates on one port', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await join(c, h.adminToken);
    c.send('createTransport', { direction: 'send' });

    const created = await c.expect('transportCreated');
    const protocols = new Set(created.iceCandidates.map((x) => x.protocol));

    // enableTcp defaults to false in mediasoup, which left the previous server with no
    // path at all for anyone on a UDP-blocking network.
    assert.ok(protocols.has('udp'), 'UDP offered');
    assert.ok(protocols.has('tcp'), 'TCP fallback offered');

    const ports = new Set(created.iceCandidates.map((x) => x.port));
    assert.equal(ports.size, 1, 'one port for everything — one firewall rule');
});

test('asking for a transport again REPLACES it, so a client can rebuild its media path', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await join(c, h.adminToken);
    c.send('createTransport', { direction: 'send' });
    const first = await c.expect('transportCreated');

    // This used to answer 'transport_exists', which was a real outage: a client closes
    // its own transports whenever it rebuilds after an ICE failure, and the server's map
    // entry was never deleted — so every attempt afterwards was refused for as long as
    // the peer stayed in the room. Two people would sit in a channel unable to hear each
    // other while the server looked perfectly healthy. A client only asks when it has no
    // usable transport, so the request is honoured and a fresh one replaces the old.
    c.send('createTransport', { direction: 'send' });
    const second = await c.expect('transportCreated');
    assert.notEqual(second.id, first.id, 'a genuinely new transport, not the old one echoed back');
});

test('a rebuilt recv transport can still consume — the "we cannot hear each other" case', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    // Someone to listen to.
    const speaker = await h.connect();
    const speakerJoined = await join(speaker, h.adminToken);
    speaker.send('createTransport', { direction: 'send' });
    await speaker.expect('transportCreated');

    const memberToken = await h.makeMember('listener');
    const listener = await h.connect();
    await join(listener, memberToken);

    // The listener builds a recv transport, then rebuilds it — exactly what the client
    // does after a recovery cycle. Consuming has to keep working across that.
    listener.send('createTransport', { direction: 'recv' });
    await listener.expect('transportCreated');
    listener.send('createTransport', { direction: 'recv' });
    await listener.expect('transportCreated');

    // The consume is refused for a reason about the SPEAKER (they are not sending),
    // never 'no_transport' — which is what a stale, unusable slot would have produced.
    listener.send('consume', {
        cid: speakerJoined.self.cid,
        slot: 'audio',
        rtpCapabilities: { codecs: [], headerExtensions: [] },
    });
    const reply = await listener.expect('error');
    assert.equal(reply.code, 'no_producer',
        'the rebuilt transport is usable; the only thing missing is the producer');
    // And it says WHICH stream it refused. A client asks for a share's picture and its audio
    // at once; a refusal that names nothing was taken by the wrong waiter, and a share with
    // no audio then never showed its picture.
    assert.deepEqual(reply.detail, { for: 'consume', cid: speakerJoined.self.cid, slot: 'audio' });
});

test('peers in a channel are told when someone joins and leaves', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const a = await h.connect();
    await join(a, h.adminToken);

    const memberToken = await h.makeMember('second');
    const b = await h.connect();
    await join(b, memberToken);

    const arrived = await a.expect('peer_joined');
    assert.equal(arrived.peer.username, 'second');

    b.close();
    const left = await a.expect('peer_left');
    assert.equal(left.userId, arrived.peer.userId);
});

test('consuming across channels is refused, not trusted', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const general = h.channels.find((x) => x.isDefault);
    const away = h.channels.find((x) => x.kind === 'afk');

    const a = await h.connect();
    await join(a, h.adminToken, general.id);

    const memberToken = await h.makeMember('elsewhere');
    const b = await h.connect();
    const bJoined = await join(b, memberToken, away.id);

    await a.send('createTransport', { direction: 'recv' });
    await a.expect('transportCreated');

    // A forged cid must not grant access to media from a room you are not in.
    a.send('consume', { cid: bJoined.self.cid, slot: 'audio', rtpCapabilities: { codecs: [], headerExtensions: [] } });

    assert.equal((await a.expect('error')).code, 'wrong_channel');
});

test('a peer cannot consume its own stream', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const a = await h.connect();
    const joined = await join(a, h.adminToken);
    await a.send('createTransport', { direction: 'recv' });
    await a.expect('transportCreated');

    // Asking to consume your OWN cid is refused outright, before any producer lookup: hearing
    // your own share played back is a feedback loop, and a screen-audio capture that re-plays
    // itself feeds what it just captured. The server owns this, whatever a client asks for.
    a.send('consume', { cid: joined.self.cid, slot: 'audio', rtpCapabilities: { codecs: [], headerExtensions: [] } });
    assert.equal((await a.expect('error')).code, 'self_consume');
});

test('a channel that forbids voice refuses a voice producer server-side', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const away = h.channels.find((x) => x.kind === 'afk');
    assert.equal(away.allowVoice, false);

    const c = await h.connect();
    await join(c, h.adminToken, away.id);
    c.send('createTransport', { direction: 'send' });
    await c.expect('transportCreated');

    // Hiding the mic button is not enough; a modified client must be stopped here.
    c.send('produce', { slot: 'audio', kind: 'audio', rtpParameters: {} });
    assert.equal((await c.expect('error')).code, 'voice_not_allowed');
});

test('an invalid producer slot is refused', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await join(c, h.adminToken);
    c.send('createTransport', { direction: 'send' });
    await c.expect('transportCreated');

    c.send('produce', { slot: 'not-a-slot', kind: 'audio', rtpParameters: {} });
    assert.equal((await c.expect('error')).code, 'bad_slot');
});

test('moving channels reports the new channel and its peers', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const away = h.channels.find((x) => x.kind === 'afk');
    const c = await h.connect();
    await join(c, h.adminToken);

    c.send('move', { channelId: away.id });
    const moved = await c.expect('moved');

    assert.equal(moved.channel.id, away.id);
    assert.ok(moved.rtpCapabilities, 'given capabilities for the new router');
});

test('mute is broadcast, and deafening implies muting', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const a = await h.connect();
    await join(a, h.adminToken);
    const memberToken = await h.makeMember('listener');
    const b = await h.connect();
    await join(b, memberToken);
    await a.expect('peer_joined');

    b.send('setMute', { muted: false, deafened: true });

    const own = await b.expect('muteChanged');
    assert.equal(own.deafened, true);
    // Being audible while hearing nobody would be a strange state to allow.
    assert.equal(own.muted, true);

    const seen = await a.expect('peer_mute_changed');
    assert.equal(seen.deafened, true);
});

test('a flood is cut off rather than served', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await join(c, h.adminToken);

    // The previous server had no WebSocket rate limiting at all.
    for (let i = 0; i < 400; i += 1) c.send('ping', { t: i });

    const err = await c.expect((m) => m.type === 'error' && m.code === 'rate_limited', 8000);
    assert.equal(err.code, 'rate_limited');
});

test('ICE can be restarted in place, without recreating the transport', async (t) => {
    // The cheap rung of the recovery ladder. Users were silently losing one direction of
    // audio — send and receive are separate transports — and the only remedy the client
    // had was a full teardown and rebuild: a new DTLS handshake, new consumers, and a
    // permission-shaped pause. Restarting ICE repairs the path while every producer and
    // consumer on it stays exactly where it is.
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await join(c, h.adminToken);
    c.send('createTransport', { direction: 'send' });
    const created = await c.expect('transportCreated');

    c.send('restartIce', { direction: 'send' });
    const restarted = await c.expect('iceRestarted');

    assert.equal(restarted.direction, 'send');
    assert.equal(restarted.id, created.id, 'the SAME transport — that is the whole point');
    assert.ok(restarted.iceParameters?.usernameFragment, 'fresh credentials to signal onward');
    assert.notEqual(
        restarted.iceParameters.usernameFragment,
        created.iceParameters.usernameFragment,
        'credentials that did not change would restart nothing',
    );
});

test('restarting ICE on a transport that does not exist is an error, not a crash', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    await join(c, h.adminToken);
    c.send('restartIce', { direction: 'recv' });

    assert.equal((await c.expect('error')).code, 'no_transport');
});

test('the heartbeat carries how long that machine has been untouched', async (t) => {
    const h = await launch();
    t.after(() => h.cleanup());

    const c = await h.connect();
    // join() consumes the hello itself.
    const joined = await join(c, h.adminToken, h.channels[0].id);
    const peer = () => h.app.peers.get(joined.self.cid);

    // A browser sends no idleMs at all, and the server must record nothing rather than
    // reading the absence as zero — which would claim permanent activity for every web
    // client and quietly switch the away feature off for them.
    c.send('ping', { t: Date.now() });
    await c.expect('pong');
    assert.equal(peer().idleMs, null, 'silence is not a claim of activity');

    // The desktop shell reports it, and the server keeps the moment it landed alongside.
    // Without the timestamp the figure is unusable: it only describes the past.
    c.send('ping', { t: Date.now(), idleMs: 42_000 });
    await c.expect('pong');
    assert.equal(peer().idleMs, 42_000);
    assert.ok(peer().idleReportedAt > 0, 'a figure is only meaningful with a time attached');

    // This is the one signal a client supplies about ITSELF, so nonsense must not reach
    // the roster. The last good value stands rather than being overwritten with rubbish.
    const before = peer().idleReportedAt;
    for (const bad of ['soon', -1, null, {}]) {
        c.send('ping', { t: Date.now(), idleMs: bad });
        await c.expect('pong');
    }
    assert.equal(peer().idleMs, 42_000, 'the last good value stands');
    assert.equal(peer().idleReportedAt, before);
});

/**
 * The code a socket closes with, listened for FROM THE MOMENT THIS IS CALLED.
 *
 * Call it before the thing that causes the close, not after. A close is an event, not a
 * state: the server shuts a replaced socket as part of handling the resume, and that
 * event can arrive before the test has finished waiting on anything else. Attaching the
 * listener afterwards then waits forever for something that already happened — it hung
 * this whole file for a minute and took the four tests behind it down with it. The limit
 * turns that same mistake into a failure that says what went wrong.
 */
function closeCode(ws, ms = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the socket was never closed')), ms);
        ws.once('close', (code) => { clearTimeout(timer); resolve(code); });
    });
}

/** Come back on a new socket claiming the peer an old one was standing as. */
async function resume(h, token, channelId, key) {
    const c = await h.connect();
    await c.expect('hello');
    c.send('join', { token, channelId, protocol: { min: 1, max: 1 }, resume: key });
    return { c, joined: await c.expect('joined') };
}

test('a reconnection claims the peer it was, rather than standing up a second one', async (t) => {
    // The bug this closes: a client whose line dropped came back as a NEW peer, so the
    // server held two for one account — one of them a zombie with the room's transports,
    // reaped a minute later as a departure. Meanwhile the client, told it had joined,
    // rebuilt its media from nothing and stopped whatever it was sharing.
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    const first = await join(c, h.adminToken, h.channels[0].id);
    assert.ok(first.resumeKey, 'a joined frame says how to come back');

    c.send('createTransport', { direction: 'recv' });
    const transport = await c.expect('transportCreated');

    // The client gave up on that socket a minute ago. The server cannot know — no close
    // frame ever reached it — which is exactly the state the logs were full of.
    const closed = closeCode(c.ws);
    const { c: back, joined } = await resume(h, h.adminToken, h.channels[0].id, first.resumeKey);

    assert.equal(joined.resumed, true);
    assert.equal(joined.self.cid, first.self.cid, 'the same peer, under the same name');
    assert.equal(h.app.peers.count, 1, 'and not a second one beside it');

    // The proof that the media survived: the transport built on the OLD socket is still
    // there to be repaired in place. A rebuilt peer answers 'no_transport' here.
    back.send('restartIce', { direction: 'recv' });
    assert.equal((await back.expect('iceRestarted')).id, transport.id);

    // The socket that was replaced goes at once rather than lingering as a peer nobody
    // is driving until the heartbeat sweep gets to it.
    assert.equal(await closed, 4002);

    assert.notEqual(joined.resumeKey, first.resumeKey, 'and the spent key is not reusable');
});

test('a key that is spent, borrowed or for another room all mean a fresh join', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const c = await h.connect();
    const first = await join(c, h.adminToken, h.channels[0].id);

    // Somebody else's key claims nothing, however genuine it is.
    const memberToken = await h.makeMember('sinister');
    const stranger = await resume(h, memberToken, h.channels[0].id, first.resumeKey);
    assert.equal(stranger.joined.resumed, undefined);
    assert.notEqual(stranger.joined.self.cid, first.self.cid);

    // A key for a peer standing somewhere else falls through too: resuming into the wrong
    // room would be a move dressed up as a reconnection.
    const other = h.channels.find((x) => x.id !== h.channels[0].id && x.kind !== 'text');
    if (other) {
        const elsewhere = await resume(h, h.adminToken, other.id, first.resumeKey);
        assert.equal(elsewhere.joined.resumed, undefined);
    }

    // And a key nobody issued is simply not a key.
    const nonsense = await resume(h, h.adminToken, h.channels[0].id, 'not-a-real-key');
    assert.equal(nonsense.joined.resumed, undefined);
});

test('a resume tells the room nothing, because nothing happened', async (t) => {
    // Every reconnection used to cost everyone else an arrival — and, a minute later when
    // the abandoned socket was reaped, a departure. That is the join and leave sound
    // people were hearing all evening, and the roster churn behind it.
    const h = await launch();
    t.after(h.cleanup);

    const watcher = await h.connect();
    await join(watcher, h.adminToken, h.channels[0].id);

    const memberToken = await h.makeMember('chris');
    const chris = await h.connect();
    const first = await join(chris, memberToken, h.channels[0].id);
    assert.equal((await watcher.expect('peer_joined')).peer.username, 'chris');

    const closed = closeCode(chris.ws);
    const { joined } = await resume(h, memberToken, h.channels[0].id, first.resumeKey);
    assert.equal(joined.resumed, true);
    await closed;

    // Two round trips, so anything the resume was going to broadcast has had every chance
    // to arrive before the inbox is read.
    for (let i = 0; i < 2; i += 1) {
        watcher.send('ping', { t: Date.now() });
        await watcher.expect('pong');
    }
    const churn = watcher.inbox.filter((m) => ['peer_joined', 'peer_left', 'sounds:play'].includes(m.type));
    assert.deepEqual(churn, [], 'nobody arrived and nobody left');
});

/** An Opus producer the router accepts with no browser behind it. */
const OPUS = {
    codecs: [{
        mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2,
        parameters: {}, rtcpFeedback: [],
    }],
    headerExtensions: [],
    encodings: [{ ssrc: 11223344 }],
    rtcp: { cname: 'weave-test' },
};

test('a consumer closed after a resume is reported on the socket that resumed', async (t) => {
    // The deafness from the field. A listener's line blipped and it resumed, and from then on
    // every consumerClosed for the consumers it already held went to the socket it had given
    // up on, where it was dropped without a word. Its client kept a consumer of a producer
    // that no longer existed, and refused ten minutes of re-announcements because of it.
    const h = await launch();
    t.after(h.cleanup);
    const room = h.channels.find((x) => x.allowVoice).id;

    const speaker = await h.connect();
    const spoke = await join(speaker, h.adminToken, room);
    speaker.send('createTransport', { direction: 'send' });
    await speaker.expect('transportCreated');
    speaker.send('produce', { slot: 'audio', kind: 'audio', rtpParameters: OPUS });
    await speaker.expect('produced');

    const memberToken = await h.makeMember('listener');
    const listener = await h.connect();
    const first = await join(listener, memberToken, room);
    listener.send('createTransport', { direction: 'recv' });
    await listener.expect('transportCreated');
    listener.send('consume', { cid: spoke.self.cid, slot: 'audio', rtpCapabilities: first.rtpCapabilities });
    const consumed = await listener.expect('consumed');

    const { c: back, joined } = await resume(h, memberToken, room, first.resumeKey);
    assert.equal(joined.resumed, true);

    speaker.send('closeProducer', { slot: 'audio' });
    const closed = await back.expect((m) => m.type === 'consumerClosed' && m.consumerId === consumed.consumerId);
    assert.equal(closed.cid, spoke.self.cid, 'and it says whose stream it was');
    assert.equal(closed.slot, 'audio');
});

test('leaving a room tells the people in it, before refiling the leaver as standing nowhere', async (t) => {
    // "Leave the room" and straight back in is what somebody does when a listener cannot hear
    // them. The listener was only ever told through each consumer's own closure notice, and a
    // client holding a stale consumer had no live one for the server to close — so it heard
    // nothing, never let go, and refused the fresh producer that followed. A move already says
    // peer_left to the room being left; a leave now says the same.
    const h = await launch();
    t.after(h.cleanup);
    const room = h.channels.find((x) => x.allowVoice).id;

    const stayer = await h.connect();
    await join(stayer, h.adminToken, room);
    const memberToken = await h.makeMember('leaver');
    const leaver = await h.connect();
    const arrived = await join(leaver, memberToken, room);
    await stayer.expect('peer_joined');

    leaver.send('leave');
    await leaver.expect('left');
    // One round trip, so both frames the leave sent this way have arrived before reading.
    stayer.send('ping', { t: Date.now() });
    await stayer.expect('pong');

    const seen = stayer.inbox.filter((m) => m.type === 'peer_left' || m.type === 'peer_joined');
    assert.deepEqual(seen.map((m) => m.type), ['peer_left', 'peer_joined'],
        'consumers dropped first, then the same person refiled');
    assert.equal(seen[0].cid, arrived.self.cid);
    assert.equal(seen[0].moved, true, 'a departure from the room, not from the server');
    assert.equal(seen[1].peer.cid, arrived.self.cid);
    assert.equal(seen[1].peer.channelId, null, 'still connected, standing nowhere');
});
