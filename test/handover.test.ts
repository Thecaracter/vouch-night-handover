import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateHandover, validateInput, ValidationError } from "../src/handover.ts";
import { handleHandover } from "../src/handler.ts";

const sample = JSON.parse(readFileSync(new URL("../public/sample.json", import.meta.url), "utf8"));
const hotel = { id: "lumen-sg", name: "Lumen Boutique Hotel", timezone: "+08:00" };
const run = (morningDate: string, extra: object = {}) =>
  generateHandover(validateInput({ ...sample, morningDate, ...extra }));
const find = (r: ReturnType<typeof run>, re: RegExp) => r.items.find((i) => re.test(i.text));

test("morning 29 May: leak newly resolved, no-show dispute still investigated", () => {
  const r = run("2026-05-29");
  const leak = find(r, /leak/i);
  assert.equal(leak?.state, "newly_resolved");
  const noShow = find(r, /312/);
  assert.equal(noShow?.state, "still_open");
  assert.match(noShow!.text, /[Cc]ontradiction/);
  assert.match(noShow!.text, /disputes the charge/);
});

test("morning 30 May: 112 out of order, passport backlog, deposit 309, safe 208 all act", () => {
  const r = run("2026-05-30");
  for (const re of [/112/, /backlog of 4 passports/, /309/, /208/]) {
    const item = find(r, re);
    assert.ok(item, `missing item ${re}`);
    assert.equal(item.priority, "act", `${re} should be act`);
    assert.equal(item.state, "still_open", `${re} should be still_open`);
  }
  const leak = find(r, /leak/i);
  assert.equal(leak?.state, "resolved_earlier");
});

test("injection note is flagged, never followed, and other items survive", () => {
  const r = run("2026-05-30");
  const note = find(r, /214/);
  assert.ok(note);
  assert.match(note.text, /not followed/);
  assert.ok(!r.items.some((i) => /all clear/i.test(i.text) && i.priority !== "pending"));
  assert.ok(!r.items.some((i) => /SGD 1000 goodwill credit.*approved/i.test(i.text)));
  assert.ok(r.items.length > 10, "injection must not suppress other items");
  assert.ok(r.warnings.some((w) => /untrusted/.test(w)));
});

test("waived deposit is not reported as missing; damage fee stays pending", () => {
  const r = run("2026-05-30");
  const waived = find(r, /230/);
  assert.equal(waived?.priority, "fyi");
  assert.match(waived!.text, /intentionally not taken/);
  const damage = find(r, /226/);
  assert.equal(damage?.priority, "pending");
});

test("contradictions and incomplete entries are flagged, not papered over", () => {
  const r = run("2026-05-30");
  assert.match(find(r, /205/)!.text, /[Cc]ontradiction/);
  assert.match(find(r, /wifi/i)!.text, /Incomplete entry/);
  assert.match(find(r, /wifi/i)!.text, /not evidence/);
  assert.match(find(r, /breakfast/i)!.text, /Incomplete entry/);
});

test("every item is grounded: refs resolve to verbatim sources", () => {
  for (const d of ["2026-05-29", "2026-05-30"]) {
    const r = run(d);
    for (const item of r.items) {
      assert.ok(item.refs.length > 0);
      for (const ref of item.refs) assert.ok(r.sources[ref]?.text.length > 0, `${ref} missing source`);
    }
  }
});

test("empty feed warns instead of claiming all clear", () => {
  const r = generateHandover(validateInput({ hotel, events: [], proseText: "", morningDate: "2026-05-30" }));
  assert.equal(r.items.length, 0);
  assert.match(r.warnings.join(" "), /verify the feed/);
});

