// The signalling WebSocket.
//
// Connections start UNAUTHENTICATED. A socket may send exactly one thing before it has
// a session — `hello` — and everything else is refused until it does. The previous
// server let an unauthenticated socket send any message and simply returned silence,
// which is indistinguishable from a bug when you are the one debugging it.
//
// Every connection carries a correlation id from the moment it opens. The client shows
// it in the connection panel, and both sides stamp it on every log line, so "it broke
// last night" becomes one grep.

import { WebSocketServer } from 'ws';
import { newCorrelationId } from '../log/index.js';

/** Client-initiated heartbeat interval, and how long we tolerate silence. */
const HEARTBEAT_TIMEOUT_MS = 70_000;
const SWEEP_INTERVAL_MS = 20_000;

/** Deliberate leave, so the server can announce immediately rather than waiting out the grace window. */
export const LEAVE_CLOSE_CODE = 4000;

/** Per-socket message budget. The old server had no WS rate limiting whatsoever. */
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MESSAGES = 300;

/**
 * Who a privileged message is open to.
 *
 *   'admin'      administrators only — kick, move somebody else
 *   'moderator'  administrators and testers — server mute, which a handler then limits
 *                further for a tester (timed only, lifting only their own)
 */
const ROLE_GATES = Object.freeze({
    admin: {
        allows: (s) => s.isAdmin,
        refusal: 'This action requires an administrator account.',
    },
    moderator: {
        allows: (s) => s.isAdmin || s.isTester,
        refusal: 'This action requires an administrator or tester account.',
    },
});

/**
 * @param {(userId: string) => { isAdmin: boolean, isTester: boolean }} [rolesOf]  the
 *   account's roles NOW, read from the database. Without it the gate falls back to the flags
 *   the session carried when it joined — which is what it always did, and why a demotion
 *   used to leave somebody moving and muting people until their next reconnect.
 */
