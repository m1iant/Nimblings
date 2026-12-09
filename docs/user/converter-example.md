# Build a JSON and YAML converter

Paste some YAML, convert it to JSON, and convert it back. An ID like
`"001"` should keep its zeros. A note ending in a blank line should keep
that blank line too.

## Change the preview before you run it

Captain's first Graph sends a failed check straight to the user. In the
conversation, ask Captain to revise the preview so that a failing example
goes back to its author. The revised Graph gives the authors two repair
rounds. If the checks still fail, it publishes the failing input, the
expected and actual results, and both repair attempts.

![The revised converter Graph is open under Graphs. Run is above the canvas, with the parallel branches and the repair decision marked.](../images/converter-preview.png)

Press **Run** above the canvas to confirm the preview and start its first
FlowRun. [Read the full-size Graph](../images/converter-graph.png).

## Follow one blank line

The format researcher writes the contract and test cases. The `json2yml`
and `yml2json` Teammates each build one direction. The reviewer checks each
converter's output before testing the reverse conversion so a failure can
go back to the right author.

One of the original 19 examples ends in two newline characters. The YAML
writer preserves both, but a final call to `trimEnd()` drops the blank line.
Only `json2yml` gets the case back. Once all 19 examples pass, the researcher
adds a nested note with three trailing newlines. The reviewer runs the
whole suite again. All 20 pass before the page builder starts.

Open **FlowRun 1** in the sidebar and choose **Open in Graph**. Turn on
**Follow**, then choose **Playback**. The canvas follows both authors
during the first build and centers on `json2yml` for the repair.

![The converter Playback shows the parallel build, the repair of the JSON-to-YAML converter and the final retest.](../images/converter-repair.gif)

Return to the numbered FlowRun for **Timeline**. Select an attempt for its
result and conversation.

![The completed FlowRun Timeline shows two visits for json2yml, one for yml2json and three for Test both.](../images/converter-timeline.png)

Each visit's status describes the work of that step. The first **Test both**
visit can succeed because the reviewer finished checking and reported the
conversion error.

## If two repairs still fail

An alternate recording takes the same Graph through two unsuccessful
repairs. Open **Outputs** on the FlowRun to compare the expected and actual
values and read what each repair attempted. The Graph finishes publishing
the report and skips the page builder.

![FlowRun Outputs shows the failed blank-line example, the expected and actual values, and the two repairs.](../images/converter-failure.png)

## Read the generated page

The page builder bundles the reviewed converters in a standalone
`index.html`. On the generated page, you can click **Copy result**, switch
directions, paste and convert again. The JSON shows the note's line breaks
as `\n`. Editing the input clears the result and disables **Copy result**
until the next successful conversion.

![The generated converter displays a quoted ID and a note ending in a blank line in both YAML and JSON.](../images/converter-page.png)

[Watch the recording](../replay/watching.md) to see Captain revise the
preview and follow the repair in a browser.
