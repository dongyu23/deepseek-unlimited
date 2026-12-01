# Build Note — PDF parsing and paste duplication

| Rung | Feature | Acceptance check (ONE command) | Tier | Status |
|------|---------|-------------------------------|------|--------|
| F0 | Reproduce current PDF + paste behavior in headless | `node tools/headless-pdf-probe.mjs` | MUST | ✅ |
| F1 | Official PDF upload keeps `rich_layout_recognition` + `file_id` | `node --test test/pdf-upload.test.js` | MUST | ✅ |
| F2 | Third-party PDF uses DeepSeek OCR and inlines recognized text | `node --test test/pdf-ocr.test.js` | MUST | ✅ |
| F3 | Fix observed paste duplication without breaking undo/fallback | `node --test test/paste-regression.test.js` | MUST | ✅ |
| F4 | Full regression + build + headless PDF/paste probe | `npm test && npm run build && node tools/headless-pdf-probe.mjs` | MUST | ✅ |

## Run record

- F0: `node tools/headless-pdf-probe.mjs all` — baseline showed one paste card with one injection, two cards with duplicate injection; PDF uploaded with `rich_layout_recognition` but third-party request said unsupported.
- F1: `node --test test/pdf-upload.test.js` — 3/3 pass; official target keeps `document/file_id`, third-party target invokes OCR.
- F2: `node --test test/pdf-ocr.test.js` — 4/4 pass; form order, page formatting, errors, cache/persist.
- F3: `node --test test/paste-regression.test.js test/startup-session.test.js` — pass; singleton + `defaultPrevented` guard; double-injection headless probe now yields one card.
- F4: `npm test` — 176/176 pass; `npm run build` — 470.6 KB; headless PDF probe — one PDF card, one OCR call, OCR text inlined, no `document` block sent to third party.

## Silent-assumption sweep

- Round 1 (GLM-5.3-Flash, high): 8 undeclared assumptions, 3 semantic; verdict `gaps`.
- Added A-007..A-014, corrected A-004, cached OCR failures, and added empty-page placeholders.
- Round 2: 0 undeclared, 0 semantic; one stale row (A-008 failure cache was memory-only).
- Fixed A-008 by persisting `ocrError` in IndexedDB and rehydrating it; executor verification: 176/176 tests, build, headless PDF/paste probe. No third sweep within the balanced two-round budget.

## Deferred

- Office/PPT OCR uses the same endpoint but is not part of this request.

## Blockers
