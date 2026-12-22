/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { disposableTimeout, RunOnceScheduler } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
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
import { Extensions as ViewContainerExtensions, IViewContainersRegistry, IViewsRegistry, ITreeViewDescriptor, TreeViewItemHandleArg, ViewContainerLocation } from '../../../common/views.js';
import { ClaudeSessionAttention } from '../../../services/agentSessions/browser/claudeSessionAttention.js';
import { AGENT_LABELS, AgentSessionStore, AgentKind, IAgentSession } from '../../../services/agentSessions/browser/agentSessionStore.js';
import { ISessionWorkspaceMountService } from '../../../services/agentSessions/common/agentSessionsWorkspace.js';
import { ACTIVE_GROUP } from '../../../services/editor/common/editorService.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { ISCMService, ISCMViewService } from '../../scm/common/scm.js';
import { ITerminalInstance, ITerminalService } from '../../terminal/browser/terminal.js';
import { AgentSessionsTreeDataProvider, PROJECT_HANDLE_PREFIX, SESSION_HANDLE_PREFIX, WORKTREE_HANDLE_PREFIX } from './agentSessionsView.js';

const CONTAINER_ID = 'workbench.view.agentSessions';
const VIEW_ID = 'workbench.view.agentSessions.sessions';

const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';
const CLAUDE_UI_COMMAND = 'claude-vscode.editor.open';

/** How each agent resumes one of its sessions in a terminal. */
const RESUME_COMMANDS: Record<AgentKind, (session: IAgentSession) => string> = {
	claude: session => `claude --resume ${session.id}`,
	codex: session => `codex resume ${session.id}`,
	pi: session => `pi --session ${session.id}`,
	opencode: session => `opencode --session ${session.id}`,
	agy: session => session.appDataDir && session.appDataDir !== 'antigravity-cli'
		? `agy --app_data_dir=${session.appDataDir} --conversation ${session.id}`
		: `agy --conversation ${session.id}`,
};

const PROJECT_VIEW_ITEM_CONTEXT = ContextKeyExpr.and(ContextKeyExpr.equals('view', VIEW_ID), ContextKeyExpr.equals('viewItem', 'agentSessionProject'));
const RUNNING_SESSION_CONTEXT = ContextKeyExpr.and(ContextKeyExpr.equals('view', VIEW_ID), ContextKeyExpr.equals('viewItem', 'agentSessionRunning'));

let sessionsProvider: AgentSessionsTreeDataProvider | undefined;

const agentSessionsIcon = registerIcon('agent-sessions-view-icon', Codicon.robot, localize('agentSessionsViewIcon', "View icon of the Agent Sessions view."));

const container = Registry.as<IViewContainersRegistry>(ViewContainerExtensions.ViewContainersRegistry).registerViewContainer({
	id: CONTAINER_ID,
	title: localize2('agentSessionsContainer', "Agent Sessions"),
	icon: agentSessionsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: CONTAINER_ID,
	hideIfEmpty: false,
	order: -1,
}, ViewContainerLocation.Sidebar);

/**
 * Mounts `folder` and makes Source Control follow it: Git keeps repositories open
 * across in-place folder swaps and the SCM view keeps showing the repository it
 * showed, so the mounted folder's repository is brought to the front here instead.
 */
function createMountWorkspace(accessor: ServicesAccessor): (folder: URI) => Promise<void> {
	const mountService = accessor.get(ISessionWorkspaceMountService);
	const scmService = accessor.get(ISCMService);
	const scmViewService = accessor.get(ISCMViewService);
	const workspaceContextService = accessor.get(IWorkspaceContextService);

	const follow = (folder: URI): boolean => {
		if (!workspaceContextService.getWorkspace().folders.some(f => isEqual(f.uri, folder))) {
			return false;
		}
		// The session folder can be inside its repository, not at its root
		const repository = scmService.repositories.find(r => isEqual(r.provider.rootUri, folder)) ?? scmService.getRepository(folder);
		if (!repository) {
			return false;
		}
		// focus() ignores hidden repositories, and a repository starts hidden in single selection mode
		scmViewService.toggleVisibility(repository, true);
		scmViewService.focus(repository);
		return true;
	};

	return async folder => {
		// A folder that was not open in Git yet gets its repository added asynchronously after the mount
		const followWhenAdded = new DisposableStore();
		followWhenAdded.add(scmService.onDidAddRepository(() => {
			if (follow(folder)) {
				followWhenAdded.dispose();
			}
		}));
		followWhenAdded.add(disposableTimeout(() => followWhenAdded.dispose(), 10_000));

		try {
			await mountService.mountWorkspace(folder);
		} catch (error) {
			followWhenAdded.dispose();
			throw error;
		}
		if (follow(folder)) {
			followWhenAdded.dispose();
		}
	};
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
		const mountWorkspace = createMountWorkspace(accessor);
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
			await mountWorkspace(folders[0]);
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
		const mountWorkspace = createMountWorkspace(accessor);
		const notificationService = accessor.get(INotificationService);

		try {
			await mountWorkspace(URI.parse(folder));
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}
	}
}

