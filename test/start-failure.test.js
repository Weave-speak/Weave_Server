// A start that fails partway has to put back what it opened.
//
// Every test starts its server through startWithRetry, which retries with fresh ports when
// one turns out to be taken. Before this was fixed, the failed attempt left its mediasoup
// worker (a child process), its database, module timers and log transport open, so the
// test file's process could never exit: `npm test` hung in CI on roughly one run in two,
// on whichever file happened to lose a port race. The test passed; the process did not end.
//
// So the check is the one that matters: start in a child process with a port already
// taken, and see that the child exits on its own afterwards.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';

const SRC = path.join(import.meta.dirname, '..', 'src', 'index.js');

// Runs in the child. Takes the HTTP port, or both protocols of the media port, then starts.
const CHILD = `
import net from 'node:net';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { start } = await import(process.env.SRC);
const which = process.env.TAKEN;
const anyPort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const httpPort = await anyPort();
const mediaPort = await anyPort();
const tcp = net.createServer();
const udp = dgram.createSocket('udp4');
if (which === 'http') {
    await new Promise((resolve) => tcp.listen(httpPort, '127.0.0.1', resolve));
} else {
    await new Promise((resolve) => tcp.listen(mediaPort, '0.0.0.0', resolve));
    await new Promise((resolve) => udp.bind(mediaPort, '0.0.0.0', resolve));
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-startfail-'));
let failed = false;
try {
    await start({
        WEAVE_HTTP_PORT: String(httpPort),
        WEAVE_HTTP_BIND: '127.0.0.1',
        WEAVE_MEDIA_PORT: String(mediaPort),
        WEAVE_ANNOUNCED_ADDRESS: '127.0.0.1',
        WEAVE_DATA_DIR: path.join(dir, 'data'),
        WEAVE_LOG_DIR: path.join(dir, 'logs'),
        WEAVE_LOG_LEVEL: 'silent',
    });
} catch (err) {
    failed = /EADDRINUSE|address already in use/i.test(String(err?.message));
}
tcp.close();
udp.close();
console.log(failed ? 'START_FAILED_IN_USE' : 'UNEXPECTED');
`;

function runChild(taken) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], {
            env: { ...process.env, SRC, TAKEN: taken },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        // A process that has closed everything exits in well under a second. Ten is the
        // difference between "slow machine" and "something is still holding it open".
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve({ exited: false, out });
        }, 10_000);
        child.on('exit', (code) => {
            clearTimeout(timer);
            resolve({ exited: true, code, out });
        });
    });
}

for (const taken of ['http', 'media']) {
    test(`a start that finds the ${taken} port taken closes what it opened, so the process can exit`, async () => {
        const { exited, code, out } = await runChild(taken);
        assert.match(out, /START_FAILED_IN_USE/, `the start should have failed on the taken port:\n${out}`);
        assert.ok(exited, `the process was still running 10s after the failed start:\n${out}`);
        assert.equal(code, 0);
    });
}
