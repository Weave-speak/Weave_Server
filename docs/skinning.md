# Making a Weave skin

A skin is a `.weaveskin` file: a zip, in the spirit of a classic Winamp skin. It can recolour
Weave, move whole areas of the window around, leave some out, reshape controls with its own
images, icons and fonts, and run small widgets of its own. An administrator uploads it under
**Settings → Admin → Themes**; everybody on the server can then download it from
**Settings → Appearance**.

Two examples live next to this file, in `docs/themes/`:

- `daylight/`: a light theme. Colours only, for the desktop and the phone.
- `classic-amp/`: a Winamp-style skin for the desktop. Bevelled panels, a new layout with
  the call controls at the top beside a spectrum display, and a widget script that draws it.

To check and pack a skin of your own without a server running:

```bash
node scripts/pack-skin.mjs docs/themes/classic-amp            # writes classic-amp.weaveskin
```

It prints every reason the server would refuse the pack, and every warning.

## What is in a pack

| Path | What it is | Limit |
|---|---|---|
| `skin.json` | The manifest (required) | |
| `skin.css` | Your stylesheet | 256 KB |
| `icons/<name>.svg` | Replacements for Weave's own icons, by name | 64 KB each |
| `images/*` | PNG, JPEG, WebP or GIF, for your CSS | |
| `fonts/*.woff2` | Fonts, for `@font-face` in your CSS | |
| `scripts/*.js` | Widget scripts (see below) | 256 KB each, 4 widgets |
| `preview.png` / `.webp` / `.jpg` | A picture of the skin for the list | |

The whole zip may be 5 MB, and 15 MB unpacked, with up to 300 files. Anything else in the zip
is dropped with a warning. A file whose contents are not what its name says is refused.

## skin.json

```json
{
  "format": 1,
  "id": "classic-amp",
  "name": "Classic Amp",
  "author": "You",
  "scheme": "dark",
  "targets": ["desktop"],
  "tokens": { "accent": "#00e25a", "r-2": "0px" },
  "layout": { "desktop": { "areas": ["titlebar titlebar", "controls timeline"] } },
  "hide": ["topic"],
  "canvas": { "background": "off", "loom": "off", "warpHue": 140 },
  "widgets": [{ "script": "scripts/spectrum.js" }]
}
```

- **id**: 3 to 40 lowercase letters, digits or dashes. Uploading a pack with an id that is
  already on the server replaces it.
- **scheme**: `dark` or `light`. It sets the window's own colours too (title bar, status bar).
- **targets**: `desktop`, `phone`, or both. A skin is only offered where it is meant to run.
- **tokens**: Weave's design tokens (`src/styles/tokens.css` in the client) by name, without
  the `--`. Colours, spacing, radii, type sizes, fonts, shadows and timings can be set. The
  z-index ladder and the noise texture cannot. Values may not contain `url()`, `env()`,
  quotes that end a declaration, or anything else that could reach outside the page.
