// Cleaning a skin's stylesheet.
//
// Parsed with css-tree and written back from the tree, so what reaches a client is only
// CSS this file understood. A skin may do anything CSS can do to how the app LOOKS — move,
// resize, reshape, recolour, animate, hide — but nothing that reaches outside the pack:
//
//   - every url() must name an image or font inside the pack, and is rewritten to
//     url("pack:<path>"), which each client swaps for a local blob: URL. No other scheme,
//     no other host, no relative path that climbs out.
//   - @import (a request), @namespace, and @layer (a skin declaring the guard layer could
//     out-vote it) are refused. So is @font-face with a src that is not a pack font.
//   - functions that load or read without url() — image-set() takes bare strings as URLs,
//     env() reads the device — are refused, and so are the legacy behaviour hooks.
//   - no backslash escapes anywhere, because they are how the checks above get spelled
//     around.
//
// Heavy effects are not refused but WARNED about to the administrator: they are a cost,
// not a danger. backdrop-filter and filter inside the video stage are the one exception —
// they are stripped, because they turn smooth fullscreen video into a slideshow (see the
// client's CLAUDE.md).

import * as csstree from 'css-tree';

const ALLOWED_AT_RULES = new Set(['media', 'supports', 'keyframes', '-webkit-keyframes', 'font-face', 'container']);
const REFUSED_FUNCTIONS = new Set(['image-set', '-webkit-image-set', 'cross-fade', 'element', '-moz-element', 'paint', 'expression', 'env', 'src']);
const REFUSED_PROPERTIES = new Set(['behavior', '-ms-behavior', '-moz-binding', 'binding']);
const STAGE = /\b(tile|stage)\b/;

export class CssRefused extends Error {
    constructor(problems) {
        super(problems[0]);
        this.problems = problems;
    }
}

/**
 * Clean `source` against the files the pack holds. Returns { css, warnings }, or throws
 * CssRefused listing every problem found (all of them, so an author fixes them in one go).
 */
export function cleanCss(source, files) {
    const problems = [];
    const warnings = [];
    if (source.includes('\\')) problems.push('skin.css may not use backslash escapes');

    let ast;
    try {
        ast = csstree.parse(source, {
            parseValue: true,
            parseCustomProperty: true,
            onParseError: (err) => problems.push(`skin.css line ${err.line ?? '?'}: ${err.message}`),
        });
    } catch (err) {
        throw new CssRefused([`skin.css could not be read: ${err.message}`]);
    }

    const assets = new Set(files.filter((f) => f.startsWith('images/') || f.startsWith('fonts/')));
    let infinite = 0;

    csstree.walk(ast, {
        enter(node, item, list) {
            if (node.type === 'Atrule') {
                const name = node.name.toLowerCase();
                if (!ALLOWED_AT_RULES.has(name)) problems.push(`@${name} is not allowed in a skin`);
            }
            if (node.type === 'Function' && REFUSED_FUNCTIONS.has(node.name.toLowerCase())) {
                problems.push(`${node.name}() is not allowed in a skin`);
            }
            if (node.type === 'Url') {
                const target = String(node.value).trim().replace(/^\.\//, '');
                if (!assets.has(target)) {
                    problems.push(`url(${target.slice(0, 60)}) must name an image or font in the pack`);
                } else {
                    node.value = `pack:${target}`;
                }
            }
            if (node.type === 'Raw' && /url\s*\(|\\|@import/i.test(node.value)) {
                problems.push('skin.css has a value this app could not check');
            }
            if (node.type === 'Declaration') {
                const prop = node.property.toLowerCase();
                if (REFUSED_PROPERTIES.has(prop)) problems.push(`${prop} is not allowed in a skin`);
                const rule = this.rule ? csstree.generate(this.rule.prelude) : '';
                if ((prop === 'backdrop-filter' || prop === '-webkit-backdrop-filter' || prop === 'filter') && STAGE.test(rule)) {
                    warnings.push(`${prop} on "${rule.slice(0, 60)}" was removed: it stutters fullscreen video`);
                    list?.remove(item);
                    return;
                }
                if (prop === 'backdrop-filter' || prop === '-webkit-backdrop-filter') {
                    warnings.push(`backdrop-filter on "${rule.slice(0, 60)}" is expensive to draw`);
                }
                if (prop.startsWith('animation') && /infinite/.test(csstree.generate(node.value))) infinite++;
            }
        },
    });

    if (infinite > 8) warnings.push(`${infinite} animations run forever; on a slow computer that is felt in calls`);
    if (problems.length) throw new CssRefused([...new Set(problems)]);

    // generate() writes Url nodes back as url(<value>); quote them so the client's check can
    // recognise exactly one shape.
    const css = csstree.generate(ast).replace(/url\(\s*"?pack:([^")]+)"?\s*\)/g, 'url("pack:$1")');
    return { css, warnings };
}
