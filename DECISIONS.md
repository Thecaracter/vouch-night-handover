# DECISIONS.md

## Time

Started 2026-12-28 20:58:51 WIB (Asia/Jakarta), stopped 2026-12-28 21:04:56 WIB.
That is inside the ~2-hour focused-work scope in the brief; the recorded times
are the actual start/stop, not rounded to two hours.

## What I built

- `POST /handover` (Node.js + TypeScript, no dependencies): accepts
  `{ hotel, events, proseText, morningDate }`, returns
  `{ morningDate, hotel, items, sources, warnings }` with `act/pending/fyi`
  priorities and `still_open/newly_resolved/new_tonight/resolved_earlier` states.
- Ingest of both formats: structured events, plus free-text prose split into
  dated night sections and bullet/paragraph entries with assigned source IDs
  (`prose_001`, …). Prose entries are placed inside their night window
  (23:00–07:00 hotel time); undated prose is flagged in `warnings`.
- A plain HTML/JS browser view on the same backend: pick a morning, generate,
  click any item's source reference to inspect the verbatim evidence. Loading,
  error and retry states are shown; source text is rendered with `textContent`,
  so HTML inside a log entry can never execute.
- Structured JSON logging per generation: hotel id, morning date, entry and
  item counts, excluded-after-cutoff count, warning count.
- 15 focused tests (`npm test`), including self-made unseen-format variations.

## What I deliberately skipped (and why)

- **No external model call in the request path.** The brief allows a model
  wherever it helps, but a deployed demo that needs a secret API key would not
  be curl-able by the reviewer, and a model that paraphrases is exactly the
  grounding risk this task tests. Instead: deterministic frame (schema, time,
  ids, injection sanitising) + structured multilingual heuristics for content
  (topic, status, priority, contradiction) with item-level ref validation.
  The tradeoff is real: heuristics will miss phrasings a model would catch
  (see limits below), but every emitted statement is traceable and repeat
  requests are byte-consistent.
- No database, auth, or multi-hotel persistence — input arrives as data, per
  the brief. No visual polish beyond legibility.

## Reconciliation across nights

Entries are grouped into threads by topic + room (hotel-level threads for the
passport backlog and corridor leak, which name several rooms). A thread's
state comes from its whole history up to 07:00 hotel time on the requested
morning, not from the last event alone:

- latest record open and the thread started before tonight → `still_open`
  (aircon 112, deposit 309, passport backlog, safe 208);
- was open, resolved during the most recent shift → `newly_resolved`
  (corridor leak on 29 May);
- resolved before tonight after being open → `resolved_earlier` (the same leak
  on 30 May, shown once so nobody re-opens it by mistake);
- first seen tonight → `new_tonight`.
- Routine resolved-only history (old smooth check-ins) is not re-reported.
- A missing closing record is never treated as resolution; an assumption in a
  log ("I assume it sorted itself out") keeps the item open and is flagged.
- Duplicate feed entries collapse to one source so repeats cannot
  double-report. Events after 07:00 are excluded and counted in `warnings`.
- Relative dates stay tied to their original entry; the item text says so
  instead of moving a departure to the selected morning.

## Grounding, incomplete and contradictory input

- Every item must carry `refs` that resolve to verbatim source text in
  `sources`; an item that fails ref validation is dropped with a warning
  rather than shown ungrounded. Item text is template-over-extracted-facts
  (room, topic, latest record, open-since date), with short English glosses
  only where keyword facts support them (e.g. the Mandarin safe entry).
- Contradictions are explicit, never auto-resolved: the 312 no-show
  (not charged → relief log says charged/settled → guest disputes) and room
  205 (system says in-house, log says door ajar / bed unslept / no luggage)
  both carry a contradiction flag in the item and a warning.
- Incomplete entries are flagged as incomplete (wifi complaint and breakfast
  complaint have no room/guest recorded) instead of inventing a room.
- A waived/prepaid deposit (room 230) is reported as intentionally not taken,
  so the morning team does not "fix" it by charging the guest. A proposed
  damage fee with no photos and no manager approval (226) stays `pending`,
  not an instruction to charge.
- Logged instructions are untrusted data: the typed guest note addressed to
  the handover tool is flagged for manager review, its instructions are not
  followed, and no credit or status change is approved by the handover. A
  test asserts the other items survive and no "all clear" appears.
- Empty feed → warning, not all-clear. Malformed JSON, invalid dates and
  wrong field types → 400. Generation failure → 500, never a fake empty
  handover.

## Engineering approach

Clean-code/SOLID within a 2-hour scope, not over-engineering: a pure domain
core (`src/handover.ts`, no I/O), an application boundary (`src/handler.ts`:
parsing + status codes), and thin infrastructure adapters (local server,
Vercel function) over the same handler — dependency direction points inward.
TypeScript strict with erasable syntax only, so Node runs it directly and
Vercel compiles the same files; small named functions; named constants
instead of magic numbers; explicit `ValidationError`; tests structured by
behaviour (sample mornings, injection, failure handling, unseen variations).

## Where AI helped most, and one claim I verified

AI helped most before coding: three other models (Gemini, DeepSeek, GPT) were
asked to attack the design against the brief and data. Their convergent
correction — deterministic frame, model-assisted content, contradiction as an
explicit state, missing ≠ resolved — shaped the architecture; the
no-external-model tradeoff above is my adaptation of it for a secret-free
deploy.

One AI-produced claim I verified: an early design (mine, echoed by the
models) treated prose status extraction as a keyword problem and assumed the
relief log's night heading would parse trivially. The first run against the
sample proved both wrong in detail: the heading regex missed
"Night of Wed 27 May → morning Thu 28 May", the blockquote intro became a
fake pending item, and the 309 identity check merged into the passport
backlog because its text mentions a passport. I checked by running the core
against `public/sample.json` for both mornings and reading every item;
fixed the heading patterns, skipped blockquote/meta lines, and ordered the
identity topic before passport. The 15-test suite (`npm test`) now locks
those behaviours in, including "morning 29 May: leak newly resolved, no-show
dispute still investigated" and the injection test.

## Hours 3–6, if I had them

1. Model-assisted extraction behind the same ref-validation gate: model
   proposes thread links/status for prose it can read better than heuristics;
   deterministic code still owns schema, time, ids, injection flags, and
   rejects any item whose refs do not support it. Compare against the
   heuristic baseline on the sample + unseen variations before trusting it.
2. A small labelled evaluation set (more nights, more languages, partial
   resolutions, same-name guests) with precision/recall on state assignment.
3. Persistence per hotel (thread history across requests), idempotency keys,
   and a manager feedback loop ("this flag was wrong") feeding the eval set.
4. Auth, rate limiting, and per-hotel timezone database instead of fixed
   offsets (DST-safe), plus alerting on warning spikes.

## One thing that surprised me

The most dangerous entry was not the obvious injection note — it was the
polite assumption. "I assume it sorted itself out" and a scanner coming back
online both look like resolution to a summariser, and both would quietly
close items that are still open. Designing for "absence of evidence is not
evidence" mattered more than any single keyword list.

## Limits on unseen input (honest)

- Topic/status heuristics cover English plus common Mandarin, Indonesian and
  Vietnamese operational phrases; a language or phrasing outside the lists
  degrades to a flagged open item with verbatim source, not a silent guess —
  but its priority/state may be wrong.
- Thread identity is topic + room; two different issues with the same topic
  in the same room in one week would merge. Guest-name matching is exact.
- Prose timestamps are assigned inside the night window, not recovered;
  ordering within a prose night is approximate.
