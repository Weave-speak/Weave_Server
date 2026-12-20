// Checking an uploaded skin pack and rebuilding it clean.
//
// What clients download is never the zip an administrator uploaded. It is a new zip built
// here from only the files that passed: a skin.json re-serialised from the validated copy,
// a skin.css written back from the parsed tree, icons rebuilt from their allow-listed
// parts, images and fonts whose bytes say they are what their names say. Anything else in
// the upload — a stray README, a __MACOSX folder, a file in a directory that does not
// exist — is simply not in the result.

import crypto from 'node:crypto';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { LIMITS, fileKind, validateManifest, swatchOf } from './schema.js';
import { cleanSvg } from './svg.js';
import { cleanCss, CssRefused } from './css.js';

export class PackRefused extends Error {
    constructor(problems) {
        super(problems[0]);
        this.problems = problems;
    }
}

const MAGIC = {
    png: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
    jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    gif: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46,
    webp: (b) => strFromU8(b.subarray(0, 4)) === 'RIFF' && strFromU8(b.subarray(8, 12)) === 'WEBP',
    woff2: (b) => strFromU8(b.subarray(0, 4)) === 'wOF2',
};
const magicFor = (path) => {
    const ext = path.toLowerCase().split('.').pop();
    return MAGIC[ext === 'jpeg' ? 'jpg' : ext];
};

/** Unzip with the limits enforced from the directory, before anything is inflated. */
function unpack(bytes) {
    if (bytes.length > LIMITS.zipBytes) throw new PackRefused(['The pack is larger than 5 MB.']);
    let total = 0;
    let count = 0;
    const ignored = [];
    let entries;
    try {
        entries = unzipSync(bytes, {
            filter: (f) => {
                if (f.name.endsWith('/')) return false;
                count++;
                total += f.originalSize;
                if (count > LIMITS.files) throw new PackRefused([`The pack has more than ${LIMITS.files} files.`]);
                if (f.originalSize > LIMITS.fileBytes) throw new PackRefused([`${f.name} is larger than 5 MB.`]);
                if (total > LIMITS.unpackedBytes) throw new PackRefused(['The pack unpacks to more than 15 MB.']);
                if (!fileKind(f.name)) { ignored.push(f.name); return false; }
                return true;
            },
        });
    } catch (err) {
        if (err instanceof PackRefused) throw err;
        throw new PackRefused(['That is not a zip file. A skin pack is a .weaveskin, which is a zip.']);
    }
    // Real sizes, not the zip's claims, now that they exist.
    const real = Object.values(entries).reduce((n, b) => n + b.length, 0);
    if (real > LIMITS.unpackedBytes) throw new PackRefused(['The pack unpacks to more than 15 MB.']);
    return { entries, ignored };
}

/**
 * Check `bytes` (an uploaded .weaveskin) and build its clean replacement.
 *
 * Returns { manifest, zip, rev, bytes, swatch, preview, warnings, hasScripts } or throws
 * PackRefused with every problem found.
 */
export function processPack(bytes) {
    const { entries, ignored } = unpack(bytes);
    const problems = [];
    const warnings = ignored.filter((n) => !n.startsWith('__MACOSX')).map((n) => `${n} is not a file a skin can use, and was left out`);
    const files = Object.keys(entries);

    if (!entries['skin.json']) throw new PackRefused(['The pack has no skin.json.']);
    let raw;
    try { raw = JSON.parse(strFromU8(entries['skin.json'])); } catch { throw new PackRefused(['skin.json is not valid JSON.']); }
    const checked = validateManifest(raw, { files });
    problems.push(...checked.errors);
    warnings.push(...checked.warnings);

    const out = {};
    let preview = null;
    for (const [path, data] of Object.entries(entries)) {
        const kind = fileKind(path);
        if (kind === 'manifest') continue;
        if (kind === 'css') {
            if (data.length > LIMITS.cssBytes) { problems.push('skin.css is larger than 256 KB.'); continue; }
            try {
                const { css, warnings: w } = cleanCss(strFromU8(data), files);
                warnings.push(...w);
                out[path] = strToU8(css);
            } catch (err) {
                if (err instanceof CssRefused) problems.push(...err.problems);
                else throw err;
            }
        } else if (kind === 'icon') {
            const svg = cleanSvg(strFromU8(data), { maxBytes: LIMITS.svgBytes });
            if (!svg) { problems.push(`${path} is not an SVG icon`); continue; }
            out[path] = strToU8(svg);
        } else if (kind === 'script') {
            if (data.length > LIMITS.scriptBytes) { problems.push(`${path} is larger than 256 KB.`); continue; }
            out[path] = data;
        } else {
            const test = magicFor(path);
            if (!test || !test(data)) { problems.push(`${path} is not the kind of file its name says`); continue; }
            out[path] = data;
            if (kind === 'preview') preview = { path, data };
        }
    }
    if (problems.length) throw new PackRefused([...new Set(problems)]);

    const unusedScripts = Object.keys(out).filter((p) => p.startsWith('scripts/') && !checked.manifest.widgets.some((w) => w.script === p));
    for (const p of unusedScripts) { delete out[p]; warnings.push(`${p} is not named by any widget, and was left out`); }

    out['skin.json'] = strToU8(JSON.stringify(checked.manifest, null, 2));
    // Fixed timestamps, so the same pack uploaded twice is byte-for-byte the same zip and
    // gets the same rev — clients then have nothing to download.
    const stamped = Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b))
        .map(([p, d]) => [p, [d, { mtime: new Date('2020-01-01T00:00:00Z'), level: /\.(png|jpe?g|gif|webp|woff2)$/i.test(p) ? 0 : 6 }]]));
    const zip = zipSync(stamped);
    const rev = crypto.createHash('sha256').update(zip).digest('hex').slice(0, 16);

    return {
        manifest: checked.manifest,
        zip: Buffer.from(zip),
        rev,
        bytes: zip.length,
        swatch: swatchOf(checked.manifest),
        preview,
        warnings,
        hasScripts: checked.manifest.widgets.length > 0,
    };
}
