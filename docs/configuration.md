# Configuration

Every setting is an environment variable, read once at startup. On an installed server
they live in `/etc/weave/weave.env`; restart after editing.

The authoritative list is the code — `src/core/config/index.js` declares each setting with
its parser, default and documentation, and that one declaration drives the parsed config,
`weave doctor`, and the admin console's environment view. To see it, with the values
currently in effect:

```bash
weave config
```

This page covers the ones that decide whether anything works.

## The two that actually matter

### `WEAVE_MEDIA_PORT`

The single port carrying all WebRTC media, on **UDP and TCP**.

Forward both protocols from your router to this machine. Media does **not** go through
your reverse proxy — audio and video travel directly between each participant and this
server, and only HTTP and the signalling WebSocket go through a proxy or tunnel.

TCP is enabled on the same port number as a fallback for people on networks that block
UDP. It is slower, and it is the difference between a bad call and no call.

### `WEAVE_ANNOUNCED_ADDRESS`

The hostname or IP that clients are told to send media to.

Leave it unset and the server guesses from its own network interfaces. The guess picks
the first non-loopback address, which on a machine with a VPN is usually the VPN's — so
it warns loudly when it has to.

Getting this wrong produces the worst symptom there is: **everything connects and nobody
hears anything**. If your address is dynamic, use a dynamic-DNS hostname and keep it
updated; `announcedAddress` accepts a hostname.

Check it with:

```bash
weave doctor --stun
```

That asks a STUN server how the internet actually sees this machine and compares it with
what you announce. It also catches a router that remaps the port, which breaks media in a
way nothing else will tell you about.

## Exposure

`WEAVE_EXPOSURE` is one of `loopback`, `lan` or `public`, and it decides cookie security
policy.

`public` **requires** TLS in front (`WEAVE_BEHIND_TLS=true`). The server refuses to start
otherwise, because session cookies could not be marked `Secure` and credentials would
travel in clear text.

`WEAVE_TRUSTED_PROXIES` lists the proxy addresses whose forwarded-IP headers may be
believed. Empty means trust none. This matters: a header trusted unconditionally lets any
client forge its own address and walk straight through every per-IP rate limit.

## Workers and ports

`WEAVE_SFU_WORKERS` defaults to 1. Each worker is one CPU core of media capacity **and one
additional port** — worker *N* uses `WEAVE_MEDIA_PORT + N`, and you must forward those too.

Workers cannot share a port. `udpReusePort` exists in mediasoup but is meant for multicast
plain transport; under `SO_REUSEPORT` the kernel hashes incoming packets to whichever
socket it likes, which for ICE means traffic can arrive at a worker that does not own the
transport. Raise the worker count only when one core is genuinely the bottleneck.

## Audio and video quality

### `WEAVE_PUBLIC_URL`

The address the outside world reaches this server on, like `https://weave.example.com`.

It is what the invite page puts into the `weave://` link a stranger clicks, so it decides
where their client connects and where they type their password. Set it whenever the server
sits behind a proxy or a tunnel — config otherwise knows this machine as `127.0.0.1`.

Leave it unset and the origin is taken from the `Host` header of the request, which is
what the visitor's own browser sent and therefore matches what they typed. That is fine
for a directly-reachable server.

What is deliberately **not** used is `X-Forwarded-Host`. A proxy sets it honestly, but
anyone who can reach the server directly can send it themselves — and an invite link is
exactly the wrong thing to let a stranger choose the destination of. Setting this variable
removes the question entirely.

When it is an `https://` address it is also the contact sent with every push that rings a
phone (the VAPID `sub`), so whoever runs a push distributor can tell whose server it is.
Unset, or plain `http://`, and no contact is sent. See [push.md](push.md).

### `WEAVE_OPUS_BITRATE`

Defaults to `96000`, which is what the Weave web app has run on for months. `64000` matches
a default Discord voice channel and is the figure to drop to if your uplink is thin;
`128000` is about the point past which nobody can hear the difference on speech. Clearing it
entirely hands the decision back to the browser.