class OpenSessionAction extends Action2 {

	private readonly _openTerminals = new Map<string, ITerminalInstance>();

	constructor() {
		super({
			id: 'agentSessions.openSession',
			title: localize2('agentSessions.openSession', "Open Session"),
			f1: false,
		});
	}

	async run(accessor: ServicesAccessor, session: IAgentSession): Promise<void> {
		const mountWorkspace = createMountWorkspace(accessor);
		const commandService = accessor.get(ICommandService);
		const extensionService = accessor.get(IExtensionService);
		const terminalService = accessor.get(ITerminalService);
		const notificationService = accessor.get(INotificationService);

		try {
			await mountWorkspace(session.cwd);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
			return;
		}

		// Checking the extension first avoids waiting for `*` activation when its command is not registered.
		// The panel runs in the first workspace folder, so only use it once that folder is the session's cwd.
		if (session.agent === 'claude' && await extensionService.getExtension(CLAUDE_EXTENSION_ID)) {
			try {
				await commandService.executeCommand(CLAUDE_UI_COMMAND, session.id, undefined, ViewColumn.Active, undefined, undefined, { programmatic: 'honor-preferred-location' });
				return;
			} catch {
				// the panel failed to open: resume in a terminal instead
			}
		}

		try {
			const key = session.uri.toString();
			const existing = this._openTerminals.get(key);
			if (existing && terminalService.instances.includes(existing)) {
				await terminalService.focusInstance(existing);
				return;
			}
			const terminal = await terminalService.createTerminal({ cwd: session.cwd, config: { name: session.title }, location: { viewColumn: ACTIVE_GROUP } });
			this._openTerminals.set(key, terminal);
			terminal.onDisposed(() => this._openTerminals.delete(key));
			// Terminal editor opens are serialized behind earlier restores, so reveal this one explicitly.
			await terminalService.focusInstance(terminal);
			// Wait for the shell prompt before typing: startup can swallow the newline and drop the command.
			await terminal.runCommand(RESUME_COMMANDS[session.agent](session), true);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}
	}
}

class AddProjectAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.addProject',
			title: localize2('agentSessions.addProject', "Add Project"),
			icon: Codicon.add,
			f1: true,
			menu: { id: MenuId.ViewTitle, group: 'navigation', when: ContextKeyExpr.equals('view', VIEW_ID) },
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const fileDialogService = accessor.get(IFileDialogService);
		const notificationService = accessor.get(INotificationService);

		const folders = await fileDialogService.showOpenDialog({
			canSelectFiles: false,
			canSelectFolders: true,
			canSelectMany: false,
			title: localize('agentSessions.addProject.title', "Add Project"),
		});
		if (!folders?.length || !sessionsProvider) {
			return;
		}

		try {
			await sessionsProvider.addProject(folders[0]);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}
	}
}

class RemoveProjectAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.removeProject',
			title: localize2('agentSessions.removeProject', "Remove Project"),
			icon: Codicon.trash,
			f1: false,
			menu: [
				{ id: MenuId.ViewItemContext, when: PROJECT_VIEW_ITEM_CONTEXT, group: 'inline' },
				{ id: MenuId.ViewItemContext, when: PROJECT_VIEW_ITEM_CONTEXT, group: 'navigation' },
			],
		});
	}

	run(_accessor: ServicesAccessor, handle: TreeViewItemHandleArg): void {
		if (handle?.$treeViewId !== VIEW_ID || !handle.$treeItemHandle?.startsWith(PROJECT_HANDLE_PREFIX)) {
			return;
		}
		sessionsProvider?.removeProject(URI.parse(handle.$treeItemHandle.slice(PROJECT_HANDLE_PREFIX.length)));
	}
}

class NewSessionAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.newSession',
			title: localize2('agentSessions.newSession', "New Session"),
			icon: Codicon.commentAdd,
			f1: false,
			menu: [
				{
					id: MenuId.ViewItemContext,
					when: ContextKeyExpr.and(ContextKeyExpr.equals('view', VIEW_ID), ContextKeyExpr.equals('viewItem', 'agentSessionWorktree')),
					group: 'inline',
				},
				{
					id: MenuId.ViewItemContext,
					when: ContextKeyExpr.and(ContextKeyExpr.equals('view', VIEW_ID), ContextKeyExpr.equals('viewItem', 'agentSessionWorktree')),
					group: 'navigation',
				},
			],
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		if (handle?.$treeViewId !== VIEW_ID || !handle.$treeItemHandle?.startsWith(WORKTREE_HANDLE_PREFIX)) {
			return;
		}
		const folder = URI.parse(handle.$treeItemHandle.slice(WORKTREE_HANDLE_PREFIX.length));

		const mountWorkspace = createMountWorkspace(accessor);
		const commandService = accessor.get(ICommandService);
		const extensionService = accessor.get(IExtensionService);
		const quickInputService = accessor.get(IQuickInputService);
		const terminalService = accessor.get(ITerminalService);
		const notificationService = accessor.get(INotificationService);

		const choices: { label: string; agent: AgentKind; ui?: boolean }[] = (Object.keys(AGENT_LABELS) as AgentKind[]).map(agent => ({ label: AGENT_LABELS[agent], agent }));
		if (await extensionService.getExtension(CLAUDE_EXTENSION_ID)) {
			choices.unshift({ label: localize('agentSessions.newSessionClaudeUI', "Claude Code (UI)"), agent: 'claude', ui: true });
		}
		const choice = await quickInputService.pick(choices, {
			placeHolder: localize('agentSessions.newSessionAgent', "Start a new session with")
		});
		if (!choice) {
			return;
		}

		try {
			await mountWorkspace(folder);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
			return;
		}

		if (choice.ui) {
			try {
				await commandService.executeCommand(CLAUDE_UI_COMMAND, undefined, undefined, undefined, undefined, true, { programmatic: 'honor-preferred-location' });
				return;
			} catch {
				// the panel failed to open: start a terminal session instead
			}
		}

		try {
			// every AgentKind is also the name of its CLI
			const terminal = await terminalService.createTerminal({ cwd: folder, config: { name: localize('agentSessions.newSessionTerminal', "New {0} Session", AGENT_LABELS[choice.agent]) }, location: { viewColumn: ACTIVE_GROUP } });
			await terminalService.focusInstance(terminal);
			// Wait for the shell prompt before typing: startup can swallow the newline and drop the command.
			await terminal.runCommand(choice.agent, true);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		}
	}
}

class CloseSessionAction extends Action2 {

	constructor() {
		super({
			id: 'agentSessions.closeSession',
			title: localize2('agentSessions.closeSession', "Close Session"),
			icon: Codicon.stopCircle,
			f1: false,
			menu: [
				{ id: MenuId.ViewItemContext, when: RUNNING_SESSION_CONTEXT, group: 'inline' },
				{ id: MenuId.ViewItemContext, when: RUNNING_SESSION_CONTEXT, group: 'navigation' },
			],
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		if (handle?.$treeViewId !== VIEW_ID || !handle.$treeItemHandle?.startsWith(SESSION_HANDLE_PREFIX)) {
			return;
		}
		const notificationService = accessor.get(INotificationService);
		const closed = await sessionsProvider?.closeSession(handle.$treeItemHandle);
		if (closed === false) {
			notificationService.error(localize('agentSessions.closeSessionFailed', "Could not close the session. It may have already ended."));
		}
	}
}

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
registerAction2(AddProjectAction);
registerAction2(RemoveProjectAction);
registerAction2(NewSessionAction);
registerAction2(CloseSessionAction);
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
		this._register(provider);
		treeView.dataProvider = provider;
		treeView.dragAndDropController = provider;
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

		// opencode and agy have no registry to watch; poll them so their rows move between working, done and closed
		let polledState = '';
		const pollLive = this._register(new RunOnceScheduler(async () => {
			try {
				if (treeView.visible) {
					const [opencode, agy] = await Promise.all([store.getOpencodeLiveSessions(), store.getAgyLiveSessions()]);
					const state = [...opencode, ...agy].map(([id, live]) => `${id}:${live.status}`).sort().join();
					if (state !== polledState) {
						polledState = state;
						treeView.refresh();
					}
				}
			} catch {
				// a failed poll (for example while the remote connection comes up) retries on the next tick
			} finally {
				pollLive.schedule();
			}
		}, 2000));
		pollLive.schedule();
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
