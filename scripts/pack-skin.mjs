#!/usr/bin/env node
// Make a .weaveskin from a folder, and check it the way the server will when it is uploaded.
//
//   node scripts/pack-skin.mjs docs/themes/classic-amp            -> classic-amp.weaveskin
//   node scripts/pack-skin.mjs docs/themes/classic-amp out.weaveskin
//
// Prints every reason a pack would be refused, and every warning, without a server running.
// The file written is the folder as it is; the server rebuilds its own clean copy on upload.

import fs from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';
import { processPack, PackRefused } from '../src/modules/themes/pack.js';

const [folder, outArg] = process.argv.slice(2);
if (!folder) {
    console.error('usage: node scripts/pack-skin.mjs <folder> [out.weaveskin]');
    process.exit(2);
}

const files = {};
(function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files[path.relative(folder, full).split(path.sep).join('/')] = new Uint8Array(fs.readFileSync(full));
    }
})(folder);

const zip = zipSync(files, { level: 9 });
try {
    const pack = processPack(zip);
    const out = outArg ?? `${pack.manifest.id}.weaveskin`;
    fs.writeFileSync(out, zip);
    console.log(`${out}: "${pack.manifest.name}", ${pack.bytes} bytes once cleaned, rev ${pack.rev}`);
    for (const w of pack.warnings) console.log(`  warning: ${w}`);
} catch (err) {
    if (!(err instanceof PackRefused)) throw err;
    console.error('This pack would be refused:');
    for (const p of err.problems) console.error(`  - ${p}`);
    process.exit(1);
}
