// What a skin pack may contain, and what it may say.
//
// ONE FILE, THREE COPIES. This exact file lives in Weave_Client (src/theme/schema.js), the
// Android app (Weave SDK, same path) and Weave_Server (src/modules/themes/schema.js). The
// server checks a pack when an administrator uploads it; the clients check it again when
// they load it, because a client must never take a server's word for what is safe to put
// on screen. Change one copy, change all three — test/theme-schema.test.js in each repo
// pins the same fixtures.
//
// No imports, no DOM, no Node: it has to run unchanged in all three places.
//
// The shape of a pack, a zip in the spirit of a classic Winamp .wsz:
//
//   skin.json        required — see validateManifest
//   skin.css         optional — free-form CSS against the parts contract (PARTS below)
//   icons/<name>.svg optional — replaces a built-in icon by name
//   images/*         optional — webp, png, jpeg, gif
//   fonts/*.woff2    optional
//   scripts/*.js     optional — sandboxed widgets (see theme/script-host.js)
//   preview.(webp|png|jpg) optional — the picture in the theme list

/** The skin.json format this code understands. A pack with another is refused, not guessed at. */
export const FORMAT = 1;

/**
 * The version of the parts contract — the names in PARTS and REGIONS. Renaming or removing
 * a part bumps it; a pack made for an older one still loads, with a warning that it may
 * look wrong, because a skin that is slightly off is better than one that vanishes.
 */
export const PARTS_VERSION = 1;

export const LIMITS = Object.freeze({
    zipBytes: 5 * 1024 * 1024,
    unpackedBytes: 15 * 1024 * 1024,
    fileBytes: 5 * 1024 * 1024,
    files: 300,
    cssBytes: 256 * 1024,
    svgBytes: 64 * 1024,
    scriptBytes: 256 * 1024,
    scripts: 4,
    packs: 50,
});

/**
 * The regions a layout may place. Each is a block the shell already renders; a skin's
 * layout turns them into one grid on the window and puts each where it likes.
 *
 * A region left out of a layout is not shown — that is how a skin excludes a whole block.
 * Except the REQUIRED ones: the controls hold mute and leave, and the title bar holds
 * Settings and, on desktop, the only place the window can be dragged by.
 */
export const REGIONS = Object.freeze([
    'titlebar',   // the window's top bar: logo, connection, Settings
    'rail',       // direct messages
    'server',     // the server's name and the "where is everyone" button
    'search',     // search rooms and people
    'rooms',      // the room list, with who is in each room (the loom)
    'controls',   // your name, mute, deafen, camera, share, leave
    'room-head',  // the open room's name and topic
    'stage',      // live video and screen shares
    'timeline',   // the messages
    'notice',     // voice notices under the messages
    'composer',   // where a message is written
    'widget',     // empty unless a skin script draws in it
]);

export const REQUIRED_REGIONS = Object.freeze(['titlebar', 'controls']);

/**
 * Every named part a skin may style, resize or hide, with the region it lives in. These
 * are `data-part` attributes in the markup, which is the whole contract: class names are
 * the app's own business and may change in any release; these may not without bumping
 * PARTS_VERSION.
 */
export const PARTS = Object.freeze({
    // regions are parts too
    ...Object.fromEntries(REGIONS.map((r) => [r, r])),
    'app-shell': 'the whole window',
    logo: 'titlebar',
    'app-name': 'titlebar',
    connection: 'titlebar',
    'btn-settings': 'titlebar',
    'rail-item': 'rail',
    'server-name': 'server',
    'btn-browse': 'server',
    'room-group': 'rooms',
    channel: 'rooms',
    member: 'rooms',
    loom: 'rooms',
    'self-id': 'controls',
    'btn-mute': 'controls',
    'btn-deafen': 'controls',
    'btn-camera': 'controls',
    'btn-share': 'controls',
    'btn-leave': 'controls',
    'room-name': 'room-head',
    topic: 'room-head',
    tile: 'stage',
    message: 'timeline',
    typing: 'timeline',
    // A bubble drifting over the chat. It also carries data-heading="left" or "right", the
    // way it is drifting, so a skin can draw something leading it the right way round.
    bubble: 'timeline',
    // An unread count: on a rail tile, and beside a text room in the room list.
    badge: 'rail and rooms',
    'btn-attach': 'composer',
    'btn-emoji': 'composer',
    'btn-send': 'composer',
    'room-background': 'the strands behind the conversation',
});

