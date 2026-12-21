/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { basename, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { AGENT_SESSION_PROBE_CHANNEL, IAgySession, IAgentSessionProbeService, IOpencodeSession, ISessionProcess, parseWaitingSessions } from '../../../../platform/agentSessions/common/agentSessionProbe.js';
import { IFileService, IFileStat } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkbenchEnvironmentService } from '../../environment/common/environmentService.js';
import { IPathService } from '../../path/common/pathService.js';
import { IRemoteAgentService } from '../../remote/common/remoteAgentService.js';

/** External agent CLIs whose sessions this view observes. */
export type AgentKind = 'claude' | 'codex' | 'pi' | 'opencode' | 'agy';

export const AGENT_LABELS: Record<AgentKind, string> = {
	claude: 'Claude',
	codex: 'Codex',
	pi: 'Pi',
	opencode: 'OpenCode',
	agy: 'Antigravity',
};

export interface IAgentSession {

	readonly id: string;

	readonly agent: AgentKind;

	readonly uri: URI;

	readonly cwd: URI;

	readonly title: string;

	readonly branch: string | undefined;

	readonly lastUpdated: number;

	readonly lastAsk: string | undefined;

	readonly lastReply: string | undefined;

	/** Antigravity app data directory owning the conversation (`antigravity-cli` or `antigravity`). */
	readonly appDataDir?: string;
}

export interface IAgentLiveSession {

	readonly name: string | undefined;

	/** Status as written by the CLI: `busy`, `idle`, `waiting`, ... */
	readonly status: string;

	/** What the session is waiting on the user for, while it waits. */
	readonly waitingFor: string | undefined;

	/** OS pid of the running process, when the agent's store exposes one. */
	readonly pid?: number;
}

export interface IAgentTranscript {

	/** The id the agent's `resume` command accepts, when it differs from the transcript file name. */
	readonly sessionId?: string;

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

interface ICodexEntry {
	type?: string;
	payload?: {
		type?: string;
		id?: string;
		cwd?: string;
		role?: string;
		message?: string;
		content?: unknown;
	};
}

interface IPiEntry {
	type?: string;
	id?: string;
	cwd?: string;
	message?: { role?: string; content?: unknown };
}

interface IClaudeSessionRegistryEntry {
	pid?: unknown;
	sessionId?: string;
	name?: string;
	status?: string;
	waitingFor?: string;
}

interface IMessageBlock {
	type?: string;
	text?: string;
}

type TranscriptParser = (content: string, id: string) => IAgentTranscript | undefined;

const CACHE_KEY = 'agentSessions.transcripts';

interface ICachedTranscript {
	readonly mtime: number;
	readonly size: number;
	readonly session: IAgentSession;
}

interface IStoredTranscript {
	readonly mtime: number;
	readonly size: number;
	readonly session: {
		readonly id: string;
		readonly agent?: AgentKind;
		readonly uri: string;
		readonly cwd: string;
		readonly title: string;
		readonly branch: string | undefined;
		readonly lastUpdated: number;
		readonly lastAsk: string | undefined;
		readonly lastReply: string | undefined;
	};
}

function isTextBlock(block: unknown): block is IMessageBlock & { text: string } {
	return !!block && typeof block === 'object' && (block as IMessageBlock).type === 'text' && typeof (block as IMessageBlock).text === 'string';
}

function messageText(content: unknown): string {
	if (typeof content === 'string') {
		return content.trim();
	}
	if (!Array.isArray(content)) {
		return '';
	}
	return content.filter(isTextBlock).map(block => block.text.trim()).filter(Boolean).join(' ');
}

function lastTextBlock(content: unknown): string {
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

/** Codex messages use `input_text` / `output_text` blocks rather than `text`. */
function codexMessageText(content: unknown): string {
	if (!Array.isArray(content)) {
		return '';
	}
	const texts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== 'object') {
			continue;
		}
		const typed = block as IMessageBlock;
		if ((typed.type === 'input_text' || typed.type === 'output_text' || typed.type === 'text') && typeof typed.text === 'string') {
			const text = typed.text.trim();
			if (text) {
				texts.push(text);
			}
		}
	}
	return texts.join(' ');
}

