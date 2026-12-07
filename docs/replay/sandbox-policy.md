# Replay resource supervision

Recording and replay run real commands, file tools and programs. This page
states what is supervised during those runs, what is not, and how cleanup
works. Replay itself is described in [architecture](architecture.md).

## Scope

- Supervision is enabled only when the replay harness creates a
  `ReplayResourceScope`: authoring, strict replay and scenario acceptance.
- **Ordinary product runs are unchanged.** They get no resource requests, no
  approvals, no extra prompts or model calls, and no tracer on shell
  commands. Hardening all shell execution would be a separate design with its
  own acceptance.
- Guards and TypeScriptNodes do not consume resource data. A violation is
  not handed to a model to regenerate the command.

## What it protects against

The threat model is **trusted, reviewed test content with accidental side
effects**: a generated command that writes outside the temporary workspace,
leaves a server or child process behind, listens on the wrong port or does
not release it, inherits environment it should not see, skips cleanup on
failure, or pollutes the Git worktree or the user's home.

It is not confinement of hostile native code, complete kernel tracing,
race-free containment of every filesystem operation, or denial of network
traffic before the first packet. Those would need a namespace, cgroup or
virtual-machine backend.

## Why built-in tools and the shell differ

Structured tools that Nimblings controls can be checked before they act:
resolve the real path, refuse absolute paths and `..`, check symbolic links,
allow writes only inside this attempt's workspace.

A shell command can start any program, and a child can open files, create
processes or listen on ports that do not appear in the command text. Parsing
the command proves nothing, so the root process and all its descendants are
observed for the resources they actually use.

## One scope per attempt

```text
run id + attempt id
  → new workspace, session directory, temporary directory and home
  → fixed writable directories and granted ports
  → process group and platform observer
  → tools start only after the observer is ready
  → processes, files and sockets are recorded while running
  → a violation ends the whole attempt
  → success, failure, timeout and cancellation run the same cleanup
  → processes, ports and temporary directories are verified gone
```

Starting a command first and attaching an observer afterwards is not allowed;
a short-lived process could finish in the gap.

## Rules

**Files**

- Every attempt has a fresh workspace, session directory, `HOME` and
  `TMPDIR`.
- Structured tools refuse absolute paths, `..` and escapes through real paths
  or symbolic links before writing.
- File operations of shell processes are traced continuously or by snapshot,
  according to what the platform adapter can do; lasting changes are also
  caught by comparing directories and the Git state before and after.
- The protected worktree is compared before and after; an outside write fails
  the run.
- Only temporary directories owned by this scope are deleted. Unknown user
  files and tracked repository files are never deleted or rolled back.

**Processes**

- Every command and server started by replay belongs to one traceable process
  scope; root and descendant process ids, starts and exits are recorded.
- Before a declared host `SIGKILL`, replay pauses new Shell grants and waits
  for each granted spawn to register its process group or report that it did
  not create a process. The parent scope retains those groups for cleanup.
- At the end, processes are stopped normally first, then any survivors in the
  scope are terminated. Background processes that leave the scope are not
  allowed.

**Ports and environment**

- Tools receive only granted loopback ports. Recorded shell commands refer to
  those grants through `NIMBLINGS_REPLAY_PORT` and its numbered variants.
  A granted port must be released at the end.
- The tool environment is built from a short allowlist of host variables plus
  the scope's own `HOME`, `TMPDIR`, working directory and ports.

## Capability reporting

Replay selects the native observer for macOS or Linux. macOS uses `lsof`.
Linux and WSL use procfs to resolve process ancestry, `lsof` to observe the
selected processes' open files and sockets, and a loopback bind to verify
that a TCP endpoint has been released. Install the Linux prerequisites in
[Testing](../dev/testing.md).

Each capability is reported as `enforce`, `continuous`, `snapshot` or
`unsupported`. File and socket observations are snapshots. Replay fails with
`replay_resource_backend_unsupported` when the host lacks an observer, and an
observation failure stops the attempt.

## Evidence and cleanup

Diffs, logs and screenshots that must be kept are copied to the run's artifact
directory before its workspace is deleted. Output of a run is kept only until
its result has been reviewed; see
[contributing](../dev/contributing.md#temporary-output-and-evidence).
