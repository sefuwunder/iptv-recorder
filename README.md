# iptv-recorder

Small ffmpeg-based recorder for the scout playlist. Record a channel on
demand, or schedule a programme from the guide. Bun + zero dependencies;
captures are stream-copy (no transcoding) `.ts` files.

## Run

```bash
bun server.ts            # http://localhost:3052
```

Needs `ffmpeg` on PATH. Environment overrides: `PORT` (3052),
`PLAYLIST_URL` (default the iptv-feed-scout `/kodi.m3u` endpoint),
`GUIDE_URL` (default the iptv-guide Worker), `RECORDINGS_DIR`
(`./recordings`), `DATA_DIR` (`./data`), `FFMPEG_BIN`.

Keep it running across reboots with a systemd user service:

```ini
# ~/.config/systemd/user/iptv-recorder.service
[Unit]
Description=iptv-recorder
After=network-online.target
[Service]
WorkingDirectory=%h/filetree/src/iptv-recorder
ExecStart=%h/.bun/bin/bun server.ts
Restart=on-failure
[Install]
WantedBy=default.target
```

`systemctl --user enable --now iptv-recorder`

## Use

- **Record now:** search a channel, pick a duration, ● Record. Stop early
  from the Recordings list.
- **Schedule:** Guide button on a channel lists upcoming programmes from
  the guide Worker; Schedule records that slot. Schedules survive
  restarts; a slot that passes while the recorder is down is marked
  missed. Only channels with guide data (108 of 270) can be scheduled by
  programme — record-now works for every channel.
- Max 4 simultaneous recordings. Files land in `recordings/` named
  `YYYY-MM-DD-HH-MM_Channel_Title.ts`, downloadable from the UI and
  playable in Kodi/VLC (add the folder as a video source).

API: `GET /api/channels`, `GET /api/guide?channel=<tvg-id>`,
`POST /api/record {channelId, minutes, title?}`,
`POST /api/schedule {channelId, start (epoch ms), minutes, title?}`,
`GET /api/schedules`, `DELETE /api/schedule/:id`,
`GET /api/recordings`, `POST /api/recordings/:id/stop`,
`DELETE /api/recordings/:id`, `GET /recordings/<file>`.
Only URLs from the playlist can be recorded — no arbitrary-URL capture.

Tests: `bun test`

## Kodi plugin

`kodi/plugin.video.iptv-recorder-0.1.0.zip` — install in Kodi via
Add-ons → Install from zip file. It controls this service from the couch:
● Record now (by channel group, duration picker), Guide → schedule a
programme, Schedules (context menu: cancel), Recordings (play, context
menu: stop/delete). Defaults to `http://localhost:3052`; change host/port
in the add-on settings if the recorder runs on another machine. Keep
`bun server.ts` running (systemd unit above) — the plugin is only a remote.
