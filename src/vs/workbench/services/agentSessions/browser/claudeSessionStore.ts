/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { basename, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { IAgentSessionProbeService, parseWaitingSessions } from '../../../../platform/agentSessions/common/agentSessionProbe.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkbenchEnvironmentService } from '../../environment/common/environmentService.js';
import { IPathService } from '../../path/common/pathService.js';

export interface IClaudeSession {

	readonly id: string;

	readonly uri: URI;

	readonly cwd: URI;

	readonly title: string;

	readonly branch: string | undefined;

	readonly lastUpdated: number;

	readonly lastAsk: string | undefined;

	readonly lastReply: string | undefined;
}

export interface IClaudeLiveSession {

	readonly id: string;

	readonly name: string | undefined;

	/** Status as written by the CLI: `busy`, `idle`, `waiting`, ... */
	readonly status: string;

	/** What the session is waiting on the user for, while it waits. */
	readonly waitingFor: string | undefined;
}

export interface IClaudeTranscript {

	readonly cwd: string;

	readonly title: string;

	readonly branch: string | undefined;

	readonly lastAsk: string | undefined;

	readonly lastReply: string | undefined;
}

interface IClaudeEntry {
	type?: string;
	cwd?: string;
	gitBranch?: string;
	isSidechain?: boolean;
	isMeta?: boolean;
	isCompactSummary?: boolean;
	aiTitle?: string;
	relocatedCwd?: string;
	message?: { content?: unknown };
}

interface IClaudeSessionRegistryEntry {
	sessionId?: string;
	name?: string;
	status?: string;
	waitingFor?: string;
}

interface IMessageBlock {
	type?: string;
	text?: string;
}

function isTextBlock(block: unknown): block is IMessageBlock & { text: string } {
	return !!block && typeof block === 'object' && (block as IMessageBlock).type === 'text' && typeof (block as IMessageBlock).text === 'string';
}

function messageText(message: IClaudeEntry['message']): string {
	const content = message?.content;
	if (typeof content === 'string') {
		return content.trim();
	}
	if (!Array.isArray(content)) {
		return '';
	}
	return content.filter(isTextBlock).map(block => block.text.trim()).filter(Boolean).join(' ');
}

function lastTextBlock(message: IClaudeEntry['message']): string {
	const content = message?.content;
	if (!Array.isArray(content)) {
		return '';
	}
	for (let i = content.length - 1; i >= 0; i--) {
		const block = content[i];
		if (isTextBlock(block)) {
			const text = block.text.trim();
			if (text) {
				return text;
			}
		}
	}
	return '';
}

function truncate(text: string, max: number): string {
	const oneLine = text.replace(/\s+/g, ' ').trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

const CACHE_KEY = 'agentSessions.claudeTranscripts';

interface ICachedTranscript {
	readonly mtime: number;
	readonly size: number;
	readonly session: IClaudeSession;
}

interface IStoredTranscript {
	readonly mtime: number;
	readonly size: number;
	readonly session: {
		readonly id: string;
		readonly uri: string;
		readonly cwd: string;
		readonly title: string;
		readonly branch: string | undefined;
		readonly lastUpdated: number;
		readonly lastAsk: string | undefined;
		readonly lastReply: string | undefined;
	};
}

/**
 * Parses a Claude Code transcript (JSONL) into the metadata the sessions view shows.
 * Observer only: reads what Claude writes, never writes the store.
 */
export function parseClaudeTranscript(content: string, id: string): IClaudeTranscript | undefined {
	let cwd: string | undefined;
	let branch: string | undefined;
	let aiTitle: string | undefined;
	let firstAsk: string | undefined;
	let lastAsk: string | undefined;
	let lastReply: string | undefined;

	for (const line of content.split('\n')) {
		if (!line) {
			continue;
		}
		let entry: IClaudeEntry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // a transcript line can be partially written while Claude is saving
		}
		if (entry.type === 'relocated' && typeof entry.relocatedCwd === 'string') {
			cwd = entry.relocatedCwd;
		} else if (typeof entry.cwd === 'string' && entry.cwd) {
			cwd = entry.cwd;
		}
		if (typeof entry.gitBranch === 'string' && entry.gitBranch) {
			branch = entry.gitBranch;
		}
		if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) {
			aiTitle = entry.aiTitle.trim();
		}
		if (entry.type === 'user' && !entry.isSidechain && !entry.isMeta && !entry.isCompactSummary) {
			const text = messageText(entry.message);
			if (text && !text.startsWith('/') && !text.startsWith('<')) {
				firstAsk ??= text;
				lastAsk = text;
			}
		} else if (entry.type === 'assistant' && !entry.isSidechain) {
			const text = lastTextBlock(entry.message);
			if (text) {
				lastReply = text;
			}
		}
	}

	if (!cwd) {
		return undefined;
	}
	const title = truncate(aiTitle ?? firstAsk ?? '', 80) || localize('agentSessions.untitled', "Session {0}", id.slice(0, 8));
	return {
		cwd,
		title,
		branch,
		lastAsk: lastAsk && truncate(lastAsk, 500),
		lastReply: lastReply && truncate(lastReply, 500),
	};
}

