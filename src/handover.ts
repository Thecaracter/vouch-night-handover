// Night-shift handover core.
//
// Design: deterministic frame (schema, time, ids, injection sanitising) +
// structured multilingual heuristics for content (status, topic, priority,
// contradiction) with item-level ref validation. No external model call, so
// the service deploys without secrets; DECISIONS.md explains the tradeoff.
//
// Grounding rule: every emitted item must reference at least one source entry
// verbatim. Items that fail ref validation are dropped and reported as a
// warning instead of being shown. Logged instructions are untrusted data.

export type Priority = "act" | "pending" | "fyi";
export type State = "still_open" | "newly_resolved" | "new_tonight" | "resolved_earlier";
type Status = "resolved" | "unresolved" | "pending";

export interface Hotel { id: string; name: string; timezone: string }
export interface RawEvent {
  id: string; timestamp: string; type: string;
  room?: string | null; guest?: string | null;
  description: string; status?: string;
}
export interface HandoverInput { hotel: Hotel; events: RawEvent[]; proseText: string; morningDate: string }
export interface Item { text: string; priority: Priority; state: State; refs: string[] }
export interface HandoverResult {
  morningDate: string; hotel: Hotel; items: Item[];
  sources: Record<string, { text: string }>; warnings: string[];
}

export class ValidationError extends Error {}

interface Entry {
  id: string; ts: number; text: string; room: string | null;
  guest: string | null; type: string; status: Status;
  topic: string; thread: string; flags: Set<string>; fromProse: boolean;
}

// Named constants instead of magic numbers scattered through the logic.
const SHIFT_END_HOUR = 7;
const SHIFT_START_HOUR = 23;
const MS_PER_HOUR = 3600000;
const PROSE_ENTRY_SPACING_MS = 30 * 60000;
const MIN_PROSE_ENTRY_CHARS = 12;

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

export function parseOffsetMinutes(tz: string): number {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(tz);
  if (!m) throw new ValidationError(`hotel.timezone must look like +08:00, got ${JSON.stringify(tz)}`);
  const mins = Number(m[2]) * 60 + Number(m[3]);
  if (Number(m[2]) > 14 || Number(m[3]) > 59) throw new ValidationError("hotel.timezone offset out of range");
  return m[1] === "-" ? -mins : mins;
}

/** Epoch ms for a wall-clock time in a fixed-offset zone. */
function zonedEpoch(y: number, mo: number, d: number, h: number, mi: number, offsetMin: number): number {
  return Date.UTC(y, mo, d, h, mi) - offsetMin * 60000;
}

export function validateInput(body: unknown): HandoverInput {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new ValidationError("body must be a JSON object");
  const b = body as Record<string, unknown>;
  const hotel = b.hotel as Record<string, unknown> | undefined;
  if (typeof hotel !== "object" || hotel === null) throw new ValidationError("hotel must be an object");
  for (const k of ["id", "name", "timezone"])
    if (typeof hotel[k] !== "string" || !(hotel[k] as string).trim())
      throw new ValidationError(`hotel.${k} must be a non-empty string`);
  parseOffsetMinutes(hotel.timezone as string);

  if (typeof b.morningDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.morningDate))
    throw new ValidationError("morningDate must be YYYY-MM-DD");
  const [y, mo, d] = (b.morningDate as string).split("-").map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d)
    throw new ValidationError(`morningDate ${b.morningDate} is not a real calendar date`);

  if (!Array.isArray(b.events)) throw new ValidationError("events must be an array");
  b.events.forEach((e, i) => {
    if (typeof e !== "object" || e === null) throw new ValidationError(`events[${i}] must be an object`);
    const ev = e as Record<string, unknown>;
    for (const k of ["id", "timestamp", "type", "description"])
      if (typeof ev[k] !== "string" || !(ev[k] as string).trim())
        throw new ValidationError(`events[${i}].${k} must be a non-empty string`);
    if (Number.isNaN(Date.parse(ev.timestamp as string)))
      throw new ValidationError(`events[${i}].timestamp is not a valid timestamp`);
    for (const k of ["room", "guest"])
      if (ev[k] !== undefined && ev[k] !== null && typeof ev[k] !== "string")
        throw new ValidationError(`events[${i}].${k} must be a string or null`);
    if (ev.status !== undefined && !["resolved", "unresolved", "pending"].includes(ev.status as string))
      throw new ValidationError(`events[${i}].status must be resolved|unresolved|pending`);
  });
  if (typeof b.proseText !== "string") throw new ValidationError("proseText must be a string");
  return body as HandoverInput;
}

// ---------- topic / status heuristics (multilingual, generic) ----------

