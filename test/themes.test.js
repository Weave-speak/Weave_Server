// Themes and skins: what a pack may contain, and the routes that store and serve packs.
//
// Most of the weight is on refusal. A pack comes from an administrator, but it is then run
// on every device that picks it, including while that device is talking on a different
// server — so the checks that keep a skin to appearance only are what these pin down.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { freePort, startWithRetry } from './helpers.js';
import { validateManifest, checkLayout, safeValue, fileKind, swatchOf } from '../src/modules/themes/schema.js';
import { cleanSvg } from '../src/modules/themes/svg.js';
import { cleanCss, CssRefused } from '../src/modules/themes/css.js';
import { processPack, PackRefused } from '../src/modules/themes/pack.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(32).fill(1)]);
const WOFF2 = new Uint8Array([...strToU8('wOF2'), ...new Array(32).fill(0)]);

const manifest = (over = {}) => ({
    format: 1, id: 'midnight-amp', name: 'Midnight Amp', scheme: 'dark', targets: ['desktop'], ...over,
});

/** A .weaveskin from { path: string | Uint8Array }. */
const zip = (files) => zipSync(Object.fromEntries(Object.entries(files).map(([p, d]) => [p, typeof d === 'string' ? strToU8(d) : d])));

// ── skin.json ────────────────────────────────────────────────────────────────

test('a minimal skin.json is accepted and cleaned to known keys only', () => {
    const r = validateManifest({ ...manifest(), extra: 'dropped', tokens: { 'accent-rgb': '20 184 166', '--ink': '#e6f4f1' } });
    assert.ok(r.ok, r.errors.join('; '));
    assert.equal(r.manifest.extra, undefined);
    assert.deepEqual(r.manifest.tokens, { 'accent-rgb': '20 184 166', ink: '#e6f4f1' });
    assert.equal(r.manifest.layout.desktop, 'default');
});

test('token values that could reach outside the page are refused', () => {
    for (const bad of ['url(http://x/y.png)', 'red; background: url(x)', 'var(--x) }', 'expression(alert(1))', 'env(safe-area-inset-top)']) {
        const r = validateManifest(manifest({ tokens: { ink: bad } }));
        assert.equal(r.ok, false, bad);
    }
    assert.ok(validateManifest(manifest({ tokens: { ink: 'rgb(var(--accent-rgb) / 0.4)' } })).ok);
    assert.ok(validateManifest(manifest({ tokens: { 'font-sans': '"Comic Neue", system-ui, sans-serif' } })).ok);
});

test('z-index and the noise texture are not themeable, and say so', () => {
    const r = validateManifest(manifest({ tokens: { 'z-modal': '1', noise: 'none' } }));
    assert.ok(r.ok);
    assert.deepEqual(r.manifest.tokens, {});
    assert.equal(r.warnings.length, 2);
});

test('protected parts and required regions can be neither hidden nor left out', () => {
    assert.equal(validateManifest(manifest({ hide: ['btn-mute'] })).ok, false);
    assert.equal(validateManifest(manifest({ hide: ['controls'] })).ok, false);
    assert.ok(validateManifest(manifest({ hide: ['topic', 'rail'] })).ok);
    assert.match(checkLayout({ areas: ['rail timeline'] }, 'layout.desktop').join(' '), /titlebar/);
});

test('a layout must use real regions, each as one rectangle', () => {
    assert.deepEqual(checkLayout({ areas: ['titlebar titlebar', 'controls timeline'] }, 'l'), []);
    assert.match(checkLayout({ areas: ['titlebar nope', 'controls timeline'] }, 'l').join(), /not a region/);
    assert.match(checkLayout({ areas: ['titlebar timeline', 'controls titlebar'] }, 'l').join(), /one rectangle/);
    assert.match(checkLayout({ areas: ['titlebar', 'controls timeline'] }, 'l').join(), /columns/);
    assert.match(checkLayout({ areas: ['titlebar', 'controls'], rows: 'url(x)' }, 'l').join(), /track list/);
});

test('only known places in a pack are files', () => {
    assert.equal(fileKind('skin.json'), 'manifest');
    assert.equal(fileKind('images/frame.png'), 'image');
    assert.equal(fileKind('icons/mic.svg'), 'icon');
    assert.equal(fileKind('scripts/vis.js'), 'script');
    assert.equal(fileKind('../etc/passwd'), null);
    assert.equal(fileKind('images/sub/x.png'), null);
    assert.equal(fileKind('README.md'), null);
});

