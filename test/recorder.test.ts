import { test, expect } from "bun:test";
import { parsePlaylist, parseGuide, safeName } from "../server.ts";

test("parsePlaylist extracts channels", () => {
  const chans = parsePlaylist(`#EXTM3U
#EXTINF:-1 tvg-id="DWEnglish.de@SD" tvg-logo="https://x/l.png" group-title="News",DW English
https://example.com/dw.m3u8
#EXTINF:-1 tvg-id="Africa24.fr@SD" group-title="News",Africa 24
https://example.com/a24.m3u8`);
  expect(chans.length).toBe(2);
  expect(chans[0].id).toBe("DWEnglish.de@SD");
  expect(chans[0].name).toBe("DW English");
  expect(chans[1].url).toBe("https://example.com/a24.m3u8");
});

test("parseGuide parses XMLTV times with timezone", () => {
  const progs = parseGuide(`<tv><programme start="20261228180000 +0000" stop="20261228190000 +0000" channel="DWEnglish.de@SD"><title lang="en">DW News &amp; Sport</title></programme></tv>`);
  expect(progs.length).toBe(1);
  expect(progs[0].title).toBe("DW News & Sport");
  expect(progs[0].stop - progs[0].start).toBe(3600_000);
  expect(new Date(progs[0].start).toISOString()).toBe("2026-12-28T18:00:00.000Z");
});

test("safeName strips path-hostile characters", () => {
  expect(safeName('A/B: C*D? "E"')).toBe("AB-CD-E");
  expect(safeName("///")).toBe("recording");
});
