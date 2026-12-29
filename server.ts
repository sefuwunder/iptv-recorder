// iptv-recorder: ffmpeg-based recorder for the scout playlist.
// Record a channel now, or schedule by programme from the guide Worker.
// Bun + zero dependencies. Streams are captured with `-c copy` to .ts.
//
//   bun server.ts            (PORT=3052 default)
//   PLAYLIST_URL / GUIDE_URL / RECORDINGS_DIR / DATA_DIR / FFMPEG_BIN env
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from "node:fs";
import { join } from "node:path";

const PORT = Number(process.env.PORT || 3052);
const PLAYLIST_URL = process.env.PLAYLIST_URL || "https://iptv-feed-scout.salvesefu.workers.dev/kodi.m3u";
const GUIDE_URL = process.env.GUIDE_URL || "https://iptv-guide.salvesefu.workers.dev/guide.xml";
const RECORDINGS_DIR = process.env.RECORDINGS_DIR || join(import.meta.dir, "recordings");
const DATA_DIR = process.env.DATA_DIR || join(import.meta.dir, "data");
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";
const MAX_CONCURRENT = 4;

export interface Channel { id: string; name: string; group: string; logo: string; url: string }
export interface Programme { channel: string; start: number; stop: number; title: string }
interface Schedule { id: string; channelId: string; channelName: string; title: string; start: number; minutes: number; status: string }
interface Recording { id: string; channelId: string; channelName: string; title: string; file: string; startedAt: number; endedAt?: number; minutes: number; status: string; error?: string }

export function parsePlaylist(text: string): Channel[] {
  const channels: Channel[] = [];
  let pending: Partial<Channel> | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("#EXTINF")) {
      pending = {
        id: /tvg-id="([^"]*)"/.exec(line)?.[1] || "",
        logo: /tvg-logo="([^"]*)"/.exec(line)?.[1] || "",
        group: /group-title="([^"]*)"/.exec(line)?.[1] || "",
        name: line.slice(line.lastIndexOf(",") + 1).trim(),
      };
    } else if (pending && /^https?:\/\//.test(line.trim())) {
      channels.push({ ...(pending as Channel), url: line.trim() });
      pending = null;
    }
  }
  return channels;
}

