// Themes and skins: the packs this server offers, and which one is its default.
//
// A pack is a .weaveskin — a zip in the spirit of a classic Winamp skin — that can recolour
// the client, move its regions, hide parts, reshape controls with its own images and icons,
// bring fonts, and run sandboxed widget scripts. Administrators upload and remove them;
// everybody signed in may list and download them. pack.js decides what a pack may contain
// and rebuilds it clean; this file stores and serves the result.
//
// What is NOT here, by design: anybody's choice of theme. That is a setting on each device,
// never sent to the server. The one theme fact the server holds about people at all is the
// default an administrator picked, and that is about the server, not about anyone.
//
// Traffic is kept small on purpose. The list is a few hundred bytes a pack and answers a
// repeat request with a 304; a pack is fetched once per rev, from a URL that changes when
// the pack does and is cached forever; and when an administrator changes anything, one
// message under a hundred bytes tells connected clients to look.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from '../../core/http/server.js';
import { audit } from '../../core/admin/audit.js';
import { LIMITS } from './schema.js';
import { processPack, PackRefused } from './pack.js';

const ID = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

// The widget page: the same small API the desktop and phone apps give a widget (theme/
// script-host.js in the client), with the script itself taken from the first 'code' message.
const WIDGET_HOST = `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent;color:inherit}#weave-canvas{display:block;width:100%;height:100%}</style>
</head><body><canvas id="weave-canvas"></canvas><script>
(function () {
  var handlers = {};
  var started = false;
  window.weave = {
    on: function (type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    canvas: document.getElementById('weave-canvas')
  };
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    var d = e.data;
    if (!d || typeof d.type !== 'string') return;
    if (d.type === 'code') {
      if (started || typeof d.payload !== 'string') return;
      started = true;
      try { (0, eval)(d.payload); } catch (err) {}
      return;
    }
    (handlers[d.type] || []).forEach(function (fn) { try { fn(d.payload); } catch (err) {} });
  });
})();
</script></body></html>`;
const REV = /^[a-f0-9]{16}$/;