/**
 * Parts no skin may hide. Somebody has to be able to mute, leave, find Settings, and see
 * and stop what they are sharing — whatever a pack from somebody else's server thinks
 * looks good. The CSS guard layer and a check after applying both enforce this.
 */
export const PROTECTED_PARTS = Object.freeze(['btn-mute', 'btn-leave', 'btn-settings', 'btn-share', 'btn-camera']);

/**
 * Tokens a skin.json may set, by kind. Everything in tokens.css except the z-index ladder
 * (a skin reordering layers can put a dialog under the page) and the noise texture (a URL).
 */
const T = (kind, names) => Object.fromEntries(names.map((n) => [n, kind]));
export const TOKENS = Object.freeze({
    ...T('triplet', ['accent-rgb', 'bg-void-rgb', 'ok-rgb', 'warn-rgb', 'bad-rgb', 'gold-rgb', 'pill-rgb', 'sep-rgb']),
    ...T('color', [
        'accent', 'accent-hi', 'accent-deep', 'accent-tint', 'accent-tint-hi', 'accent-glow', 'on-accent',
        'bg-void', 'bg-app', 'surface-0', 'surface-1', 'surface-2', 'surface-3', 'surface-4', 'video-backdrop',
        'line-soft', 'line', 'line-strong', 'ink', 'ink-dim', 'ink-faint', 'ink-ghost',
        'ok', 'warn', 'bad', 'gold', 'ok-soft', 'bad-soft', 'ok-text', 'strength-fair', 'bad-text',
        'presence-live', 'presence-idle', 'presence-busy', 'presence-off', 'scrim', 'focus-line',
    ]),
    ...T('length', [
        's-1', 's-2', 's-3', 's-4', 's-5', 's-6', 's-7', 's-8', 's-9',
        'r-1', 'r-2', 'r-3', 'r-4', 'r-5', 'r-pill',
        't-xs', 't-sm', 't-base', 't-md', 't-lg', 't-xl', 't-2xl',
        'rail-w', 'sidebar-w', 'members-w', 'titlebar-h', 'reading-max', 'timeline-min',
        'avatar-sm', 'avatar', 'avatar-lg', 'loom-row', 'loom-anchors-w', 'tap-min', 'dock-h',
    ]),
    ...T('number', ['lh-tight', 'lh']),
    ...T('font', ['font-sans', 'font-mono']),
    ...T('shadow', ['shadow-1', 'shadow-2', 'shadow-3', 'shadow-accent', 'shadow-lift', 'focus-ring']),
    ...T('time', ['dur-fast', 'dur', 'dur-slow']),
    ...T('ease', ['ease']),
});

/** What may be drawn behind the conversation. The first is the built-in look. */
export const SCENES = Object.freeze(['strands', 'snow-globe']);

/**
 * Extras the app itself performs, which a skin switches on by name. A skin cannot bring one
 * of its own: these draw over the whole window, which no pack's script may do.
 *
 *   snowball   one hits the screen when Weave opens, and people whose skins both ask for
 *              this can throw them at each other with /snowball
 *   frost      ice creeps in from the edges of the window while nobody is at it, and melts
 *              when they come back
 */
export const EFFECTS = Object.freeze(['snowball', 'frost']);

const ID = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const FILE = /^[a-z0-9][a-z0-9._-]{0,60}$/i;
const ICON = /^[a-zA-Z][a-zA-Z0-9]{0,39}$/;

