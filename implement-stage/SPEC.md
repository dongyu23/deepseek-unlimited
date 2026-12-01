# SPEC — PDF parsing and paste duplication

- **Base commit**: `d66a695f1f26c490003c775dcecc0a7cfbc56eff`
- **Target**: Extend the userscript so PDF attachments follow the official chat-demo flow: select/upload → DeepSeek parses → `file_id` referenced in Messages. When a third-party Anthropic-compatible model is selected, call DeepSeek's official OCR API and inline the recognized text so the model can answer without a DeepSeek `file_id`.
- **Inputs**: PDF `File` objects from the official hidden upload input; existing official page API key; existing `demoCustom` / endpoint / model configuration; long plain-text paste events.
- **Outputs**: Updated `src/`, built `deepseek-unlimited.user.js`, regression tests, and a headless PDF/paste probe.
- **Success command**: `npm test && npm run build && node tools/headless-pdf-probe.mjs`.
- **Scope cuts**: No custom PDF renderer or upload UI; no local PDF parser; no Office/PPT parsing in this run; no change to official endpoint behavior beyond preserving the official `file_id` flow.
