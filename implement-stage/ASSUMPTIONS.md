# Assumption Ledger — PDF parsing and paste duplication

<!-- ASK mode: never -->

| ID | Under-determined by the request | Chosen | Class | Source |
|----|--------------------------------|--------|-------|--------|
| A-001 | “调用 DeepSeek 官方功能解析 PDF” does not name the endpoint | Official endpoint: keep Files API `rich_layout_recognition` + `file_id`; third-party endpoint: call official OCR `/v1/tools/ocr` with `rich_layout_recognition` and inline page text | interface | default |
| A-002 | “同样的操作逻辑” does not say whether to add a second uploader | Reuse the official hidden input/card/upload pipeline; only adapt request preparation and caching | interface | default |
| A-003 | PDF parse timeout is unspecified | Match official limits: 180s OCR total timeout; 100 MiB / 1000-page server limits; surface server errors | interface | default |
| A-004 | Paste duplication cause is unknown | Reproduce in headless first; fix the observed duplicate-injection path with both an event guard and a page-level singleton guard | interface | default |
| A-005 | Third-party PDF already passes through the official Files API upload; whether to avoid that parse cost is unspecified | Keep the official upload/card/session flow, then call official OCR for third-party models; this can incur both Files API parsing and OCR charges | semantic | default |
| A-006 | Duplicate script injection is not mentioned | Add a page-level singleton guard plus a `defaultPrevented` paste guard; headless double-injection changes from two cards to one | interface | default |
| A-007 | No separate OCR key is specified | Use the official chat-demo request key as the OCR Bearer key; third-party PDF sending requires that official key | interface | sweep |
| A-008 | OCR failure retry semantics are unspecified | Cache the failure on the file record; resending does not repeatedly call paid OCR, and the user removes/re-adds the PDF to retry | semantic | sweep |
| A-009 | No client-side parsed-text limit is specified | Reject recognized text over 8 MiB, matching the official document text limit, instead of truncating | interface | sweep |
| A-010 | PDF type detection is unspecified | Detect by `.pdf` filename or `application/pdf` MIME; other document types keep the existing ignored-placeholder behavior | interface | sweep |
| A-011 | Singleton lifetime is unspecified | The first injected instance owns the page until reload; later injections are ignored | interface | sweep |
| A-012 | Paste handler precedence is unspecified | An earlier capture-phase `preventDefault` suppresses conversion; DCP remains a capture-phase listener and runs before bubble-phase page handlers | interface | sweep |
| A-013 | Empty OCR page semantics are unspecified | Keep an explicit “no text recognized” placeholder so the body page count matches the server `page_count` | semantic | sweep |
| A-014 | Truncation notice audience is unspecified | Include a model-visible note when any page hits `finish_reason: length`, so the model knows the text may be incomplete | semantic | sweep |
