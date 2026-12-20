// Cleaning an icon from a skin pack.
//
// ONE FILE, THREE COPIES, like schema.js: the server cleans every icon when a pack is
// uploaded, and each client cleans it again before it goes anywhere near innerHTML.
//
// Rebuilt rather than filtered. The SVG is tokenised into tags and attributes, and a new
// string is written from only the elements and attributes on the lists below. Anything
// that is not recognised — a <script>, an event handler, <foreignObject>, an entity, a
// comment, a link to anywhere but an id in the same icon — simply never gets written, so
// there is no clever spelling of a forbidden thing that survives: it is not escaped, it is
// absent.
//
// No DOMParser: the server has none, and one parser in both places is the point.

const ELEMENTS = new Set([
    'svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
    'defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'use', 'symbol', 'title', 'desc',
]);
// SVG is case-sensitive in its output even though we match case-insensitively.
const CANONICAL = { lineargradient: 'linearGradient', radialgradient: 'radialGradient', clippath: 'clipPath' };

const ATTRIBUTES = new Set([
    'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy',
    'd', 'points', 'pathlength', 'transform', 'id', 'class',
    'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
    'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'stroke-opacity', 'opacity',
    'clip-path', 'clip-rule', 'mask', 'offset', 'stop-color', 'stop-opacity',
    'gradientunits', 'gradienttransform', 'spreadmethod', 'patternunits', 'preserveaspectratio',
    'href', 'xlink:href', 'vector-effect', 'shape-rendering', 'color',
]);
const CANONICAL_ATTR = {
    viewbox: 'viewBox', pathlength: 'pathLength', gradientunits: 'gradientUnits',
    gradienttransform: 'gradientTransform', spreadmethod: 'spreadMethod', patternunits: 'patternUnits',
    preserveaspectratio: 'preserveAspectRatio', 'xlink:href': 'href',
};

/** An attribute value that can only point inside this icon, or be plain geometry and paint. */
function safeAttr(name, value) {
    if (name === 'href' || name === 'xlink:href') return /^#[A-Za-z][\w-]{0,60}$/.test(value);
    // url(#id) for gradients, clips and masks; nothing else may be a function call that
    // reaches out. No quotes or angle brackets can appear in what we write back.
    if (/url\(/i.test(value)) return /^url\(#[A-Za-z][\w-]{0,60}\)$/.test(value.trim());
    return /^[#a-zA-Z0-9 .,%()+\-_:/]*$/.test(value) && value.length <= 4000;
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Clean an SVG. Returns the rebuilt markup, or null when there is no <svg> root at all —
 * a file that is not an icon is refused, rather than turned into an empty one.
 */
export function cleanSvg(source, { maxBytes = 64 * 1024 } = {}) {
    if (typeof source !== 'string' || source.length > maxBytes) return null;
    // Comments, CDATA, doctypes and processing instructions go first and whole.
    const text = source
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
        .replace(/<![\s\S]*?>/g, '')
        .replace(/<\?[\s\S]*?\?>/g, '');

    const out = [];
    const open = [];          // the stack of elements we actually wrote
    let skipDepth = 0;        // > 0 while inside an element we refused
    let sawRoot = false;
    const tag = /<\s*(\/)?\s*([a-zA-Z][\w:-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/)?\s*>|([^<]+)/g;

    for (const m of text.matchAll(tag)) {
        const [, closing, rawName, rawAttrs = '', selfClosing, textNode] = m;
        if (textNode !== undefined) {
            // Text only inside a title or desc we kept; anywhere else whitespace at most.
            const inLabel = open.length && ['title', 'desc'].includes(open.at(-1)) && !skipDepth;
            if (inLabel) out.push(esc(textNode.replace(/&[^;\s]*;/g, '')));
            continue;
        }
        const name = rawName.toLowerCase();
        const allowed = ELEMENTS.has(name);

        if (closing) {
            if (skipDepth) { skipDepth--; continue; }
            if (allowed && open.at(-1) === name) { open.pop(); out.push(`</${CANONICAL[name] ?? name}>`); }
            continue;
        }
        if (skipDepth || !allowed || (!sawRoot && name !== 'svg')) {
            if (!selfClosing) skipDepth++;
            continue;
        }
        if (name === 'svg') sawRoot = true;

        const attrs = [];
        for (const a of rawAttrs.matchAll(/([^\s=>/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g)) {
            const an = a[1].toLowerCase();
            if (!ATTRIBUTES.has(an)) continue;
            let v = (a[2] ?? '').replace(/^["']|["']$/g, '').replace(/&[^;\s]*;/g, '');
            if (!safeAttr(an, v)) continue;
            v = esc(v);
            const outName = CANONICAL_ATTR[an] ?? an;
            if (!attrs.some((x) => x.startsWith(`${outName}=`))) attrs.push(`${outName}="${v}"`);
        }
        if (name === 'svg' && open.length === 0) {
            // The icon is decoration wherever it lands: the button around it carries the label.
            if (!attrs.some((x) => x.startsWith('aria-hidden='))) attrs.push('aria-hidden="true"');
            if (!attrs.some((x) => x.startsWith('viewBox='))) attrs.push('viewBox="0 0 24 24"');
        }
        const el = CANONICAL[name] ?? name;
        if (selfClosing) out.push(`<${el}${attrs.length ? ' ' + attrs.join(' ') : ''}/>`);
        else { out.push(`<${el}${attrs.length ? ' ' + attrs.join(' ') : ''}>`); open.push(name); }
    }
    while (open.length) { const n = open.pop(); out.push(`</${CANONICAL[n] ?? n}>`); }
    return sawRoot ? out.join('') : null;
}
