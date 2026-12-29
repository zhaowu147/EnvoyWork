# Plan new public records locally

Run `node ops/placement.mjs` from this source tree. Supply one anonymous JSON object on stdin. The report is a sizing estimate for an operator, with no record IDs, names, addresses, searches or credentials. It has no network, storage or publication step. List each willing, already approved original pair **once**, even if several indexes point to it. Keep the mapping to providers private and outside this tool. The owner still chooses where a new record goes.

Each pair has two sites. Give whole verification keys per second per site. Use the lower of measured sustainable throughput and the configured 240-key ceiling as `capacity`, including zero for an offline site. Set aside a planning margin (`reserve`) for variation and other activity. Include existing peak demand in `load`, even if it already exceeds capacity. This margin is independent of a server's single-read token balance. The smaller of the two sites' free budgets limits the pair. Count each key at **both** sites. Assume no merging.

## Review one new record at a time

Keep one local `createPlanner({ revision, pairs })` instance for a fixed observation. Start with a positive safe integer revision and an ordered list of pairs that the owners would consider. Repeated independent calls to `place` cannot see earlier approvals and can repeatedly suggest the first pair. The planner keeps only aggregate counts and one open suggestion in memory.

1. Call `propose(keysPerSecond)` for one indivisible unit. Among pairs with enough room it chooses the lowest projected fraction of the original free budget used, counting all local approvals. Ties use input order. A `proposed` result shows the zero-based `pair` and projected `remaining`. No room is consumed. On `defer`, stop. No pair can take that whole unit.
2. Show the exact pair and demand to the owner. Call `confirm(proposal, true)` only after explicit approval, or `confirm(proposal, false)` to decline. It returns that boolean. A decline uses no room and triggers no alternative. Use the original frozen object in this process. Each valid proposal call replaces the previous suggestion, even on deferral. Copies, superseded, foreign and already decided suggestions fail with `STALE`. Missing or nonboolean consent fails with `INVALID`.
3. Read `status().limits` for each pair's initial `room`, existing `pressure`, local `approved` keys per second and actual uncommitted `remaining` and `siteRemaining`. An approval is a planning count only. It cannot publish, select an authority for a person or reserve resources on a server.

Run this synthetic arithmetic check from the directory containing `ops/`. The explicit yes decisions below are fixtures only. Each loop represents 60 new five-key groups, with no network requests.

```sh
node --input-type=module <<'JS'
import { createPlanner } from './ops/placement.mjs';
const site = { capacity: 240, reserve: 20, load: 0 };
const smaller = { capacity: 220, reserve: 20, load: 90 };
for (const other of [site, smaller]) {
  const planner = createPlanner({ revision: 1, pairs: [[site, site], [site, other]] });
  for (let i = 0; i < 60; i++) {
    const proposal = planner.propose(5);
    if (proposal.status === 'defer') throw new Error('Unexpected shortfall');
    planner.confirm(proposal, true);
  }
  console.log(JSON.stringify(planner.status().limits));
}
JS
```

Equal budgets of 220 produce 150 and 150 approved keys, leaving 70 each. Budgets of 220 and 110 produce 200 and 100, leaving 20 and 10. No read traffic or authority changes during this check.

### Replace an observation

Use `refresh({ revision, pairs, included })` with a strictly higher revision and the same pair order and count. Supply one `included` count per pair, equal to the outstanding approved demand at the time of observation. Both new site loads must already include that demand **once**. If some demand has yet to appear in a site's measurement, include only the missing portion in that site's estimate. Wait if the overlap is uncertain. For example, after five approved keys on one idle pair, refresh with `included: [5]` and both loads at 5. The local counter becomes zero and exactly five keys remain accounted for.

Refresh rejects an old revision, mismatched approval totals or an incomplete observation without changing the current state. A successful refresh invalidates the open suggestion and replaces the old budgets and counters together. Anonymous counts cannot verify pair identity or measurement accuracy. Keep one coordinator, preserve pair order externally and stop if either changes. After process loss, reconcile previously approved demand in a complete new observation before resuming. There is no file, replay log or cross-process coordination. Each operation scans at most 32 pairs and retains no record history.

