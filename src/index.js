// Boot.
//
// Order matters and is deliberate: config must be valid before we log, the database
// must be migrated before anything reads it, and the core must be fully wired before a
// single module loads — because a module registers against the core's registries and
// must never find a half-built one.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, ConfigError } from './core/config/index.js';
import { createLogger } from './core/log/index.js';
import { openDatabase, migrateCore, migrationStatus } from './db/index.js';
import { Settings } from './core/settings/index.js';
import { HookBus, HOOKS } from './core/hooks/index.js';
import { Router } from './core/http/router.js';
import { createHttpServer } from './core/http/server.js';
import { WsRegistry } from './core/ws/registry.js';
import { createWsServer } from './core/ws/server.js';
import { AdminRegistry } from './core/admin/registry.js';
import { ModuleHost } from './core/modules/loader.js';
import { createAuth, purgeExpiredSessions } from './core/auth/index.js';
import { SetupState } from './core/setup/index.js';
import { watchAnnouncedAddress } from './core/sfu/address-watch.js';
import { watchRoomMedia } from './core/sfu/media-reconcile.js';
import { createEnforcer } from './core/moderation/enforce.js';
import { watchMuteExpiry } from './core/moderation/sweep.js';
import { ensureDefaults, listChannels, visibleChannels, PRIVATE_TEXT_SETTING } from './core/channels/index.js';
import { registerCoreRoutes } from './core/http/routes/index.js';
import { ONLINE_LIST_SETTING } from './core/http/routes/online.js';
import { createSfu } from './core/sfu/index.js';
import { createPush } from './core/push/index.js';
import { createGuided } from './core/guided/index.js';
import { PeerRegistry } from './core/peers/index.js';
import { createDeparture } from './core/peers/departure.js';
import { registerCoreWsHandlers } from './core/ws/handlers/core.js';
import { movePeer } from './core/peers/move.js';
import { getChannel } from './core/channels/index.js';
import { getUserById } from './core/users/index.js';
import { PROTOCOL, CORE_FEATURES } from './protocol/index.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export async function start(env = process.env) {
    // ── Config ───────────────────────────────────────────────────────────────
    let config;
    try {
        config = loadConfig(env);
    } catch (err) {
        if (err instanceof ConfigError) {
            // Before the logger exists, so this goes straight to stderr. A config error
            // must be readable by someone who has just run the installer.
            process.stderr.write(`\n${err.message}\n\nRun \`weave doctor\` for the full list of settings.\n\n`);
            process.exit(78); // EX_CONFIG
        }
        throw err;
    }

    const log = createLogger(config);
    for (const warning of config.warnings) log.warn({ evt: 'config.warning' }, warning);

    log.info(
        { evt: 'server.starting', version: pkg.version, node: process.version, exposure: config.exposure },
        `Weave ${pkg.version} starting on Node ${process.version}`,
    );

    // ── Storage ──────────────────────────────────────────────────────────────
    fs.mkdirSync(config.dataDir, { recursive: true });
    const db = openDatabase(config, log);
    migrateCore(db, log);
    purgeExpiredSessions(db);
    ensureDefaults(db, log);

    // ── Core services ────────────────────────────────────────────────────────
    const settings = new Settings(db, log);
    // Core's own switches, beside the modules' in the admin panel. Both loosen something the
    // server otherwise keeps to itself, so both start off.
    settings.define(PRIVATE_TEXT_SETTING, {
        type: 'boolean',
        label: 'Allow unsaved text chat in private rooms',
        help: 'Messages reach the room\'s members only and are never stored, so there is no history to read later.',
    }, false);
    settings.define(ONLINE_LIST_SETTING, {
        type: 'boolean',
        label: 'Show who is online before sign-in',
        help: 'Lets a sign-in page list the display names and pictures of people who are connected. Anybody who can open the page can see it.',
    }, false);
    const hooks = new HookBus(log);
    const router = new Router(log);
    const wsRegistry = new WsRegistry(log);
    const admin = new AdminRegistry();
    const auth = createAuth({ db, config, log });
    const setup = new SetupState({ db, config, log });
    // Guided accounts: the one-conversation restriction, consulted at every HTTP route and
    // on every socket frame in both directions. See core/guided.
    const guided = createGuided({ db });
    // Web Push: ringing a phone whose app is asleep. Optional by construction — a failure
    // here costs rings-while-closed, never the server — so it is caught rather than fatal,
    // and everything downstream treats a missing push as "send nothing".
    let push = null;
    try {
        push = createPush({ db, log, subject: vapidSubject(config.publicUrl), exposure: config.exposure });
    } catch (err) {
        log.error({ evt: 'push.unavailable', err }, 'Push could not start; calls will ring only open apps');
    }

    // ── Media ────────────────────────────────────────────────────────────────
    // A start that fails part-way must undo what it already started. The case that bit:
    // a port already taken. The tests' startWithRetry catches that and starts again with
    // fresh ports, and the failed attempt's mediasoup worker (a child process), timers and
    // database stayed open with nothing left to close them, so a test file that passed
    // never exited. Up to here nothing holds the process open but the log and database.
    async function abandonStart(err, stage) {
        try {
            await stage?.();
        } catch { /* the original failure is the one worth reporting */ }
        push?.stop();
        db.close();
        await log.closeTransport?.();
        throw err;
    }

    let sfu;
    try {
        sfu = await createSfu({ config, log, hooks });
    } catch (err) {
        // createSfu closes any worker it had already spawned before it throws.
        await abandonStart(err);
    }
    const peers = new PeerRegistry(log);
    // A dropped socket holds its peer for a grace window rather than ending it, so the client
    // can claim it back with every transport and producer intact. See departure.js.
    const departure = createDeparture({ peers });

    const ws = createWsServer({
        registry: wsRegistry,
        log,
        config,
        onDisconnect: (sock, code) => departure.onSocketClosed(sock, code),
        guided,
        // The privileged gates ask the database rather than trusting the join-time snapshot,
        // so granting or removing admin or tester takes effect on an open socket.
        rolesOf: (userId) => {
            const user = getUserById(db, userId);
            return { isAdmin: user?.isAdmin === true, isTester: user?.isTester === true };
        },
    });

    peers.onEnd = (peer, reason) => {
        // Removing the peer closed its transports, which stops the media; this tells
        // EVERYONE — every sidebar shows every room, and a roomless reader going offline
        // has to disappear from the members list too, which a room-scoped frame never did.
        ws.broadcast('peer_left', { cid: peer.cid, userId: peer.userId },
            (other) => Boolean(peers.get(other.cid)));
        // Logged because a departure used to leave no line of its own, only a socket close
        // that read the same whether the person had gone or was about to come straight back.
        const detachedForMs = peer.detached ? Date.now() - peer.detached.at : undefined;
        (peer.ws?.log ?? log).info({ evt: 'peer.left', reason, detachedForMs },
            `${peer.username} left (${reason})`);
        hooks.emit(HOOKS.PEER_LEAVE, { peer });
    };

    // Small shims so the module context can grant HTTP/WS registration without handing
    // a module the registry itself.
    const httpFacade = { register: (...args) => router.register(...args) };
    const wsFacade = {
        register: (...args) => wsRegistry.register(...args),
        send: ws.send,
        broadcast: ws.broadcast,
    };

    // ── Core routes ──────────────────────────────────────────────────────────
    // Registered under the 'core' owner, which is never disabled.

    // Unauthenticated by design: a client must be able to discover what this server is
    // and whether it can talk to it BEFORE it commits to logging in.
    router.register('core', 'GET', '/api/server-info', ({ json }) => {
        json(200, {
            product: 'weave',
            version: pkg.version,
            protocol: { min: PROTOCOL.MIN, max: PROTOCOL.MAX },
            instance: { name: config.instanceName, registration: 'invite_only' },
            features: [
                ...CORE_FEATURES,
                // Said before anybody signs in, so a sign-in page knows whether to ask.
                ...(settings.get(ONLINE_LIST_SETTING) === true ? ['online.public'] : []),
                ...moduleHost.enabled.map((id) => `module.${id}`),
                // A module may announce finer-grained capabilities, so a client can ask
                // "does this server broadcast chat anywhere" instead of guessing from
                // version numbers.
                ...moduleHost.enabled.flatMap((id) => moduleHost.manifestOf?.(id)?.features ?? []),
            ],
            setupRequired: countAdmins() === 0,
        });
    }, { auth: 'none' });

    router.register('core', 'GET', '/healthz', ({ json }) => {
        json(200, { ok: true, version: pkg.version, uptime: Math.floor(process.uptime()) });
    }, { auth: 'none' });

    // ── Modules ──────────────────────────────────────────────────────────────
    const moduleActions = {
        /** Move a peer, using the same path as a self-initiated or admin move. */
        movePeer(cid, channelId, reason = 'module') {
            const peer = peers.get(cid);
            const channel = getChannel(db, channelId);
            if (!peer || !channel) return false;
            return movePeer({ db, peer, channel, peers, sfu, ws, hooks, reason }).moved;
        },
        listChannels: () => listChannels(db),
        /** Re-send every connected client ITS view of the channel list. */
        announceChannels() {
            for (const peer of peers.all) {
                ws.send(peer.ws, 'channels', { channels: visibleChannels(db, peer.userId) });
            }
        },
    };

    const moduleHost = new ModuleHost({
        config, log, db, settings, hooks, admin, peers, actions: moduleActions, push,
        http: httpFacade,
        ws: wsFacade,
    });

    registerCoreRoutes({ router, db, config, log, auth, setup, hooks, moduleHost, sfu, peers, settings, push, guided, ws: wsFacade });
    // One enforcer, shared by the handler that applies a mute and the sweep that lifts an
    // expired one, so the two cannot drift into doing different things.
    const applyForceMute = createEnforcer({ peers, ws });
    registerCoreWsHandlers({
        registry: wsRegistry, peers, sfu, db, auth, log, hooks, ws, applyForceMute, guided,
    });

    // Everything started since the SFU, in the order stop() closes it.
    async function closeServices() {
        departure.stop();
        moduleHost.stopAll();
        await ws.close();
        await sfu.close();
    }

    try {
        moduleHost.discover(path.join(import.meta.dirname, 'modules'));
        await moduleHost.loadAll();
    } catch (err) {
        await abandonStart(err, closeServices);
    }

    function countAdmins() {
        return db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND is_disabled = 0').get().n;
    }

    // ── Listen ───────────────────────────────────────────────────────────────
    const server = createHttpServer({
        config, log, router, auth, guided,
        onUpgrade: (req, socket, head) => ws.handleUpgrade(req, socket, head),
    });

    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(config.httpPort, config.httpBind, resolve);
        });
    } catch (err) {
        // Not listening, so there is no server to close: only what was started before it.
        await abandonStart(err, closeServices);
    }

    log.info(
        {
            evt: 'server.ready',
            port: config.httpPort,
            bind: config.httpBind,
            modules: moduleHost.enabled,
            routes: router.routes.length,
            mediaPorts: sfu.ports,
            announcedAddress: sfu.announcedAddress,
        },
        `Listening on ${config.httpBind}:${config.httpPort} with ${moduleHost.enabled.length} module(s); `
        + `media on ${sfu.announcedAddress} UDP+TCP ${sfu.ports.join(', ')}`,
    );

    // Prints the setup banner if this server has no administrator yet.
    setup.begin({
        httpPort: config.httpPort,
        httpBind: config.httpBind,
        instanceName: config.instanceName,
        version: pkg.version,
        quiet: config.logLevel === 'silent',
    });

    // The announced address is a dynamic-DNS name on a home line: when the ISP moves the
    // address underneath it, every connected client is left sending media to somebody
    // else's IP. Nothing about that is visible to them, so the server watches the name
    // and asks everyone to rebuild the moment it moves.
    const stopAddressWatch = watchAnnouncedAddress({
        announcedAddress: config.announcedAddress,
        log, peers, sfu, ws: wsFacade,
    });

    // "Everyone in a voice channel hears everyone else" is an invariant nothing was
    // checking. Consuming is driven by events, and a client that misses one does not know
    // it missed anything — it never asks again and nothing errors. The server knows both
    // halves, so it reconciles them.
    const stopMediaReconcile = watchRoomMedia({ peers, ws: wsFacade, log });

    // A timed server mute is out of force the instant it expires, but somebody already
    // connected has a PAUSED producer that nothing would ever resume. This is what does.
    const stopMuteExpiry = watchMuteExpiry({ db, log, applyForceMute });

    hooks.emit(HOOKS.SERVER_READY, { config, version: pkg.version });

    // ── Shutdown ─────────────────────────────────────────────────────────────
    let stopping = false;
    async function stop(signal) {
        if (stopping) return;
        stopping = true;
        log.info({ evt: 'server.stopping', signal }, `Shutting down (${signal})`);

        hooks.emit(HOOKS.SERVER_STOPPING, {});
        stopAddressWatch();
        stopMediaReconcile();
        stopMuteExpiry();
        departure.stop();
        // Before the database closes: a module's timers must not outlive the thing they read.
        moduleHost.stopAll();
        // After the modules, whose last act may be a cancel or missed-call push: those are
        // abandoned rather than allowed to hold the process past the watchdog.
        push?.stop();
        await ws.close();
        await sfu.close();
        await new Promise((resolve) => server.close(resolve));
        // WAL means an unclean exit is survivable, but closing properly checkpoints it.
        db.close();

        log.info({ evt: 'server.stopped' }, 'Stopped cleanly');
        // Last, and after the final line: closing the transport ends logging entirely.
        await log.closeTransport?.();
    }

    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, () => {
            stop(signal).then(
                () => {
                    // Deliberately NOT process.exit(). pino writes through a worker
                    // thread, and exiting explicitly kills it mid-flush — which silently
                    // discards the shutdown log lines, i.e. precisely the ones you need
                    // when a service failed to stop cleanly. Everything above has been
                    // closed, so the event loop drains and Node exits on its own once
                    // the transport has written.
                    //
                    // The watchdog is unref'd: it cannot hold the process open by
                    // itself, but it still fires if something else is stuck, so a hung
                    // handle turns into a bounded shutdown instead of a hang.
                    setTimeout(() => {
                        log.error({ evt: 'server.stop_timeout' }, 'Shutdown did not complete in 5s; forcing exit');
                        process.exit(1);
                    }, 5000).unref();
                },
                (err) => {
                    log.error({ evt: 'server.stop_failed', err }, 'Shutdown failed');
                    process.exitCode = 1;
                },
            );
        });
    }

    // The old server had neither of these, so an unexpected throw took the process down
    // with no record of why.
    process.on('unhandledRejection', (err) => {
        log.error({ evt: 'process.unhandled_rejection', err }, 'Unhandled promise rejection');
    });
    process.on('uncaughtException', (err) => {
        log.fatal({ evt: 'process.uncaught_exception', err }, 'Uncaught exception — exiting');
        // Here we do want out, but flush first: a crash whose explanation was dropped on
        // the way to disk is a crash you get to debug twice.
        log.flush?.();
        stop('uncaughtException').finally(() => {
            setTimeout(() => process.exit(1), 1000).unref();
            process.exitCode = 1;
        });
    });

    return {
        config, log, db, settings, hooks, router, wsRegistry, admin, moduleHost, auth, setup,
        sfu, peers, server, ws, push,
        migrations: migrationStatus(db),
        stop,
    };
}

