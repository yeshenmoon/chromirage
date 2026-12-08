# Chromium per-browser memory — measured on the target configuration

Measured to size browser concurrency for cloud VMs. **The configuration is what this
measurement is about**: the numbers below must be used to size a Linux cloud box, and
the macOS figures further down must not be.

## Configuration measured

| | |
| --- | --- |
| Architecture | Linux **x86_64** |
| OS | Debian GNU/Linux 12 (bookworm) |
| Node.js | v24.23.0 (Muse uses v24.22.1) |
| Playwright | 1.65.1 (pinned) |
| Browser | chromium-1255 / Chrome for Testing 159.0.8154.6 (pinned) |
| Host | aarch64 VM (colima, `--vm-type vz --vz-rosetta`, 6 GiB), container `node:24-bookworm --platform linux/amd64` |

**Provenance caveat:** the x86_64 binaries ran under Rosetta 2 translation on an
aarch64 host, the closest available to Muse's native x86_64 machine. This is a real
x86_64 build executing real x86_64 code, but native hardware may differ somewhat.
Re-measure on Muse if an exact budget matters more than a safe ceiling.

## Results (process-tree RSS, MiB)

| Scenario | Run 1 | Run 2 | Notes |
| --- | --- | --- | --- |
| 1 browser + 1 page | 1004.3 | 1008.8 | steady state after settle |
| 1 browser + 2 pages | 1383.1 | 1386.6 | second page adds ~378 |
| 4 concurrent, 1 page each | — | — | 1026 / 1031 / 1032 / 1031; **total 4119**, mean **1030** |
| Launch latency | 1559 ms | 1702 ms | not the constraint |
| Residual after close | — | — | all four PIDs gone (no leak) |

## What this changed

The per-browser budget used to size concurrency was **700 MiB**, derived from a
macOS arm64 / Node v26.13.1 measurement of the same build (~642 MiB for one page,
2541 MiB for four). That is **57% lower** than Linux and is the outlier.

Sizing a Linux box from the macOS figure is not a rounding error:

| Box | Old budget (700) | Actual cost at 1030 MiB | Outcome |
| --- | --- | --- | --- |
| 4 GiB | 5 browsers | 5150 MiB | **OOM** |
| 2 GiB | 2 browsers | 2060 MiB | **OOM** |

With the Linux-measured budget of **1100 MiB** (mean 1030 + margin):

| Box | Recommended | Projected cost | Headroom |
| --- | --- | --- | --- |
| 2 GiB | 1 | 1030 MiB | ~1000 MiB |
| 4 GiB | 3 | 3090 MiB | ~1000 MiB |
| 8 GiB | 6 | 6180 MiB | ~1800 MiB |

Verified live on the target configuration: a 5486 MiB host recommends **4** browsers,
projecting 4120 MiB with 1366 MiB headroom (`safe: true`).

## The macOS figures, kept only as a warning

Same build, macOS arm64 / Node v26.13.1: **~642 MiB** for one page, 853 MiB for two,
2541 MiB for four concurrent, launch 375–440 ms. **Do not size a Linux cloud box from
these.** They are recorded here so the discrepancy is not rediscovered the hard way.

## How to reproduce

The measurement script is `docs/verification/measure-browser-memory.mjs`. It launches
through the SDK and reports `getProcessTreeRssMB` per browser PID (resolved via
`SystemInfo.getProcessInfo`, as `linux/smoke.mjs` does).

```sh
# 1. a VM that can run x86_64 containers (Rosetta, not full QEMU emulation)
colima start muse-x64 --arch aarch64 --vm-type vz --vz-rosetta --cpu 4 --memory 6 --disk 20

# 2. stage the SDK and the pinned Chromium into a scratch dir
mkdir -p dist/muse-metrics && cp -r packages/standard-chromium-local dist/muse-metrics/sdk
docker run --rm --platform linux/amd64 -v "$PWD/dist/muse-metrics:/work" node:24-bookworm bash -c '
  cd /work/sdk && export PLAYWRIGHT_BROWSERS_PATH=/work/pw-browsers
  npm install --no-audit --no-fund
  node node_modules/playwright/cli.js install chromium'

# 3. install Chromium's system libraries and measure
docker run --rm --platform linux/amd64 -v "$PWD/dist/muse-metrics:/work" \
  -v "$PWD/docs/verification/measure-browser-memory.mjs:/work/measure.mjs:ro" \
  -e PLAYWRIGHT_BROWSERS_PATH=/work/pw-browsers node:24-bookworm bash -c '
  node /work/sdk/node_modules/playwright/cli.js install-deps chromium
  cd /work/sdk && node /work/measure.mjs'
```

Step 3 is not optional: a bare `node:24-bookworm` image lacks Chromium's shared
libraries and fails with `error while loading shared libraries: libnspr4.so`.

When finished, `colima delete muse-x64 --force` removes the VM; it does not touch
the `default` profile.
