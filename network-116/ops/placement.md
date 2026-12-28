# Plan new public records locally

Run `node ops/placement.mjs` from this source tree. Supply one anonymous JSON object on stdin. The report is a sizing estimate for an operator, with no record IDs, names, addresses, searches or credentials. It has no network, storage or publication step. List each willing, already approved original pair **once**, even if several indexes point to it. Keep the mapping to providers private and outside this tool. The owner still chooses where a new record goes.

```sh
node ops/placement.mjs <<'JSON'
{"pagesPerSecond":60,"recordsPerPage":5,"pairs":[
  [{"capacity":240,"reserve":20,"load":0},{"capacity":240,"reserve":20,"load":0}],
  [{"capacity":240,"reserve":20,"load":0},{"capacity":240,"reserve":20,"load":0}]
]}
JSON
```

Each pair has two sites. Give whole keys per second per site. Use the lower of measured sustainable throughput and the configured 240-key ceiling as `capacity`, including zero for an offline site. Set aside a planning margin (`reserve`) for variation and other activity. Include existing peak demand in `load`, even if it already exceeds capacity. This margin is independent of a server's single-read token balance. Count both sites separately. A five-record page needs five keys at **each** original site without merging. Do not count a merge discount in advance.

The report uses zero-based pair positions and the smaller usable remainder at the two sites. For a fit, `recommendation` budgets new **verification keys per second** per pair in proportion to free room. A busy record may cost more than one key per second. Only split demand across pairs when separate new records can actually be placed that way. For one indivisible record, compare its whole expected demand with an individual pair's `room`. Never reassign existing records, alter origin bindings or choose a provider on someone's behalf.

The example budgets 150 keys to each pair. With one such pair, 40 pages fit and 60 defer by 80 keys. Two indexes pointing at that same pair have the same limit. Defer when demand cannot fit, wait for lower load or seek additional willing capacity. Do not raise quotas or omit verification. Recheck measured peaks as the network approaches the 100,000 monthly and 20,000 daily user planning targets. This estimate establishes no throughput guarantee.

Use 1–32 pairs, 1–20 records per page, 1–1,000,000 pages per second, capacity 0–240, reserve 0–240 and load 0–1,000,000. Input is limited to 16 KiB. Unknown fields, fractions and out-of-range values fail with an anonymous JSON error and exit code 1. A valid estimate exits 0, including `defer` with an empty recommendation. Run `node --test ops/test/placement.test.mjs` for local checks.
