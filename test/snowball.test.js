// Snowballs: a throw reaches the person it names and nobody else, says nothing about
// anybody's theme, and cannot be used to keep somebody from seeing their screen.

import test from 'node:test';
import assert from 'node:assert/strict';

import { moduleHarness } from './module-harness.js';
import { THROW_EVERY_MS, HIT_EVERY_MS } from '../src/modules/snowball/index.js';

const errors = (c) => c.frames('error').map((e) => e.code);

test('a snowball reaches every connection of the person named, and only them', async () => {
    const h = await moduleHarness('snowball');
    const ana = h.connect('u-ana', h.general.id);
    const kesPc = h.connect('u-kes', h.general.id);
    const kesPhone = h.connect('u-kes');
    const moth = h.connect('u-moth', h.general.id);

    ana.send('snowball:throw', { to: 'u-kes' });
    for (const c of [kesPc, kesPhone]) {
        const [hit] = c.frames('snowball:hit');
        assert.deepEqual(hit.by, { userId: 'u-ana', username: 'ana', displayName: 'Ana' });
    }
    assert.equal(moth.frames('snowball:hit').length, 0);
    assert.equal(ana.frames('snowball:hit').length, 0);
    assert.equal(ana.frames('snowball:thrown')[0].to.displayName, 'Kes');
    h.stop();
});

test('the thrower is told it was thrown, never whether it landed', async () => {
    const h = await moduleHarness('snowball');
    const ana = h.connect('u-ana');
    h.connect('u-kes');
    ana.send('snowball:throw', { to: 'u-kes' });
    assert.deepEqual(Object.keys(ana.frames('snowball:thrown')[0]).sort(), ['at', 'to']);
    h.stop();
});

test('somebody who is not connected, or not anybody, is a refusal', async () => {
    const h = await moduleHarness('snowball');
    const ana = h.connect('u-ana');
    for (const to of ['u-zed', 'nobody', undefined, { id: 'u-ana' }]) ana.send('snowball:throw', { to });
    assert.deepEqual(errors(ana), ['nobody_there', 'nobody_there', 'nobody_there', 'nobody_there']);
    h.stop();
});

test('one person cannot throw again at once, and one person is not hit by everybody at once', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const h = await moduleHarness('snowball');
    const ana = h.connect('u-ana');
    const kes = h.connect('u-kes');
    const moth = h.connect('u-moth');

    ana.send('snowball:throw', { to: 'u-kes' });
    ana.send('snowball:throw', { to: 'u-moth' });
    assert.deepEqual(errors(ana), ['too_soon'], 'the same thrower, straight away');
    moth.send('snowball:throw', { to: 'u-kes' });
    assert.deepEqual(errors(moth), ['too_soon'], 'the same target, straight away');
    assert.equal(kes.frames('snowball:hit').length, 1);

    t.mock.timers.tick(Math.max(THROW_EVERY_MS, HIT_EVERY_MS));
    moth.send('snowball:throw', { to: 'u-kes' });
    assert.equal(kes.frames('snowball:hit').length, 2, 'and again once it has melted');
    h.stop();
});

test('you may throw one at yourself, which is how to see what it looks like', async () => {
    const h = await moduleHarness('snowball');
    const ana = h.connect('u-ana');
    ana.send('snowball:throw', { to: 'u-ana' });
    assert.equal(ana.frames('snowball:hit').length, 1);
    h.stop();
});
