# Night-shift handover service

Build task for the Vouch Full Stack Engineer (Builder) role: turn a week of
structured front-desk events plus a free-text relief log into an action-first
handover for the morning manager, with every statement grounded in a verbatim
source reference.

## Run locally

```bash
npm start          # http://localhost:3000  (browser view + POST /handover)
npm test           # 15 focused tests, incl. unseen-format variations
```

Requires Node >= 22 (TypeScript runs via native type-stripping; no build step,
no dependencies).

## API

`POST /handover` with `{ hotel, events, proseText, morningDate }` returns
`{ morningDate, hotel, items, sources, warnings }`. Each item has `text`,
`priority` (`act|pending|fyi`), `state`
(`still_open|newly_resolved|new_tonight|resolved_earlier`) and `refs` into
`sources`, where each source is the verbatim original entry.

```bash
curl -X POST https://vouch-night-handover-thecaracters-projects.vercel.app/handover \
  -H 'content-type: application/json' \
  -d '{"hotel":{"id":"lumen-sg","name":"Lumen Boutique Hotel","timezone":"+08:00"},"events":[],"proseText":"","morningDate":"2026-05-30"}'
```

A ready-made request body for the sample hotel is `public/sample.json` plus a
`morningDate` field (`2026-05-29` or `2026-05-30`).

Behaviour worth knowing:
- The shift ends 07:00 hotel time; later entries are excluded and counted in `warnings`.
- Empty feed → warning, not "all clear". Malformed JSON / invalid dates / wrong types → 400. Generation failure → 500.
- Contradictory or incomplete records are flagged, never silently resolved.
- Instructions inside logged text are treated as untrusted data and flagged, never followed.

## Layout

- `src/handover.ts` — pure domain core: validation, prose parsing, thread reconciliation, grounding checks.
- `src/handler.ts` — application boundary: JSON parsing and status codes.
- `src/server.ts` / `api/handover.ts` — local server and Vercel function adapters over the same handler.
- `public/index.html` — plain HTML/JS browser view (date picker, source inspection, loading/error/retry, HTML-safe rendering via `textContent`).
- `sample/` — the assessment's sample inputs, kept for reference.
- `DECISIONS.md` — tradeoffs, reconciliation and grounding approach, AI use, next steps.
