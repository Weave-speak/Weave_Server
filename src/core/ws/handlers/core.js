// Core signalling handlers.
//
// The shape of a call:
//
//   join            authenticate, land in a channel, learn who is there
//   createTransport one to send on, one to receive on
//   connectTransport complete DTLS
//   produce         start sending a track
//   consume         start receiving someone else's track
//   move            change channel — producers are re-scoped, not rebuilt
//
// Channel isolation is enforced server-side at every step. A client asking to consume a
// producer from a channel it is not in is refused rather than trusted, because the
// alternative is that a forged message lets someone listen to a room they were never in.

import { PeerRegistry, SLOTS, isValidSlot } from '../../peers/index.js';
import { movePeer, standNowhere, standDownOthers } from '../../peers/move.js';
import { viewFor, snapshotFor } from '../../peers/visibility.js';
import { getChannel, defaultChannel, isMember, touchOccupancy } from '../../channels/index.js';
import { negotiate, ProtocolMismatchError } from '../../../protocol/index.js';
import { touchLastSeen, getUserById } from '../../users/index.js';
import { HOOKS } from '../../hooks/index.js';
import {
    activeMute, activeKick, mute as applyMute, unmute as liftMute, recordKick,
    KICK_COOLDOWN_MS,
} from '../../moderation/index.js';
import { createEnforcer } from '../../moderation/enforce.js';
import { audit } from '../../admin/audit.js';

/** Deliberate leave, so others are told at once instead of after the grace window. */
export const LEAVE_CLOSE_CODE = 4000;

/**
 * Kicked by an administrator.
 *
 * Deliberately NOT one of the 4003-4005 codes the client treats as final. Those mean the
 * session is gone and reconnecting is pointless; a kick is temporary, and the client is
 * expected to come back after the cooldown standing in no room.
 */
export const KICK_CLOSE_CODE = 4006;

/**
 * This socket has been replaced by a newer one carrying the same resume key.
 *
 * Deliberately not an error and deliberately not 4003-4006: nothing is wrong, nothing was
 * revoked, and the client that opened the replacement has already stopped listening to
 * this one. It exists so the socket goes away at once rather than waiting out the
 * heartbeat sweep as a peer nobody is driving.
 */
export const SUPERSEDED_CLOSE_CODE = 4002;

/**
 * How long a superseded socket gets to answer its close frame before it is simply cut.
 *
 * A live socket answers in a round trip. One on a dead path never does, and the ws library
 * would otherwise hold it for thirty seconds and then report a 1006 that looks exactly like
 * somebody else disconnecting.
 */
const SUPERSEDED_LINGER_MS = 2_000;

/**
 * The account's sessions were revoked — it changed its own password on another device.
 *
 * Deliberately NOT 4003. That one is in the set the client treats as final and reads out as
 * "an administrator reset your password", which would be a lie told to somebody about their
 * own account. This code says nothing in particular, so the client reconnects, the join is
 * refused as unauthenticated because the session really is gone, and the person is told the
 * true thing: sign in again.
 */
export const SESSION_REVOKED_CLOSE_CODE = 4007;

/**
 * The longest a timed server mute may run: a week.
 *
 * Not a policy, a typo guard. "Until an administrator lifts it" is already available by
 * passing no duration at all, so anything longer than this is somebody who meant minutes
 * and typed something else.
 */
const MAX_MUTE_MINUTES = 7 * 24 * 60;

/**
 * The shortest timed server mute: thirty seconds.
 *
 * Half a minute rather than a new field in seconds, so the wire stays the one it was and a
 * client that only knows whole minutes is unaffected. The floor used to be a whole minute,
 * which turned the client's "30 seconds" into twice that.
 */
const MIN_MUTE_MINUTES = 0.5;

/** "30s", "5m": how long a mute was for, in the audit log a person reads. */
const muteLength = (minutes) => (minutes < 1 ? `${Math.round(minutes * 60)}s` : `${minutes}m`);

