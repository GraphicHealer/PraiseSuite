# PDF import round-trip harness

Verifies the PDF-import classifier against real PDFs printed from PraiseSuite's
own chord-sheet output (the highest-fidelity case — text layer present).

```sh
# 1. fixture song(s) -> one combined chord-sheet HTML
#    --breaks: force a page break between songs (multi-song doc)
pnpm exec tsx scripts/pdf-roundtrip-1.mjs /tmp/sheet.html [--breaks] <fixture...>

# 2. HTML -> real text-layer PDF via Electron printToPDF (3rd arg = page height in
#    inches; e.g. 4 forces multi-page output to exercise continuation tracking)
../../apps/desktop/node_modules/.bin/electron scripts/pdf-roundtrip-2.mjs /tmp/sheet.html /tmp/sheet.pdf [heightIn]
# note: ELECTRON_RUN_AS_NODE must be unset in the shell

# 3. PDF -> pdfjs text spans -> classifyPdfPages -> serialized lyrics comparison
pnpm exec tsx scripts/pdf-roundtrip-3.mjs /tmp/sheet.pdf <orig-fixture>
```