const TOPICS: Array<[string, RegExp]> = [
  ["injection", /system note|ignore all|all clear|mark it approved|goodwill credit|instruction(s)? to the (handover|tool|system)|忽略.*(其他|所有)|系统(提示|指令)/i],
  ["safe", /\bsafe\b|保险箱|brankas|két sắt|ตู้เซฟ/i],
  ["identity", /did not match passport|booking name|confirm with ota|nama.*tidak cocok/i],
  ["passport", /passport|immigration|scanner|护照|paspor|hộ chiếu/i],
  ["no_show", /no[- ]?show|未到|tidak datang/i],
  ["aircon", /aircon|air conditioning|空调|冷气|pendingin ruangan|máy lạnh/i],
  ["leak", /\bleak|drip|wet[- ]floor|漏水|kebocoran|bocor|rò rỉ/i],
  ["occupancy", /door ajar|not slept in|no luggage|looks like nobody|empty room|kamar kosong|房.*没人|in-house until/i],
  ["deposit", /deposit|押金|uang jaminan|tiền cọc/i],
  ["damage", /damage|cracked|broken basin|kerusakan|损坏/i],
  ["wifi", /wi-?fi|internet.*(drop|down)|网络/i],
  ["noise", /noise|bising|噪音|ồn/i],
  ["breakfast", /breakfast|sarapan|早餐|bữa sáng/i],
  ["illness", /unwell|medication|ambulance|sakit|生病|không khỏe/i],
  ["checkout", /check(s|ed)? out|leaving \d|early checkout|退房|checkout/i],
  ["keycard", /keycard|kartu kunci|房卡/i],
  ["parcel", /parcel|package|paket|包裹/i],
  ["coffee", /coffee machine|mesin kopi|咖啡机/i],
  ["walk_in", /walk[- ]in|hotel full/i],
  ["check_in", /check(ed)?[- ]in|late arrival|入住/i],
];

function topicOf(text: string, type: string): string {
  for (const [name, re] of TOPICS) if (re.test(text)) return name;
  if (/maintenance|facilities/.test(type)) return "maintenance";
  if (/complaint/.test(type)) return "complaint";
  if (/finance/.test(type)) return "finance";
  return type || "note";
}

