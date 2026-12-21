# 0034. GPUI Kit 1.0 and official GPUI

Date: 2026-12-14. Status: accepted. Replaces [ADR 0030](0030-gpui-kit-and-gpui-pre.md).

Nileo uses [GPUI Kit 1.0.0](https://gpui-kit.com/) with its default backend, Zed's
`gpui` 0.3.0. The desktop app imports GPUI types directly, so its normal and test
dependencies must match the runtime used by the kit. Only tests enable
`test-support`. The app keeps its existing views and platform entry point.

On upgrade, check the resolved runtime with `cargo tree -p sob-desktop --locked`
and run the desktop suite. The kit still pulls in `gpui-pre-macros` at build time.
This is a procedural macro dependency, separate from the previous `gpui-pre` runtime.
