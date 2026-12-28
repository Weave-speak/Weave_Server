// The web client at /: served when there is one, absent when there is not, and contained.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { freePort, startWithRetry } from './helpers.js';
import { webRoot } from '../src/core/http/routes/web.js';

async function launch(t, { web = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-web-'));
    const root = path.join(dir, 'web');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    if (web) fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Weave</title>');
    fs.writeFileSync(path.join(root, 'assets', 'index-abc.js'), '// app');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'do not serve');
    let port;
    const app = await startWithRetry(async () => {
        port = await freePort();
        return {
            WEAVE_HTTP_PORT: String(port),
            WEAVE_HTTP_BIND: '127.0.0.1',
            WEAVE_MEDIA_PORT: String(await freePort()),
            WEAVE_ANNOUNCED_ADDRESS: '127.0.0.1',
            WEAVE_DATA_DIR: path.join(dir, 'data'),
            WEAVE_LOG_DIR: path.join(dir, 'logs'),
            WEAVE_LOG_LEVEL: 'silent',
            WEAVE_WEB_DIR: root,
        };
    });
    t.after(() => app.stop());
    const base = `http://127.0.0.1:${port}`;
    // Raw, because fetch() tidies `..` out of a path before it is ever sent.
    const raw = (url) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: url }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
    const invite = async () => {
        const post = async (url, body, token) => (await fetch(base + url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body),
        })).json();
        const code = fs.readFileSync(path.join(dir, 'data', 'setup-token'), 'utf8').trim();
        const admin = await post('/api/setup', { code, username: 'admin', password: 'a-long-enough-password' });
        return (await post('/api/invites', {}, admin.token)).invite.code;
    };
    return { base, raw, invite };
}

test('the web client is served at /, re-checked, with its hashed assets cached', async (t) => {
    const h = await launch(t);
    const shell = await fetch(`${h.base}/`);
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-type'), /text\/html/);
    assert.equal(shell.headers.get('cache-control'), 'no-cache');
    assert.match(shell.headers.get('content-security-policy'), /script-src 'self' 'wasm-unsafe-eval';/,
        'wasm for the noise suppression, and still no eval and no other origin');
    assert.match(shell.headers.get('permissions-policy'), /microphone=\(self\)/);

    const asset = await fetch(`${h.base}/assets/index-abc.js`);
    assert.match(asset.headers.get('content-type'), /javascript/);
    assert.match(asset.headers.get('cache-control'), /immutable/);
});

test('nothing outside the build is reachable, and the API is still the API', async (t) => {
    const h = await launch(t);
    for (const url of ['/assets/..%2f..%2fsecret.txt', '/assets/%2e%2e%2f%2e%2e%2fsecret.txt', '/assets/../../secret.txt', '/assets/']) {
        const res = await h.raw(url);
        assert.ok(res.status >= 400, `${url} answered ${res.status}`);
        assert.ok(!res.body.includes('do not serve'), url);
    }
    assert.equal((await (await fetch(`${h.base}/api/server-info`)).json()).product, 'weave');
    assert.equal((await fetch(`${h.base}/api/nope`)).status, 404, 'an unknown route is not the app shell');
});

test('an invite page offers the browser, with the code in the fragment', async (t) => {
    const h = await launch(t);
    const code = await h.invite();
    const page = await (await fetch(`${h.base}/invite/${code}`)).text();
    // A fragment is never sent to a server or written to its logs.
    assert.ok(page.includes(`href="/#/register?code=${encodeURIComponent(code)}"`), page);
});

test('with no build there is no web client, and the server still starts', async (t) => {
    const h = await launch(t, { web: false });
    assert.equal((await fetch(`${h.base}/`)).status, 404);
    assert.equal((await fetch(`${h.base}/api/server-info`)).status, 200);
});

test('a bundled build is used by default, and configuration wins over it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-webroot-'));
    const make = (name) => {
        const d = path.join(dir, name);
        fs.mkdirSync(d);
        fs.writeFileSync(path.join(d, 'index.html'), '');
        return d;
    };
    const bundled = make('bundled');
    const other = make('other');
    assert.equal(webRoot({ webDir: null }, bundled), bundled);
    assert.equal(webRoot({ webDir: other }, bundled), other);
    assert.equal(webRoot({ webDir: null }, path.join(dir, 'absent')), null);
});
