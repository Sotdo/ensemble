/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { VSDataTransfer } from '../../../../base/common/dataTransfer.js';
import { fromNow } from '../../../../base/common/date.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { FileAccess } from '../../../../base/common/network.js';
import { basename, dirname, isEqual, isEqualOrParent, joinPath, resolvePath } from '../../../../base/common/resources.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { TreeView } from '../../../browser/parts/views/treeView.js';
import { ITreeItem, ITreeViewDataProvider, ITreeViewDragAndDropController, TreeItemCollapsibleState } from '../../../common/views.js';
import { AgentKind, AgentSessionStore, AGENT_LABELS, IAgentLiveSession, IAgentSession } from '../../../services/agentSessions/browser/agentSessionStore.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { nextProjectColor, PROJECT_COLORS } from './agentSessionsProjectColors.js';

const OPEN_SESSION_COMMAND_ID = 'agentSessions.openSession';
const MOUNT_WORKSPACE_COMMAND_ID = 'agentSessions.mountWorkspaceUri';

export const PROJECT_HANDLE_PREFIX = 'repo:';
export const WORKTREE_HANDLE_PREFIX = 'worktree:';

const PROJECTS_KEY = 'agentSessions.projects';
const RECENT_SESSION_COUNT = 3;
const PROJECT_DRAG_MIME = 'application/vnd.code.tree.agentSessions.projects';

interface IWorktreeLocation {
	readonly repoRoot: URI;
	readonly worktreeRoot: URI;
	readonly branch: string | undefined;
}

interface IWorktreeGroup {
	readonly root: URI;
	readonly repoRoot: URI;
	readonly branch: string | undefined;
	readonly sessions: IAgentSession[];
}

interface IProject {
	readonly root: URI;
	readonly color: number;
}

interface IStoredProject {
	readonly root?: unknown;
	readonly color?: unknown;
}

function liveRank(state: IAgentLiveSession | undefined): number {
	if (state?.waitingFor || state?.status === 'waiting') {
		return 0;
	}
	if (state?.status === 'busy') {
		return 1;
	}
	return state ? 2 : 3;
}

/** The main checkout is the folder holding the repository's common git dir; linked worktrees live elsewhere. */
function isMainWorktree(worktree: IWorktreeGroup): boolean {
	return isEqual(worktree.root, worktree.repoRoot);
}

function worktreeRank(worktree: IWorktreeGroup): number {
	return isMainWorktree(worktree) ? 0 : 1;
}

export class AgentSessionsTreeDataProvider implements ITreeViewDataProvider, ITreeViewDragAndDropController {

	readonly dragMimeTypes = [PROJECT_DRAG_MIME];
	readonly dropMimeTypes = [PROJECT_DRAG_MIME];

	private filter = '';
	// Map insertion order is the display order: new projects go to the bottom and rows can be dragged to reorder.
	private readonly projects = new Map<string, IProject>();

	constructor(
		private readonly treeView: TreeView,
		private readonly store: AgentSessionStore,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IStorageService private readonly storageService: IStorageService,
		@IPathService private readonly pathService: IPathService,
	) {
		this.loadProjects();
	}

	get filterText(): string {
		return this.filter;
	}

	setFilter(filter: string): void {
		this.filter = filter.trim();
		this.treeView.refresh();
	}

	async addProject(folder: URI): Promise<void> {
		const { repoRoot } = await this.resolveLocation(folder);
		const home = await this.pathService.userHome();
		// Sessions are read from the window's environment, so store the project there too.
		const root = repoRoot.with({ scheme: home.scheme, authority: home.authority, query: null, fragment: null });
		const key = root.toString();
		if (this.projects.has(key)) {
			return;
		}

		const existing = this.visibleProjects(home);
		const previous = existing[existing.length - 1];
		const color = nextProjectColor(existing.map(project => project.color), previous ? [previous.color] : [], existing.length);

		this.projects.set(key, { root, color });
		this.saveProjects();
		this.treeView.refresh();
	}

	removeProject(root: URI): void {
		if (this.projects.delete(root.toString())) {
			this.saveProjects();
			this.treeView.refresh();
		}
	}