test('safeValue rejects quotes and unbalanced brackets that could end a declaration', () => {
    assert.equal(safeValue('rgb(1 2 3'), false);
    assert.equal(safeValue('1px"'), false);
    assert.equal(safeValue('calc(1px + 2px)', ['calc']), true);
});

test('a swatch is always five colours', () => {
    assert.equal(swatchOf({ tokens: {} }).length, 5);
});

// ── icons ────────────────────────────────────────────────────────────────────

test('an icon is rebuilt from allowed parts only', () => {
    const dirty = `<?xml version="1.0"?><!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" onload="alert(1)">
      <script>alert(1)</script><foreignObject><div>x</div></foreignObject>
      <path d="M1 1L5 5" fill="url(#g)" onclick="x()"/><use href="https://evil/x.svg#a"/><use href="#g"/>
      <a href="javascript:alert(1)"><circle r="2"/></a><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></svg>`;
    const clean = cleanSvg(dirty);
    assert.ok(clean.startsWith('<svg'));
    for (const bad of ['script', 'onload', 'onclick', 'foreignObject', 'evil', 'javascript', '<a', 'xmlns']) {
        assert.ok(!clean.includes(bad), `${bad} survived: ${clean}`);
    }
    assert.match(clean, /<path d="M1 1L5 5" fill="url\(#g\)"\/>/);
    assert.match(clean, /<use href="#g"\/>/);
    assert.match(clean, /<linearGradient id="g">/);
    assert.match(clean, /aria-hidden="true"/);
});

test('something that is not an SVG is refused rather than emptied', () => {
    assert.equal(cleanSvg('<html><body>hi</body></html>'), null);
    assert.equal(cleanSvg('just text'), null);
});

// ── skin.css ─────────────────────────────────────────────────────────────────

test('pack files in url() are rewritten to pack: references', () => {
    const { css } = cleanCss('[data-part="btn-mute"] { background: url(images/mute.png) no-repeat; } @font-face { font-family: X; src: url("fonts/x.woff2"); }',
        ['images/mute.png', 'fonts/x.woff2']);
    assert.match(css, /url\("pack:images\/mute.png"\)/);
    assert.match(css, /url\("pack:fonts\/x.woff2"\)/);
});

test('anything that could load from outside the pack is refused', () => {
    const cases = [
        'a { background: url(https://tracker.example/p.png) }',
        'a { background: url(//tracker.example/p.png) }',
        'a { background: url(images/missing.png) }',
        '@import "https://x/y.css";',
        '@layer weave-guard { a { display: none !important } }',
        'a { background: image-set("https://x/y.png" 1x) }',
        'a { padding-top: env(safe-area-inset-top) }',
        'a { b\\ackground: red }',
        'a { behavior: url(x.htc) }',
        '@namespace svg url(http://www.w3.org/2000/svg);',
    ];
    for (const src of cases) {
        assert.throws(() => cleanCss(src, ['images/ok.png']), CssRefused, src);
    }
});

test('filters over the video stage are stripped with a warning, not refused', () => {
    const { css, warnings } = cleanCss('[data-part="tile"] { backdrop-filter: blur(4px); color: red }', []);
    assert.ok(!css.includes('backdrop-filter'));
    assert.match(css, /color:red/);
    assert.equal(warnings.length, 1);
});

// ── the whole pack ───────────────────────────────────────────────────────────

test('a pack is rebuilt with only what passed, and the same pack gets the same rev', () => {
    const files = {
        'skin.json': JSON.stringify(manifest({ widgets: [{ script: 'scripts/vis.js' }] })),
        'skin.css': '[data-part="rail"] { background: url(images/bg.png) }',
        'images/bg.png': PNG,
        'fonts/f.woff2': WOFF2,
        'icons/mic.svg': '<svg viewBox="0 0 24 24"><path d="M1 1"/></svg>',
        'scripts/vis.js': 'weave.on("voices", () => {});',
        'scripts/unused.js': '1',
        'README.md': 'not a skin file',
        '__MACOSX/._skin.json': 'junk',
    };
    const a = processPack(zip(files));
    const b = processPack(zip(files));
    assert.equal(a.rev, b.rev, 'deterministic');
    assert.match(a.rev, /^[a-f0-9]{16}$/);
    const inside = Object.keys(unzipSync(a.zip)).sort();
    assert.deepEqual(inside, ['fonts/f.woff2', 'icons/mic.svg', 'images/bg.png', 'scripts/vis.js', 'skin.css', 'skin.json']);
    assert.ok(a.hasScripts);
    assert.ok(a.warnings.some((w) => w.includes('README.md')));
    assert.ok(a.warnings.some((w) => w.includes('unused.js')));
    assert.match(strFromU8(unzipSync(a.zip)['skin.css']), /pack:images\/bg.png/);
});

