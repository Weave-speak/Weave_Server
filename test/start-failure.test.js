// A start that fails part-way must leave nothing running.
//
// startWithRetry (helpers.js) retries a start whose port was taken. Before this was
// fixed, the failed attempt's mediasoup worker — a child process — stayed alive with
// nothing able to close it, so the test file passed every test and then never exited.
// In CI that was a job hung for ten minutes with an orphan mediasoup-worker, and it
// came and went with whether some other process happened to grab a port in between.
//
// So: take the port on purpose, and check that the failed start left no child process
// behind. ProcessWrap is the handle a spawned worker holds on this process.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start } from '../src/index.js';
import { freePort } from './helpers.js';

const children = () => process.getActiveResourcesInfo().filter((r) => r === 'ProcessWrap').length;

async function occupy(port, host) {
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
        blocker.once('error', reject);
        blocker.listen(port, host, resolve);
    });
    return blocker;
}

async function failedStart(which, logLevel = 'silent') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-startfail-'));
    const httpPort = await freePort();
    const mediaPort = await freePort();
    const blocker = which === 'http'
        ? await occupy(httpPort, '127.0.0.1')
        // The SFU binds this machine's own address, so the wildcard covers it.
        : await occupy(mediaPort, '0.0.0.0');
    const before = children();
    try {
        await assert.rejects(start({
            WEAVE_HTTP_PORT: String(httpPort),
            WEAVE_HTTP_BIND: '127.0.0.1',
            WEAVE_MEDIA_PORT: String(mediaPort),
            WEAVE_ANNOUNCED_ADDRESS: '127.0.0.1',
            WEAVE_DATA_DIR: path.join(dir, 'data'),
            WEAVE_LOG_DIR: path.join(dir, 'logs'),
            WEAVE_LOG_LEVEL: logLevel,
        }), (err) => /EADDRINUSE|address already in use/i.test(`${err?.code} ${err?.message}`));
        // A closed worker's handle goes once its process has exited, which is not
        // synchronous with close(): give it a moment rather than racing it.
        for (let i = 0; i < 50 && children() > before; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(children(), before, 'a mediasoup worker outlived the failed start');
    } finally {
        await new Promise((resolve) => blocker.close(resolve));
    }
}

test('a start whose HTTP port is taken leaves no mediasoup worker running', async () => {
    await failedStart('http');
});

test('a start whose media port is taken leaves no mediasoup worker running', async () => {
    await failedStart('media');
});

test('a failed start with a real log transport still lets the process exit', async () => {
    await failedStart('http', 'info');
});