/**
 * Reads Claude Code's session store under the window's home (`~/.claude/projects`),
 * which is the remote home in a remote window. Parsed metadata is cached per
 * transcript until the file changes, and survives reloads in application storage:
 * reading every transcript again after a reload is slow over a remote connection.
 */
export class ClaudeSessionStore {

	private readonly cache = new Map<string, ICachedTranscript>();

	constructor(
		@IPathService private readonly pathService: IPathService,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IAgentSessionProbeService private readonly probeService: IAgentSessionProbeService,
		@IWorkbenchEnvironmentService private readonly environmentService: IWorkbenchEnvironmentService,
		@IStorageService private readonly storageService: IStorageService,
	) {
		let stored: Record<string, IStoredTranscript> | undefined;
		try {
			stored = JSON.parse(storageService.get(CACHE_KEY, StorageScope.APPLICATION, '{}'));
		} catch {
			stored = undefined; // a corrupt cache only costs one cold scan
		}
		for (const [key, entry] of Object.entries(stored ?? {})) {
			this.cache.set(key, { mtime: entry.mtime, size: entry.size, session: { ...entry.session, uri: URI.parse(entry.session.uri), cwd: URI.parse(entry.session.cwd) } });
		}
	}

	async scan(): Promise<IClaudeSession[]> {
		// in a remote window the home is the window's remote home, so the store and worktrees read the same environment
		const home = await this.pathService.userHome();
		const projectsRoot = joinPath(home, '.claude', 'projects');
		let projectDirs;
		try {
			projectDirs = (await this.fileService.resolve(projectsRoot)).children?.filter(child => child.isDirectory) ?? [];
		} catch (error) {
			this.logService.trace('[agentSessions] no Claude session store', error);
			return [];
		}

		const sessions: IClaudeSession[] = [];
		const seen = new Set<string>();
		let dirty = false;
		for (const projectDir of projectDirs) {
			// mtime and size are only populated when metadata is requested; both drive the cache and the sort order
			const files = (await this.fileService.resolve(projectDir.resource, { resolveMetadata: true })).children?.filter(child => child.isFile && child.name.endsWith('.jsonl')) ?? [];
			for (const file of files) {
				const mtime = file.mtime ?? 0;
				const size = file.size ?? 0;
				const key = file.resource.toString();
				seen.add(key);
				const cached = this.cache.get(key);
				if (cached && cached.mtime === mtime && cached.size === size) {
					sessions.push(cached.session);
					continue;
				}
				const session = await this.parse(file.resource, mtime, home);
				if (session) {
					this.cache.set(key, { mtime, size, session });
					sessions.push(session);
					dirty = true;
				}
			}
		}
		// only this window's store is pruned: the shared cache can also hold another window's home
		const prunePrefix = `${projectsRoot.toString()}/`;
		for (const key of this.cache.keys()) {
			if (key.startsWith(prunePrefix) && !seen.has(key)) {
				this.cache.delete(key);
				dirty = true;
			}
		}
		if (dirty) {
			this.saveCache();
		}
		sessions.sort((a, b) => b.lastUpdated - a.lastUpdated);
		return sessions;
	}

