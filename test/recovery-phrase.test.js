// Choosing a new secret phrase: while resetting a password, and from inside an account.
//
// In a file of its own because the recovery limiter is per process and allows five wrong
// answers, which the other recovery tests spend on purpose.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freePort, startWithRetry } from './helpers.js';

const PASSWORD = 'a-long-enough-password';

async function launch() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-recover-'));
    let port;
    let mediaPort;

    const app = await startWithRetry(async () => {
        port = await freePort();
        mediaPort = await freePort();
        return {
            WEAVE_HTTP_PORT: String(port),
            WEAVE_HTTP_BIND: '127.0.0.1',
            WEAVE_MEDIA_PORT: String(mediaPort),
            WEAVE_ANNOUNCED_ADDRESS: '127.0.0.1',
            WEAVE_DATA_DIR: path.join(dir, 'data'),
            WEAVE_LOG_DIR: path.join(dir, 'logs'),
            WEAVE_LOG_LEVEL: 'silent',
        };
    });

    const call = async (method, url, { body, token } = {}) => {
        const res = await fetch(`http://127.0.0.1:${port}${url}`, {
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

    const code = fs.readFileSync(path.join(dir, 'data', 'setup-token'), 'utf8').trim();
    const admin = await call('POST', '/api/setup', {
        body: {
            code,
            username: 'rootadmin',
            password: 'a-long-enough-password',
            securityQuestion: 'first_pet',
            securityAnswer: 'Biscuit',
        },
    });
    assert.equal(admin.status, 201, JSON.stringify(admin.body));

    return {
        app, call, adminToken: admin.body.token,
        cleanup: async () => {
            await app.stop('test');
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

test('a reset can set a new passphrase at the same time, or not at all', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const reset = (body) => h.call('POST', '/api/auth/recover', { body: { username: 'rootadmin', ...body } });

    // Too short a phrase stops the whole thing: the password must not have changed either.
    const short = await reset({ answer: 'Biscuit', newPassword: 'a-brand-new-long-password', newRecoveryPhrase: 'short' });
    assert.equal(short.status, 400);
    assert.equal(short.body.field ?? short.body.detail?.field, 'newRecoveryPhrase');
    assert.equal((await h.call('POST', '/api/auth/login', {
        body: { username: 'rootadmin', password: 'a-long-enough-password' },
    })).status, 200, 'the old password still works');

    // Both change together, and the phrase replaces the question.
    assert.equal((await reset({
        answer: 'Biscuit', newPassword: 'a-brand-new-long-password', newRecoveryPhrase: 'correct horse battery',
    })).status, 200);
    assert.equal((await reset({ answer: 'Biscuit', newPassword: 'yet-another-password' })).status, 401);

    // Leaving it out leaves it alone.
    assert.equal((await reset({ recoveryPhrase: 'correct horse battery', newPassword: 'yet-another-password' })).status, 200);
    assert.equal((await reset({ recoveryPhrase: 'correct horse battery', newPassword: 'one-more-password-then' })).status, 200);
});

test('a secret phrase can be set by somebody who knows the password, and nobody else', async (t) => {
    const h = await launch();
    t.after(h.cleanup);

    const put = (body, token = h.adminToken) => h.call('PUT', '/api/me/recovery-phrase', { token, body });

    assert.equal((await h.call('PUT', '/api/me/recovery-phrase', { body: { recoveryPhrase: 'correct horse battery' } })).status, 401);
    assert.equal((await put({ currentPassword: 'not-the-password', recoveryPhrase: 'correct horse battery' })).status, 401,
        'an open session is not proof of being the owner');
    const short = await put({ currentPassword: PASSWORD, recoveryPhrase: 'short' });
    assert.equal(short.status, 400);

    const ok = await put({ currentPassword: PASSWORD, recoveryPhrase: 'correct horse battery' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await h.call('GET', '/api/me', { token: h.adminToken })).status, 200, 'nobody is signed out for it');
    assert.equal((await h.call('GET', '/api/me/security-question', { token: h.adminToken })).body.question, null,
        'a phrase takes the place of the question');

    assert.equal((await h.call('POST', '/api/auth/recover', {
        body: { username: 'rootadmin', answer: 'Biscuit', newPassword: 'should-not-work-at-all' },
    })).status, 401);
    assert.equal((await h.call('POST', '/api/auth/recover', {
        body: { username: 'rootadmin', recoveryPhrase: 'correct horse battery', newPassword: 'a-brand-new-long-password' },
    })).status, 200);
});
