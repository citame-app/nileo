# 0030. Desktop on gpui-kit and the `gpui-pre` snapshot

Date: 2026-12-05. Status: superseded by [ADR 0034](0034-gpui-kit-1.md). Replaces the GPUI version choice in [ADR 0008](0008-desktop-client.md).

## Decision

The desktop app depends on [gpui-kit](https://github.com/longbridge/gpui-kit) `=0.12.0` and on the
GPUI it is built against: `gpui = { package = "gpui-pre", version = "=0.3.15" }`, a dated snapshot of
Zed's GPUI published on crates.io. Both pins are exact and must move together. The Rust toolchain is
1.100.1, which `gpui-pre` needs.

gpui-kit is wanted for its theme model and components. The app keeps its own views; they are not
rewritten onto gpui-kit components by this change.

## Consequences

- The vendored `xattr` patch is gone.
- GPUI now turns Enter or Space into a click only when it sees both the press and the release with
  focus unchanged. A key that opens a view no longer activates the control that receives focus there.
- The application is created with `gpui_kit::platform::application()`.
- We follow a third-party snapshot instead of Zed's own crates.io releases. An upgrade means moving
  gpui-kit and `gpui-pre` in one step and re-running the desktop suite.
- Verified on Linux only. macOS is covered by CI and still needs a run on a real Mac.