- **layout**: per app, `"default"` or a grid (see below).
- **hide**: parts to leave out (see the parts list).
- **canvas**: the animated background and the speaking strands. `warpHue` and `webHue`
  (0 to 359), `lightness` (-30 to 30), and `loom` / `background` (`on` or `off`).
  `scene` picks what is drawn behind the conversation: `strands` (Weave's own) or
  `snow-globe`, a globe with a snowman for everybody online, whose snow lies still until
  somebody talks. Its light follows the time of day, and its moon the
  real one.
- **effects**: a list of extras Weave itself performs. `snowball`: a snowball hits the screen
  when Weave opens, and people can throw them at each other with `/snowball @name`. A throw is
  shown only to somebody whose own skin has `snowball` too, and stays until they wipe it off. `frost`: ice creeps in from the
  edges of the window while nobody is at it, and melts when they come back.
  Your pack cannot bring effects of its own, because they draw over the whole window.
- **widgets**: scripts to run in the `widget` region.

`scene` and `effects` need Weave Client 0.1.86 or later and Android app 1.1.7 or later.
Older ones ignore both and show the rest of the skin. `/snowball` also needs the
server's `snowball` module, which is on unless an administrator switched it off.

## Layouts

A layout is CSS `grid-template-areas` over the whole window, using these regions:

| Region | What it is |
|---|---|
| `titlebar` | The bar at the top, with the settings button (required) |
| `rail` | The server and direct-message rail |
| `server` | The server name and room-browser button |
| `search` | The search box |
| `rooms` | The room list |
| `controls` | Your own bar: mute, deafen, camera, share, leave (required) |
| `room-head` | The current room's name and topic |
| `stage` | Video and screen shares |
| `timeline` | The conversation |
| `notice` | Voice notices |
| `composer` | Where you type |
| `widget` | Your widgets, if any |

Each region may appear once, as one rectangle. A region you leave out is not shown, which is
how a skin removes a whole block. `titlebar` and `controls` must always be placed. Track
sizes are worked out for you, or set them yourself with `columns` and `rows`:

```json
"layout": {
  "desktop": {
    "areas": [
      "titlebar titlebar titlebar",
      "rail controls widget",
      "rail rooms room-head",
      "rail rooms stage",
      "rail rooms timeline",
      "rail rooms composer"
    ],
    "columns": "var(--rail-w) 280px 1fr",
    "rows": "var(--titlebar-h) 88px auto auto 1fr auto"
  }
}
```

## Parts

Every piece of the screen a skin may style or hide carries a `data-part` attribute, so
`skin.css` selects `[data-part="btn-send"]`, not the app's own class names (those change).
This list is version 1 of the contract (`partsVersion`).

| Part | Where |
|---|---|
| `app-shell` | the whole window |
| `titlebar`, `logo`, `app-name`, `connection`, `btn-settings` | the title bar |
| `rail`, `rail-item` | the rail |
| `server`, `server-name`, `btn-browse` | the server header |
| `search` | the search box |
| `rooms`, `room-group`, `channel`, `member`, `loom` | the room list |
| `controls`, `self-id`, `btn-mute`, `btn-deafen`, `btn-camera`, `btn-share`, `btn-leave` | your own bar |
| `room-head`, `room-name`, `topic` | the room header |
| `stage`, `tile` | video |
| `timeline`, `message`, `typing` | the conversation |
| `bubble` | a bubble drifting over the conversation (see below) |
| `badge` | an unread count, on a rail tile or beside a text room |
| `notice` | voice notices |
| `composer`, `btn-attach`, `btn-emoji`, `btn-send` | where you type |
| `widget` | the widget area |
| `room-background` | the strands behind the conversation |

A `bubble` also carries `data-heading="left"` or `"right"`: the way it is drifting. It changes
when the bubble bounces off an edge or another bubble, and stays put while somebody holds it.
A skin that draws something in front of a bubble flips it by that:

```css
[data-part="bubble"][data-heading]::before { /* faces left */ }
[data-part="bubble"][data-heading="right"]::before { transform: scaleX(-1); }
```

Selecting on `[data-heading]` keeps the drawing off clients too old to say which way a bubble
is going (before Weave Client 0.1.84 and the Android app 1.1.5), rather than showing it facing
the wrong way half the time. `bubble` and `badge` need those versions too; older ones simply
show them unskinned.

**Protected parts**: `btn-mute`, `btn-leave`, `btn-settings`, `btn-share` and `btn-camera`
can be restyled and moved but never hidden, shrunk below 24 px, made see-through or covered.
After a skin is applied Weave checks each one on screen. If any is not usable, the skin is
taken off, the person is told why, and Weave's own look is shown instead.

## skin.css

Ordinary CSS, with these rules. The server enforces them on upload:

- `url()` may only name a file in your pack's `images/` or `fonts/` folder. Nothing is ever
  loaded from the internet.
- No `@import`, no `@layer`, no `@namespace`, no `@charset`. Allowed at-rules: `@media`,
  `@supports`, `@keyframes`, `@font-face`, `@container`.
- No `image-set()`, `env()`, `expression()`, `-moz-binding` or `behavior`, and no backslash
  escapes.
- `filter` and `backdrop-filter` on video tiles or the stage are removed (they make video
  stutter), with a warning.
- More than 8 never-ending animations gets a warning. Weave pauses all skin animation when
  the window is hidden, and stops it entirely for people who ask their system to reduce
  motion.

Weave keeps a small stylesheet of its own above yours, which keeps keyboard focus visible
and the protected parts usable. You cannot override it.

## Icons

`icons/<name>.svg` replaces Weave's icon of that name everywhere it is drawn, for example
`mic.svg`, `micOff.svg`, `headphones.svg`, `power.svg` or `gear.svg`. The names are the keys
in `src/room/icons.js` in the client; other names are ignored. Icons are rebuilt from a safe
subset of SVG: shapes, paths, groups, gradients, masks, clip paths and `<use>` of something
in the same icon. Scripts, event handlers, outside links, `<foreignObject>` and styles are
removed. Use `currentColor` so
your icons follow your colours.

## Widgets

A widget is a script that draws into its own small sealed frame, placed in the `widget`
region. It runs with no network access at all, and cannot see the page, the person's
account, their messages or anybody's name. It is told only:

- `voices`: for everybody in your call, a colour (`hue`, 0 to 359) and a `level` (0 to 1).
  Your own entry has `self: true`.
- `call`: `{ inCall, muted, deafened }`.
- `colours`: your skin's tokens.

```js
const ctx = weave.canvas.getContext('2d');   // a canvas that fills the frame
weave.on('voices', (voices) => { /* draw */ });
weave.on('call', (call) => { /* ... */ });
weave.on('colours', (tokens) => { /* tokens.accent, ... */ });
```

Updates arrive up to 30 times a second while the window is on screen, and stop when it is
not. People can switch skin scripts off under **Settings → Appearance → Run skin scripts**,
so a skin should still look right without them.

## If a skin goes wrong

- **Desktop**: hold **Shift** while Weave starts, or press **Ctrl+Shift+0** at any time.
- **Phone**: long-press the Weave icon and choose **Open with default theme**.

Either shows Weave's own look for that session without forgetting the choice. Picking a theme
in Settings ends it.