export function createWsServer({ registry, log, config, onDisconnect, rolesOf = null, guided = null }) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
    const sockets = new Set();

    // Every frame passes the guided-account mask on its way out, per recipient (see
    // core/guided). Without guided accounts on the server it hands the payload straight back.
    const mask = (ws, type, payload) =>
        (guided && ws.session ? guided.outbound(ws.session.userId, type, payload) : payload);

    function send(ws, type, payload = {}) {
        if (ws.readyState !== ws.OPEN) return false;
        const visible = mask(ws, type, payload);
        if (visible === null) return false;
        ws.send(JSON.stringify({ type, ...visible }));
        return true;
    }

    function fail(ws, code, message, detail) {
        // Logged, not silent. Every refusal here is something a client asked for and did
        // not get, so each one explains a user-visible failure — and a refusal the
        // operator cannot see is exactly how "we can't hear each other" stayed a mystery
        // while the journal showed a perfectly healthy server. The code alone, not the
        // message or the detail, so this stays greppable without becoming noise.
        ws.log?.info({ evt: 'ws.refused', code }, `Refused a request: ${code}`);
        send(ws, 'error', { code, message, ...(detail ? { detail } : {}) });
    }

    /** Send to every socket for which `predicate` holds. */
    function broadcast(type, payload, predicate = () => true) {
        let sent = 0;
        // Serialised once for everybody the mask leaves alone, which is everybody on a
        // server without guided accounts.
        let shared = null;
        for (const ws of sockets) {
            // A superseded socket still answers to its peer's cid for the moment it takes
            // to close, so every peer-shaped predicate would happily match it twice.
            if (ws.superseded) continue;
            if (ws.readyState === ws.OPEN && predicate(ws)) {
                const visible = mask(ws, type, payload);
                if (visible === null) continue;
                if (visible === payload) {
                    shared ??= JSON.stringify({ type, ...payload });
                    ws.send(shared);
                } else {
                    ws.send(JSON.stringify({ type, ...visible }));
                }
                sent += 1;
            }
        }
        return sent;
    }

    wss.on('connection', (ws, req) => {
        ws.cid = newCorrelationId();
        ws.session = null;
        ws.lastSeen = Date.now();
        ws.rate = { count: 0, since: Date.now() };
        ws.log = log.child({ cid: ws.cid });
        sockets.add(ws);

        ws.log.info({ evt: 'ws.open' }, 'WebSocket opened');
        // Sent before anything else so a client can show the id even if the join fails.
        send(ws, 'hello', { cid: ws.cid, instance: config.instanceName });

        ws.on('message', async (raw) => {
            ws.lastSeen = Date.now();

            // Rate limit before parsing: a flood must not cost us JSON.parse per message.
            const now = Date.now();
            if (now - ws.rate.since > RATE_WINDOW_MS) ws.rate = { count: 0, since: now };
            ws.rate.count += 1;
            if (ws.rate.count > RATE_MAX_MESSAGES) {
                ws.log.warn({ evt: 'ws.rate_limited', count: ws.rate.count }, 'Socket exceeded its message budget');
                fail(ws, 'rate_limited', 'Too many messages. Slow down.');
                ws.close(1008, 'rate limited');
                return;
            }

            let msg;
            try {
                msg = JSON.parse(raw);
            } catch {
                fail(ws, 'bad_json', 'Message was not valid JSON.');
                return;
            }
            if (typeof msg?.type !== 'string') {
                fail(ws, 'bad_message', 'Message needs a "type".');
                return;
            }

            const entry = registry.get(msg.type);
            if (!entry) {
                // An explicit refusal, not silence. If a module is disabled, this is
                // exactly how the client finds out its feature is unavailable.
                fail(ws, 'unknown_type', `This server does not handle "${msg.type}".`, {
                    hint: 'The feature may be disabled on this server.',
                });
                return;
            }

            if (entry.auth !== 'none' && !ws.session) {
                fail(ws, 'unauthenticated', 'Join before sending this.');
                return;
            }
            // A guided account may send only what a one-person conversation needs. Checked
            // before the role gates and before any handler, so a module added later is
            // refused to it by default rather than by remembering to.
            const bareType = entry.owner === 'core' ? msg.type : msg.type.slice(entry.owner.length + 1);
            if (guided && ws.session && !guided.allowInbound(ws.session, entry.owner, bareType)) {
                fail(ws, 'forbidden', 'This account cannot do that.');
                return;
            }
            const gate = ROLE_GATES[entry.auth];
            if (gate) {
                // Asked of the database on every privileged message, not taken from the
                // session. The session's flags are a snapshot from the join, and they change
                // underneath a live socket: granted or removed from the admin panel, or from
                // the CLI, which is another process and cannot tell anyone. HTTP admin routes
                // already re-read them per request; this makes the socket agree. These
                // messages are rare enough that one indexed lookup each costs nothing. Both
                // flags are refreshed, because a handler behind the 'moderator' gate asks
                // which of the two let the message through.
                if (rolesOf) {
                    const roles = rolesOf(ws.session.userId) ?? {};
                    ws.session.isAdmin = roles.isAdmin === true;
                    ws.session.isTester = roles.isTester === true;
                }
                if (!gate.allows(ws.session)) {
                    fail(ws, 'forbidden', gate.refusal);
                    return;
                }
            }

            // A module's replies carry its namespace automatically, so a handler writes
            // send('accepted') and the wire sees 'text-chat:accepted'. Inbound types are
            // namespaced by the registry; leaving outbound bare made the two directions
            // disagree and let a module shadow a core message type.
            const ns = entry.owner === 'core' ? (t) => t : (t) => `${entry.owner}:${t}`;

            try {
                await entry.handler({
                    ws,
                    msg,
                    send: (t, p) => send(ws, ns(t), p),
                    fail,
                    broadcast: (t, p, pred) => broadcast(ns(t), p, pred),
                    log: ws.log,
                });
            } catch (err) {
                ws.log.error({ evt: 'ws.handler_failed', type: msg.type, module: entry.owner, err },
                    `Handler for "${msg.type}" threw`);
                fail(ws, 'internal_error', 'Something went wrong handling that.');
            }
        });

        ws.on('close', (code) => {
            sockets.delete(ws);
            // `superseded` marks the socket a resume replaced. Its close is the end of a
            // connection the client had already given up on, not anybody leaving, and
            // without the flag it read in the log as a second disconnect.
            ws.log.info({
                evt: 'ws.close', code, deliberate: code === LEAVE_CLOSE_CODE,
                ...(ws.superseded ? { superseded: true } : {}),
            }, `WebSocket closed (${code})`);
            try {
                onDisconnect?.(ws, code);
            } catch (err) {
                ws.log.error({ evt: 'ws.disconnect_handler_failed', err },
                    'Disconnect handling threw; the socket is gone either way');
            }
        });

        ws.on('error', (err) => {
            ws.log.warn({ evt: 'ws.error', err }, 'WebSocket error');
        });
    });

    // Browsers never surface protocol ping/pong to JS, so the client sends its own
    // heartbeat and this sweeps sockets that have gone quiet. A half-open connection
    // through a tunnel looks identical to a healthy one until you check.
    const sweep = setInterval(() => {
        const cutoff = Date.now() - HEARTBEAT_TIMEOUT_MS;
        for (const ws of sockets) {
            if (ws.lastSeen < cutoff) {
                ws.log.info({ evt: 'ws.stale' }, 'No traffic within the heartbeat window; closing');
                ws.terminate();
                sockets.delete(ws);
            }
        }
    }, SWEEP_INTERVAL_MS);
    sweep.unref();

    return {
        handleUpgrade(req, socket, head) {
            wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
        },
        send,
        broadcast,
        get count() { return sockets.size; },
        sockets,
        async close() {
            clearInterval(sweep);
            for (const ws of sockets) ws.close(1001, 'server shutting down');
            await new Promise((resolve) => wss.close(resolve));
        },
    };
}
