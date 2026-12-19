// The web client: the same app as the desktop one, for anyone with a browser and no install.
//
// It is Weave_Client's browser build, which takes its server from the origin that served it.
// That is why it lives here at / rather than on a site of its own: a page from anywhere else
// would need to be told which server it belongs to, and would be a second thing to host.
//
// A release tarball carries the build in web/, so it is there without any configuration. A
// source checkout has none, and / answers 404 until WEAVE_WEB_DIR points at one.

import fs from 'node:fs';
import path from 'node:path';
import { createBuildServer } from '../web-build.js';

const BUNDLED = path.resolve(import.meta.dirname, '..', '..', '..', '..', 'web');

const isBuild = (dir) => fs.existsSync(path.join(dir, 'index.html'));

/** Where the web client is, or null when this server does not have one. */
export function webRoot(config, bundled = BUNDLED) {
    const dir = config.webDir ? path.resolve(config.webDir) : bundled;
    return isBuild(dir) ? dir : null;
}

export function registerWebClient({ router, log, config }) {
    const root = webRoot(config);
    if (!root) {
        if (config.webDir) {
            log.warn({ evt: 'web.missing', root: config.webDir }, 'WEAVE_WEB_DIR has no index.html; / will 404');
        }
        return;
    }

    const serve = createBuildServer(root);
    router.register('core', 'GET', '/', ({ res }) => serve('index.html', res), { auth: 'none' });
    router.register('core', 'GET', '/assets/:file', ({ params, res }) =>
        serve(path.join('assets', params.file), res), { auth: 'none' });
    log.info({ evt: 'web.serving', root }, 'Serving the web client at /');
}
