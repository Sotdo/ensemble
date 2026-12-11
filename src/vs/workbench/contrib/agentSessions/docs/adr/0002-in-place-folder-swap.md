# Swap the window's workspace folder in place

Selecting a session must show its worktree in the native Explorer and Source Control views. In local windows, Agent Sessions re-initializes the window's workspace in place under the window's own workspace id (`WorkspaceService.showWorkspace`), without reloading. We do not use `WorkbenchMode.Agents`, which disables `vscode.workspace.updateWorkspaceFolders` for extensions and changes chat list behavior, and we do not call `enterWorkspace`, which stops and restarts the extension host.

## Consequences

- The workspace id, storage, backups and session (memory) settings stay with the window while its folder changes.
- A multi-root window is replaced by the selected session's single folder. If the window was in workspace state, the extension host relauncher may need a narrow exemption; Phase 0 verifies this.
- A remote window cannot swap its folder without a reload: the new folder's untrusted state reloads the window, and a reload reopens the window's launch folder unless the main process knows the new one. Remote windows therefore reopen through `vscode.openFolder` with `forceReuseWindow`, so the Explorer follows the selected worktree after the reload.