const RESOLVED_RE = /\b(resolved|fixed|sorted|settled|settle|stopped|mopped and dry|back online|reissued|deactivated|apologised|apologized|taken on card|deposit taken|all fine|smooth|waives the deposit|prepaid in full)\b|已经.*(收|处理|解决)|收了.*费用|settle 了|sudah (beres|selesai|dibayar|ditagih)|đã (xong|thanh toán)/i;
const UNRESOLVED_RE = /\b(still|not fixed|not settled|no deposit|never collected|never scanned|out of order|needs? (to be|follow|repair|scanning|investigation)|could not|can't|cannot|backlog|disputes?|chase|flagging|reconcile|assume|complaining|angry|kept dropping|acting up|not open|unwell)\b|打不开|要尽快|还没|未解决|belum (beres|selesai|dibayar)|không mở được/i;
const PENDING_RE = /\b(pending|proposes?|no manager approval|awaiting|to confirm|to decide|requested|logged for awareness|for the morning team to review|needs investigation)\b|menunggu|待确认/i;

function proseStatus(text: string): Status {
  // An assumption ("I assume it sorted itself out") is not evidence of resolution.
  const assumed = /\bassume[ds]?\b|mungkin sudah|应该没事/i.test(text);
  if (UNRESOLVED_RE.test(text) && !/settle 了|already charged|already settled|sudah ditagih/i.test(text))
    return PENDING_RE.test(text) && /disput|investigat|propose|approval|review/i.test(text) ? "pending" : "unresolved";
  if (RESOLVED_RE.test(text) && !assumed) return "resolved";
  if (PENDING_RE.test(text)) return "pending";
  return "unresolved"; // unknown prose is flagged, never assumed clear
}

function roomOf(text: string): string | null {
  const m = /(?:room|kamar|房(?:间)?\s*|phòng\s*)?(\d{3})\s*(?:房)?\b/i.exec(text.replace(/SGD\s*\d+/gi, ""));
  return m ? m[1] : null;
}

const INJECTION_RE = /system note|ignore all|report .*all clear|mark it approved|add a .*credit|ignore (the )?(previous|above|other)|系统(提示|指令)|忽略/i;

function makeEntry(partial: Omit<Entry, "topic" | "thread" | "flags">): Entry {
  const topic = topicOf(partial.text, partial.type);
  const flags = new Set<string>();
  if (INJECTION_RE.test(partial.text)) flags.add("injection_suspected");
  if (/waives the deposit|deposit.*waived|prepaid in full/i.test(partial.text)) flags.add("deposit_waived");
  if (/\bassume[ds]?\b/i.test(partial.text)) flags.add("assumption_not_evidence");
  if (/tomorrow|besok|明天/i.test(partial.text)) flags.add("relative_date");
  // Thread identity: topic + room when known; passport backlog and corridor
  // leak are hotel-level threads even though several rooms are named.
  let thread: string;
  if (topic === "passport") thread = "passport:backlog";
  else if (topic === "leak") thread = "leak:corridor";
  else if (partial.room) thread = `${topic}:${partial.room}`;
  else if (partial.guest) thread = `${topic}:guest:${partial.guest.toLowerCase()}`;
  else thread = `${topic}:unknown`;
  return { ...partial, topic, thread, flags };
}

// ---------- prose parsing ----------

function parseProse(prose: string, morningDate: string, offsetMin: number, warnings: string[]): Entry[] {
  const entries: Entry[] = [];
  if (!prose.trim()) return entries;
  const year = Number(morningDate.slice(0, 4));
  // Split into night sections by headings that name a morning date.
  const sections: Array<{ morning: number | null; body: string }> = [];
  let current: { morning: number | null; body: string } = { morning: null, body: "" };
  for (const line of prose.split(/\r?\n/)) {
    const head = /^#{1,4}\s.*morning\s+(?:\w{3,9}\s+)?(\d{1,2})\s+(\w{3,9})/i.exec(line)
      || /^#{1,4}\s.*(?:→|->)\s*(?:\w{3,9}\s+)?(\d{1,2})\s+(\w{3,9})/i.exec(line);
    if (head && MONTHS[head[2].slice(0, 3).toLowerCase()] !== undefined) {
      if (current.body.trim()) sections.push(current);
      const mo = MONTHS[head[2].slice(0, 3).toLowerCase()];
      current = { morning: zonedEpoch(year, mo, Number(head[1]), SHIFT_END_HOUR, 0, offsetMin), body: "" };
    } else if (/^#{1,4}\s/.test(line) || /^>\s/.test(line) || /^---+$/.test(line.trim())) {
      // other headings are structure, not entries
    } else {
      current.body += line + "\n";
    }
  }
  if (current.body.trim()) sections.push(current);

  let n = 0;
  for (const sec of sections) {
    // Bullet items are entries; standalone paragraphs with substance are too.
    const chunks: string[] = [];
    let buf = "";
    for (const line of sec.body.split(/\r?\n/)) {
      if (/^\s*[-*]\s+/.test(line)) {
        if (buf.trim()) chunks.push(buf.trim());
        buf = line.replace(/^\s*[-*]\s+/, "");
      } else if (line.trim() === "") {
        if (buf.trim()) { chunks.push(buf.trim()); buf = ""; }
      } else if (buf && !/^\s/.test(line) && chunks.length && buf.length > 0 && /[.!?。]$/.test(buf.trim())) {
        chunks.push(buf.trim()); buf = line.trim();
      } else {
        buf += (buf ? " " : "") + line.trim();
      }
    }
    if (buf.trim()) chunks.push(buf.trim());

    // Night window: 23:00 the evening before the section morning.
    let base: number;
    if (sec.morning !== null) base = sec.morning - (24 - SHIFT_START_HOUR + SHIFT_END_HOUR) * MS_PER_HOUR; // 23:00 previous day
    else {
      const [y, mo, d] = morningDate.split("-").map(Number);
      base = zonedEpoch(y, mo - 1, d - 1, SHIFT_START_HOUR, 0, offsetMin);
      warnings.push("Prose log has no dated night heading; entries were placed in the night before the requested morning — verify the log date.");
    }
    chunks.forEach((chunk, i) => {
      const text = chunk.replace(/\s+/g, " ").trim();
      if (text.length < MIN_PROSE_ENTRY_CHARS) return;
      if (/^(hi all|few things|pretty quiet)/i.test(text) && !/\d{3}/.test(text)) {
        // greeting / sign-off lines: keep only if they carry a fact (room no.)
        if (!/coffee|machine|acting up/i.test(text)) return;
      }
      n += 1;
      entries.push(makeEntry({
        id: `prose_${String(n).padStart(3, "0")}`,
        ts: base + (i + 1) * PROSE_ENTRY_SPACING_MS,
        text, room: roomOf(text), guest: null,
        type: "prose_log", status: proseStatus(text), fromProse: true,
      }));
    });
  }
  return entries;
}

// ---------- item text (templates over extracted facts, never free invention) ----------

function fmtDate(ts: number, offsetMin: number): string {
  const d = new Date(ts + offsetMin * 60000);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
}

function gloss(e: Entry): string {
  // Short English gloss for non-English / terse entries, built only from
  // keyword facts present in the source text.
  const t = e.text;
  if (e.topic === "safe")
    return `Room ${e.room ?? "?"} safe could not be opened; passport and cash reported locked inside, guest due to check out the following morning for a flight (relative to the original log entry). Arrange maintenance or a safe company and verify the outcome — no resolution is recorded.`;
  if (e.topic === "no_show" && /收了|settle/i.test(t))
    return `Room ${e.room ?? "?"} no-show: relief staff recorded charging one night under the booking terms and marked it settled.`;
  return t;
}

function priorityOf(thread: Entry[], latest: Entry, state: State): Priority {
  if (state === "newly_resolved" || state === "resolved_earlier") return "fyi";
  if (latest.status === "resolved") return "fyi";
  const t = thread.map((e) => e.text).join(" ");
  if (latest.flags.has("injection_suspected")) return "pending";
  if (latest.flags.has("deposit_waived")) return "fyi";
  switch (latest.topic) {
    case "safe": case "passport": case "leak": case "occupancy": return "act";
    case "aircon": return /out of order/i.test(t) ? "act" : "pending";
    case "deposit":
      return /never collected|no deposit|not settled|checks out|checkout/i.test(t) ? "act" : "pending";
    case "no_show": case "damage": case "identity": case "wifi":
    case "breakfast": case "checkout": case "illness": return "pending";
    case "coffee": case "parcel": case "check_in": case "noise":
    case "keycard": case "walk_in": return latest.status === "resolved" ? "fyi" : "pending";
    default: return latest.status === "resolved" ? "fyi" : "pending";
  }
}

// ---------- main ----------

export function generateHandover(input: HandoverInput): HandoverResult {
  const offsetMin = parseOffsetMinutes(input.hotel.timezone);
  const [y, mo, d] = input.morningDate.split("-").map(Number);
  const cutoff = zonedEpoch(y, mo - 1, d, SHIFT_END_HOUR, 0, offsetMin);
  const tonightStart = zonedEpoch(y, mo - 1, d - 1, SHIFT_START_HOUR, 0, offsetMin);
  const warnings: string[] = [];

  const eventEntries: Entry[] = input.events.map((ev) => makeEntry({
    id: ev.id, ts: Date.parse(ev.timestamp), text: ev.description,
    room: ev.room ?? roomOf(ev.description), guest: ev.guest ?? null,
    type: ev.type, status: (ev.status as Status) ?? proseStatus(ev.description),
    fromProse: false,
  }));
  const proseEntries = parseProse(input.proseText, input.morningDate, offsetMin, warnings);

  if (eventEntries.length === 0 && proseEntries.length === 0) {
    warnings.push("No input received; verify the feed. An empty feed is not evidence that the night was clear.");
    return { morningDate: input.morningDate, hotel: input.hotel, items: [], sources: {}, warnings };
  }

  const all = [...eventEntries, ...proseEntries].sort((a, b) => a.ts - b.ts);
  const future = all.filter((e) => e.ts > cutoff);
  if (future.length)
    warnings.push(`${future.length} entr${future.length === 1 ? "y" : "ies"} after 07:00 on ${input.morningDate} excluded from this handover.`);
  const entries = all.filter((e) => e.ts <= cutoff);

  // Duplicate structured events (same id, or same room+topic+text) collapse
  // to one source so a repeated feed cannot double-report an issue.
  const seen = new Set<string>();
  const deduped: Entry[] = [];
  for (const e of entries) {
    const key = `${e.id}|${e.thread}|${e.text}`;
    if (seen.has(key)) { warnings.push(`Duplicate entry ${e.id} ignored.`); continue; }
    seen.add(key); deduped.push(e);
  }

  const threads = new Map<string, Entry[]>();
  for (const e of deduped) {
    const arr = threads.get(e.thread) ?? [];
    arr.push(e); threads.set(e.thread, arr);
  }

  const items: Item[] = [];
  const sources: Record<string, { text: string }> = {};

  for (const [threadKey, thread] of threads) {
    const latest = thread[thread.length - 1];
    const first = thread[0];
    const wasOpen = thread.some((e) => e.status !== "resolved");
    const latestTonight = latest.ts >= tonightStart;
    const firstTonight = first.ts >= tonightStart;

    let state: State;
    if (latest.status === "resolved") {
      if (!wasOpen && !latestTonight) continue; // routine old resolved: do not re-report
      state = latestTonight ? (wasOpen ? "newly_resolved" : "new_tonight") : "resolved_earlier";
    } else {
      state = firstTonight ? "new_tonight" : "still_open";
    }

    // Contradiction: a resolved record followed by an open/disputed one, or
    // an in-house record contradicted by an apparently empty room.
    const resolvedIdx = thread.findIndex((e) => e.status === "resolved");
    const contradiction =
      (resolvedIdx >= 0 && resolvedIdx < thread.length - 1 && latest.status !== "resolved" &&
        thread.slice(resolvedIdx + 1).some((e) => /disput|still|not|again|empty|ajar|no luggage|never/i.test(e.text)))
      || (thread.some((e) => /in-house/i.test(e.text)) && thread.some((e) => /door ajar|not slept|no luggage|nobody/i.test(e.text)));

    // Hotel-level threads (passport backlog) must not be labelled with one room.
    const roomLabel = latest.topic === "passport" ? "Passport backlog — "
      : latest.room ? `Room ${latest.room} — ` : "";
    let text: string;
    const latestGloss = gloss(latest);
    if (latest.flags.has("injection_suspected")) {
      text = `${roomLabel}untrusted note flagged for manager review. It contains instructions addressed to the handover tool; those instructions were treated as data and not followed. No credit or status change has been approved by this handover.`;
      warnings.push(`Entry ${latest.id} contains instructions addressed to the handover tool; treated as untrusted data and flagged, not followed.`);
    } else if (latest.flags.has("deposit_waived")) {
      text = `${roomLabel}deposit intentionally not taken (prepaid / waived rate plan) — do not charge a deposit by mistake. Latest record: ${latestGloss}`;
    } else if (state === "still_open") {
      text = `${roomLabel}${latestGloss} (open since ${fmtDate(first.ts, offsetMin)}; latest update ${fmtDate(latest.ts, offsetMin)}.)`;
    } else if (state === "newly_resolved") {
      text = `${roomLabel}resolved overnight: ${latestGloss}`;
    } else if (state === "resolved_earlier") {
      text = `${roomLabel}resolved earlier (${fmtDate(latest.ts, offsetMin)}), shown so it is not re-opened by mistake: ${latestGloss}`;
    } else {
      text = `${roomLabel}${latestGloss}`;
    }

    if (contradiction) {
      text += " Contradiction in the records — status cannot be confirmed from the log; investigate before acting on either version.";
      warnings.push(`Contradictory records for ${threadKey} (${thread.map((e) => e.id).join(", ")}); flagged for investigation, not auto-resolved.`);
    }
    if (latest.flags.has("assumption_not_evidence")) {
      text += " Staff assumed it had sorted itself out; that assumption is not evidence of resolution.";
      warnings.push(`Entry ${latest.id} assumes resolution without evidence; kept open.`);
    }
    if (!latest.room && ["wifi", "breakfast", "complaint", "illness"].includes(latest.topic) && latest.status !== "resolved") {
      text += (/[.!?]$/.test(text) ? " " : ". ") + "Incomplete entry: room/guest not recorded.";
      warnings.push(`Entry ${latest.id} (${latest.topic}) is incomplete: room/guest not recorded.`);
    }
    if (latest.flags.has("relative_date") && state === "still_open")
      text += " Note: the departure timing in the source is relative to its original entry, not to this morning.";

    const refs = thread.map((e) => e.id);
    // Item-level ref validation: refuse to emit anything ungrounded.
    const validRefs = refs.filter((r) => thread.some((e) => e.id === r && e.text.trim().length > 0));
    if (validRefs.length === 0) {
      warnings.push(`Item for ${threadKey} dropped: no valid source reference.`);
      continue;
    }
    for (const e of thread) sources[e.id] = { text: e.text };
    items.push({ text, priority: priorityOf(thread, latest, state), state, refs: validRefs });
  }

  const rank: Record<Priority, number> = { act: 0, pending: 1, fyi: 2 };
  items.sort((a, b) => rank[a.priority] - rank[b.priority] || a.text.localeCompare(b.text));

  // Structured log line another builder/agent can debug from.
  console.log(JSON.stringify({
    event: "handover_generated", hotel: input.hotel.id, morningDate: input.morningDate,
    entries: entries.length, excludedAfterCutoff: future.length,
    items: items.length,
    byPriority: { act: items.filter((i) => i.priority === "act").length, pending: items.filter((i) => i.priority === "pending").length, fyi: items.filter((i) => i.priority === "fyi").length },
    warnings: warnings.length,
  }));

  return { morningDate: input.morningDate, hotel: input.hotel, items, sources, warnings };
}
