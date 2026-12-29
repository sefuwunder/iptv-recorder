# IPTV Recorder — Kodi plugin controlling the iptv-recorder service.
# IPTV Simple cannot record; this drives the ffmpeg recorder over HTTP:
# record now, schedule from the guide, cancel schedules, play/stop/delete
# recordings. Service default http://localhost:3052 (Settings to change).
import json
import sys
import urllib.parse
import urllib.request
from datetime import datetime

import xbmc
import xbmcaddon
import xbmcgui
import xbmcplugin

ADDON = xbmcaddon.Addon()
HANDLE = int(sys.argv[1])
BASE = sys.argv[0]


def service_url():
    host = ADDON.getSetting("host") or "localhost"
    port = ADDON.getSetting("port") or "3052"
    return "http://{}:{}".format(host, port)


def api(path, method="GET", body=None):
    req = urllib.request.Request(
        service_url() + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode()).get("error", str(e))
        except Exception:
            msg = str(e)
        raise RuntimeError(msg)
    except Exception as e:
        raise RuntimeError(
            "cannot reach iptv-recorder at {} ({}) — is `bun server.ts` running?".format(
                service_url(), e))


def url(**params):
    return BASE + "?" + urllib.parse.urlencode(params)


def add(label, target, folder=True, art=None, info=None, context=None):
    li = xbmcgui.ListItem(label=label)
    if art:
        li.setArt(art)
    if info:
        li.setInfo("video", info)
    if context:
        li.addContextMenuItems(context)
    xbmcplugin.addDirectoryItem(HANDLE, target, li, isFolder=folder)


def notify(msg, error=False):
    xbmcgui.Dialog().notification(
        "IPTV Recorder", msg,
        xbmcgui.NOTIFICATION_ERROR if error else xbmcgui.NOTIFICATION_INFO, 5000)


def fmt_ts(ms):
    return datetime.fromtimestamp(ms / 1000).strftime("%a %b %d %I:%M %p")


def root():
    add("● Record now", url(action="channels", mode="record"))
    add("Guide — schedule a programme", url(action="channels", mode="guide"))
    add("Schedules", url(action="schedules"))
    add("Recordings", url(action="recordings"))
    xbmcplugin.endOfDirectory(HANDLE)


def channels(mode):
    chans = api("/api/channels")
    groups = {}
    for c in chans:
        groups.setdefault(c.get("group") or "Other", []).append(c)
    for group in sorted(groups):
        add("{} ({})".format(group, len(groups[group])),
            url(action="group", mode=mode, group=group))
    xbmcplugin.endOfDirectory(HANDLE)


def group(mode, name):
    for c in api("/api/channels"):
        if (c.get("group") or "Other") != name:
            continue
        art = {"thumb": c["logo"], "icon": c["logo"]} if c.get("logo") else None
        if mode == "record":
            add("● {}".format(c["name"]),
                url(action="record", channel=c["id"], name=c["name"]),
                folder=False, art=art)
        else:
            add(c["name"], url(action="guide", channel=c["id"], name=c["name"]), art=art)
    xbmcplugin.endOfDirectory(HANDLE)


def record(channel, name):
    choices = ["30 minutes", "1 hour", "2 hours", "3 hours"]
    pick = xbmcgui.Dialog().select("Record {} for…".format(name), choices)
    if pick < 0:
        return
    minutes = [30, 60, 120, 180][pick]
    api("/api/record", "POST", {"channelId": channel, "minutes": minutes})
    notify("Recording {} for {}".format(name, choices[pick]))


def guide(channel, name):
    progs = api("/api/guide?channel=" + urllib.parse.quote(channel))
    if not progs:
        add("No guide data for {}".format(name), url(action="root"))
    for p in progs:
        label = "{} — {}".format(fmt_ts(p["start"]), p["title"])
        add(label, url(action="schedule", channel=channel, name=name,
                       start=p["start"], stop=p["stop"], title=p["title"]),
            folder=False)
    xbmcplugin.endOfDirectory(HANDLE)


def schedule(channel, name, start, stop, title):
    minutes = max(1, round((int(stop) - int(start)) / 60000))
    if not xbmcgui.Dialog().yesno(
            "Schedule recording",
            "{}\n{} on {} ({} min)".format(title, fmt_ts(int(start)), name, minutes)):
        return
    api("/api/schedule", "POST", {
        "channelId": channel, "start": int(start),
        "minutes": minutes, "title": title})
    notify("Scheduled: {}".format(title))


def schedules():
    rows = api("/api/schedules")
    if not rows:
        add("No schedules", url(action="root"))
    for s in rows:
        label = "{} — {} · {} · {}".format(
            fmt_ts(s["start"]), s["title"], s["channelName"], s["status"])
        ctx = []
        if s["status"] == "scheduled":
            ctx = [("Cancel schedule",
                    "RunPlugin({})".format(url(action="cancel", id=s["id"])))]
        add(label, url(action="schedules"), context=ctx)
    xbmcplugin.endOfDirectory(HANDLE)


def recordings():
    rows = api("/api/recordings")
    if not rows:
        add("No recordings yet", url(action="root"))
    for r in rows:
        size = " · {:.1f} MB".format(r["size"] / 1048576) if r.get("size") else ""
        label = "{} — {} · {}{}".format(
            fmt_ts(r["startedAt"]), r["title"], r["status"], size)
        if r.get("error"):
            label += " · " + str(r["error"])[:80]
        play = "{}/recordings/{}".format(
            service_url(), urllib.parse.quote(r["file"]))
        ctx = []
        if r["status"] == "recording":
            ctx.append(("Stop recording",
                        "RunPlugin({})".format(url(action="stop", id=r["id"]))))
        else:
            ctx.append(("Delete recording",
                        "RunPlugin({})".format(url(action="delete", id=r["id"]))))
        li = xbmcgui.ListItem(label=label, path=play)
        li.setInfo("video", {"title": r["title"]})
        li.setProperty("IsPlayable", "true")
        li.addContextMenuItems(ctx)
        xbmcplugin.addDirectoryItem(HANDLE, play, li, isFolder=False)
    xbmcplugin.endOfDirectory(HANDLE)


def main():
    params = dict(urllib.parse.parse_qsl(sys.argv[2][1:]))
    action = params.get("action", "root")
    try:
        if action == "root":
            root()
        elif action == "channels":
            channels(params.get("mode", "record"))
        elif action == "group":
            group(params.get("mode", "record"), params.get("group", ""))
        elif action == "record":
            record(params["channel"], params.get("name", ""))
        elif action == "guide":
            guide(params["channel"], params.get("name", ""))
        elif action == "schedule":
            schedule(params["channel"], params.get("name", ""),
                     params["start"], params["stop"], params.get("title", ""))
        elif action == "schedules":
            schedules()
        elif action == "recordings":
            recordings()
        elif action == "cancel":
            api("/api/schedule/" + params["id"], "DELETE")
            notify("Schedule cancelled")
            xbmc.executebuiltin("Container.Refresh")
        elif action == "stop":
            api("/api/recordings/{}/stop".format(params["id"]), "POST", {})
            notify("Recording stopped")
            xbmc.executebuiltin("Container.Refresh")
        elif action == "delete":
            if xbmcgui.Dialog().yesno("Delete recording", "Delete this recording file?"):
                api("/api/recordings/" + params["id"], "DELETE")
                notify("Recording deleted")
                xbmc.executebuiltin("Container.Refresh")
    except RuntimeError as e:
        notify(str(e), error=True)
        xbmcplugin.endOfDirectory(HANDLE, succeeded=False)


if __name__ == "__main__":
    main()