/**
 * The VAPID contact: this server's public https origin, or nothing.
 *
 * RFC 8292 asks for a way for a push service's operator to reach whoever is sending. The
 * server's own address is honest and already configured; an invented mailto: would not be.
 * A plain-http or unset URL gives no contact at all, which the RFC permits.
 */
function vapidSubject(publicUrl) {
    try {
        const url = new URL(publicUrl);
        return url.protocol === 'https:' ? url.origin : null;
    } catch {
        return null;
    }
}

/**
 * Is this file the program's entry point?
 *
 * Only auto-start when run directly, so tests can import and drive this. Both halves of
 * the comparison are load-bearing, and both have already been wrong once.
 *
 * `pathToFileURL`, because hand-building "file://" + a path gets the slash count wrong on
 * Windows — file://D:/x rather than file:///D:/x — and the guard silently never fires.
 *
  * `fs.realpathSync`, because the installed layout puts the code behind a symlink:
 * /opt/weave/current -> releases/<version>, so that an upgrade is a symlink flip and a
 * rollback is one flip back. Node resolves symlinks for `import.meta.url` but leaves
 * `process.argv[1]` exactly as written, so the two disagree, the process starts, does
 * nothing, and exits 0. systemd reports that as "Deactivated successfully".
 */
function isEntryPoint() {
    if (!process.argv[1]) return false;
    try {
        return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
    } catch {
        // A path that cannot be resolved is not one we were started from.
        return false;
    }
}

if (isEntryPoint()) {
    start().catch((err) => {
        process.stderr.write(`Failed to start: ${err?.stack ?? err}\n`);
        process.exit(1);
    });
}