	private loadProjects(): void {
		let stored: unknown;
		try {
			stored = JSON.parse(this.storageService.get(PROJECTS_KEY, StorageScope.APPLICATION, '[]'));
		} catch {
			return; // a corrupt list only costs re-adding the projects
		}
		if (!Array.isArray(stored)) {
			return;
		}
		for (const entry of stored as IStoredProject[]) {
			if (typeof entry?.root !== 'string' || typeof entry?.color !== 'number' || !Number.isInteger(entry.color)) {
				continue;
			}
			try {
				const root = URI.parse(entry.root);
				const color = ((Math.trunc(entry.color) % PROJECT_COLORS.length) + PROJECT_COLORS.length) % PROJECT_COLORS.length;
				this.projects.set(root.toString(), { root, color });
			} catch {
				// skip malformed entries
			}
		}
	}

	private saveProjects(): void {
		const stored: IStoredProject[] = [...this.projects.values()].map(project => ({ root: project.root.toString(), color: project.color }));
		this.storageService.store(PROJECTS_KEY, JSON.stringify(stored), StorageScope.APPLICATION, StorageTarget.USER);
	}

	private visibleProjects(home: URI): IProject[] {
		return [...this.projects.values()]
			.filter(project => project.root.scheme === home.scheme && project.root.authority === home.authority);
	}

	async handleDrag(): Promise<VSDataTransfer | undefined> {
		return undefined; // the tree itself records the dragged item handles
	}

