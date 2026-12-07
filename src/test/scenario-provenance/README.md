# Response provenance

Version each extended recording's manifest here as `<scenario-id>.json` and
reference it in that recording's `description` with
`[response-provenance:src/test/scenario-provenance/<scenario-id>.json]`.

The recording directory still contains exactly `scenario.json` and
`conversation.jsonl`. This directory holds response audit metadata. Existing `original` fields
record archival provenance. Commit each manifest together with its
recording changes. See the format, hash API and authoring workflow in
[Scenario recording layout](../../../docs/replay/scenario-recording-layout.md).