test('a file whose bytes are not what its name says is refused', () => {
    assert.throws(() => processPack(zip({ 'skin.json': JSON.stringify(manifest()), 'images/x.png': strToU8('<svg onload=alert(1)>') })), PackRefused);
});

test('a pack that claims too much unpacked size is refused before inflating', () => {
    assert.throws(() => processPack(zip({ 'skin.json': JSON.stringify(manifest()), 'images/big.png': new Uint8Array(6 * 1024 * 1024) })), /larger than 5 MB/);
});

test('every problem is reported at once', () => {
    try {
        processPack(zip({ 'skin.json': JSON.stringify(manifest({ hide: ['btn-leave'], tokens: { ink: 'url(x)' } })) }));
        assert.fail('should refuse');
    } catch (err) {
        assert.ok(err instanceof PackRefused);
        assert.ok(err.problems.length >= 2, err.problems.join('; '));
    }
});

// ── the routes, against a running server ─────────────────────────────────────

async function launch() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-themes-'));
    let httpPort;
    const app = await startWithRetry(async () => {
        httpPort = await freePort();
        return {
            WEAVE_HTTP_PORT: String(httpPort), WEAVE_HTTP_BIND: '127.0.0.1',
            WEAVE_MEDIA_PORT: String(await freePort()), WEAVE_ANNOUNCED_ADDRESS: '127.0.0.1',
            WEAVE_DATA_DIR: path.join(dir, 'data'), WEAVE_LOG_DIR: path.join(dir, 'logs'), WEAVE_LOG_LEVEL: 'silent',
        };
    });
    const base = `http://127.0.0.1:${httpPort}`;
    const call = async (method, url, { body, token, raw, headers = {} } = {}) => {
        const res = await fetch(base + url, {
            method,
            headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
            body: raw ?? (body ? JSON.stringify(body) : undefined),
        });
        const buf = Buffer.from(await res.arrayBuffer());
        let parsed = null;
        try { parsed = buf.length ? JSON.parse(buf.toString('utf8')) : null; } catch { parsed = null; }
        return { status: res.status, body: parsed, bytes: buf, headers: res.headers };
    };
    const code = fs.readFileSync(path.join(dir, 'data', 'setup-token'), 'utf8').trim();
    const admin = await call('POST', '/api/setup', { body: { code, username: 'admin', password: 'a-long-enough-password' } });
    const invite = await call('POST', '/api/invites', { token: admin.body.token, body: { maxUses: 1 } });
    const member = await call('POST', '/api/auth/register', {
        body: { inviteCode: invite.body.invite.code, username: 'member', password: 'another-long-password' },
    });
    return {
        call, admin: admin.body.token, member: member.body.token, dataDir: path.join(dir, 'data'),
        cleanup: async () => { await app.stop('test'); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

test('themes are on by default and advertised', async (t) => {
    const h = await launch();
    t.after(h.cleanup);
    const info = await h.call('GET', '/api/server-info');
    assert.ok(info.body.features.includes('module.themes'));
    const list = await h.call('GET', '/api/themes', { token: h.member });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.themes, []);
    assert.equal(list.body.default, null);

    // The browser build's widget page: public, sandbox-only, and no network for the widget.
    const host = await h.call('GET', '/api/themes/widget-host');
    assert.equal(host.status, 200);
    assert.match(host.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(host.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.match(host.bytes.toString('utf8'), /e\.source !== window\.parent/);
});

test('an admin adds, replaces, defaults and removes a pack; members only read', async (t) => {
    const h = await launch();
    t.after(h.cleanup);
    const pack = zip({ 'skin.json': JSON.stringify(manifest()), 'preview.png': PNG });

    const refused = await h.call('POST', '/api/themes', { token: h.member, raw: pack });
    assert.equal(refused.status, 403);

    const added = await h.call('POST', '/api/themes', { token: h.admin, raw: pack });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const rev1 = added.body.rev;

    const list = await h.call('GET', '/api/themes', { token: h.member });
    assert.equal(list.body.themes.length, 1);
    assert.equal(list.body.themes[0].rev, rev1);
    assert.equal(list.body.themes[0].hasPreview, true);
    const tag = list.headers.get('etag');
    assert.ok(tag);

    // The repeat check every client makes costs a 304 and no body.
    const again = await h.call('GET', '/api/themes', { token: h.member, headers: { 'If-None-Match': tag } });
    assert.equal(again.status, 304);
    assert.equal(again.bytes.length, 0);

    const file = await h.call('GET', `/api/themes/midnight-amp/${rev1}`, { token: h.member });
    assert.equal(file.status, 200);
    assert.match(file.headers.get('cache-control'), /immutable/);
    assert.ok(unzipSync(new Uint8Array(file.bytes))['skin.json']);
    assert.equal((await h.call('GET', `/api/themes/midnight-amp/${rev1}/preview`, { token: h.member })).status, 200);

    // Replacing gets a new rev, and the old URL stops answering rather than serving stale.
    const replaced = await h.call('POST', '/api/themes', { token: h.admin, raw: zip({ 'skin.json': JSON.stringify(manifest({ name: 'Midnight Amp 2' })) }) });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.replaced, true);
    assert.notEqual(replaced.body.rev, rev1);
    assert.equal((await h.call('GET', `/api/themes/midnight-amp/${rev1}`, { token: h.member })).status, 404);
    assert.ok(!fs.existsSync(path.join(h.dataDir, 'themes', `${rev1}.weaveskin`)));
    const moved = await h.call('GET', '/api/themes', { token: h.member, headers: { 'If-None-Match': tag } });
    assert.equal(moved.status, 200, 'a replaced pack is a changed list');

    assert.equal((await h.call('PUT', '/api/themes/default', { token: h.member, body: { id: 'midnight-amp' } })).status, 403);
    const def = await h.call('PUT', '/api/themes/default', { token: h.admin, body: { id: 'midnight-amp' } });
    assert.equal(def.status, 200);
    assert.equal((await h.call('GET', '/api/themes', { token: h.member })).body.default.id, 'midnight-amp');
    assert.equal((await h.call('PUT', '/api/themes/default', { token: h.admin, body: { id: 'nope-nope' } })).status, 400);

    const gone = await h.call('DELETE', '/api/themes/midnight-amp', { token: h.admin });
    assert.equal(gone.status, 200);
    const after = await h.call('GET', '/api/themes', { token: h.member });
    assert.deepEqual(after.body.themes, []);
    assert.equal(after.body.default, null, 'a deleted default is no default');
});

test('a refused pack says every reason, and nothing is stored', async (t) => {
    const h = await launch();
    t.after(h.cleanup);
    const bad = zip({ 'skin.json': JSON.stringify(manifest({ hide: ['btn-mute'] })), 'skin.css': 'a{background:url(https://x/y)}' });
    const res = await h.call('POST', '/api/themes', { token: h.admin, raw: bad });
    assert.equal(res.status, 400);
    assert.ok(res.body.detail.problems.length >= 2);
    assert.deepEqual((await h.call('GET', '/api/themes', { token: h.admin })).body.themes, []);
});

test('a skin may ask for the snow globe and the snowball, and only for what there is', () => {
    const ok = validateManifest(manifest({ canvas: { scene: 'snow-globe' }, effects: ['snowball', 'snowball'] }));
    assert.equal(ok.ok, true);
    assert.equal(ok.manifest.canvas.scene, 'snow-globe');
    assert.deepEqual(ok.manifest.effects, ['snowball']);

    assert.match(validateManifest(manifest({ canvas: { scene: 'aquarium' } })).errors.join(), /canvas\.scene/);
    assert.match(validateManifest(manifest({ effects: 'snowball' })).errors.join(), /effects/);
    const newer = validateManifest(manifest({ effects: ['confetti'] }));
    assert.equal(newer.ok, true, 'a pack for a newer Weave still has its colours');
    assert.match(newer.warnings.join(), /confetti/);
    assert.deepEqual(validateManifest(manifest()).manifest.effects, []);
});