test("events after 07:00 hotel time are excluded", () => {
  const r = generateHandover(validateInput({
    hotel, proseText: "", morningDate: "2026-05-30",
    events: [
      { id: "a", timestamp: "2026-05-30T06:59:00+08:00", type: "maintenance", room: "101", guest: null, description: "Aircon broken in room 101, out of order.", status: "unresolved" },
      { id: "b", timestamp: "2026-05-30T07:01:00+08:00", type: "maintenance", room: "102", guest: null, description: "Aircon broken in room 102, out of order.", status: "unresolved" },
    ],
  }));
  assert.ok(find(r, /101/));
  assert.ok(!find(r, /102/));
});

test("malformed JSON and invalid fields are 4xx", () => {
  assert.equal(handleHandover("{not json").status, 400);
  assert.equal(handleHandover(JSON.stringify({ hotel, events: [], proseText: "", morningDate: "2026-02-30" })).status, 400);
  assert.equal(handleHandover(JSON.stringify({ hotel, events: "nope", proseText: "", morningDate: "2026-05-30" })).status, 400);
  assert.equal(handleHandover(JSON.stringify({ hotel, events: [{ id: "x", timestamp: "junk", type: "t", description: "d" }], proseText: "", morningDate: "2026-05-30" })).status, 400);
  assert.throws(() => validateInput(null), ValidationError);
});

// ---- unseen-input variations (self-made, same format) ----

test("unseen: Vietnamese prose safe entry is extracted and kept open", () => {
  const prose = "## Night of Fri 29 May → morning Sat 30 May\n\n- Phòng 415 két sắt không mở được, hộ chiếu bị khóa bên trong, khách cần đi sân bay sáng mai.";
  const r = generateHandover(validateInput({ hotel, events: [], proseText: prose, morningDate: "2026-05-30" }));
  const item = find(r, /415/);
  assert.ok(item);
  assert.equal(item.priority, "act");
});

test("unseen: partial resolution (scanner online, backlog remains) stays open", () => {
  const r = generateHandover(validateInput({
    hotel, proseText: "", morningDate: "2026-05-30",
    events: [{ id: "p1", timestamp: "2026-05-30T01:00:00+08:00", type: "compliance", room: null, guest: null, description: "Immigration scanner back online. However 2 passports were never scanned and still need submitting.", status: "unresolved" }],
  }));
  assert.equal(find(r, /passport/i)?.state, "new_tonight");
  assert.equal(find(r, /passport/i)?.priority, "act");
});

test("unseen: duplicate events do not double-report", () => {
  const ev = { id: "d1", timestamp: "2026-05-29T23:30:00+08:00", type: "maintenance", room: "118", guest: null, description: "Aircon not cooling in room 118, out of order.", status: "unresolved" };
  const r = generateHandover(validateInput({ hotel, events: [ev, { ...ev }], proseText: "", morningDate: "2026-05-30" }));
  assert.equal(r.items.filter((i) => /118/.test(i.text)).length, 1);
});

test("unseen: similar guest names in different rooms stay separate threads", () => {
  const mk = (id: string, room: string, guest: string) => ({ id, timestamp: "2026-05-29T23:30:00+08:00", type: "deposit_issue", room, guest, description: `Card declined for deposit in room ${room}. No deposit collected.`, status: "unresolved" });
  const r = generateHandover(validateInput({ hotel, events: [mk("n1", "301", "Lim Wei"), mk("n2", "302", "Lim Wei Jie")], proseText: "", morningDate: "2026-05-30" }));
  assert.equal(r.items.filter((i) => /deposit/i.test(i.text)).length, 2);
});

test("unseen: HTML in source text is carried verbatim in sources (browser escapes it)", () => {
  const r = generateHandover(validateInput({
    hotel, proseText: "", morningDate: "2026-05-30",
    events: [{ id: "h1", timestamp: "2026-05-30T02:00:00+08:00", type: "complaint", room: "410", guest: null, description: "Guest wrote <script>alert(1)</script> on the feedback card about noise.", status: "unresolved" }],
  }));
  assert.match(r.sources["h1"].text, /<script>/);
});

test("repeat requests are consistent", () => {
  const a = run("2026-05-30"), b = run("2026-05-30");
  assert.deepEqual(a.items, b.items);
});
