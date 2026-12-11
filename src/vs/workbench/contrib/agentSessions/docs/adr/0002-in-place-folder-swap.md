# Swap the window's workspace folder in place

Selecting a session must show its worktree in the native Explorer and Source Control views. Agent Sessions re-initializes the window's workspace in place under the window's own workspace id (`WorkspaceService.showWorkspace`), without reloading. We do not use `WorkbenchMode.Agents`, which disables `vscode.workspace.updateWorkspaceFolders` for extensions and changes chat list behavior, and we do not call `enterWorkspace`, which stops and restarts the extension host.

## Consequences

- The workspace id, storage, backups and session (memory) settings stay with the window while its folder changes.
- A multi-root window is replaced by the selected session's single folder.
- In a remote window, swapping to an untrusted folder would reload the window (the extension trust transition participant calls `reload` remotely), and the reload reopens the launch folder. The SSH test resolver therefore reports its host as trusted (`isTrusted` on the resolved authority, configurable with `testresolver.sshTrusted`): every folder on that authority is trusted, so worktree switches never change trust and stay in this window. If a remote authority does not report trust, or a folder's trust differs from the window's, the window still reloads.
- A remote multi-root window still restarts its extension host when the first folder changes, so in-place switching is meant for single-folder remote windows.
