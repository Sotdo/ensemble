/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { isEqual, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ViewColumn } from '../../../../platform/editor/common/editor.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { TreeView, TreeViewPane } from '../../../browser/parts/views/treeView.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { Extensions as ViewContainerExtensions, IViewContainersRegistry, IViewsRegistry, ITreeViewDescriptor, ViewContainerLocation } from '../../../common/views.js';
import { ClaudeSessionAttention } from '../../../services/agentSessions/browser/claudeSessionAttention.js';
import { AgentSessionStore, AgentKind, IAgentSession } from '../../../services/agentSessions/browser/agentSessionStore.js';
import { ISessionWorkspaceMountService } from '../../../services/agentSessions/common/agentSessionsWorkspace.js';
import { ACTIVE_GROUP } from '../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { AgentSessionsTreeDataProvider } from './agentSessionsView.js';

const CONTAINER_ID = 'workbench.view.agentSessions';
const VIEW_ID = 'workbench.view.agentSessions.sessions';

const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';
const CLAUDE_UI_COMMAND = 'claude-vscode.editor.open';

/** How each agent resumes one of its sessions in a terminal. */
const RESUME_COMMANDS: Record<AgentKind, (id: string) => string> = {
	claude: id => `claude --resume ${id}`,
	codex: id => `codex resume ${id}`,
	pi: id => `pi --session ${id}`,
};

const agentSessionsIcon = registerIcon('agent-sessions-view-icon', Codicon.robot, localize('agentSessionsViewIcon', "View icon of the Agent Sessions view."));

const container = Registry.as<IViewContainersRegistry>(ViewContainerExtensions.ViewContainersRegistry).registerViewContainer({
	id: CONTAINER_ID,
	title: localize2('agentSessionsContainer', "Agent Sessions"),
	icon: agentSessionsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: CONTAINER_ID,
	hideIfEmpty: false,
	order: 5,
}, ViewContainerLocation.Sidebar);

interface IMountDependencies {
	readonly mountService: ISessionWorkspaceMountService;
	readonly commandService: ICommandService;
	readonly workspaceContextService: IWorkspaceContextService;
	readonly environmentService: IWorkbenchEnvironmentService;
}

/** Reads the services `mountWorkspace` needs; call while the accessor is still valid, before any await. */
function mountDependencies(accessor: ServicesAccessor): IMountDependencies {
	return {
		mountService: accessor.get(ISessionWorkspaceMountService),
		commandService: accessor.get(ICommandService),
		workspaceContextService: accessor.get(IWorkspaceContextService),
		environmentService: accessor.get(IWorkbenchEnvironmentService),
	};
}

/**
 * Switches the window to `folder`. Resolves to `true` when the window is reopening on it and
 * the caller's context is gone: a remote window reloads when the new workspace's trust changes,
 * and that reload would reopen the window's own folder, so let the main process reopen the
 * window on the target folder instead of switching in place.
 */
async function mountWorkspace(dependencies: IMountDependencies, folder: URI): Promise<boolean> {
	if (!dependencies.environmentService.remoteAuthority || folder.scheme !== Schemas.vscodeRemote) {
		await dependencies.mountService.mountWorkspace(folder);
		return false;
	}

	const workspace = dependencies.workspaceContextService.getWorkspace();
	if (workspace.folders.length === 1 && isEqual(workspace.folders[0].uri, folder)) {
		return false;
	}

	await dependencies.commandService.executeCommand('vscode.openFolder', folder, { forceReuseWindow: true, noRecentEntry: true });
	return true;
}

class MountSessionWorkspaceAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.mountWorkspace',
			title: localize2('agentSessions.mountWorkspace', "Agent Sessions: Mount Workspace"),
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const dependencies = mountDependencies(accessor);
		const fileDialogService = accessor.get(IFileDialogService);
		const notificationService = accessor.get(INotificationService);

		const folders = await fileDialogService.showOpenDialog({
			canSelectFiles: false,
			canSelectFolders: true,
			canSelectMany: false,
			title: localize('agentSessions.mountWorkspace.title', "Mount a Worktree"),
		});
		if (!folders?.length) {
			return;
		}

		try {
			await mountWorkspace(dependencies, folders[0]);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}
	}
}

class MountWorkspaceUriAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.mountWorkspaceUri',
			title: localize2('agentSessions.mountWorkspaceUri', "Mount Workspace"),
			f1: false,
		});
	}

	async run(accessor: ServicesAccessor, folder: string): Promise<void> {
		const dependencies = mountDependencies(accessor);
		const notificationService = accessor.get(INotificationService);

		try {
			await mountWorkspace(dependencies, URI.parse(folder));
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}
	}
}

class OpenSessionAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.openSession',
			title: localize2('agentSessions.openSession', "Open Session"),
			f1: false,
		});
	}

	async run(accessor: ServicesAccessor, session: IAgentSession): Promise<void> {
		const dependencies = mountDependencies(accessor);
		const extensionService = accessor.get(IExtensionService);
		const terminalService = accessor.get(ITerminalService);
		const notificationService = accessor.get(INotificationService);

		let mounted = false;
		try {
			if (await mountWorkspace(dependencies, session.cwd)) {
				return; // the window reopens on the session's worktree; click the session again there
			}
			mounted = true;
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}

		// Checking the extension first avoids waiting for `*` activation when its command is not registered.
		// The panel runs in the first workspace folder, so only use it once that folder is the session's cwd.
		if (mounted && session.agent === 'claude' && await extensionService.getExtension(CLAUDE_EXTENSION_ID)) {
			try {
				await dependencies.commandService.executeCommand(CLAUDE_UI_COMMAND, session.id, undefined, ViewColumn.Active, undefined, undefined, { programmatic: 'honor-preferred-location' });
				return;
			} catch {
				// the panel failed to open: resume in a terminal instead
			}
		}

		try {
			const terminal = await terminalService.createTerminal({ cwd: session.cwd, config: { name: session.title }, location: { viewColumn: ACTIVE_GROUP } });
			await terminal.sendText(RESUME_COMMANDS[session.agent](session.id), true);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}
	}
}

let sessionsProvider: AgentSessionsTreeDataProvider | undefined;

class FilterSessionsAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.filterSessions',
			title: localize2('agentSessions.filterSessions', "Filter Sessions"),
			icon: Codicon.filter,
			menu: { id: MenuId.ViewTitle, group: 'navigation', when: ContextKeyExpr.equals('view', VIEW_ID) },
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const quickInputService = accessor.get(IQuickInputService);
		const filter = await quickInputService.input({
			placeHolder: localize('agentSessions.filterPlaceholder', "Filter sessions by title"),
			value: sessionsProvider?.filterText,
		});
		if (filter !== undefined) {
			sessionsProvider?.setFilter(filter);
		}
	}
}

registerAction2(MountSessionWorkspaceAction);
registerAction2(MountWorkspaceUriAction);
registerAction2(OpenSessionAction);
registerAction2(FilterSessionsAction);

class AgentSessionsContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.agentSessions';

	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
		@IFileService fileService: IFileService,
		@IPathService pathService: IPathService,
	) {
		super();

		const store = instantiationService.createInstance(AgentSessionStore);
		const viewName = localize2('agentSessionsView', "Sessions");
		const treeView = instantiationService.createInstance(TreeView, VIEW_ID, viewName.value);
		treeView.showRefreshAction = true;
		const provider = instantiationService.createInstance(AgentSessionsTreeDataProvider, treeView, store);
		treeView.dataProvider = provider;
		sessionsProvider = provider;

		const viewDescriptor: ITreeViewDescriptor = {
			id: VIEW_ID,
			name: viewName,
			ctorDescriptor: new SyncDescriptor(TreeViewPane),
			canToggleVisibility: true,
			canMoveView: true,
			treeView,
			collapsed: false,
			order: 0,
		};
		Registry.as<IViewsRegistry>(ViewContainerExtensions.ViewsRegistry).registerViews([viewDescriptor], container);

		const attention = instantiationService.createInstance(ClaudeSessionAttention, store);
		const refresh = this._register(new RunOnceScheduler(() => {
			void attention.check();
			if (treeView.visible) {
				treeView.refresh();
			}
		}, 500));
		this._register(treeView.onDidChangeVisibility(visible => {
			if (visible) {
				void treeView.refresh();
			}
		}));
		this._register(treeView);

		// The registry is rewritten on every turn boundary, so these events also stand in for transcript updates
		void this.watchLiveSessions(fileService, pathService, () => refresh.schedule());
	}

	private async watchLiveSessions(fileService: IFileService, pathService: IPathService, onChange: () => void): Promise<void> {
		let watcher;
		try {
			watcher = fileService.createWatcher(joinPath(await pathService.userHome(), '.claude', 'sessions'), { recursive: false, excludes: [] });
		} catch {
			return; // no registry yet; a window reload picks it up once Claude has run
		}
		this._register(watcher);
		this._register(watcher.onDidChange(() => onChange()));
	}
}

registerWorkbenchContribution2(AgentSessionsContribution.ID, AgentSessionsContribution, WorkbenchPhase.BlockRestore);
