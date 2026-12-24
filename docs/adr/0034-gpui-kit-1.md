# 0034. GPUI Kit 1.1 and official GPUI

Date: 2026-12-14. Status: accepted. Replaces [ADR 0030](0030-gpui-kit-and-gpui-pre.md).

Nileo uses [GPUI Kit 1.1.0](https://gpui-kit.com/) with its default backend, Zed's
`gpui` 0.3.0. The desktop app imports GPUI types directly, so its normal and test
dependencies must match the runtime used by the kit. Only tests enable
`test-support`. The app keeps its existing views and platform entry point.

On upgrade, check the resolved runtime with `cargo tree -p sob-desktop --locked`
and run the desktop suite. The kit still pulls in `gpui-pre-macros` at build time.
This is a procedural macro dependency, separate from the previous `gpui-pre` runtime.

## GPUI Fast evaluation, 2026-12-21

We tested [GPUI Fast 0.1.24](https://github.com/longbridge/gpui-fast) with
Kit 1.1.0 in a separate build. Fast required adapting both Linux calls to
`gpui::guess_compositor` to use `GraphicalEnvironment::detect`. Both runtimes
passed all 282 app unit tests. The shipping build retains official GPUI.

These are medians in milliseconds for seven alternating runs per runtime,
after discarding one warm-up per runtime. Both used Linux debug builds.

| Measurement | Official | Fast |
| --- | ---: | ---: |
| First frame callback under Xvfb, while API tests ran | 540 | 741 |
| First frame callback under Xvfb, after API tests | 331 | 429 |
| Wall time for 33 `calendar_` tests, one test thread | 2065 | 2207 |

Startup used a fresh data directory per launch, a loopback URL and
`SOB_STARTUP_TIMINGS=1` on a 1600×1000 X11 display. Calendar test time
includes test setup and assertions. Neither measurement establishes frame
rates on physical GPUs or performance on macOS and Windows. Revisit Fast
if release builds improve real calendar interactions on target hardware.
