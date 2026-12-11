# Agent Sessions

A workbench view that observes sessions of external agent CLIs (first: Claude Code), groups them by repository and worktree, and hands a session back to its CLI or editor panel when opened.

## Language

**Agent**:
An external command-line coding assistant whose sessions this feature observes. Also called a harness.
_Avoid_: Assistant, bot, model

**Session**:
A conversation thread owned and stored by an agent; for Claude Code, a `sessionId` and its JSONL transcript.
_Avoid_: Chat, thread, task — unless referring to a VS Code chat (`IChat`)

**External session**:
A session created outside this feature, in a terminal or another editor. This feature never writes it.
_Avoid_: Imported session

**Session store**:
The on-disk location in which an agent owns its sessions; for Claude Code, `~/.claude/projects`.
_Avoid_: Database, cache

**Worktree**:
A working tree linked to a repository through its `.git` file. Its branch is a property of the worktree, not of a session.
_Avoid_: Checkout, branch (as a grouping level)

**Workspace mount**:
Pointing the window's workspace folder at a session's worktree in place, without reloading the window.
_Avoid_: Workspace switch, folder open

**Environment**:
The machine whose session stores and worktrees a window reads: the local client, or the window's remote authority (SSH, WSL, dev container).
_Avoid_: Host, server (unqualified)

**Status**:
The observed state of a session: working, needs input, done, or unknown.
_Avoid_: State (unqualified)

**Resume**:
Handing a session back to its agent by opening the agent's terminal or editor panel on that `sessionId`.
_Avoid_: Open, continue, attach (unqualified)
