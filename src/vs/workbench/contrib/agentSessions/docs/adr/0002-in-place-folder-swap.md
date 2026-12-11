# Swap the window's workspace folder in place

Selecting a session must show its worktree in the native Explorer and Source Control views without reloading the window. Agent Sessions re-initializes the window's workspace in place under the window's own workspace id (`WorkspaceService.showWorkspace`) and uses `IWorkspaceEditingService.setFolderLocation` only when the target is an alternate location of the current single folder. We do not use `WorkbenchMode.Agents`, which disables `vscode.workspace.updateWorkspaceFolders` for extensions and changes chat list behavior, and we do not call `enterWorkspace`, which stops and restarts the extension host.

## Consequences

- The workspace id, storage, backups and session (memory) settings stay with the window while its folder changes.
- A multi-root window is replaced by the selected session's single folder. If the window was in workspace state, the extension host relauncher may need a narrow exemption; Phase 0 verifies this.
- `setFolderLocation` is local-only and requires a registered alternate-location provider, so remote windows and cross-repository targets always use `showWorkspace`.
