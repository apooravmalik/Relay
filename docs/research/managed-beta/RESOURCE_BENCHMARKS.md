# Resource budget and benchmark plan

The 6 December snapshot measured 3,916 MiB total and 3,254 MiB available
without swap. The existing service cgroup reported about 1.28 GiB current
memory, which includes cgroup-accounted page cache. Neither number measures
a guest job peak or determines safe concurrency. Free root filesystem space
was 59.2 GiB. [Host audit](HOST_CAPABILITY_REPORT.md)

Reserve host, maintainer, recovery and transfer-staging headroom before
allocating guest capacity. Prefer CPU weights of 2:1:1 as a trial when the
host is runnable under contention, with hard caps if measurements require
them. Divide only the remaining measurable budgets. Enforce RAM, storage
and process limits with both guest and host-visible controls appropriate
to the runtime. Guest CPU count and maximum RAM alone do not cap all host
overhead.

| Scenario | Status | Data needed |
| --- | --- | --- |
| Existing 4 GiB host plus one lightweight guest | NOT RUN | Start with 1 GiB configured guest RAM and consider 2 GiB only if headroom holds. Measure while the maintainer service is active. |
| 8 GiB host, maintainer and two lightweight guests | ESTIMATE ONLY | Account for observed host floor, each job's peak, guest/runtime overhead and recovery reserve. Re-test on the actual upgraded host if approved. |
| Two active developers and one idle | NOT RUN | Verify idle memory stays bounded and active users can borrow spare CPU within limits. |
| Three simultaneously active developers | NOT RUN | Treat as admission-model input until measured. |
| One heavy render with others idle | NOT RUN | Gate by measured memory, CPU, process and disk peaks. Run only on a disposable workload. |

Benchmark Ubuntu boot and idle, then synthetic React/Vite, Node API,
Python/FastAPI, a light database, dependency and Git operations, large
workspace transfer and bounded Remotion rendering. Track cold/warm startup,
peak RSS and cgroup memory, CPU/pressure, disk and staging/recovery bytes,
process peaks, preview readiness and Codex latency. Record competing load
and start/stop criteria. Publish minimum, recommended and worst-case budgets
once measurements exist. The 50/25/25 split remains a hypothesis.
