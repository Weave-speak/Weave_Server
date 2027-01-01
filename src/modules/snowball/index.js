// Snowballs: one person's client asks for one to be thrown at another person's screen.
//
// This is a relay and nothing more. Whether a snowball lands depends on both people having a
// theme with snowballs in it, and the server does not know what theme anybody has: that
// choice lives on each device and is never sent here (see the themes module). So the
// thrower's client only offers the command under such a theme, the throw goes to whoever was
// named, and THEIR client decides in private whether to show it. Nothing comes back saying
// which, and so nobody, this server included, can use a snowball to find out.
//
// Nothing is stored and nothing is logged. What is remembered, in memory and for seconds, is
// when somebody last threw and was last thrown at, so that a joke cannot become a way to
// keep a person from seeing their screen.

/** Between two throws by one person. */
export const THROW_EVERY_MS = 3000;
/** Between two snowballs reaching one person, whoever threw them. */
export const HIT_EVERY_MS = 4000;

export function register(ctx) {
    const threw = new Map();   // userId -> when they last threw
    const hit = new Map();     // userId -> when they were last thrown at

    const forgetBefore = (map, at) => { for (const [id, t] of map) if (t <= at) map.delete(id); };

    ctx.ws.on('throw', ({ ws, msg, fail }) => {
        const peer = ctx.peers.get(ws.cid);
        if (!peer) return fail(ws, 'not_joined', 'Connect first.');

        const now = Date.now();
        forgetBefore(threw, now - THROW_EVERY_MS);
        forgetBefore(hit, now - HIT_EVERY_MS);
        if (threw.has(peer.userId)) return fail(ws, 'too_soon', 'You are still packing the next snowball. Give it a few seconds.');

        // Every connection they have: somebody signed in on a phone and a computer is hit on
        // whichever of them has the theme.
        const targets = typeof msg.to === 'string' ? ctx.peers.forUser(msg.to) : [];
        if (!targets.length) return fail(ws, 'nobody_there', 'They are not online.');
        const { userId, username, displayName } = targets[0];
        if (hit.has(userId)) return fail(ws, 'too_soon', `${displayName} is still brushing off the last one. Give it a few seconds.`);

        threw.set(peer.userId, now);
        hit.set(userId, now);
        const by = { userId: peer.userId, username: peer.username, displayName: peer.displayName };
        for (const target of targets) ctx.ws.send(target.ws, 'hit', { by, at: now });
        ctx.ws.send(ws, 'thrown', { to: { userId, username, displayName }, at: now });
    });
}