	async handleDrop(_elements: VSDataTransfer, target: ITreeItem | undefined, _token: CancellationToken, _operationUuid?: string, _sourceTreeId?: string, sourceTreeItemHandles?: string[]): Promise<void> {
		const sourceHandle = sourceTreeItemHandles?.find(handle => handle.startsWith(PROJECT_HANDLE_PREFIX));
		if (!sourceHandle || !target?.handle.startsWith(PROJECT_HANDLE_PREFIX)) {
			return;
		}
		const sourceKey = sourceHandle.slice(PROJECT_HANDLE_PREFIX.length);
		const targetKey = target.handle.slice(PROJECT_HANDLE_PREFIX.length);
		const entries = [...this.projects.entries()];
		const sourceIndex = entries.findIndex(([key]) => key === sourceKey);
		const targetIndex = entries.findIndex(([key]) => key === targetKey);
		if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
			return;
		}
		// Dropping above a row inserts before it, dropping below inserts after it: both land on the original target index.
		const [entry] = entries.splice(sourceIndex, 1);
		entries.splice(targetIndex, 0, entry);
		this.projects.clear();
		for (const [key, project] of entries) {
			this.projects.set(key, project);
		}
		this.saveProjects();
		this.treeView.refresh();
	}

	private findProject(projects: readonly IProject[], repoRoot: URI, cwd: URI): IProject | undefined {
		const exact = projects.find(project => isEqual(project.root, repoRoot));
		if (exact) {
			return exact;
		}
		// A project does not have to be a git repository: fall back to the closest parent folder.
		let closest: IProject | undefined;
		for (const project of projects) {
			if (isEqualOrParent(cwd, project.root) && (!closest || project.root.path.length > closest.root.path.length)) {
				closest = project;
			}
		}
		return closest;
	}

	async getChildren(element?: ITreeItem): Promise<readonly ITreeItem[]> {
		if (element) {
			return element.children ?? [];
		}

		const home = await this.pathService.userHome();
		const projects = this.visibleProjects(home);
		if (!projects.length) {
			this.treeView.message = localize('agentSessions.noProjects', "No projects yet. Add a project to see its sessions.");
			return [];
		}

		this.treeView.message = localize('agentSessions.scanning', "Scanning agent sessions...");
		try {
			const [sessions, live] = await Promise.all([this.store.scan(), this.store.getLiveSessions()]);
			const matching = this.filter ? sessions.filter(session => session.title.toLowerCase().includes(this.filter.toLowerCase())) : sessions;
			const { nodes, sessionCount } = await this.buildTree(matching, live, projects);
			this.treeView.message = this.filter && !matching.length
				? localize('agentSessions.noMatches', "No sessions match the filter.")
				: !sessionCount ? localize('agentSessions.empty', "No agent sessions found in the added projects.") : undefined;
			return nodes;
		} catch (error) {
			this.logService.error('[agentSessions] failed to scan sessions', error);
			this.treeView.message = localize('agentSessions.scanFailed', "Failed to read agent sessions.");
			return [];
		}
	}

	private async buildTree(sessions: readonly IAgentSession[], live: Map<string, IAgentLiveSession>, projects: readonly IProject[]): Promise<{ nodes: ITreeItem[]; sessionCount: number }> {
		const locations = new Map<string, Promise<IWorktreeLocation>>();
		const groups = new Map<string, { project: IProject; worktrees: Map<string, IWorktreeGroup> }>();
		let sessionCount = 0;

		for (const session of sessions) {
			const key = session.cwd.toString();
			let location = locations.get(key);
			if (!location) {
				location = this.resolveLocation(session.cwd);
				locations.set(key, location);
			}
			const { repoRoot, worktreeRoot, branch } = await location;
			const project = this.findProject(projects, repoRoot, session.cwd);
			if (!project) {
				continue;
			}
			sessionCount++;

			let group = groups.get(project.root.toString());
			if (!group) {
				group = { project, worktrees: new Map() };
				groups.set(project.root.toString(), group);
			}
			let worktree = group.worktrees.get(worktreeRoot.toString());
			if (!worktree) {
				worktree = { root: worktreeRoot, repoRoot, branch: branch ?? session.branch, sessions: [] };
				group.worktrees.set(worktreeRoot.toString(), worktree);
			}
			worktree.sessions.push(session);
		}

		for (const group of groups.values()) {
			for (const worktree of group.worktrees.values()) {
				// sessions that need you come first, then busy ones, then the rest by recency
				worktree.sessions.sort((a, b) => liveRank(live.get(a.id)) - liveRank(live.get(b.id)) || b.lastUpdated - a.lastUpdated);
			}
		}

		const visible = this.filter ? projects.filter(project => groups.has(project.root.toString())) : projects;
		const nodes = visible.map(project => {
			const group = groups.get(project.root.toString());
			const worktrees = group
				? [...group.worktrees.values()].sort((a, b) => worktreeRank(a) - worktreeRank(b) || basename(a.root).localeCompare(basename(b.root)) || a.root.path.localeCompare(b.root.path))
				: [];
			return {
				handle: `${PROJECT_HANDLE_PREFIX}${project.root.toString()}`,
				label: { label: basename(project.root) },
				description: worktrees.length ? undefined : localize('agentSessions.noProjectSessions', "No sessions"),
				tooltip: project.root.path,
				collapsibleState: worktrees.length ? TreeItemCollapsibleState.Collapsed : TreeItemCollapsibleState.None,
				themeIcon: { id: Codicon.folder.id, color: { id: PROJECT_COLORS[project.color] } },
				contextValue: 'agentSessionProject',
				children: worktrees.map(worktree => this.worktreeNode(project, worktree, live)),
			};
		});
		return { nodes, sessionCount };
	}

	private worktreeNode(project: IProject, worktree: IWorktreeGroup, live: Map<string, IAgentLiveSession>): ITreeItem {
		return {
			handle: `${WORKTREE_HANDLE_PREFIX}${worktree.root.toString()}`,
			// The branch names the row; the project row above already names the folder.
			label: { label: worktree.branch ?? basename(worktree.root) },
			tooltip: worktree.root.path,
			collapsibleState: TreeItemCollapsibleState.Collapsed,
			themeIcon: { id: (isMainWorktree(worktree) ? Codicon.home : Codicon.worktree).id, color: { id: PROJECT_COLORS[project.color] } },
			contextValue: 'agentSessionWorktree',
			command: {
				id: MOUNT_WORKSPACE_COMMAND_ID,
				title: localize('agentSessions.mountWorktree', "Mount Worktree"),
				arguments: [worktree.root.toString()],
			},
			// A single click stays free for expand/collapse; opening the worktree takes a double click.
			commandOnDoubleClick: true,
			children: this.worktreeSessionNodes(worktree, live),
		};
	}

	private worktreeSessionNodes(worktree: IWorktreeGroup, live: Map<string, IAgentLiveSession>): ITreeItem[] {
		// Only the most recent sessions stay visible, the rest fold behind one row like agntree's.
		// A filter keeps every match visible so a search never hides a hit inside the fold.
		const visible = this.filter ? worktree.sessions : worktree.sessions.slice(0, RECENT_SESSION_COUNT);
		const folded = this.filter ? [] : worktree.sessions.slice(RECENT_SESSION_COUNT);
		const nodes = visible.map(session => this.toSessionNode(session, live.get(session.id)));
		if (folded.length) {
			nodes.push({
				handle: `worktree-older:${worktree.root.toString()}`,
				label: { label: localize('agentSessions.showMore', "Show more ({0})", folded.length) },
				collapsibleState: TreeItemCollapsibleState.Collapsed,
				themeIcon: Codicon.history,
				children: folded.map(session => this.toSessionNode(session, live.get(session.id))),
			});
		}
		return nodes;
	}

	private toSessionNode(session: IAgentSession, state: IAgentLiveSession | undefined): ITreeItem {
		const tooltip = new MarkdownString();
		tooltip.appendText(`${AGENT_LABELS[session.agent]} · ${basename(session.cwd)}${session.branch ? ` (${session.branch})` : ''}`);
		if (session.lastAsk) {
			tooltip.appendMarkdown('\n\n');
			tooltip.appendText(localize('agentSessions.lastAsk', "You: {0}", session.lastAsk));
		}
		if (session.lastReply) {
			tooltip.appendMarkdown('\n\n');
			tooltip.appendText(localize('agentSessions.lastReply', "{0}: {1}", AGENT_LABELS[session.agent], session.lastReply));
		}

		return {
			handle: `session:${session.uri.toString()}`,
			label: { label: session.title },
			description: this.describeLiveState(state) ?? fromNow(session.lastUpdated, true),
			tooltip,
			collapsibleState: TreeItemCollapsibleState.None,
			...this.agentIcon(session.agent, state),
			contextValue: 'agentSession',
			command: {
				id: OPEN_SESSION_COMMAND_ID,
				title: localize('agentSessions.openSession', "Open Session"),
				arguments: [session],
			},
			// A single click only selects the session; opening it can move the window to another worktree.
			commandOnDoubleClick: true,
		};
	}

	/** The agent's mark, tinted and pulsing by live state; working marks animate via css inside the svg. */
	private agentIcon(agent: AgentKind, state: IAgentLiveSession | undefined): { icon: UriComponents; iconDark: UriComponents } {
		const media = (file: string) => FileAccess.asBrowserUri(`vs/workbench/contrib/agentSessions/browser/media/${file}`).toJSON();
		if (state?.status === 'busy') {
			if (agent === 'claude') {
				return { icon: media('claude-working.svg'), iconDark: media('claude-working.svg') };
			}
			return { icon: media(`${agent}-working-light.svg`), iconDark: media(`${agent}-working-dark.svg`) };
		}
		if (agent === 'claude' && (state?.waitingFor || state?.status === 'waiting')) {
			return { icon: media('claude-waiting-light.svg'), iconDark: media('claude-waiting-dark.svg') };
		}
		if (state) {
			return { icon: media(`${agent}-done-light.svg`), iconDark: media(`${agent}-done-dark.svg`) };
		}
		return { icon: media(`${agent}-closed.svg`), iconDark: media(`${agent}-closed.svg`) };
	}

	private describeLiveState(state: IAgentLiveSession | undefined): string | undefined {
		if (!state) {
			return undefined;
		}
		if (state.waitingFor) {
			return localize('agentSessions.waitingFor', "Waiting: {0}", state.waitingFor);
		}
		switch (state.status) {
			case 'waiting':
				return localize('agentSessions.waiting', "Waiting for you");
			case 'busy':
				return localize('agentSessions.working', "Working");
			default:
				return undefined;
		}
	}

	private async resolveLocation(cwd: URI): Promise<IWorktreeLocation> {
		let worktreeRoot = cwd;
		while (true) {
			const dotGit = joinPath(worktreeRoot, '.git');
			if (await this.fileService.exists(dotGit)) {
				try {
					const stat = await this.fileService.stat(dotGit);
					let gitDir = dotGit;
					if (!stat.isDirectory) {
						const match = /^gitdir:\s*(.+)$/m.exec((await this.fileService.readFile(dotGit)).value.toString());
						if (match) {
							gitDir = resolvePath(worktreeRoot, match[1].trim());
						}
					}
					let commonDir = gitDir;
					const commonDirFile = joinPath(gitDir, 'commondir');
					if (await this.fileService.exists(commonDirFile)) {
						commonDir = resolvePath(gitDir, (await this.fileService.readFile(commonDirFile)).value.toString().trim());
					}
					return { repoRoot: dirname(commonDir), worktreeRoot, branch: await this.readBranch(gitDir) };
				} catch (error) {
					this.logService.trace('[agentSessions] unable to read git metadata', worktreeRoot, error);
					break;
				}
			}
			const parent = dirname(worktreeRoot);
			if (isEqual(parent, worktreeRoot)) {
				break;
			}
			worktreeRoot = parent;
		}
		return { repoRoot: cwd, worktreeRoot: cwd, branch: undefined };
	}

	private async readBranch(gitDir: URI): Promise<string | undefined> {
		try {
			const head = (await this.fileService.readFile(joinPath(gitDir, 'HEAD'))).value.toString().trim();
			const prefix = 'ref: refs/heads/';
			return head.startsWith(prefix) ? head.slice(prefix.length) : head.slice(0, 7);
		} catch {
			return undefined;
		}
	}
}