	private saveCache(): void {
		const stored: Record<string, IStoredTranscript> = {};
		for (const [key, { mtime, size, session }] of this.cache) {
			stored[key] = { mtime, size, session: { ...session, uri: session.uri.toString(), cwd: session.cwd.toString() } };
		}
		this.storageService.store(CACHE_KEY, JSON.stringify(stored), StorageScope.APPLICATION, StorageTarget.USER);
	}

	/**
	 * Reads the live session registry Claude Code keeps under `~/.claude/sessions`
	 * (one JSON file per running process), keyed by session id.
	 */
	async getLiveSessions(): Promise<Map<string, IClaudeLiveSession>> {
		const live = new Map<string, IClaudeLiveSession>();
		// shortcut: trusts the CLI's registry sweep for dead pids; a crashed process can linger until swept
		const sessionsRoot = joinPath(await this.pathService.userHome(), '.claude', 'sessions');
		let files;
		try {
			files = (await this.fileService.resolve(sessionsRoot)).children?.filter(child => child.isFile && /^\d+\.json$/.test(child.name)) ?? [];
		} catch (error) {
			this.logService.trace('[agentSessions] no Claude live session registry', error);
			return live;
		}

		for (const file of files) {
			let entry: IClaudeSessionRegistryEntry;
			try {
				entry = JSON.parse((await this.fileService.readFile(file.resource)).value.toString());
			} catch (error) {
				this.logService.trace('[agentSessions] unreadable live session registry entry', file.resource, error);
				continue;
			}
			if (typeof entry.sessionId !== 'string' || !entry.sessionId) {
				continue;
			}
			const waitingFor = typeof entry.waitingFor === 'string' && entry.waitingFor.trim() ? entry.waitingFor.trim() : undefined;
			live.set(entry.sessionId, {
				id: entry.sessionId,
				name: entry.name,
				status: typeof entry.status === 'string' ? entry.status : 'idle',
				waitingFor,
			});
		}
		// the probe runs `claude agents --json` in the local main process, so it only matches a local window
		if (!this.environmentService.remoteAuthority) {
			for (const [id, waitingSession] of parseWaitingSessions(await this.probeService.runAgentsJson())) {
				const existing = live.get(id);
				live.set(id, {
					id,
					name: existing?.name,
					status: 'waiting',
					waitingFor: existing?.waitingFor ?? waitingSession.waitingFor,
				});
			}
		}
		return live;
	}

	private async parse(uri: URI, mtime: number, home: URI): Promise<IClaudeSession | undefined> {
		let content: string;
		try {
			content = (await this.fileService.readFile(uri)).value.toString();
		} catch (error) {
			this.logService.warn('[agentSessions] failed to read Claude session', uri, error);
			return undefined;
		}

		const id = basename(uri, '.jsonl');
		const transcript = parseClaudeTranscript(content, id);
		if (!transcript) {
			return undefined;
		}
		return {
			id,
			uri,
			// transcripts store plain paths; the window's home tells which environment they belong to
			cwd: URI.from({ scheme: home.scheme, authority: home.authority, path: URI.file(transcript.cwd).path }),
			title: transcript.title,
			branch: transcript.branch,
			lastUpdated: mtime,
			lastAsk: transcript.lastAsk,
			lastReply: transcript.lastReply,
		};
	}
}
