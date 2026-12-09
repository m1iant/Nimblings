# Watch a recorded scenario

Use browser replay to inspect the page behaviour of a registered scenario.
The recording supplies model replies. The host executes tools and Graph steps
in a fresh workspace. Choose a scenario from the [scenario list](../dev/testing.md#scenarios).

[Install Nimblings](../user/getting-started.md#install-and-start) and the Chromium
build matched to the locked Playwright version. See the [testing guide](../dev/testing.md#what-to-run-when)
for Linux and WSL dependencies. The HTTP service scenario also needs a native JDK.

On macOS, run `bun node_modules/@playwright/test/cli.js install chromium`.
On Linux, add `--with-deps` to install Chromium's native dependencies.

From the repository root, run a parallel audit in a browser.

```sh
bun run replay:watch -- --scenario example-3-parallel-audit --speed slow
```

To follow the [converter example](../user/converter-example.md), select its
recording instead.

```sh
bun run replay:watch -- --scenario json-yaml-converter --speed slow
```

Use `--speed manual` to advance one action at a time with Enter or `next`
in the terminal. The command accepts `manual`, `slow`, `normal` and `fast`.
Type `speed normal` to resume automatic playback. Use `--theme notebook`
to inspect the other theme and `--help` to see every option.

When scenario replay finishes, the window stays open. Open the numbered
FlowRun and choose **Open in Graph**. Turn on **Follow** and choose
**Playback** in the canvas toolbar to watch its saved steps. The playback
controls let you slow down or stop on a step, including the second visit to
`json2yml`.

![The converter Graph toolbar has Follow and Playback beside Fit all.](../images/converter-playback-controls.png)

Type `close` to close the window and clean up. Ctrl+C cancels at the next
safe point.

## Capture the converter Timeline

To capture the live Timeline, let replay operate its own tab and open the
same Session in a second tab. Select the FlowRun in the sidebar and keep
that tab on **Timeline** while the visible step states change. The chart
shows the durations recorded during replay.

For evidence and failure diagnosis, see [replay architecture](architecture.md).
