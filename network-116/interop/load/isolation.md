# Optional Linux CPU separation for G3

Run from the discovery source root with Node 24. Keep the plain command for comparisons with inherited runs. Use a fresh output file per run.

```sh
node interop/load/run.mjs --g3 --groups 1 --rate 6 --seconds 2
node interop/load/run.mjs --g3 --groups 1 --rate 6 --seconds 2 --isolate-cpu > isolated.json
node interop/load/report.mjs isolated.json
node --test interop/load/test/isolation.test.mjs interop/load/test/report.test.mjs
```

The generator runs the existing schedule and assistants in the driver process. Each service runs in its own restricted Node process on loopback. The flag assigns the first logical CPU permitted to the driver to generation and the remaining permitted CPUs to the service processes as a shared pool. For example, an initial mask of `2,5-7` gives the generator `2` and the services `5-7`. No endpoint, PID, mask, executable or store is accepted from the command line. The launch uses the system taskset utility, with no shell, privilege change or system configuration change.

The driver checks every observed thread of its own process and each service against the intended masks before and after timed traffic. A successful control has `config.isolateCpu: true` and `isolation.status: "verified"`. Check the allowed CPU IDs, both sets and the number of samples on each side. CPU milliseconds under `isolation` are differences of process user and system ticks over these two snapshots. The service total sums the individual site deltas. The unchanged `driver.cpuMs` uses the more precise Node clock. The existing `servers` samples use ps, include startup, and can be coarse or missed. Keep the raw evidence alongside the [reader summary](./report.md).

The control requires Linux procfs, util-linux taskset at `/usr/bin/taskset` or `/bin/taskset`, and `/usr/bin/getconf CLK_TCK`. It accepts 2–1,024 permitted logical CPUs with IDs up to 65,535 and checks up to 1,024 threads per process. Unsupported platforms, a single permitted CPU, unavailable tools, unreadable process data and failed or changed affinity cannot produce a valid isolated measurement. Expect a nonzero driver exit and `isolation.status: "unavailable"`. Inspect the stage and reason. Do not retry unpinned under the same label. The flag without `--g3`, duplicates and external targets fail parsing. A finished measurement with missed slots or failed activities still records the loss. Use the reader's exit code 2 for loss, 1 for invalid evidence and 0 for full completion.

The [G3 limits](./g3.md) still apply, including at most six services, ten active pages, 60 scheduled pages per second and 150 seconds. Compare planned, started and complete pages, delay and all missed categories, original checks, capacity, completed-page latency and all six activities. Hold other flags, storage, host limits and code fixed when measuring the effect of affinity. At the planning scale of 100,000 monthly and 20,000 daily users these are short controls only. Stop on sustained pressure. Logical CPUs may share a physical core, CPU quota, memory, disk and kernel. Affinity samples cannot establish continuous exclusive access or cross-host performance.
