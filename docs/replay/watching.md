# Watch a recorded scenario

Use browser replay to inspect the page behaviour of a registered scenario.
The recording supplies model replies. The host executes tools and Graph steps
in a fresh workspace. Choose a scenario from the [scenario list](../dev/testing.md#scenarios).

[Install Nimblings](../user/getting-started.md#install) first. Install the
Chromium build matched to the locked Playwright version. The
[testing guide](../dev/testing.md#what-to-run-when) lists Linux and WSL
packages. The HTTP service scenario also needs a native JDK.

On macOS, run `bun node_modules/@playwright/test/cli.js install chromium`.
On Linux, add `--with-deps` to install Chromium's native dependencies.

From the repository root, run a parallel audit in a browser.

```sh
bun run replay:watch -- --scenario example-3-parallel-audit --speed slow
```

Use `--speed manual` to advance one action at a time with Enter or `next`
in the terminal. Playback accepts `manual`, `slow`, `normal` and `fast`.
Type `speed normal` to resume automatic playback. Use `--theme notebook`
to inspect the other theme and `--help` to see every option.

Actions performed outside the browser, such as stopping a process externally,
are announced by a banner. When playback finishes, type `close` to close
the window and clean up. Ctrl+C cancels at the next safe point.

For evidence and failure diagnosis, see [replay architecture](architecture.md).