export function registerCoreWsHandlers({
    registry, peers, sfu, db, auth, log, hooks, ws: wsServer,
    // Injected so the sweep that lifts an expired mute runs the SAME code as the handler
    // that applies one. Defaulted so a test can register handlers without wiring it.
    applyForceMute = createEnforcer({ peers, ws: wsServer }),
    guided = null,
}) {
    /**
     * Announce a peer to every OTHER connection, masked per recipient: members of a
     * private room see where they stand, everyone else sees them roomless.
     */
    const announcePeer = (peer, type = 'peer_joined') => {
        const view = PeerRegistry.publicView(peer);
        for (const other of peers.all) {
            if (other.cid === peer.cid) continue;
            wsServer.send(other.ws, type, { peer: viewFor(db, view, other.userId) });
        }
    };

    /** Tell everyone else in a channel about something. */
    const toChannel = (channelId, type, payload, exceptCid = null) =>
        wsServer.broadcast(type, payload, (sock) => {
            const peer = peers.get(sock.cid);
            return peer && peer.channelId === channelId && peer.cid !== exceptCid;
        });

    // ── join ─────────────────────────────────────────────────────────────────
    // The only handler that runs without a session, because it is the one that
    // establishes it. The token travels in the message body rather than a header
    // because browsers cannot set headers on a WebSocket handshake.
    registry.register('core', 'join', async ({ ws, msg, send, fail }) => {
        if (ws.session) return fail(ws, 'already_joined', 'This connection has already joined.');

        const session = auth.resolveToken(msg.token);
        if (!session) {
            return fail(ws, 'unauthenticated', 'Your session has expired. Sign in again.');
        }

        // Checked before anything else, because a kick that only closes the socket is
        // theatre: the client reconnects a second later carrying the room it remembers,
        // and from every other screen nothing happened at all.
        const kick = activeKick(db, session.userId);
        if (kick) {
            const seconds = Math.max(1, Math.ceil((kick.expiresAt - Date.now()) / 1000));
            fail(ws, 'kicked',
                `You were removed by an administrator. You can rejoin in ${seconds}s.`,
                { retryAfterMs: kick.expiresAt - Date.now() });
            try { ws.close(KICK_CLOSE_CODE, 'kicked'); } catch { /* going anyway */ }
            return;
        }

        // Agree a protocol version before anything else, so a mismatch is reported as a
        // mismatch rather than as a series of confusing failures later.
        let protocol;
        try {
            protocol = negotiate(msg.protocol?.min ?? 1, msg.protocol?.max ?? 1);
        } catch (err) {
            if (err instanceof ProtocolMismatchError) {
                log.info({ evt: 'ws.protocol_mismatch', cid: ws.cid, detail: err.detail }, err.message);
                return fail(ws, 'protocol_mismatch', err.message, err.detail);
            }
            throw err;
        }

        // Standing anywhere is OPTIONAL: autoJoin false arrives signed in but in no
        // voice room — reading everything, heard by no one — until a room is chosen.
        // A remembered pure-text channel cannot be stood in either way.
        // A remembered private room is only re-entered by someone still on its list.
        let requested = msg.channelId ? getChannel(db, msg.channelId) : null;
        if (requested?.private && !isMember(db, requested.id, session.userId)) requested = null;
        const wantRoom = msg.autoJoin !== false;
        // A guided account never lands in a room of the server's: only back into a call it
        // is a member of, otherwise nowhere — standing nowhere is how it reads its one
        // conversation. Not even the default room, or the first thing it would see is a
        // roomful of strangers.
        const guidedJoin = Boolean(guided?.isGuided(session.userId));
        let channel;
        if (guidedJoin) {
            channel = requested && guided.mayStandIn(session.userId, requested, true) ? requested : null;
        } else {
            channel = wantRoom
                ? ((requested && requested.kind !== 'text' ? requested : null) ?? defaultChannel(db))
                : null;
        }
        if (wantRoom && !channel && !guidedJoin) {
            return fail(ws, 'no_channels', 'This server has no channels configured.');
        }

        // A RESUME: the same client returning to a peer it never meant to leave.
        //
        // A dropped socket is not a departure. The transports under it are ICE/DTLS over
        // UDP and are still standing, so handing them to the returning socket costs
        // nothing and saves everything — no rebuild, no producer_closed, no arrival for
        // the room to hear. Offered only where the peer still stands exactly where this
        // client expects it to; anywhere else, a fresh join is the honest answer.
        const prior = peers.claim(msg.resume, session.userId);
        if (prior && prior.channelId === (channel?.id ?? null)) {
            const outgoing = prior.ws;
            // How long the peer stood without a socket, when its old one had already closed.
            // Read before rebind clears it. Absent when the old socket was still open here,
            // which is the client noticing a dead path before the server did.
            const detachedForMs = prior.detached ? Date.now() - prior.detached.at : undefined;
            // Marked, and only then replaced. Nothing broadcast in the moment between
            // should go down a socket we have already given up on, and the peer must
            // belong to its NEW socket before the old one's close arrives — a close read
            // as a departure would tear down the very transports this is saving.
            outgoing.superseded = true;
            ws.session = session;
            const resumeKey = peers.rebind(prior, ws);
            try { outgoing.close(SUPERSEDED_CLOSE_CODE, 'resumed on another socket'); } catch { /* going anyway */ }
            // And cut, if the close is not answered promptly. A client only resumes after
            // giving up on its old socket, so whatever path that socket was on is usually
            // dead, and the close handshake then waits out the ws library's thirty-second
            // timeout before ending as a 1006 — which read in the log as a second
            // disconnect, exactly thirty seconds after every resume.
            setTimeout(() => { try { outgoing.terminate(); } catch { /* already gone */ } },
                SUPERSEDED_LINGER_MS).unref?.();

            touchLastSeen(db, session.userId);

            ws.log = log.child({ cid: ws.cid, user: session.username });
            ws.log.info({ evt: 'peer.resumed', channel: channel?.name ?? '(nowhere)', detachedForMs },
                `${session.username} resumed in ${channel ? channel.name : 'no room'}`);

            send('joined', {
                protocol,
                resumed: true,
                resumeKey,
                self: PeerRegistry.publicView(prior),
                channel,
                peers: snapshotFor(db, peers.snapshot(ws.cid), session.userId),
                ...(channel ? { rtpCapabilities: sfu.rtpCapabilities(channel.id) } : {}),
            });

            // Deliberately no announcePeer: from every other screen nothing happened, which
            // is the whole point. The hook still fires, carrying the truth, so a module that
            // stamps activity keeps working and one that announces arrivals can tell the
            // difference between a person walking in and a line coming back.
            hooks.emit(HOOKS.PEER_JOIN, { peer: prior, channel, resumed: true });
            return;
        }

        // A claim that cannot be honoured still names a peer its client has walked away
        // from: a client only presents its key from a NEW socket, and it never drives two.
        // Left standing, that peer is a second copy of this person beside the one about to
        // be made — for the whole grace window if its socket had dropped, or until the
        // heartbeat sweep if it had not.
        if (prior) peers.disconnect(prior, SUPERSEDED_CLOSE_CODE, 'replaced by a fresh join');

        // One account, one voice (see standDownOthers). A person opening the app, or
        // signing in, takes voice to that device — below, after the join. An AUTOMATIC
        // reconnect does not take it back from whichever device has it now: after an
        // outage every device reconnects in whatever order its network allows, and the one
        // in somebody's pocket must not win by being slower. It arrives standing nowhere,
        // and is told why so its client can offer to bring voice back.
        // Taking voice to this device CONTINUES where the person is, rather than going to
        // wherever this device last stood: open the app on a phone in the middle of a
        // conversation and it joins that conversation. A call included — one ends the
        // moment its room is down to one, so joining the default room instead would hang
        // up on the other side. Not the away room: opening an app is not being idle.
        if (channel && msg.reconnect !== true && !guidedJoin) {
            const heard = peers.forUser(session.userId).find((p) => p.channelId !== null);
            const room = heard ? getChannel(db, heard.channelId) : null;
            if (room && room.kind !== 'text' && room.kind !== 'afk') channel = room;
        }

        let elsewhere = false;
        if (channel && msg.reconnect === true
            && peers.forUser(session.userId).some((p) => p.channelId !== null)) {
            channel = null;
            elsewhere = true;
        }

        ws.session = session;
        const peer = peers.add(ws, session, channel?.id ?? null, protocol);
        touchLastSeen(db, session.userId);

        // Loaded BEFORE the joined frame, so the very first thing this client is told
        // about itself is already true. A mute that only arrived in a later broadcast
        // would give them a window in which their unmute button looked like it worked.
        const standingMute = activeMute(db, session.userId);
        if (standingMute) {
            peer.forceMuted = true;
            peer.forceMutedUntil = standingMute.expiresAt;
        }

        ws.log = log.child({ cid: ws.cid, user: session.username });
        ws.log.info({ evt: 'peer.joined', channel: channel?.name ?? '(nowhere)' },
            `${session.username} joined ${channel ? channel.name : 'without a room'}`);

        send('joined', {
            protocol,
            // What a reconnecting socket presents to claim this peer back rather than
            // building a second one beside it.
            resumeKey: peer.resumeKey,
            self: PeerRegistry.publicView(peer),
            channel,
            // The WHOLE roster, not one room's: the sidebar shows who is standing where
            // across the server, and a fresh client must not have to wait for movement
            // to find out. Masked per viewer: private rooms keep their secret.
            peers: snapshotFor(db, peers.snapshot(ws.cid), session.userId),
            ...(channel ? { rtpCapabilities: sfu.rtpCapabilities(channel.id) } : {}),
            ...(elsewhere ? { elsewhere: true } : {}),
        });

        // Everyone hears about an arrival, wherever they stand — the frame carries the
        // channel, so every sidebar files them correctly. Masked per recipient.
        announcePeer(peer);
        if (channel?.private) touchOccupancy(db, channel.id);
        hooks.emit(HOOKS.PEER_JOIN, { peer, channel });

        // Arriving in a room is choosing to be heard here: this account's other
        // connections step out of theirs.
        if (channel) standDownOthers({ db, peer, peers, ws: wsServer, hooks });
    }, { auth: 'none' });

    // ── leaving a room without leaving the server ────────────────────────────
    // The disconnect button: media closes, presence stays. The peer stands nowhere,
    // reading whatever they like, until they pick a room again.
    registry.register('core', 'leave', ({ ws, send }) => {
        const peer = peers.get(ws.cid);
        if (!peer) return;
        // Standing nowhere already is calm: the answer is the same.
        if (!standNowhere({ db, peer, peers, ws: wsServer, hooks })) send('left', { channel: null });
    });

    // ── heartbeat ────────────────────────────────────────────────────────────
    // Browsers never surface protocol ping/pong to JS, so the client sends its own and
    // this answers. A reply also proves the path is alive in both directions, which a
    // half-open socket through a tunnel otherwise hides.
    registry.register('core', 'ping', ({ ws, send, msg }) => {
        // The pong carries the room's producer truth. A ping only arrives over a
        // provably healthy connection, which makes it the one reliable moment to
        // reconcile — the previous production server learned this the hard way: a
        // producer_new swallowed by a half-dead socket left one person silently unable
        // to hear one other person until somebody rejoined. Client-side healing that
        // reconciles against the client's own bookkeeping cannot recover from a missed
        // frame, because the bookkeeping missed it too. This snapshot is the server's
        // memory, not the client's.
        const peer = peers.get(ws.cid);

        // How long that machine has been untouched, when its client can tell us. Recorded
        // rather than acted on here: the core does not decide what counts as away, it just
        // remembers the last thing it was told and when. A client that stops reporting
        // goes stale rather than pinning somebody active forever.
        if (peer && Number.isFinite(msg.idleMs) && msg.idleMs >= 0) {
            peer.idleMs = msg.idleMs;
            peer.idleReportedAt = Date.now();
        }

        const roomTruth = peer?.channelId
            ? peers.inChannel(peer.channelId, ws.cid).map((p) => ({
                cid: p.cid,
                producers: [...p.producers.entries()].map(([slot, producer]) => ({
                    slot, id: producer.id, kind: producer.kind, paused: producer.paused,
                })),
            }))
            : null;
        send('pong', { t: msg.t ?? null, ...(roomTruth ? { producers: roomTruth } : {}) });
    }, { auth: 'none' });

    // ── transports ───────────────────────────────────────────────────────────
    /**
     * The peer's transport for a direction, treating a CLOSED one as absent.
     *
     * mediasoup keeps a closed transport object perfectly inspectable, so a stale map
     * entry answers `has()` truthfully and every guard built on it silently means the
     * opposite of what it reads. Asking "is there a usable transport" is the only
     * question any caller here actually has.
     */
    const liveTransport = (peer, direction) => {
        const transport = peer.transports.get(direction);
        if (!transport) return null;
        if (transport.closed) {
            peer.transports.delete(direction);
            return null;
        }
        return transport;
    };

    registry.register('core', 'createTransport', async ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const direction = msg.direction;
        if (direction !== 'send' && direction !== 'recv') {
            return fail(ws, 'bad_direction', 'Transport direction must be "send" or "recv".');
        }
        // Asking for a transport REPLACES whatever this peer had for that direction.
        //
        // The old guard refused with "transport_exists", which protected nothing real: a
        // client only asks when it has no usable transport of its own, and once it has
        // dropped its end, the server's half is unreachable by anyone. Meanwhile the map
        // entry was never deleted — not on close, not on DTLS ending — so after any
        // client-side media rebuild (an ICE failure, a microphone disappearing, a
        // recovery cycle) every subsequent request was refused for as long as the peer
        // stayed in the room. The client could not rebuild and could not consume anyone;
        // two people sat in a room unable to hear each other while the server logged
        // nothing at all, because fail() was silent too. Both halves of that are fixed:
        // this replaces rather than refuses, and fail() now logs.
        const previous = peer.transports.get(direction);
        if (previous) {
            ws.log.info({ evt: 'transport.replaced', direction, closed: previous.closed },
                `Replacing this peer's ${direction} transport`);
            try { previous.close(); } catch { /* already gone */ }
            peer.transports.delete(direction);
        }

        const transport = await sfu.createTransport(peer.channelId, { direction });
        peer.transports.set(direction, transport);

        // The slot frees itself the moment the transport dies, whoever closed it and for
        // whatever reason — DTLS ending, the router going away, an explicit close.
        transport.observer.on('close', () => {
            if (peer.transports.get(direction) === transport) peer.transports.delete(direction);
        });

        transport.on('dtlsstatechange', (state) => {
            // 'failed' as well as 'closed'. Only 'closed' used to be handled, so a DTLS
            // handshake that failed mid-call left an OPEN transport sitting in the peer's
            // slot: liveTransport() handed it back as usable, produce and consume
            // succeeded against it, and the RTP went nowhere. Closing it frees the slot
            // and lets the client rebuild, which is the whole point of noticing.
            if (state === 'failed' || state === 'closed') {
                // 'closed' is what an ordinary goodbye looks like — every peer who leaves
                // produces one — so it is logged at info. Only 'failed' is a fault worth
                // raising a voice about. Warning on both buried the real signal under the
                // normal one, which is the exact thing this telemetry exists to avoid.
                const say = state === 'failed' ? ws.log.warn : ws.log.info;
                say.call(ws.log, { evt: 'transport.dtls', direction, state }, `DTLS ${state} on ${direction}`);
                transport.close();
            }
        });
        // ICE failure is how a network path dies mid-call. Surfacing it lets the client
        // rebuild rather than sitting in a call that is silently already over.
        //
        // To the peer's CURRENT socket, not through `send`: that one is bound to the socket
        // that asked for this transport, and a resume moves the peer onto another. See the
        // consumer's close handlers below for what that cost.
        transport.on('icestatechange', (state) => {
            if (state === 'disconnected' || state === 'closed') {
                ws.log.warn({ evt: 'transport.ice', direction, state }, `ICE ${state} on ${direction}`);
                wsServer.send(peer.ws, 'transportFailed', { direction, state });
            }
        });

        send('transportCreated', {
            direction,
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
        });
    });

    registry.register('core', 'connectTransport', async ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const transport = liveTransport(peer, msg.direction);
        if (!transport) return fail(ws, 'no_transport', 'That transport does not exist.');

        await transport.connect({ dtlsParameters: msg.dtlsParameters });
        send('transportConnected', { direction: msg.direction });
    });

    /**
     * Restart ICE on an existing transport, keeping everything that rides on it.
     *
     * The cheap rung of the client's recovery ladder. A transport whose path has died —
     * a NAT rebinding moved the client's UDP mapping, a laptop hopped from wifi to LTE —
     * used to be repairable only by tearing the whole thing down and building another:
     * a fresh DTLS handshake, every consumer recreated, and a second or two of silence.
     * New ICE credentials fix the path in place instead, with every producer and consumer
     * on it untouched.
     *
     * mediasoup's docs say an application SHOULD close a transport whose ICE state has
     * gone 'disconnected', because a consent-timeout is not recoverable. That advice is
     * for an application with nowhere else to go. restartIce() exists precisely to put
     * ICE back to 'new', so we try it first and close second — the docs' advice is the
     * client's next rung, not its first.
     */
    registry.register('core', 'restartIce', async ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const direction = msg.direction;
        if (direction !== 'send' && direction !== 'recv') {
            return fail(ws, 'bad_direction', 'Transport direction must be "send" or "recv".');
        }

        const transport = liveTransport(peer, direction);
        if (!transport) return fail(ws, 'no_transport', 'That transport does not exist.');

        const iceParameters = await transport.restartIce();
        ws.log.info({ evt: 'transport.ice_restarted', direction }, `ICE restarted on ${direction}`);

        // The id is echoed so the client can prove the transport it holds is the one that
        // was restarted, rather than assuming its own bookkeeping is still in step.
        send('iceRestarted', { direction, id: transport.id, iceParameters });
    });

    // ── producing ────────────────────────────────────────────────────────────
    registry.register('core', 'produce', async ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const slot = msg.slot;

        if (!isValidSlot(slot)) {
            return fail(ws, 'bad_slot', `Slot must be one of: ${Object.values(SLOTS).join(', ')}`);
        }

        const channel = getChannel(db, peer.channelId);
        if (!channel) return fail(ws, 'no_channel', 'You are not in a channel.');

        // Capability is a property of the channel, checked the same way for every
        // channel — not a special case keyed off a channel's name.
        const isVoice = slot === SLOTS.AUDIO;
        // SCREEN_AUDIO belongs to the screen share, not to voice. It used to be in neither
        // list, so it passed BOTH gates — a channel with voice switched off would still
        // carry a peer's system audio. Following allowVideo rather than allowVoice is
        // deliberate: the seeded "Away" room keeps video enabled precisely so a running
        // share is not killed by going idle, and the share's audio must survive with it.
        const isVideo = slot === SLOTS.SCREEN || slot === SLOTS.WEBCAM || slot === SLOTS.SCREEN_AUDIO;
        if (isVoice && !channel.allowVoice) {
            return fail(ws, 'voice_not_allowed', `Voice is not enabled in ${channel.name}.`);
        }
        if (isVideo && !channel.allowVideo) {
            return fail(ws, 'video_not_allowed', `Video is not enabled in ${channel.name}.`);
        }

        // Checked BEFORE the replace below. mediasoup would reject these anyway, but by
        // then the replace has already closed a working producer — so a malformed frame
        // cost the sender their live stream instead of costing them an error.
        if (msg.kind !== 'audio' && msg.kind !== 'video') {
            return fail(ws, 'bad_kind', 'kind must be "audio" or "video".');
        }
        if (!msg.rtpParameters || typeof msg.rtpParameters !== 'object'
            || !Array.isArray(msg.rtpParameters.codecs) || msg.rtpParameters.codecs.length === 0) {
            return fail(ws, 'bad_rtp_parameters', 'rtpParameters must carry at least one codec.');
        }

        const transport = liveTransport(peer, 'send');
        if (!transport) return fail(ws, 'no_transport', 'Create a send transport first.');

        // Re-producing into an occupied slot replaces it. Closing the old producer first
        // is what stops it becoming an unreachable leak still forwarding RTP.
        const existing = peer.producers.get(slot);
        if (existing) {
            existing.close();
            peer.producers.delete(slot);
            toChannel(peer.channelId, 'producer_closed',
                { cid: peer.cid, slot, producerId: existing.id, replaced: true }, ws.cid);
        }

        const producer = await transport.produce({
            kind: msg.kind,
            rtpParameters: msg.rtpParameters,
            appData: { slot, cid: peer.cid, userId: peer.userId },
        });

        peer.producers.set(slot, producer);

        // A forced mute has to survive the producer being REBUILT — which is what a move
        // across mediasoup workers does, and what a reconnect does. Pausing only where the
        // mute is applied would let anyone escape one by moving rooms.
        if (slot === SLOTS.AUDIO && (peer.forceMuted || peer.muted)) await producer.pause();

        producer.on('transportclose', () => {
            peer.producers.delete(slot);
            // Announced, not just forgotten. A transport dying used to remove the producer
            // silently, so every other client's roster went on listing a stream that no
            // longer existed — and the reconciler, seeing no producer, skipped the peer
            // entirely rather than reporting them. Whoever was listening deserves to know.
            toChannel(peer.channelId, 'producer_closed',
                { cid: peer.cid, slot, producerId: producer.id }, peer.cid);
        });
        await sfu.observeAudio(peer.channelId, producer);

        ws.log.info({ evt: 'producer.new', slot, kind: producer.kind },
            `${peer.username} started sending ${slot}`);

        send('produced', { slot, id: producer.id, kind: producer.kind });
        toChannel(peer.channelId, 'producer_new', {
            cid: peer.cid, userId: peer.userId, slot, producerId: producer.id, kind: producer.kind,
        }, ws.cid);

        hooks.emit(HOOKS.PRODUCER_NEW, { peer, slot, producer });
    });

    registry.register('core', 'closeProducer', ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const slot = msg.slot;
        const producer = peer.producers.get(slot);
        if (!producer) return fail(ws, 'no_producer', 'You are not sending that.');

        producer.close();
        peer.producers.delete(slot);

        ws.log.info({ evt: 'producer.closed', slot }, `${peer.username} stopped sending ${slot}`);
        send('producerClosed', { slot, producerId: producer.id });

        // `stopped: true` marks a DELIBERATE stop. mediasoup also fires producerclose on
        // disconnects and transport teardown, and a client that cannot tell the two apart
        // ends up playing a "stream ended" sound on every network blip.
        toChannel(peer.channelId, 'producer_closed',
            { cid: peer.cid, slot, producerId: producer.id, stopped: true }, ws.cid);

        hooks.emit(HOOKS.PRODUCER_CLOSE, { peer, slot, producerId: producer.id });
    });

    registry.register('core', 'pauseProducer', ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const producer = peer.producers.get(msg.slot);
        if (!producer) return fail(ws, 'no_producer', 'You are not sending that.');

        // A forced mute outranks a resume here exactly as it does in setMute. This handler
        // used to resume whatever it was asked to, so a server-muted person could lift their
        // own mute with one hand-written frame; the paused state reported back is the true
        // one, not the one requested.
        const forced = msg.slot === SLOTS.AUDIO && peer.forceMuted;
        const paused = msg.paused !== false || forced;
        if (paused) producer.pause(); else producer.resume();

        send('producerPaused', { slot: msg.slot, paused });
        toChannel(peer.channelId, 'producer_paused',
            { cid: peer.cid, slot: msg.slot, paused }, ws.cid);
    });

    // ── consuming ────────────────────────────────────────────────────────────
    registry.register('core', 'consume', async ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        // Every refusal names the stream it refuses. A client asks for several at once — a
        // screen and its audio, say — and the refusals all arrive as plain `error` frames;
        // without this one, the refusal of a share's missing audio was taken by the wait for
        // its picture, which then gave up on a picture that arrived a moment later.
        const about = { for: 'consume', cid: msg.cid, slot: msg.slot };
        const transport = liveTransport(peer, 'recv');
        if (!transport) return fail(ws, 'no_transport', 'Create a recv transport first.', about);

        const target = peers.get(msg.cid);
        if (!target) return fail(ws, 'no_peer', 'That person is no longer connected.', about);

        // You never receive your own stream. A streamer who consumed their own screen-audio
        // would hear their share played back — and because that capture is the machine's
        // whole output mix, it would feed straight into a loop that re-captures what it just
        // played. producer_new already excludes the sender, so nothing SHOULD ask for this;
        // the guard is here because the server is the authority on it, not the client.
        if (target.cid === peer.cid) {
            return fail(ws, 'self_consume', 'You cannot receive your own stream.', about);
        }

        // The isolation check. Without it, a forged cid lets someone consume media from a
        // channel they are not in.
        if (target.channelId !== peer.channelId) {
            log.warn({ evt: 'consume.cross_channel', by: peer.username, target: target.username },
                `${peer.username} tried to consume across channels`);
            return fail(ws, 'wrong_channel', 'That person is not in your channel.', about);
        }

        const producer = target.producers.get(msg.slot);
        if (!producer) return fail(ws, 'no_producer', 'They are not sending that.', about);

        const router = sfu.routerFor(peer.channelId);
        if (!router.canConsume({ producerId: producer.id, rtpCapabilities: msg.rtpCapabilities })) {
            return fail(ws, 'cannot_consume', 'Your device cannot play this stream.', about);
        }

        // A second consumer of the same producer is the same voice played twice, a few
        // milliseconds apart in the listener's two jitter buffers — the "tin can" one listener
        // hears while nobody else does. It is still served: refusing would need to know which
        // of the two the client actually kept, and the client is the party that dedupes.
        // Logged because the journal is where this shows up — two consume.started lines for
        // one pair, 41ms apart, were the first sign of it — and a named event can be counted.
        const already = [...peer.consumers.values()]
            .some((c) => !c.closed && c.producerId === producer.id);
        if (already) {
            ws.log.warn({
                evt: 'consume.duplicate',
                listener: peer.username,
                speaker: target.username,
                slot: msg.slot,
            }, `${peer.username} asked for ${target.username}'s ${msg.slot} again while already receiving it`);
        }

        const consumer = await transport.consume({
            producerId: producer.id,
            rtpCapabilities: msg.rtpCapabilities,
            // Start paused, always. Resuming after the client has attached the track
            // avoids the first packets arriving before there is anywhere to put them,
            // which shows up as a stream that connects but never renders.
            paused: true,
            appData: { slot: msg.slot, fromCid: target.cid },
        });

        peer.consumers.set(consumer.id, consumer);
        // Told, not just dropped. Without this the client keeps the consumer in its own map,
        // and consume()'s duplicate guard then refuses to rebuild it — so the server's own
        // reconciler could re-announce the producer for ever and the listener stayed
        // permanently deaf to that one person, with no error anywhere.
        //
        // And told on the peer's CURRENT socket. These fire long after the request that set
        // them up, and `send` is bound to the socket that made it. A resume moves the peer
        // onto a new socket and leaves every closure here pointing at the old one, where
        // send() drops the frame without a word. So after any blip, every consumer a listener
        // already held reported its closure to nobody — the other road to the deafness
        // described above, and the one that fits what was seen: ten minutes of
        // re-announcements to the two listeners whose lines kept dropping, while everyone
        // else heard the speaker fine.
        const tellClosed = () => {
            peer.consumers.delete(consumer.id);
            wsServer.send(peer.ws, 'consumerClosed', { consumerId: consumer.id, cid: target.cid, slot: msg.slot });
        };
        consumer.on('transportclose', tellClosed);
        consumer.on('producerclose', tellClosed);

        // Scores are reported against NAMES, because "consumer 4f2a scored 3" is a number
        // nobody can act on, and "ada is receiving grace badly" is a thing to go and look
        // at. This is the only place that knows both ends.
        sfu.observeQuality(consumer, {
            listener: peer.username, speaker: target.username, slot: msg.slot,
        });

        // Logged because its ABSENCE is the failure: producing was always visible in the
        // journal while consuming never was, so "everyone is producing, nobody hears
        // anything" looked identical to a perfectly healthy room.
        ws.log.info({
            evt: 'consume.started',
            listener: peer.username,
            speaker: target.username,
            slot: msg.slot,
        }, `${peer.username} is now receiving ${target.username}'s ${msg.slot}`);

        send('consumed', {
            consumerId: consumer.id,
            producerId: producer.id,
            cid: target.cid,
            slot: msg.slot,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
        });
    });

    registry.register('core', 'resumeConsumer', async ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const consumer = peer.consumers.get(msg.consumerId);
        if (!consumer) return fail(ws, 'no_consumer', 'No such stream.');

        await consumer.resume();
        send('consumerResumed', { consumerId: consumer.id });
    });

    registry.register('core', 'closeConsumer', ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const consumer = peer.consumers.get(msg.consumerId);
        if (!consumer) return fail(ws, 'no_consumer', 'No such stream.');

        consumer.close();
        peer.consumers.delete(consumer.id);
        send('consumerClosed', { consumerId: consumer.id });
    });

    // ── moving between channels ──────────────────────────────────────────────
    // The work lives in movePeer so that a self-initiated move, an admin-initiated one
    // and a module-initiated one cannot drift apart. The previous server had this inline
    // in one handler and the other paths gradually stopped matching it.
    registry.register('core', 'move', ({ ws, msg, send, fail }) => {
        const peer = peers.get(ws.cid);
        const channel = getChannel(db, msg.channelId);
        if (!channel) return fail(ws, 'no_channel', 'No such channel.');
        // A guided account moves into a call it belongs to, and nowhere else. Checked first
        // and answered exactly as a missing channel, so a refusal names nothing.
        if (guided && !guided.mayStandIn(peer.userId, channel, isMember(db, channel.id, peer.userId))) {
            return fail(ws, 'no_channel', 'No such channel.');
        }
        // A pure-text channel is a place you READ, not a place you stand. Reading is free
        // to every member from anywhere; moving there would silently pull someone out of
        // the voice room they are actually in.
        if (channel.kind === 'text') {
            return fail(ws, 'text_channel', `${channel.name} is a text channel — open it, no need to move.`);
        }
        if (channel.private && !isMember(db, channel.id, peer.userId)) {
            return fail(ws, 'not_a_member', `${channel.name} is private — a member has to add you.`);
        }
        if (channel.id === peer.channelId) return send('moved', { channel, reason: 'self' });

        const from = peer.channelId;
        movePeer({ db, peer, channel, peers, sfu, ws: wsServer, hooks, reason: 'self' });
        ws.log.info({ evt: 'peer.moved', from, to: channel.name },
            `${peer.username} moved to ${channel.name}`);
    });

    // ── admin: move someone else ─────────────────────────────────────────────
    //
    // Takes a userId in preference to a cid, and moves the PERSON: the one connection
    // their account is heard on. One account stands in one room (standDownOthers), so
    // their other devices are standing nowhere on purpose and stay there — moving them
    // too would put the person in the room twice. Somebody standing nowhere on every
    // device is moved on the connection they opened last.
    registry.register('core', 'adminMove', ({ ws, msg, send, fail }) => {
        const held = msg.userId ? peers.forUser(msg.userId)
            : [peers.get(msg.cid)].filter(Boolean);
        if (!held.length) return fail(ws, 'no_peer', 'That person is no longer connected.');
        const standing = held.filter((p) => p.channelId !== null);
        const targets = standing.length ? standing
            : [held.reduce((newest, p) => (p.joinedAt > newest.joinedAt ? p : newest))];

        const channel = getChannel(db, msg.channelId);
        if (!channel) return fail(ws, 'no_channel', 'No such channel.');

        // The same two refusals self-`move` makes. They were missing here, which meant the
        // admin path could put somebody somewhere they could not have gone themselves:
        // into a text channel, which is a place you read rather than stand, or into a
        // private room whose membership is the entire point of it being private.
        if (channel.kind === 'text') {
            return fail(ws, 'text_channel', `${channel.name} is a text channel — nobody stands there.`);
        }
        if (channel.private && !isMember(db, channel.id, targets[0].userId)) {
            return fail(ws, 'not_a_member',
                `${channel.name} is private — add them to it before moving them there.`);
        }

        const mover = peers.get(ws.cid);
        const by = mover.displayName ?? mover.username;
        for (const target of targets) {
            movePeer({
                db, peer: target, channel, peers, sfu, ws: wsServer, hooks,
                // The reason reaches the moved client so it can say something true rather
                // than showing "moved by an administrator" for every kind of move.
                reason: 'admin', by,
            });
        }

        // Moving one named connection (the cid form) is that connection standing
        // somewhere, so the account's others step out as they would for its own move.
        if (targets.length === 1) standDownOthers({ db, peer: targets[0], peers, ws: wsServer, hooks });

        const [first] = targets;
        audit(db, {
            actorId: mover.userId, action: 'ADMIN_MOVED', target: first.username,
            detail: channel.name,
        });
        ws.log.warn({ evt: 'peer.admin_moved', target: first.username, to: channel.name },
            `${mover.username} moved ${first.username} to ${channel.name}`);
        send('adminMoved', { cid: first.cid, userId: first.userId, channel });
    }, { auth: 'admin' });

    // ── admin and tester: server mute ────────────────────────────────────────
    //
    // Distinct from `setMute` in the one way that matters: the person it is applied to
    // cannot lift it. It is written to the database, so it survives their reconnecting,
    // and it is applied per ACCOUNT rather than per connection.
    //
    // Open to testers as well as administrators (the 'moderator' gate), with a tester held
    // to a smaller version of it: a mute that always ends on its own, and lifting only what
    // they placed themselves. An administrator's decision is never undone by a tester.
    registry.register('core', 'serverMute', async ({ ws, msg, send, fail }) => {
        const actor = peers.get(ws.cid);
        // Freshly read by the gate, so a tester promoted or demoted mid-session is held to
        // the role they have now.
        const asAdmin = ws.session?.isAdmin === true;
        const targetId = String(msg.userId ?? '');
        if (!targetId) return fail(ws, 'no_user', 'Which account?');
        if (targetId === actor.userId) {
            return fail(ws, 'not_yourself', 'Use your own mute button for that.');
        }

        const target = getUserById(db, targetId);
        if (!target) return fail(ws, 'no_user', 'No such account.');
        // An administrator silencing another administrator is a fight the server should
        // not referee, and it is the shape every mute-war starts as. A tester silencing an
        // administrator is simply outside what a tester is for.
        //
        // Its own code, not `forbidden`. Clients treat `forbidden` as the end of the
        // session — it is what the gate says to somebody who is not allowed the verb at
        // all — and an administrator who aimed at a colleague lost their own connection
        // with nothing on screen, which read as "the mute button does nothing".
        if (target.isAdmin) {
            return fail(ws, 'target_is_admin', asAdmin
                ? 'Administrators cannot server-mute one another.'
                : 'Administrators cannot be server-muted.');
        }

        const wanted = msg.muted !== false;

        if (!asAdmin) {
            // `not_permitted` rather than `forbidden`: the tester is allowed the verb, just
            // not this use of it, and the sentence says which edge they reached.
            const standing = activeMute(db, targetId);
            const someoneElses = standing && standing.byUserId !== actor.userId;
            if (wanted && msg.minutes == null) {
                return fail(ws, 'not_permitted', 'Only an administrator can mute until lifted.');
            }
            // Re-muting REPLACES the mute in force (see mute() in moderation/index.js), so
            // without this a tester could swap an administrator's open-ended mute for a
            // thirty-second one — which is lifting it, by another name.
            if (wanted && someoneElses) {
                return fail(ws, 'not_permitted', 'They are already server-muted by someone else.');
            }
            if (!wanted && someoneElses) {
                return fail(ws, 'not_permitted', 'Only an administrator or whoever placed it can lift this mute.');
            }
        }

        // null minutes is the "until an administrator lifts it" form; anything else is
        // clamped, so a typo cannot mute somebody for a century.
        const minutes = msg.minutes == null ? null
            : Math.min(MAX_MUTE_MINUTES, Math.max(MIN_MUTE_MINUTES, Number(msg.minutes) || 0));

        let until = null;
        if (wanted) until = applyMute(db, { userId: targetId, byUserId: actor.userId, minutes }).expiresAt;
        else liftMute(db, { userId: targetId, byUserId: actor.userId });

        await applyForceMute(targetId, wanted, until);

        audit(db, {
            actorId: actor.userId,
            action: wanted ? 'ADMIN_SERVER_MUTED' : 'ADMIN_SERVER_UNMUTED',
            target: target.username,
            detail: wanted ? (minutes == null ? 'until lifted' : muteLength(minutes)) : null,
        });
        ws.log.warn({ evt: 'peer.server_muted', target: target.username, muted: wanted, minutes },
            `${actor.username} ${wanted ? 'server-muted' : 'un-server-muted'} ${target.username}`);

        send('serverMuteChanged', { userId: targetId, forceMuted: wanted, until });
    }, { auth: 'moderator' });

    // ── admin: kick ──────────────────────────────────────────────────────────
    //
    // Closes every socket the account holds AND records a cooldown, because the client
    // reconnects on its own and remembers the room it was in. Without the record this
    // would put somebody straight back where they were, roughly a second later.
    registry.register('core', 'kickPeer', ({ ws, msg, send, fail }) => {
        const actor = peers.get(ws.cid);
        const targetId = String(msg.userId ?? '');
        if (!targetId) return fail(ws, 'no_user', 'Which account?');
        if (targetId === actor.userId) return fail(ws, 'not_yourself', 'You cannot kick yourself.');

        const target = getUserById(db, targetId);
        if (!target) return fail(ws, 'no_user', 'No such account.');
        // `target_is_admin`, not `forbidden`, for the reason given in serverMute.
        if (target.isAdmin) return fail(ws, 'target_is_admin', 'Administrators cannot kick one another.');

        const record = recordKick(db, {
            userId: targetId, byUserId: actor.userId, reason: msg.reason ?? null,
        });

        let closed = 0;
        for (const peer of peers.forUser(targetId)) {
            // Sent before the close, so the person reads a sentence rather than watching
            // the line drop for no stated reason. Closing flushes what is already queued,
            // so this arrives.
            wsServer.send(peer.ws, 'kicked', {
                by: actor.displayName ?? actor.username,
                until: record.expiresAt,
                retryAfterMs: KICK_COOLDOWN_MS,
            });
            // Ended here rather than by the socket's close, so a peer whose line had
            // already dropped — held for its client to come back — goes now as well.
            peers.disconnect(peer, KICK_CLOSE_CODE, 'kicked');
            closed += 1;
        }

        audit(db, {
            actorId: actor.userId, action: 'ADMIN_KICKED', target: target.username,
            detail: msg.reason ?? null,
        });
        ws.log.warn({ evt: 'peer.kicked', target: target.username, connections: closed },
            `${actor.username} kicked ${target.username}`);

        send('kickedPeer', { userId: targetId, connections: closed, until: record.expiresAt });
    }, { auth: 'admin' });

    // ── mute and deafen ──────────────────────────────────────────────────────
    // Broadcast, because "can this person hear me?" is something the room needs to know.
    registry.register('core', 'setMute', ({ ws, msg, send }) => {
        const peer = peers.get(ws.cid);
        peer.muted = msg.muted === true;
        peer.deafened = msg.deafened === true;

        // Deafened implies muted: it would be odd to be heard while hearing nobody.
        if (peer.deafened) peer.muted = true;

        const audio = peer.producers.get(SLOTS.AUDIO);
        if (audio) {
            // Genuinely pause the producer rather than trusting the client to stop
            // sending. This also means no RTP flows, which any activity detection sees
            // as real silence without needing a special case.
            //
            // A forced mute outranks the choice: someone silenced by an administrator may
            // still press their own mute button, it simply cannot bring them back.
            if (peer.muted || peer.forceMuted) audio.pause(); else audio.resume();
        }

        send('muteChanged', {
            muted: peer.muted, deafened: peer.deafened, forceMuted: peer.forceMuted,
        });
        toChannel(peer.channelId, 'peer_mute_changed',
            { cid: peer.cid, muted: peer.muted, deafened: peer.deafened }, ws.cid);
    });
}