This is the single highest-leverage setting on the server, and the reason is not obvious:
mediasoup-client builds the answer that configures a browser's **encoder** from the
parameters the *router* publishes, not from anything the client sends. So this figure
reaches every client, including ones too old to know the setting exists. A client that
does send its own preference overrides it per stream, which is how a screen share's audio
gets 256 kb/s while voice stays at 96.

With nothing declared at all, browsers fall back to roughly 32 kb/s — the point where Opus
starts discarding the top octave of speech. That is most of what "muffled" means.

### `WEAVE_MAX_INCOMING_BITRATE`

Defaults to `16000000`: the ceiling on what **one** participant may send this server across
all their streams at once — microphone, screen share, that share's audio, and a webcam.

The client's top screen-share tiers, High (1440p) and Source, budget 8 Mb/s for the video
alone. The old default of `8000000` squeezed them below that budget the moment a microphone
and the share's own audio were counted too, and further with a webcam on. Sixteen leaves
room for all of it.

The cost lands on the server's **upload**: every person watching a share receives roughly
its bitrate from this server, so three people watching one High share is about 24 Mb/s
going out. On a home line, lower this. A share capped below its tier is better than one that
saturates the link and takes everybody's voice down with it. The server communicates the
limit through congestion control rather than trusting clients to respect it.

### `WEAVE_MAX_OUTGOING_BITRATE`

Unset by default, which lets congestion control decide per path — right, unless your
constraint is total upload rather than any single viewer.

### `WEAVE_SFU_LOG_LEVEL`

Defaults to `warn`, separate from `WEAVE_LOG_LEVEL` because the media workers are far
chattier than the rest of the server. Set it to `debug` while diagnosing a quality
complaint and the bandwidth estimates and per-stream scores become visible.

### Socket buffers

The media sockets ask the kernel for 4 MB of send and receive buffer. Linux grants about
208 KB by default and **silently clamps** the request, so on a busy server raise the
ceiling to match:

```bash
sudo sysctl -w net.core.rmem_max=4194304
sudo sysctl -w net.core.wmem_max=4194304
```

Without it, a scheduling hiccup while forwarding a large share overruns the socket, and
the resulting loss looks exactly like network loss — except no router and no client can
see it.

## The web client

### `WEAVE_WEB_DIR`

Where the built web client lives (`npm run build` in Weave_Client produces it as `dist/`).
The server serves it at `/`, so people can use Weave from a browser with nothing installed,
and invite pages gain a **Continue in your browser** button. It always talks to the server
that served it.

A release built with `scripts/build-release.sh --web <dir>` carries its own copy, so this
only needs setting to use a different one. From a source checkout, `/` answers 404 until it
is set. Browsers allow the microphone only over HTTPS (or on `localhost`).

The client does not have to be the one from Weave_Client. Any build with an `index.html` and
a flat `assets/` folder works, as long as it speaks this server's protocol and keeps to the
page's security policy: scripts, styles and fonts come from the server itself, and inline
scripts do not run. Files under `assets/` are cached for good, so their names should change
when their contents do.

## Settings in the admin console

These are switched in the admin console under **Settings → core**, not in the environment, and
take effect at once. Both start off, because each gives away something the server otherwise
keeps to itself.

| Setting | What it does |
|---|---|
| Allow unsaved text chat in private rooms | Members of a private room can type to each other. Messages go to members only and are never stored. Clients see it as `allowText` on the room. |
| Show who is online before sign-in | `GET /api/online` answers without a sign-in, with the display names and pictures of people who are connected. While it is off the route does not exist. Advertised to clients as `online.public`. |

## The guided phone app

### `WEAVE_GUIDED_WEB_DIR`

Where the built guided phone app lives (`npm run build:guided` in Weave_Client produces it
as `dist-guided/`). When set, the server serves it at `/sis/`; unset, `/sis/` does not
exist. See [guided.md](guided.md) for what a guided account is.

## Storage

`WEAVE_DATA_DIR` holds the database, uploads and backups. Back up this directory.

```bash
weave backup           # consistent database snapshot
```

That uses SQLite's own backup API rather than copying the file, because copying a WAL
database while it is being written produces a result that looks fine until you restore it.
Uploads are not in that snapshot — `tar` the whole data directory for everything.
