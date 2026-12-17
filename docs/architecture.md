# Architecture

## Data flow

```
USB camera ──▶ ffmpeg (single process)
                 │
                 ├─ [mj] scale/fps/format ─▶ image2pipe ─▶ stdout ─▶ HTTP /stream.mjpg
                 ├─ [hl] scale/fps/format ─▶ hls muxer  ─▶ /hls/*.ts + index.m3u8
                 ├─ [hr] scale/fps/format ─▶ segment muxer (mp4) ─▶ recordingsDir/rec-*.mp4
                 ├─ [lb] yuyv422 ─▶ v4l2 output ─▶ /dev/videoN (loopback, optional)
                 └─ [mo] 160x90@5fps scene select ─▶ metadata log ─▶ MotionWatcher
```

`MjpegParser` reassembles JPEG frames from the stdout byte stream by scanning
for `FF D8` (SOI) … `FF D9` (EOI) while tolerating stuffed `FF` bytes inside
scan data. Frames are also cached as `latestFrame` for `/snapshot.jpg`.

## Why one ffmpeg process

UVC webcams expose a single capture client per device node. Spawning one
ffmpeg per consumer (the common naive design) makes the second consumer fail
with "device or resource busy". Camcast's `split=N` filtergraph is the
canonical fan-out: the kernel delivers frames once, ffmpeg duplicates them in
userspace, and every output branch is independent.

## Process supervision

`CapturePipeline` spawns ffmpeg with `-nostdin` and watches `exited`:

- clean restarts use SIGINT first (lets the segment muxer finalize MP4
  moov atoms), escalating to SIGKILL after 1.5 s
- exits are ignored if the pipeline already replaced the process
  (`this.proc !== proc`) — no restart storms from races
- backoff: 1 s → 2 s → 4 s → … capped at 15 s; the counter resets after a
  ≥5 s stable run; >8 consecutive fast failures ⇒ state `error` with the
  last stderr lines surfaced through `/api/status.lastError`

## Security model

- optional shared token (`--token` / `CAMCAST_TOKEN` / config file); checked
  on every route except `/`, favicon, and `/api/health`
- token is stripped from `/api/config` GET responses (`tokenSet: true/false`)
- binding defaults to `0.0.0.0`; use `--bind 127.0.0.1` to stay local
- recording file serving is path-traversal checked against the recordings dir
- QR pairing embeds the token in the URL — treat the QR as a credential
