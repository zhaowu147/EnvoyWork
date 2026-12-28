# Historical G2 baseline

The optional `--g2` comparison requires the exact historical G2 artifacts at the locations pinned in [baseline.mjs](baseline.mjs). The release loader verifies them and stages the server and assistant in a fresh private directory before timed work starts.

These archived builds are outside the current checkout. Keep the old and current roles distinct. A missing file or failed checksum makes a baseline run invalid. To use this checkout alone, follow the [current-code procedure](g3.md).