function truncate(text: string, max: number): string {
	const oneLine = text.replace(/\s+/g, ' ').trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function transcriptTitle(title: string | undefined, prompt: string | undefined, id: string): string {
	return truncate(title ?? prompt ?? '', 80) || localize('agentSessions.untitled', "Session {0}", id.slice(0, 8));
}

/** A user prompt, as opposed to a slash command or injected context. */
function isUserPrompt(text: string): boolean {
	return !!text && !text.startsWith('/') && !text.startsWith('<');
}

/**
 * Parses a Claude Code transcript (JSONL) into the metadata the sessions view shows.
 * Observer only: reads what Claude writes, never writes the store.
 */
export function parseClaudeTranscript(content: string, id: string): IAgentTranscript | undefined {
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
			const text = messageText(entry.message?.content);
			if (isUserPrompt(text)) {
				firstAsk ??= text;
				lastAsk = text;
			}
		} else if (entry.type === 'assistant' && !entry.isSidechain) {
			const text = lastTextBlock(entry.message?.content);
			if (text) {
				lastReply = text;
			}
		}
	}

	if (!cwd) {
		return undefined;
	}
	return {
		cwd,
		title: transcriptTitle(aiTitle, firstAsk, id),
		branch,
		lastAsk: lastAsk && truncate(lastAsk, 500),
		lastReply: lastReply && truncate(lastReply, 500),
	};
}

/**
 * Parses a Codex rollout file: a `session_meta` line, then message lines. Codex records
 * each message both as a `response_item` and as an `event_msg`; the event form is simpler.
 */
export function parseCodexTranscript(content: string, id: string): IAgentTranscript | undefined {
	let sessionId: string | undefined;
	let cwd: string | undefined;
	let firstAsk: string | undefined;
	let lastAsk: string | undefined;
	let lastReply: string | undefined;

	for (const line of content.split('\n')) {
		if (!line) {
			continue;
		}
		let entry: ICodexEntry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		const payload = entry.payload;
		if (!payload) {
			continue;
		}
		if (entry.type === 'session_meta') {
			sessionId = typeof payload.id === 'string' && payload.id ? payload.id : sessionId;
			cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : cwd;
		} else if (entry.type === 'response_item' && payload.type === 'message') {
			const text = codexMessageText(payload.content);
			if (payload.role === 'user' && isUserPrompt(text)) {
				firstAsk ??= text;
				lastAsk = text;
			} else if (payload.role === 'assistant' && text) {
				lastReply = text;
			}
		} else if (entry.type === 'event_msg') {
			const text = typeof payload.message === 'string' ? payload.message.trim() : '';
			if (payload.type === 'user_message' && isUserPrompt(text)) {
				firstAsk ??= text;
				lastAsk = text;
			} else if (payload.type === 'agent_message' && text) {
				lastReply = text;
			}
		}
	}

	if (!cwd) {
		return undefined;
	}
	return {
		sessionId,
		cwd,
		title: transcriptTitle(undefined, firstAsk, sessionId ?? id),
		branch: undefined,
		lastAsk: lastAsk && truncate(lastAsk, 500),
		lastReply: lastReply && truncate(lastReply, 500),
	};
}

/**
 * Parses a Pi session file: a `session` header line with the session id and cwd, then
 * `message` entries whose `message` is the agent transcript message.
 */
export function parsePiTranscript(content: string, id: string): IAgentTranscript | undefined {
	let sessionId: string | undefined;
	let cwd: string | undefined;
	let firstAsk: string | undefined;
	let lastAsk: string | undefined;
	let lastReply: string | undefined;

	for (const line of content.split('\n')) {
		if (!line) {
			continue;
		}
		let entry: IPiEntry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry.type === 'session') {
			sessionId = typeof entry.id === 'string' && entry.id ? entry.id : sessionId;
			cwd = typeof entry.cwd === 'string' && entry.cwd ? entry.cwd : cwd;
		} else if (entry.type === 'message' && entry.message) {
			if (entry.message.role === 'user') {
				const text = messageText(entry.message.content);
				if (isUserPrompt(text)) {
					firstAsk ??= text;
					lastAsk = text;
				}
			} else if (entry.message.role === 'assistant') {
				const text = lastTextBlock(entry.message.content);
				if (text) {
					lastReply = text;
				}
			}
		}
	}

	if (!cwd) {
		return undefined;
	}
	return {
		sessionId,
		cwd,
		title: transcriptTitle(undefined, firstAsk, sessionId ?? id),
		branch: undefined,
		lastAsk: lastAsk && truncate(lastAsk, 500),
		lastReply: lastReply && truncate(lastReply, 500),
	};
}

