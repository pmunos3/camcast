# camcast

**Turn any USB camera into an IP webcam** — one binary for Omarchy, Linux, macOS, and Windows.

Plug in a webcam, run `camcast`, and point any browser, VLC, OBS, or phone at
`http://<your-machine>:8080`. No drivers, no vendor apps, no cloud.

```
┌─────────────┐   ┌──────────────────────────────────────────────┐
│ USB camera  │──▶│ ffmpeg (ONE process, split filtergraph)      │
│ /dev/video0 │   │  ├─▶ MJPEG  ──▶ /stream.mjpg  (any <img>)   │
└─────────────┘   │  ├─▶ H.264  ──▶ /hls/index.m3u8 (VLC/OBS)   │
                  │  ├─▶ MP4    ──▶ ~/Videos/camcast (record)   │
   UVC allows     │  ├─▶ scene  ──▶ motion events + shots       │
   ONE client     │  └─▶ raw    ──▶ /dev/videoN (loopback*)     │
                  └──────────────────────────────────────────────┘
```

\* *optional, needs the `v4l2loopback` kernel module on Linux*

## Why it exists

UVC webcams allow exactly **one** client process on the device node. Every
"IP webcam" tool that spawns one ffmpeg per consumer fights over `/dev/video0`.
Camcast opens the camera **once** and fans out inside ffmpeg's `split`
filtergraph, so a hundred viewers cost one capture pipeline.

## Install

Grab the binary for your platform from the [releases page](https://github.com/pmunos3/camcast/releases)
(releases ship prebuilt binaries + `checksums.txt`):

| Platform | Asset | After unpack |
|---|---|---|
| Linux x64 | `camcast-*-linux-x64.tar.gz` | `./camcast run` |
| Linux arm64 | `camcast-*-linux-arm64.tar.gz` | `./camcast run` |
| Windows x64 | `camcast-*-windows-x64.zip` | `camcast.exe run` |
| macOS arm64 | `camcast-*-macos-arm64.tar.gz` | `./camcast run` |

The only runtime requirement is **ffmpeg** on `PATH` (or point at it with
`--ffmpeg <path>`). Verify a download with `sha256sum -c checksums.txt`.

## Quick start

```sh
# from source (bun required)
bun install
bun run build          # or: bin/build
./dist/camcast run     # serves http://localhost:8080

# or with bun directly, no build step
bun run dev -- --port 8787
```

Open the **control room** at `http://localhost:8080` — live view, snapshot,
record toggle, device picker, motion feed, and a QR code that pairs your phone
to the stream with the token pre-filled.

### CLI

```
camcast run [flags]                 start serving (default command)
camcast devices                     list cameras (v4l2 / dshow / avfoundation)
camcast doctor                      check ffmpeg, device, port, dirs
camcast snapshot [out.jpg]          grab one frame and exit
camcast autostart install|remove    per-user autostart (systemd / LaunchAgent / Startup)
```

Common flags: `--port`, `--bind`, `--device`, `--width`, `--height`, `--fps`,
`--input-format`, `--token`, `--no-motion`, `--no-hls`, `--loopback /dev/videoN`,
`--recordings-dir`, `--max-clients`. Env overrides: `CAMCAST_PORT`,
`CAMCAST_BIND`, `CAMCAST_DEVICE`, `CAMCAST_TOKEN`, `CAMCAST_WIDTH`,
`CAMCAST_HEIGHT`, `CAMCAST_FPS`.

`--device` takes a platform-native identifier — on Linux a node path
(`/dev/video0`, as printed by `camcast devices`), on Windows the exact
DirectShow name, on macOS the AVFoundation index. Names are not resolved
to paths on Linux; pass the node. For services that must survive reboots,
prefer the stable symlink over the raw node — `/dev/videoN` numbering
shifts when other video devices (e.g. v4l2loopback) enumerate first:
`--device /dev/v4l/by-id/<serial>-video-index0` (list with
`ls /dev/v4l/by-id/`).

## Security & exposure

camcast binds `0.0.0.0` by default so other devices (OBS, phones, Home
Assistant, VLC) can reach it — that is the point on a trusted home
network, but the app cannot know your network, so it reports the
posture instead of guessing: `camcast doctor` shows it as a check, and
`camcast run` prints a `[!] SECURITY` warning at startup when the
server is reachable from outside this machine with no token set.

| Posture | Setup |
|---|---|
| Local only | `--bind 127.0.0.1` — nothing off this machine can connect |
| Network + auth | default bind + a token (`--token` or `CAMCAST_TOKEN`); the web UI and QR pairing handle it for you |
| Internet | keep the port off the public internet — reverse proxy with TLS (Caddy/nginx) or a mesh/VPN (Tailscale, WireGuard) — plus a token either way |

For programmatic clients prefer the `X-Camcast-Token` header over a
query-string token: query strings leak into access logs, proxy logs and
browser history. See Endpoints below for the exact rules.

## Endpoints

| Path | What |
|---|---|
| `/` | control room UI (self-contained, no CDN) |
| `/stream.mjpg` | multipart MJPEG — works in any browser `<img>` |
| `/hls/index.m3u8` | Low-latency HLS (libx264) for VLC/OBS/phones |
| `/snapshot.jpg` | latest frame as JPEG |
| `/api/health` | liveness (public) |
| `/api/status` | frames, kbps, viewers, restarts, motion, errors |
| `/api/config` | GET/POST live config (capture-affecting changes auto-restart) |
| `/api/devices` | enumerate cameras |
| `/api/record` | POST `{"action":"start"\|"stop"}` → rolling MP4 segments |
| `/api/snapshot` | POST → save a still to the shots library |
| `/api/recordings`, `/api/recordings/file/...` | browse/download captures |
| `/api/motion/events` | motion log |
| `/api/qrcode?text=<url>` | server-rendered QR (SVG) |

All non-public endpoints accept `?token=`<token>` or an `X-Camcast-Token`
header when `--token` is set. The token never appears in `/api/config`
responses.

## Motion detection, for free

ffmpeg's `scene` filter scores every downscaled frame; camcast tails the
metadata log, debounces with a cooldown, and can auto-save a still per event
(`--motion-shots`). Zero CPU spent on frame differencing in JS — the encoder
already has the pixels.

## Resilience

- one ffmpeg process; if it dies, the pipeline respawns with exponential
  backoff and gives up (surfacing the last stderr lines) after 9 failures
- `camcast doctor` explains what's missing before you blame the camera
- config lives in `~/.config/camcast/config.json` (Windows: `%APPDATA%`,
  macOS: `~/Library/Application Support`)

## Build from source / cross-compile

```sh
bun build src/cli.ts --compile --target=bun-linux-x64     --outfile dist/camcast-linux-x64
bun build src/cli.ts --compile --target=bun-windows-x64   --outfile dist/camcast.exe
bun build src/cli.ts --compile --target=bun-darwin-arm64  --outfile dist/camcast-macos
```

The CI workflow (`.github/workflows/test.yml`) typechecks, tests, and builds
all four targets on every push.

## Development

```sh
bun install
bun test          # 41 tests, no camera needed
bin/test
bunx tsc -p tsconfig.json --noEmit
```

## License

MIT — see [LICENSE](LICENSE).
