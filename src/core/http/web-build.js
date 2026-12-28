// Serving a built copy of the client: the web app at / and the guided phone app at /sis/.
//
// Both are vite output with the same shape — a shell, and an assets/ directory of hashed
// names — and both run people's sessions, so they share one policy and one containment
// check rather than two copies that drift. (The admin console keeps its own, tighter
// policy in static.js: it can edit the database and loads nothing from anywhere.)

import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './server.js';

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.ogg': 'audio/ogg',
    '.mp3': 'audio/mpeg',
    '.map': 'application/json; charset=utf-8',
};

/**
 * The app's Content-Security-Policy. Its own origin for script, socket and API; images and
 * media also from https and blob:, because a pasted meme or a link preview's picture comes
 * from wherever it lives. No framing, no plugins.
 */
const CSP = [
    "default-src 'self'",
    // wasm for the client's noise suppression (its denoise-worklet.js). Compiling wasm only:
    // it does not allow eval of script, which stays forbidden.
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "media-src 'self' https: blob:",
    "connect-src 'self' wss: ws:",
    // blob: for the fonts a theme pack brings (the client unpacks them into blob: URLs).
    "font-src 'self' data: blob:",
    "worker-src 'self'",
    // The official embed players the conversation shows inline (the client's embeds.js),
    // and nothing else may be framed.
    // 'self' for theme widgets: the browser build runs them in /api/themes/widget-host, a
    // sandboxed page of their own, because this policy would block them anywhere else.
    "frame-src 'self' https://www.youtube-nocookie.com https://platform.twitter.com https://www.instagram.com https://www.tiktok.com",
    "manifest-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
].join('; ');

/**
 * A `serve(relative, res, extraHeaders)` for one build directory. A null root is a build
 * that was never configured, and answers 404 like any other path that is not there.
 */
export function createBuildServer(root) {
    return (relative, res, extraHeaders = {}) => {
        if (!root) throw new HttpError(404, 'Not found.');
        // Resolve first, then contain: checking the raw request string would miss encodings.
        const file = path.resolve(root, relative);
        if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(403, 'Forbidden.');
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found.');
        const hashed = path.relative(root, file).startsWith('assets' + path.sep);
        res.writeHead(200, {
            'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': CSP,
            'Referrer-Policy': 'no-referrer',
            // Microphone and camera for calls, the screen for a share; nothing else.
            'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=()',
            // Vite's hashed assets never change under one name; everything else (the shell,
            // a service worker, a manifest) must be re-checked, or an update never lands.
            'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
            ...extraHeaders,
        });
        fs.createReadStream(file).pipe(res);
    };
}