export function register(ctx) {
    ctx.db.migrate();
    const db = ctx.db.handle;
    const dir = path.join(ctx.paths.data, 'themes');
    fs.mkdirSync(dir, { recursive: true });

    // An empty string is "Weave's own look". Chosen from the client's Themes screen, which
    // checks the id; the generic settings form does not show it.
    ctx.settings.define('defaultTheme', {
        type: 'string',
        label: 'Default theme',
        help: 'Downloaded and applied by every device that has not picked a theme of its own.',
    }, '');

    const fileOf = (rev) => path.join(dir, `${rev}.weaveskin`);
    const previewOf = (rev, ext) => path.join(dir, `${rev}.preview.${ext}`);
    const remove = (file) => { try { fs.unlinkSync(file); } catch { /* already gone */ } };
    const removeRev = (rev) => {
        remove(fileOf(rev));
        for (const ext of ['webp', 'png', 'jpg', 'jpeg']) remove(previewOf(rev, ext));
    };

    const rows = () => db.prepare('SELECT * FROM themes ORDER BY name COLLATE NOCASE').all();
    const rowOf = (id) => db.prepare('SELECT * FROM themes WHERE id = ?').get(id);

    function currentDefault() {
        const id = ctx.settings.get('defaultTheme') || '';
        const row = id ? rowOf(id) : null;
        return row ? { id: row.id, rev: row.rev } : null;
    }

    const entry = (r) => ({
        id: r.id,
        name: r.name,
        author: r.author,
        scheme: r.scheme,
        targets: JSON.parse(r.targets),
        rev: r.rev,
        bytes: r.bytes,
        swatch: JSON.parse(r.swatch),
        hasPreview: Boolean(r.preview),
        hasScripts: Boolean(r.has_scripts),
        updatedAt: r.updated_at,
    });

    /** The list's identity: what is offered and which is default. Any change, a new tag. */
    function etag() {
        const basis = JSON.stringify([rows().map((r) => `${r.id}@${r.rev}`), currentDefault()]);
        return `"${crypto.createHash('sha1').update(basis).digest('hex').slice(0, 20)}"`;
    }

    const announce = () => ctx.ws.broadcast('changed', { etag: etag() });

    // ── the list ─────────────────────────────────────────────────────────────
    ctx.http.route('GET', '/api/themes', ({ req, res, session, json }) => {
        const tag = etag();
        if (req?.headers?.['if-none-match'] === tag) {
            res.writeHead(304, { ETag: tag, 'Cache-Control': 'private, no-cache' });
            res.end();
            return;
        }
        const list = rows().map(entry);
        const body = { themes: list, default: currentDefault(), limits: { packs: LIMITS.packs, zipBytes: LIMITS.zipBytes } };
        // Administrators also see what the checks noticed, to decide whether to keep a pack.
        if (session?.isAdmin) {
            for (const [i, r] of rows().entries()) list[i].warnings = JSON.parse(r.warnings);
        }
        json(200, body, { ETag: tag, 'Cache-Control': 'private, no-cache' });
    });

    // ── one pack ─────────────────────────────────────────────────────────────
    const serve = (res, file, type, cache) => {
        if (!fs.existsSync(file)) throw new HttpError(404, 'No such theme.');
        res.writeHead(200, {
            'Content-Type': type,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': cache,
        });
        fs.createReadStream(file).pipe(res);
    };

    // Where the browser build runs a skin's widget scripts. The app's own page policy allows
    // no inline script, and a srcdoc frame inherits it, so widgets get a page of their own:
    // always loaded into <iframe sandbox="allow-scripts"> (an opaque origin, so it can reach
    // nothing of the app's), no network at all, framed only by this server's own pages. The
    // script arrives by postMessage from the parent, once.
    ctx.http.route('GET', '/api/themes/widget-host', ({ res }) => {
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; "
                + "style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
            'Referrer-Policy': 'no-referrer',
            'Cache-Control': 'public, max-age=3600',
        });
        res.end(WIDGET_HOST);
    }, { auth: 'none' });

    ctx.http.route('GET', '/api/themes/:id/:rev', ({ params, res }) => {
        const row = ID.test(params.id) && REV.test(params.rev) ? rowOf(params.id) : null;
        // A rev that is no longer current is gone, not served stale: the URL is a promise
        // that its bytes never change, and the cache relies on exactly that.
        if (!row || row.rev !== params.rev) throw new HttpError(404, 'No such theme.');
        serve(res, fileOf(row.rev), 'application/zip', 'private, max-age=31536000, immutable');
    });

    ctx.http.route('GET', '/api/themes/:id/:rev/preview', ({ params, res }) => {
        const row = ID.test(params.id) && REV.test(params.rev) ? rowOf(params.id) : null;
        if (!row || row.rev !== params.rev || !row.preview) throw new HttpError(404, 'No preview.');
        const ext = row.preview.split('.').pop().toLowerCase();
        const type = { webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' }[ext];
        serve(res, previewOf(row.rev, ext), type, 'private, max-age=31536000, immutable');
    });

    // ── administrators ───────────────────────────────────────────────────────
    ctx.http.route('POST', '/api/themes', ({ body, session, json, log }) => {
        const buffer = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
        let pack;
        try {
            pack = processPack(new Uint8Array(buffer));
        } catch (err) {
            if (err instanceof PackRefused) {
                throw new HttpError(400, `This pack cannot be used: ${err.problems[0]}`, { problems: err.problems });
            }
            throw err;
        }
        const m = pack.manifest;
        const existing = rowOf(m.id);
        if (!existing && db.prepare('SELECT COUNT(*) AS n FROM themes').get().n >= LIMITS.packs) {
            throw new HttpError(409, `This server already has the maximum of ${LIMITS.packs} themes.`);
        }

        fs.writeFileSync(fileOf(pack.rev), pack.zip);
        if (pack.preview) {
            const ext = pack.preview.path.split('.').pop().toLowerCase();
            fs.writeFileSync(previewOf(pack.rev, ext), pack.preview.data);
        }
        const now = Date.now();
        db.prepare(`
            INSERT INTO themes (id, name, author, scheme, targets, rev, bytes, swatch, preview, has_scripts, warnings, uploaded_by, created_at, updated_at)
            VALUES (@id, @name, @author, @scheme, @targets, @rev, @bytes, @swatch, @preview, @hasScripts, @warnings, @by, @now, @now)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name, author = excluded.author, scheme = excluded.scheme, targets = excluded.targets,
                rev = excluded.rev, bytes = excluded.bytes, swatch = excluded.swatch, preview = excluded.preview,
                has_scripts = excluded.has_scripts, warnings = excluded.warnings,
                uploaded_by = excluded.uploaded_by, updated_at = excluded.updated_at
        `).run({
            id: m.id, name: m.name, author: m.author ?? '', scheme: m.scheme, targets: JSON.stringify(m.targets),
            rev: pack.rev, bytes: pack.bytes, swatch: JSON.stringify(pack.swatch), preview: pack.preview?.path ?? null,
            hasScripts: pack.hasScripts ? 1 : 0, warnings: JSON.stringify(pack.warnings), by: session.userId, now,
        });
        if (existing && existing.rev !== pack.rev) removeRev(existing.rev);

        audit(db, { actorId: session.userId, action: existing ? 'theme.replace' : 'theme.add', target: m.id, detail: m.name });
        log.info({ evt: existing ? 'theme.replaced' : 'theme.added', id: m.id, rev: pack.rev },
            `${session.username} ${existing ? 'replaced' : 'added'} the theme "${m.name}"`);
        announce();
        json(existing ? 200 : 201, {
            id: m.id, name: m.name, rev: pack.rev, bytes: pack.bytes, replaced: Boolean(existing), warnings: pack.warnings,
        });
    }, { auth: 'admin', rawBody: true, maxBytes: LIMITS.zipBytes });

    ctx.http.route('PUT', '/api/themes/default', ({ body, session, json }) => {
        const id = body?.id ?? null;
        if (id !== null && (typeof id !== 'string' || !rowOf(id))) throw new HttpError(400, 'That theme is not on this server.');
        ctx.settings.set('defaultTheme', id ?? '');
        audit(db, { actorId: session.userId, action: 'theme.default', target: id ?? '', detail: id ? rowOf(id).name : 'built-in' });
        announce();
        json(200, { default: currentDefault() });
    }, { auth: 'admin' });

    ctx.http.route('DELETE', '/api/themes/:id', ({ params, session, json }) => {
        const row = rowOf(params.id);
        if (!row) throw new HttpError(404, 'No such theme.');
        db.prepare('DELETE FROM themes WHERE id = ?').run(row.id);
        removeRev(row.rev);
        // A deleted default is no default — devices following it go to Weave's own look.
        if (ctx.settings.get('defaultTheme') === row.id) ctx.settings.set('defaultTheme', '');
        audit(db, { actorId: session.userId, action: 'theme.remove', target: row.id, detail: row.name });
        announce();
        json(200, { removed: row.id });
    }, { auth: 'admin' });

    ctx.admin.panel({ id: 'themes', label: 'Themes', order: 55 });
}
