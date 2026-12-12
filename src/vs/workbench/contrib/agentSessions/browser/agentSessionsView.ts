/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { fromNow } from '../../../../base/common/date.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { FileAccess } from '../../../../base/common/network.js';
import { basename, dirname, isEqual, joinPath, resolvePath } from '../../../../base/common/resources.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { TreeView } from '../../../browser/parts/views/treeView.js';
import { ITreeItem, ITreeViewDataProvider, TreeItemCollapsibleState } from '../../../common/views.js';
import { AgentKind, AgentSessionStore, AGENT_LABELS, IAgentLiveSession, IAgentSession } from '../../../services/agentSessions/browser/agentSessionStore.js';

const OPEN_SESSION_COMMAND_ID = 'agentSessions.openSession';
const MOUNT_WORKSPACE_COMMAND_ID = 'agentSessions.mountWorkspaceUri';

export const WORKTREE_HANDLE_PREFIX = 'worktree:';

const RECENT_SESSION_COUNT = 3;

interface IWorktreeLocation {
	readonly repoRoot: URI;
	readonly worktreeRoot: URI;
	readonly branch: string | undefined;
}

interface IWorktreeGroup {
	readonly root: URI;
	readonly branch: string | undefined;
	readonly sessions: IAgentSession[];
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

export class AgentSessionsTreeDataProvider implements ITreeViewDataProvider {

	private filter = '';

	constructor(
		private readonly treeView: TreeView,
		private readonly store: AgentSessionStore,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
	) { }

	get filterText(): string {
		return this.filter;
	}

	setFilter(filter: string): void {
		this.filter = filter.trim();
		this.treeView.refresh();
	}

	async getChildren(element?: ITreeItem): Promise<readonly ITreeItem[]> {
		if (element) {
			return element.children ?? [];
		}

		this.treeView.message = localize('agentSessions.scanning', "Scanning agent sessions...");
		try {
			const [sessions, live] = await Promise.all([this.store.scan(), this.store.getLiveSessions()]);
			const matching = this.filter ? sessions.filter(session => session.title.toLowerCase().includes(this.filter.toLowerCase())) : sessions;
			this.treeView.message = !sessions.length
				? localize('agentSessions.empty', "No agent sessions found.")
				: !matching.length ? localize('agentSessions.noMatches', "No sessions match the filter.") : undefined;
			return await this.buildTree(matching, live);
		} catch (error) {
			this.logService.error('[agentSessions] failed to scan sessions', error);
			this.treeView.message = localize('agentSessions.scanFailed', "Failed to read agent sessions.");
			return [];
		}
	}

	private async buildTree(sessions: readonly IAgentSession[], live: Map<string, IAgentLiveSession>): Promise<ITreeItem[]> {
		const locations = new Map<string, Promise<IWorktreeLocation>>();
		const repos = new Map<string, { root: URI; worktrees: Map<string, IWorktreeGroup> }>();

		for (const session of sessions) {
			const key = session.cwd.toString();
			let location = locations.get(key);
			if (!location) {
				location = this.resolveLocation(session.cwd);
				locations.set(key, location);
			}
			const { repoRoot, worktreeRoot, branch } = await location;

			let repo = repos.get(repoRoot.toString());
			if (!repo) {
				repo = { root: repoRoot, worktrees: new Map() };
				repos.set(repoRoot.toString(), repo);
			}
			let worktree = repo.worktrees.get(worktreeRoot.toString());
			if (!worktree) {
				worktree = { root: worktreeRoot, branch: branch ?? session.branch, sessions: [] };
				repo.worktrees.set(worktreeRoot.toString(), worktree);
			}
			worktree.sessions.push(session);
		}

		for (const repo of repos.values()) {
			for (const worktree of repo.worktrees.values()) {
				// sessions that need you come first, then busy ones, then the rest by recency
				worktree.sessions.sort((a, b) => liveRank(live.get(a.id)) - liveRank(live.get(b.id)) || b.lastUpdated - a.lastUpdated);
			}
		}

		return [...repos.values()]
			.sort((a, b) => basename(a.root).localeCompare(basename(b.root)))
			.map(repo => ({
				handle: `repo:${repo.root.toString()}`,
				label: { label: basename(repo.root) },
				tooltip: repo.root.path,
				collapsibleState: TreeItemCollapsibleState.Expanded,
				themeIcon: Codicon.folder,
				children: [...repo.worktrees.values()]
					.sort((a, b) => basename(a.root).localeCompare(basename(b.root)))
					.map(worktree => ({
						handle: `${WORKTREE_HANDLE_PREFIX}${worktree.root.toString()}`,
						label: { label: basename(worktree.root) },
						description: worktree.branch,
						tooltip: worktree.root.path,
						collapsibleState: TreeItemCollapsibleState.Expanded,
						themeIcon: Codicon.gitBranch,
						contextValue: 'agentSessionWorktree',
						command: {
							id: MOUNT_WORKSPACE_COMMAND_ID,
							title: localize('agentSessions.mountWorktree', "Mount Worktree"),
							arguments: [worktree.root.toString()],
						},
						// A single click stays free for expand/collapse; opening the worktree takes a double click.
						commandOnDoubleClick: true,
						children: this.worktreeSessionNodes(worktree, live),
					})),
			}));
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