export function parseGuide(xml: string): Programme[] {
  const out: Programme[] = [];
  const re = /<programme start="(\d{14}) ([+-]\d{4})" stop="(\d{14}) ([+-]\d{4})" channel="([^"]+)">([\s\S]*?)<\/programme>/g;
  let m: RegExpExecArray | null;
  const ts = (d: string, tz: string) => {
    const iso = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(8, 10)}:${d.slice(10, 12)}:${d.slice(12, 14)}${tz.slice(0, 3)}:${tz.slice(3)}`;
    return Date.parse(iso);
  };
  while ((m = re.exec(xml))) {
    const title = /<title[^>]*>([^<]*)<\/title>/.exec(m[6])?.[1] || "(untitled)";
    out.push({ channel: m[5], start: ts(m[1], m[2]), stop: ts(m[3], m[4]), title: decodeXml(title) });
  }
  return out;
}

function decodeXml(s: string) {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

export function safeName(s: string) {
  return s.replace(/[^a-zA-Z0-9 _.-]+/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "recording";
}

// ---- state ----
mkdirSync(RECORDINGS_DIR, { recursive: true });
mkdirSync(DATA_DIR, { recursive: true });
const STATE_FILE = join(DATA_DIR, "state.json");
let state: { schedules: Schedule[]; recordings: Recording[] } = { schedules: [], recordings: [] };
if (existsSync(STATE_FILE)) {
  try { state = JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { /* start fresh */ }
}
// Anything marked recording at boot died with the last process.
for (const r of state.recordings) if (r.status === "recording") { r.status = "interrupted"; r.endedAt = Date.now(); }
function save() {
  const tmp = STATE_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_FILE);
}
save();

const procs = new Map<string, ReturnType<typeof Bun.spawn>>();

// ---- playlist / guide caches ----
let channelsCache: { at: number; channels: Channel[] } | null = null;
async function getChannels(): Promise<Channel[]> {
  if (channelsCache && Date.now() - channelsCache.at < 10 * 60_000) return channelsCache.channels;
  const res = await fetch(PLAYLIST_URL);
  if (!res.ok) throw new Error(`playlist HTTP ${res.status}`);
  const channels = parsePlaylist(await res.text());
  channelsCache = { at: Date.now(), channels };
  return channels;
}
let guideCache: { at: number; programmes: Programme[] } | null = null;
async function getGuide(): Promise<Programme[]> {
  if (guideCache && Date.now() - guideCache.at < 30 * 60_000) return guideCache.programmes;
  const res = await fetch(GUIDE_URL);
  if (!res.ok) throw new Error(`guide HTTP ${res.status}`);
  const programmes = parseGuide(await res.text());
  guideCache = { at: Date.now(), programmes };
  return programmes;
}

// ---- recording ----
function startRecording(channel: Channel, title: string, minutes: number): Recording {
  if (procs.size >= MAX_CONCURRENT) throw new Error(`already recording ${MAX_CONCURRENT} channels`);
  const id = Math.random().toString(36).slice(2, 10);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const file = `${stamp}_${safeName(channel.name)}_${safeName(title)}.ts`;
  const rec: Recording = {
    id, channelId: channel.id, channelName: channel.name, title,
    file, startedAt: Date.now(), minutes, status: "recording",
  };
  const args = [
    FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-nostdin",
    "-rw_timeout", "15000000",
    "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
    "-i", channel.url,
    "-t", String(Math.max(1, Math.round(minutes * 60))),
    "-c", "copy", "-f", "mpegts", join(RECORDINGS_DIR, file),
  ];
  const proc = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  procs.set(id, proc);
  state.recordings.unshift(rec);
  save();
  proc.exited.then(async (code) => {
    procs.delete(id);
    rec.endedAt = Date.now();
    const size = existsSync(join(RECORDINGS_DIR, file)) ? statSync(join(RECORDINGS_DIR, file)).size : 0;
    if (size === 0) {
      rec.status = "failed";
      try { rec.error = (await new Response(proc.stderr).text()).slice(-300) || "no data captured"; } catch { rec.error = "no data captured"; }
    } else if (rec.status === "recording") {
      rec.status = code === 0 || code === 255 ? "done" : "failed";
      if (rec.status === "failed") {
        try { rec.error = (await new Response(proc.stderr).text()).slice(-300); } catch { /* ignore */ }
      }
    }
    save();
  });
  return rec;
}

async function tick() {
  const now = Date.now();
  let changed = false;
  for (const s of state.schedules) {
    if (s.status !== "scheduled") continue;
    if (now >= s.start + s.minutes * 60_000) { s.status = "missed"; changed = true; continue; }
    if (now >= s.start) {
      try {
        const channels = await getChannels();
        const channel = channels.find((c) => c.id === s.channelId);
        if (!channel) { s.status = "failed: channel gone"; changed = true; continue; }
        const remaining = Math.max(1, (s.start + s.minutes * 60_000 - now) / 60_000);
        startRecording(channel, s.title, remaining);
        s.status = "recording";
      } catch (e) {
        s.status = `failed: ${(e as Error).message}`;
      }
      changed = true;
    }
  }
  if (changed) save();
}

// ---- http ----
function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

const UI = `<!doctype html><meta charset="utf-8"><title>iptv-recorder</title>
<style>
body{font-family:system-ui;margin:2rem auto;max-width:62rem;padding:0 1rem}
input,select,button{font:inherit;padding:.35rem .6rem}
.row{display:flex;gap:.5rem;align-items:center;padding:.35rem 0;border-bottom:1px solid #ddd}
.row img{width:44px;height:28px;object-fit:contain}
.grow{flex:1}.muted{color:#666;font-size:.85em}
h2{margin-top:2rem}
</style>
<h1>iptv-recorder</h1>
<p class="muted">Record now, or schedule from the guide. Captures are stream-copy .ts files.</p>
<input id="q" placeholder="Search channels…" size="36">
<select id="mins"><option value="30">30 min</option><option value="60" selected>1 hour</option><option value="120">2 hours</option><option value="180">3 hours</option></select>
<p id="status" class="muted">Loading channels…</p>
<div id="channels"></div>
<h2>Guide</h2><div id="guide" class="muted">Pick “Guide” on a channel.</div>
<h2>Schedules</h2><div id="schedules"></div>
<h2>Recordings</h2><div id="recordings"></div>
<script>
const $=id=>document.getElementById(id);
let channels=[];
async function load(){
  try{
    const r=await fetch('/api/channels');
    if(!r.ok) throw new Error('playlist fetch failed: HTTP '+r.status);
    channels=await r.json();
    if(!channels.length) throw new Error('playlist loaded but contained no channels');
    $('status').textContent=channels.length+' channels loaded — pick one and hit ● Record, or open its Guide to schedule.';
  }catch(err){
    $('status').innerHTML='<strong>Could not load channels:</strong> '+err.message+' — check the server can reach the playlist URL, then <button onclick="load()">Retry</button>';
    channels=[];
  }
  renderChannels(); refresh();
}
function renderChannels(){
  const q=$('q').value.toLowerCase();
  const rows=channels.filter(c=>!q||c.name.toLowerCase().includes(q)||c.group.toLowerCase().includes(q)).slice(0,60).map(c=>
   '<div class="row">'+(c.logo?'<img src="'+c.logo+'">':'')+'<span class="grow"><strong>'+c.name+'</strong> <span class="muted">'+c.group+'</span></span>'+
   '<button onclick="recordNow(\\''+c.id+'\\')">● Record</button>'+
   '<button onclick="showGuide(\\''+c.id+'\\')">Guide</button></div>').join('');
  $('channels').innerHTML=rows||(channels.length?'<span class="muted">No channels match that search.</span>':'');
}
$('q').oninput=renderChannels;
async function recordNow(id){
  const r=await fetch('/api/record',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channelId:id,minutes:Number($('mins').value)})});
  if(!r.ok) alert((await r.json()).error); refresh();
}
async function showGuide(id){
  const progs=await (await fetch('/api/guide?channel='+encodeURIComponent(id))).json();
  $('guide').innerHTML=progs.length?progs.map(p=>'<div class="row"><span class="grow"><strong>'+p.title+'</strong> <span class="muted">'+new Date(p.start).toLocaleString()+' – '+new Date(p.stop).toLocaleTimeString()+'</span></span><button onclick="schedule(\\''+id+'\\','+p.start+','+p.stop+',this.dataset.t)" data-t="'+p.title.replace(/"/g,'&quot;')+'">Schedule</button></div>').join(''):'No guide data for this channel.';
}
async function schedule(id,start,stop,title){
  const r=await fetch('/api/schedule',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channelId:id,start,minutes:(stop-start)/60000,title})});
  if(!r.ok) alert((await r.json()).error); refresh();
}
async function refresh(){
  const s=await (await fetch('/api/schedules')).json();
  $('schedules').innerHTML=s.length?s.map(x=>'<div class="row"><span class="grow"><strong>'+x.title+'</strong> <span class="muted">'+x.channelName+' · '+new Date(x.start).toLocaleString()+' · '+Math.round(x.minutes)+' min · '+x.status+'</span></span>'+(x.status==='scheduled'?'<button onclick="del(\\'/api/schedule/'+x.id+'\\')">Cancel</button>':'')+'</div>').join(''):'<span class="muted">None.</span>';
  const recs=await (await fetch('/api/recordings')).json();
  $('recordings').innerHTML=recs.length?recs.map(x=>'<div class="row"><span class="grow"><strong>'+x.title+'</strong> <span class="muted">'+x.channelName+' · '+new Date(x.startedAt).toLocaleString()+' · '+x.status+(x.size?' · '+(x.size/1048576).toFixed(1)+' MB':'')+'</span></span>'+
   (x.status==='recording'?'<button onclick="stopRec(\\''+x.id+'\\')">Stop</button>':'<a href="/recordings/'+encodeURIComponent(x.file)+'">Download</a> <button onclick="del(\\'/api/recordings/'+x.id+'\\')">Delete</button>')+'</div>').join(''):'<span class="muted">None yet.</span>';
}
async function del(url){ await fetch(url,{method:'DELETE'}); refresh(); }
async function stopRec(id){ await fetch('/api/recordings/'+id+'/stop',{method:'POST'}); setTimeout(refresh,800); }
load(); setInterval(refresh,10000);
</script>`;

export function makeServer(port = PORT) {
  return Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      try {
        if (path === "/") return new Response(UI, { headers: { "Content-Type": "text/html; charset=utf-8" } });
        if (path === "/api/channels") return json(await getChannels());
        if (path === "/api/guide") {
          const channel = url.searchParams.get("channel") || "";
          const now = Date.now();
          const progs = (await getGuide())
            .filter((p) => p.channel === channel && p.stop > now)
            .sort((a, b) => a.start - b.start)
            .slice(0, 40);
          return json(progs);
        }
        if (path === "/api/schedules") return json(state.schedules);
        if (path === "/api/recordings") {
          return json(state.recordings.map((r) => ({
            ...r,
            size: existsSync(join(RECORDINGS_DIR, r.file)) ? statSync(join(RECORDINGS_DIR, r.file)).size : 0,
          })));
        }
        if (path === "/api/record" && req.method === "POST") {
          const body = await req.json();
          const channel = (await getChannels()).find((c) => c.id === body.channelId);
          if (!channel) return json({ error: "unknown channel" }, 404);
          const minutes = Math.min(720, Math.max(1, Number(body.minutes) || 60));
          return json(startRecording(channel, body.title || channel.name, minutes));
        }
        if (path === "/api/schedule" && req.method === "POST") {
          const body = await req.json();
          const channel = (await getChannels()).find((c) => c.id === body.channelId);
          if (!channel) return json({ error: "unknown channel" }, 404);
          const start = Number(body.start);
          const minutes = Math.min(720, Math.max(1, Number(body.minutes) || 60));
          if (!start || start + minutes * 60_000 < Date.now()) return json({ error: "that programme is already over" }, 400);
          const s: Schedule = {
            id: Math.random().toString(36).slice(2, 10),
            channelId: channel.id, channelName: channel.name,
            title: body.title || channel.name, start, minutes, status: "scheduled",
          };
          state.schedules.unshift(s);
          save();
          tick();
          return json(s);
        }
        const schedDel = /^\/api\/schedule\/([\w-]+)$/.exec(path);
        if (schedDel && req.method === "DELETE") {
          state.schedules = state.schedules.filter((s) => s.id !== schedDel[1]);
          save();
          return json({ ok: true });
        }
        const stopMatch = /^\/api\/recordings\/([\w-]+)\/stop$/.exec(path);
        if (stopMatch && req.method === "POST") {
          const proc = procs.get(stopMatch[1]);
          const rec = state.recordings.find((r) => r.id === stopMatch[1]);
          if (proc && rec) { rec.status = "done"; proc.kill("SIGINT"); save(); }
          return json({ ok: true });
        }
        const recDel = /^\/api\/recordings\/([\w-]+)$/.exec(path);
        if (recDel && req.method === "DELETE") {
          const rec = state.recordings.find((r) => r.id === recDel[1]);
          if (rec && rec.status !== "recording") {
            try { unlinkSync(join(RECORDINGS_DIR, rec.file)); } catch { /* already gone */ }
            state.recordings = state.recordings.filter((r) => r.id !== rec.id);
            save();
          }
          return json({ ok: true });
        }
        if (path.startsWith("/recordings/")) {
          const file = decodeURIComponent(path.slice("/recordings/".length));
          if (file.includes("/") || file.includes("..")) return new Response("bad path", { status: 400 });
          const full = join(RECORDINGS_DIR, file);
          if (!existsSync(full)) return new Response("not found", { status: 404 });
          return new Response(Bun.file(full), {
            headers: { "Content-Type": "video/mp2t", "Content-Disposition": `attachment; filename="${file}"` },
          });
        }
        return new Response("not found", { status: 404 });
      } catch (e) {
        return json({ error: (e as Error).message }, 500);
      }
    },
  });
}

if (import.meta.main) {
  setInterval(tick, 15_000);
  tick();
  const server = makeServer();
  console.log(`iptv-recorder on http://localhost:${server.port} — playlist ${PLAYLIST_URL}`);
}