## Place whole records or groups

Use `place({ units, pairs })` or pass that same JSON shape on stdin. Each position in `units` represents one new public record or one group that must stay together. Its value is the expected peak number of keys checked per second. Use only candidates all these owners would consider. Keep existing records on their original pairs and include their demand in the site loads. The output is a suggestion for human review. Obtain each owner's approval before using a pair.

This example models 60 equal groups per second with five distinct checks each. Run it from the directory containing `ops/`.

```sh
node --input-type=module <<'JS'
import { place } from './ops/placement.mjs';
const s = { capacity: 240, load: 0, reserve: 20 };
const report = place({ units: Array(60).fill(5), pairs: [[s, s], [s, s]] });
console.log(JSON.stringify(report));
JS
```

On `fit`, `assignments[i]` gives the zero-based candidate pair for input position `i`. The example alternates 0 and 1, giving each pair 30 groups and 150 keys per second. That is a 50/50 split of **original checks**. Search entry traffic is independent. Each pair retains 70 keys per second beyond its reserve. The pair rows in `limits` show initial `room`, existing `pressure` on the narrower site, final `remaining` and both final site budgets in `siteRemaining`, in input order. Negative room is reported as zero. `recommendation` totals proposed keys per second by used pair.

The planner tries the heaviest units first, preserving input order on ties. It chooses the lowest projected fraction of initial free room used, breaking ties by pair position. If this strands a unit, it discards that attempt and tries once from scratch, preferring the tightest fit. No unit is ever split. On `defer`, `assignments` and `recommendation` are empty and budgets stay unchanged. The first applicable reason wins.

* `capacity` means aggregate headroom falls short. One pair in the example falls short by 80, regardless of the number of indexes.
* `unit` means one indivisible demand exceeds every pair's room. A single unit of 300 still cannot use two pairs of 220.
* `unplaced` means neither bounded heuristic found a complete placement. For example, two pairs with 18 free keys each can hold `[8,7,6,5,4,4,2]` as 8+6+4 and 7+5+4+2. Both passes miss this solution and defer. A zero aggregate `shortfall` alone never proves a fit.

Use 1–4,096 units of 1–1,000,000 keys each. After one sort, each of at most two passes checks up to 32 pairs per unit. Memory grows linearly with the input size. Recheck available room before acting. If a candidate cannot be used, discard the suggestion and seek approval again. No records move and no quotas change.

## Estimate aggregate demand

The original `plan({ pagesPerSecond, recordsPerPage, pairs })` and its CLI input remain available for a divisible estimate.

```sh
node ops/placement.mjs <<'JSON'
{"pagesPerSecond":60,"recordsPerPage":5,"pairs":[
  [{"capacity":240,"reserve":20,"load":0},{"capacity":240,"reserve":20,"load":0}],
  [{"capacity":240,"reserve":20,"load":0},{"capacity":240,"reserve":20,"load":0}]
]}
JSON
```

For a fit, `recommendation` budgets keys per second per pair in proportion to free room. Use `place` to check which whole records can actually fit.

The example budgets 150 keys to each pair. With one such pair, 40 pages fit and 60 defer by 80 keys. Two indexes pointing at that same pair have the same limit. Defer when demand cannot fit, wait for lower load or seek additional willing capacity. Do not raise quotas or omit verification. Recheck measured peaks as the network approaches the 100,000 monthly and 20,000 daily user planning targets. This estimate establishes no throughput guarantee.

Use 1–20 records per page and 1–1,000,000 pages per second. All modes accept 1–32 pairs, capacity 0–240, reserve 0–240 and load 0–1,000,000. Each proposed unit costs 1–1,000,000 keys per second. The CLI remains stateless with a 16 KiB input limit. Mixed shapes, unknown fields, fractions and out-of-range values fail with an anonymous JSON error and exit code 1. A valid estimate exits 0, including `defer`. Run `node --test ops/test/placement.test.mjs` for local checks.