/**
 * Reads the session stores of the external agents under the window's home
 * (`~/.claude/projects`, `~/.codex/sessions`, `~/.pi/agent/sessions`), which is the
 * remote home in a remote window. Parsed metadata is cached per transcript until the
 * file changes, and survives reloads in application storage: reading every transcript
 * again after a reload is slow over a remote connection.
 */
export class AgentSessionStore {

	private readonly cache = new Map<string, ICachedTranscript>();
	private dirty = false;

	constructor(
		@IPathService private readonly pathService: IPathService,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IAgentSessionProbeService private readonly probeService: IAgentSessionProbeService,
		@IRemoteAgentService private readonly remoteAgentService: IRemoteAgentService,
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
			this.cache.set(key, {
				mtime: entry.mtime,
				size: entry.size,
				session: { ...entry.session, agent: entry.session.agent ?? 'claude', uri: URI.parse(entry.session.uri), cwd: URI.parse(entry.session.cwd) },
			});
		}
	}

	async scan(): Promise<IAgentSession[]> {
		// in a remote window the home is the window's remote home, so the stores and worktrees read the same environment
		const home = await this.pathService.userHome();
		this.dirty = false;
		const [claude, codex, pi, opencode, agy] = await Promise.all([
			this.scanAgent(joinPath(home, '.claude', 'projects'), home, 'claude', parseClaudeTranscript),
			this.scanAgent(joinPath(home, '.codex', 'sessions'), home, 'codex', parseCodexTranscript),
			this.scanAgent(joinPath(home, '.pi', 'agent', 'sessions'), home, 'pi', parsePiTranscript),
			this.scanOpencode(home),
			this.scanAgy(home),
		]);

		// only this window's stores are pruned: the shared cache can also hold another window's home
		const roots = [joinPath(home, '.claude', 'projects'), joinPath(home, '.codex', 'sessions'), joinPath(home, '.pi', 'agent', 'sessions')].map(root => `${root.toString()}/`);
		for (const key of this.cache.keys()) {
			if (roots.some(root => key.startsWith(root)) && !claude.seen.has(key) && !codex.seen.has(key) && !pi.seen.has(key)) {
				this.cache.delete(key);
				this.dirty = true;
			}
		}
		if (this.dirty) {
			this.saveCache();
		}
		const sessions = [...claude.sessions, ...codex.sessions, ...pi.sessions, ...opencode, ...agy];
		sessions.sort((a, b) => b.lastUpdated - a.lastUpdated);
		return sessions;
	}

	private async scanAgy(home: URI): Promise<IAgentSession[]> {
		return (await this.readAgySessions()).map(entry => ({
			id: entry.id,
			agent: 'agy',
			// agy indexes conversations in SQLite; the id keeps the tree handle unique
			uri: URI.from({ scheme: 'agy', path: `/${entry.id}` }),
			cwd: URI.from({ scheme: home.scheme, authority: home.authority, path: URI.file(entry.cwd).path }),
			title: entry.title,
			branch: undefined,
			lastUpdated: entry.updated,
			lastAsk: entry.preview,
			lastReply: undefined,
			appDataDir: entry.appDataDir,
		}));
	}

	/** agy's database is read where it lives: locally by the main process, in a remote window by the remote agent server. */
	private readAgySessions(): Promise<readonly IAgySession[]> {
		const connection = this.remoteAgentService.getConnection();
		if (!connection) {
			return this.probeService.readAgySessions();
		}
		return connection.withChannel(AGENT_SESSION_PROBE_CHANNEL, channel =>
			ProxyChannel.toService<IAgentSessionProbeService>(channel).readAgySessions());
	}

	/** Live Antigravity sessions, keyed by id: open via process/presence lock or marked busy in SQLite. */
	async getAgyLiveSessions(): Promise<Map<string, IAgentLiveSession>> {
		const [sessions, processes] = await Promise.all([this.readAgySessions(), this.readAgyLiveProcesses()]);
		const pids = new Map(processes.map(process => [process.id, process.pid]));
		const live = new Map<string, IAgentLiveSession>();
		for (const session of sessions) {
			const pid = pids.get(session.id);
			if (pid !== undefined || session.busy) {
				live.set(session.id, { name: session.title, status: session.busy ? 'busy' : 'idle', waitingFor: undefined, pid });
			}
		}
		return live;
	}

	private readAgyLiveProcesses(): Promise<readonly ISessionProcess[]> {
		const connection = this.remoteAgentService.getConnection();
		if (!connection) {
			return this.probeService.readAgyLiveProcesses();
		}
		return connection.withChannel(AGENT_SESSION_PROBE_CHANNEL, channel =>
			ProxyChannel.toService<IAgentSessionProbeService>(channel).readAgyLiveProcesses());
	}

	private async scanOpencode(home: URI): Promise<IAgentSession[]> {
		return (await this.readOpencodeSessions()).map(entry => ({
			id: entry.id,
			agent: 'opencode',
			// opencode has no transcript file here; the id keeps the tree handle unique
			uri: URI.from({ scheme: 'opencode', path: `/${entry.id}` }),
			cwd: URI.from({ scheme: home.scheme, authority: home.authority, path: URI.file(entry.cwd).path }),
			title: entry.title,
			branch: undefined,
			lastUpdated: entry.updated,
			lastAsk: undefined,
			lastReply: undefined,
		}));
	}

	/** opencode's database is read where it lives: locally by the main process, in a remote window by the remote agent server. */
	private readOpencodeSessions(): Promise<readonly IOpencodeSession[]> {
		const connection = this.remoteAgentService.getConnection();
		if (!connection) {
			return this.probeService.readOpencodeSessions();
		}
		return connection.withChannel(AGENT_SESSION_PROBE_CHANNEL, channel =>
			ProxyChannel.toService<IAgentSessionProbeService>(channel).readOpencodeSessions());
	}

	/** Live opencode sessions, keyed by id: the TUI process is running, and its store says whether a turn is. */
	async getOpencodeLiveSessions(): Promise<Map<string, IAgentLiveSession>> {
		const [sessions, processes] = await Promise.all([this.readOpencodeSessions(), this.readOpencodeProcesses()]);
		const pids = new Map(processes.map(process => [process.id, process.pid]));
		const live = new Map<string, IAgentLiveSession>();
		for (const session of sessions) {
			const pid = pids.get(session.id);
			if (pid !== undefined) {
				live.set(session.id, { name: session.title, status: session.busy ? 'busy' : 'idle', waitingFor: undefined, pid });
			}
		}
		return live;
	}

	private readOpencodeProcesses(): Promise<readonly ISessionProcess[]> {
		const connection = this.remoteAgentService.getConnection();
		if (!connection) {
			return this.probeService.readOpencodeProcesses();
		}
		return connection.withChannel(AGENT_SESSION_PROBE_CHANNEL, channel =>
			ProxyChannel.toService<IAgentSessionProbeService>(channel).readOpencodeProcesses());
	}

	private async scanAgent(root: URI, home: URI, agent: AgentKind, parse: TranscriptParser): Promise<{ sessions: IAgentSession[]; seen: Set<string> }> {
		const files = await this.collectJsonl(root, 4);
		const sessions: IAgentSession[] = [];
		const seen = new Set<string>();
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
			const session = await this.parse(file.resource, mtime, home, agent, parse);
			if (session) {
				this.cache.set(key, { mtime, size, session });
				sessions.push(session);
				this.dirty = true;
			}
		}
		return { sessions, seen };
	}

	/** Collects the `.jsonl` files under `dir`, up to `depth` directories down. */
	private async collectJsonl(dir: URI, depth: number): Promise<IFileStat[]> {
		if (depth < 0) {
			return [];
		}
		let children: IFileStat[];
		try {
			children = (await this.fileService.resolve(dir, { resolveMetadata: true })).children ?? [];
		} catch (error) {
			this.logService.trace('[agentSessions] no agent session store', dir, error);
			return [];
		}
		const files = children.filter(child => child.isFile && child.name.endsWith('.jsonl'));
		for (const child of children.filter(child => child.isDirectory)) {
			files.push(...await this.collectJsonl(child.resource, depth - 1));
		}
		return files;
	}

	/**
	 * Reads the live session registry Claude Code keeps under `~/.claude/sessions`
	 * (one JSON file per running process), keyed by session id.
	 */
	async getLiveSessions(): Promise<Map<string, IAgentLiveSession>> {
		const live = new Map<string, IAgentLiveSession>();
		// shortcut: trusts the CLI's registry sweep for dead pids; a crashed process can linger until swept
		const sessionsRoot = joinPath(await this.pathService.userHome(), '.claude', 'sessions');
		let files: IFileStat[];
		try {
			files = (await this.fileService.resolve(sessionsRoot)).children?.filter(child => child.isFile && /^\d+\.json$/.test(child.name)) ?? [];
		} catch (error) {
			this.logService.trace('[agentSessions] no Claude live session registry', error);
			files = [];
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
			const filePid = Number(basename(file.resource, '.json'));
			const pid = typeof entry.pid === 'number' ? entry.pid : filePid;
			live.set(entry.sessionId, {
				name: entry.name,
				status: typeof entry.status === 'string' ? entry.status : 'idle',
				waitingFor,
				pid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
			});
		}
		// opencode and agy have no Claude-style registry; probe their stores and live processes
		const [opencodeLive, agyLive] = await Promise.all([this.getOpencodeLiveSessions(), this.getAgyLiveSessions()]);
		for (const [id, state] of opencodeLive) {
			live.set(id, state);
		}
		for (const [id, state] of agyLive) {
			live.set(id, state);
		}
		// the probe runs `claude agents --json` in the local main process, so it only matches a local window
		if (!this.environmentService.remoteAuthority) {
			for (const [id, waitingSession] of parseWaitingSessions(await this.probeService.runAgentsJson())) {
				const existing = live.get(id);
				live.set(id, {
					name: existing?.name,
					status: 'waiting',
					waitingFor: existing?.waitingFor ?? waitingSession.waitingFor,
					pid: existing?.pid,
				});
			}
		}
		return live;
	}

	/** Ends the process hosting a live session, on the machine that owns its session store. */
	async terminateSession(sessionId: string): Promise<boolean> {
		const pid = (await this.getLiveSessions()).get(sessionId)?.pid;
		if (pid === undefined) {
			return false;
		}
		const connection = this.remoteAgentService.getConnection();
		if (!connection) {
			return this.probeService.terminateProcess(pid);
		}
		return connection.withChannel(AGENT_SESSION_PROBE_CHANNEL, channel =>
			ProxyChannel.toService<IAgentSessionProbeService>(channel).terminateProcess(pid));
	}

	private saveCache(): void {
		const stored: Record<string, IStoredTranscript> = {};
		for (const [key, { mtime, size, session }] of this.cache) {
			stored[key] = { mtime, size, session: { ...session, uri: session.uri.toString(), cwd: session.cwd.toString() } };
		}
		this.storageService.store(CACHE_KEY, JSON.stringify(stored), StorageScope.APPLICATION, StorageTarget.USER);
	}

	private async parse(uri: URI, mtime: number, home: URI, agent: AgentKind, parse: TranscriptParser): Promise<IAgentSession | undefined> {
		let content: string;
		try {
			content = (await this.fileService.readFile(uri)).value.toString();
		} catch (error) {
			this.logService.warn('[agentSessions] failed to read agent session', uri, error);
			return undefined;
		}

		const fileId = basename(uri, '.jsonl');
		const transcript = parse(content, fileId);
		if (!transcript) {
			return undefined;
		}
		return {
			id: transcript.sessionId ?? fileId,
			agent,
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
