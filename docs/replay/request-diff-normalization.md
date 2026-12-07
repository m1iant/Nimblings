# Request diff normalization

Two runs of the same code produce requests that differ in facts of the run:
temporary paths, generated identifiers, clock times, measured durations,
ports. This page states exactly which of those are replaced before requests
are compared, and what is deliberately left as a difference. Usage is in
[request diff](request-diff.md).

There is one implementation:
`src/test/tooling/replay/engine/requestDiffNormalization.ts`. Request
export and the next-request comparison of an author checkpoint both go
through `writeReplayRequestExport`. The comparison itself stays character for
character. Exports made with a different format version or rule list are not
comparable; after any change to the rules both sides are exported again.

## Rules

Only an exact value that is a fact of this run is replaced. A field path is
used to locate a value; it is never a whitelist for the whole field.

| Class | Fact and anchor |
|---|---|
| Paths | The real workspace, session, home and temporary roots owned by the run, with their proven real paths; for a resumed checkpoint also the original roots recorded in its lineage. Replaced by a role placeholder; the relative suffix is kept |
| Identities | Channel, Turn and call coordinates from the routing ledger; database relations of conversation items, invocations and NodeRuns; commands anchored by their input item and Turn; native process, notice and TypeScript-execution relations |
| Times | Real `*_at` values from the database, located by the owning record and column. A shared value with no field relation is kept |
| Durations | Only the top-level native `duration_ms` of `shell.exec`, `search.glob`, `search.grep`, `web.fetch` and `web.search`, verified through the item's provenance to the stored native result; and the native wall-time header of a shell result when the text can be rebuilt by the product's own renderer |
| Ports | Ports that are both declared and granted in the resource ledger, with separate placeholders for number and string forms |

Principles:

- Ordinary text has only the exact fact substring replaced. Nothing is guessed
  from the look of a value: not by identifier, timestamp or number pattern,
  and not by order of first appearance.
- The same fact always gets the same placeholder; different objects keep
  different anchors.
- Identities that were already in the input, values without an anchor, and
  values that would collide with a placeholder are kept, and the diagnostics
  record the source and the reason.
- JSON strings are decoded only to locate the exact fact, and only the
  matching span is replaced; whitespace, key order and escapes are untouched.
- Arrays are never sorted and fields are never emptied or exempted.

## Deliberately kept as differences

- Epochs and event sequence numbers, content, absence, hashes, budgets and
  byte counts.
- Durations a program reports about itself in its output, and timing that a
  node result carries as business data. Only native tool metrics with a
  verified source are replaced.
- Times that appear in program output, such as a file listing.
- Hashes and sizes of generated content that really differs between runs.
- Results whose order really differs because the underlying events happened
  in a different order.

Two runs of the same code that still differ are reported as different. A
natural-variation diagnostic never changes the verdict, and two runs that
happen to be equal do not prove that the anchors are complete.

## Changing the rules

A rule may be added only for a fact with a verifiable source in the run's own
records, with a negative test showing that a wrong owner, an unknown value or
a one-character change is still reported. A recurring difference at one path
is not by itself a reason for a rule.