/** Where a file in a pack may live, and what it may be. Anything else is refused by name. */
export function fileKind(path) {
    if (path === 'skin.json') return 'manifest';
    if (path === 'skin.css') return 'css';
    if (/^preview\.(webp|png|jpe?g)$/i.test(path)) return 'preview';
    const [dir, name, ...rest] = path.split('/');
    if (rest.length || !name || !FILE.test(name) || name.includes('..')) return null;
    if (dir === 'icons' && /\.svg$/i.test(name) && ICON.test(name.slice(0, -4))) return 'icon';
    if (dir === 'images' && /\.(webp|png|jpe?g|gif)$/i.test(name)) return 'image';
    if (dir === 'fonts' && /\.woff2$/i.test(name)) return 'font';
    if (dir === 'scripts' && /\.js$/i.test(name)) return 'script';
    return null;
}

/** The MIME type a pack file is served to the page as. Never the pack's own claim. */
export function mimeOf(path) {
    const ext = path.toLowerCase().split('.').pop();
    return {
        webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
        svg: 'image/svg+xml', woff2: 'font/woff2', js: 'text/javascript', css: 'text/css', json: 'application/json',
    }[ext] ?? 'application/octet-stream';
}

/**
 * A CSS value with no way out of the page.
 *
 * A short character set — no quotes, backslashes, semicolons or braces, so nothing can end
 * the declaration it sits in — and only the functions named, so no `url()`, `image-set()`
 * or `env()` can smuggle a request or read something about the device. `var()` may only
 * name a custom property.
 */
export function safeValue(value, fns = [], { quotes = false, max = 300 } = {}) {
    if (typeof value !== 'string' && typeof value !== 'number') return false;
    const s = String(value).trim();
    if (!s || s.length > max) return false;
    const chars = quotes ? /^[#a-zA-Z0-9 .,%()/+*_'"-]+$/ : /^[#a-zA-Z0-9 .,%()/+*_-]+$/;
    if (!chars.test(s)) return false;
    for (const m of s.matchAll(/([a-zA-Z-]+)\s*\(/g)) {
        if (!fns.includes(m[1].toLowerCase())) return false;
    }
    for (const m of s.matchAll(/var\(\s*([^),\s]*)/gi)) {
        if (!/^--[a-z0-9-]+$/.test(m[1])) return false;
    }
    // Balanced, or a value like `rgb(1 2 3` would swallow what follows it.
    let depth = 0;
    for (const ch of s) {
        if (ch === '(') depth++;
        if (ch === ')' && --depth < 0) return false;
    }
    return depth === 0;
}

const COLOUR_FNS = ['rgb', 'rgba', 'hsl', 'hsla', 'var', 'color-mix', 'oklch', 'oklab', 'lab', 'lch'];
const LENGTH_FNS = ['calc', 'min', 'max', 'clamp', 'var'];
const TRACK_FNS = ['minmax', 'repeat', 'fit-content', 'calc', 'min', 'max', 'clamp', 'var'];

const KIND_CHECK = {
    triplet: (v) => /^\d{1,3} \d{1,3} \d{1,3}$/.test(String(v).trim())
        && String(v).trim().split(' ').every((n) => Number(n) <= 255),
    color: (v) => safeValue(v, COLOUR_FNS),
    length: (v) => safeValue(v, LENGTH_FNS, { max: 120 }) && !/\d{5,}/.test(String(v)),
    number: (v) => /^\d{1,2}(\.\d{1,3})?$/.test(String(v).trim()),
    font: (v) => safeValue(v, [], { quotes: true, max: 200 }),
    shadow: (v) => safeValue(v, COLOUR_FNS.concat(LENGTH_FNS), { max: 300 }),
    time: (v) => /^\d{1,4}(\.\d+)?m?s$/.test(String(v).trim()),
    ease: (v) => safeValue(v, ['cubic-bezier', 'steps', 'linear'], { max: 80 }),
};

/**
 * A layout: rows of region names, as CSS grid-template-areas, plus optional track sizes.
 * Returns the problems, or [] when it is sound.
 */
export function checkLayout(layout, where) {
    const problems = [];
    if (layout === 'default' || layout == null) return problems;
    if (typeof layout !== 'object' || Array.isArray(layout)) return [`${where} must be "default" or an object`];
    const rows = layout.areas;
    if (!Array.isArray(rows) || !rows.length || rows.length > 8) return [`${where}.areas must be 1 to 8 rows`];
    const grid = rows.map((r) => String(r).trim().split(/\s+/));
    const width = grid[0].length;
    if (width > 8) problems.push(`${where}.areas may have at most 8 columns`);
    if (grid.some((r) => r.length !== width)) problems.push(`${where}.areas rows must all have ${width} columns`);
    const seen = new Map();
    grid.forEach((row, y) => row.forEach((name, x) => {
        if (name === '.') return;
        if (!REGIONS.includes(name)) { problems.push(`${where}.areas names "${name}", which is not a region`); return; }
        const box = seen.get(name) ?? { x0: x, x1: x, y0: y, y1: y, n: 0 };
        box.x0 = Math.min(box.x0, x); box.x1 = Math.max(box.x1, x);
        box.y0 = Math.min(box.y0, y); box.y1 = Math.max(box.y1, y);
        box.n++;
        seen.set(name, box);
    }));
    for (const [name, b] of seen) {
        if ((b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1) !== b.n) problems.push(`${where}.areas: "${name}" must be one rectangle`);
    }
    for (const r of REQUIRED_REGIONS) {
        if (!seen.has(r)) problems.push(`${where}.areas must place "${r}" — it holds controls nobody may lose`);
    }
    for (const key of ['columns', 'rows']) {
        if (layout[key] == null) continue;
        if (!safeValue(layout[key], TRACK_FNS, { max: 300 })) problems.push(`${where}.${key} is not a track list this app accepts`);
    }
    return problems;
}

/**
 * Check a parsed skin.json. Returns `{ ok, errors, warnings, manifest }`, where `manifest`
 * is the cleaned copy — only known keys, in their known shapes — and the only thing the
 * caller should go on to use.
 */
export function validateManifest(raw, { files = [] } = {}) {
    const errors = [];
    const warnings = [];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, errors: ['skin.json must be a JSON object'], warnings, manifest: null };
    }
    if (raw.format !== FORMAT) errors.push(`format must be ${FORMAT}`);
    if (!ID.test(raw.id ?? '')) errors.push('id must be 3 to 40 lowercase letters, digits or dashes');
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || name.length > 40) errors.push('name must be 1 to 40 characters');
    const author = typeof raw.author === 'string' ? raw.author.trim().slice(0, 60) : '';
    const scheme = raw.scheme ?? 'dark';
    if (!['dark', 'light'].includes(scheme)) errors.push('scheme must be "dark" or "light"');
    const targets = raw.targets ?? ['desktop', 'phone'];
    if (!Array.isArray(targets) || !targets.length || !targets.every((t) => ['desktop', 'phone'].includes(t))) {
        errors.push('targets must list "desktop", "phone" or both');
    }
    const partsVersion = raw.partsVersion ?? PARTS_VERSION;
    if (partsVersion !== PARTS_VERSION) warnings.push(`made for parts version ${partsVersion}; this app has ${PARTS_VERSION}, so parts may have moved`);

    const tokens = {};
    if (raw.tokens != null) {
        if (typeof raw.tokens !== 'object' || Array.isArray(raw.tokens)) errors.push('tokens must be an object');
        else {
            for (const [key, value] of Object.entries(raw.tokens)) {
                const k = key.replace(/^--/, '');
                const kind = TOKENS[k];
                if (!kind) { warnings.push(`token "${k}" is not themeable and was ignored`); continue; }
                if (!KIND_CHECK[kind](value)) { errors.push(`token "${k}" has a value this app will not use: ${String(value).slice(0, 60)}`); continue; }
                tokens[k] = String(value).trim();
            }
        }
    }

    const layout = {};
    for (const app of ['desktop', 'phone']) {
        const l = raw.layout?.[app] ?? 'default';
        const problems = checkLayout(l, `layout.${app}`);
        errors.push(...problems);
        layout[app] = l === 'default' ? 'default' : {
            areas: l.areas.map((r) => String(r).trim().split(/\s+/).join(' ')),
            ...(l.columns ? { columns: String(l.columns).trim() } : {}),
            ...(l.rows ? { rows: String(l.rows).trim() } : {}),
        };
    }

    const hide = [];
    for (const part of raw.hide ?? []) {
        if (!(part in PARTS)) { warnings.push(`hide names "${part}", which is not a part`); continue; }
        if (PROTECTED_PARTS.includes(part) || REQUIRED_REGIONS.includes(part)) {
            errors.push(`"${part}" cannot be hidden`);
            continue;
        }
        if (!hide.includes(part)) hide.push(part);
    }

    const canvas = {};
    const c = raw.canvas ?? {};
    for (const hueKey of ['warpHue', 'webHue']) {
        if (c[hueKey] == null) continue;
        if (!Number.isInteger(c[hueKey]) || c[hueKey] < 0 || c[hueKey] > 359) errors.push(`canvas.${hueKey} must be a whole number from 0 to 359`);
        else canvas[hueKey] = c[hueKey];
    }
    if (c.lightness != null) {
        if (!Number.isInteger(c.lightness) || c.lightness < -30 || c.lightness > 30) errors.push('canvas.lightness must be a whole number from -30 to 30');
        else canvas.lightness = c.lightness;
    }
    for (const flag of ['loom', 'background']) {
        if (c[flag] == null) continue;
        if (!['on', 'off'].includes(c[flag])) errors.push(`canvas.${flag} must be "on" or "off"`);
        else canvas[flag] = c[flag];
    }
    if (c.scene != null) {
        if (!SCENES.includes(c.scene)) errors.push(`canvas.scene must be one of: ${SCENES.join(', ')}`);
        else canvas.scene = c.scene;
    }

    // Warned about rather than refused: a pack made for a newer Weave still has its colours.
    const effects = [];
    if (raw.effects != null && !Array.isArray(raw.effects)) errors.push('effects must be a list');
    else {
        for (const e of raw.effects ?? []) {
            if (!EFFECTS.includes(e)) warnings.push(`effects names "${String(e).slice(0, 40)}", which this app does not have`);
            else if (!effects.includes(e)) effects.push(e);
        }
    }

    const widgets = [];
    for (const w of raw.widgets ?? []) {
        const script = typeof w?.script === 'string' ? w.script : '';
        if (fileKind(script) !== 'script') { errors.push(`widgets: "${script}" is not a script in scripts/`); continue; }
        if (files.length && !files.includes(script)) { errors.push(`widgets: ${script} is not in the pack`); continue; }
        widgets.push({ script, area: 'widget' });
    }
    if (widgets.length > LIMITS.scripts) errors.push(`at most ${LIMITS.scripts} widgets`);

    const manifest = {
        format: FORMAT, partsVersion: PARTS_VERSION, id: raw.id, name, ...(author ? { author } : {}),
        scheme, targets: [...new Set(targets)], tokens, layout, hide, canvas, effects, widgets,
    };
    return { ok: errors.length === 0, errors, warnings, manifest };
}

/** Five colours that stand for a pack in a list, without downloading it. */
export function swatchOf(manifest) {
    const t = manifest?.tokens ?? {};
    const rgb = (trip) => (trip ? `rgb(${trip})` : null);
    return [
        t['bg-app'] ?? rgb(t['bg-void-rgb']) ?? '#0d0c14',
        t['surface-2'] ?? '#1a1730',
        t.accent ?? rgb(t['accent-rgb']) ?? '#8b5cf6',
        t.ink ?? '#eceaf5',
        t['accent-hi'] ?? '#a78bfa',
    ].map((v) => (KIND_CHECK.color(v) ? v : '#888'));
}
