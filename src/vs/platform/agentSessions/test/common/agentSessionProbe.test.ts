/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { mergeAgySessions, parseAgyPresenceLockOutput, parseAgyProcessSessionIds, parseAgySessions, parseOpencodeProcessSessionIds, parseOpencodeSessions, parseWaitingSessions } from '../../common/agentSessionProbe.js';

suite('AgentSessionProbe', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('keeps only waiting sessions', () => {
		const stdout = JSON.stringify([
			{ sessionId: 'waiting', status: 'waiting', waitingFor: ' permission ' },
			{ sessionId: 'busy', status: 'busy' },
			{ sessionId: 'question', waitingFor: 'Which file?' },
			{ status: 'waiting' },
		]);
		assert.deepStrictEqual([...parseWaitingSessions(stdout)], [
			['waiting', { id: 'waiting', waitingFor: 'permission' }],
			['question', { id: 'question', waitingFor: 'Which file?' }],
		]);
	});

	test('tolerates malformed output', () => {
		assert.deepStrictEqual([...parseWaitingSessions('not json')], []);
		assert.deepStrictEqual([...parseWaitingSessions('{}')], []);
	});

	test('keeps usable opencode rows and drops malformed ones', () => {
		const rows = [
			{ id: 'ses_first', title: 'First', directory: '/repo/a', time_updated: 2, time_busy: 1, time_idle: 2 },
			{ id: 'ses_busy', title: 'Busy', directory: '/repo/b', time_updated: 3, time_busy: 3, time_idle: null },
			{ id: 'ses_untitled', title: '', directory: '/repo/c', time_updated: 1 },
			{ id: '', title: 'No id', directory: '/repo/d', time_updated: 0 },
			{ id: 'ses_no_directory', title: 'No directory', time_updated: 0 },
			{ id: 'ses_no_time', title: 'No time', directory: '/repo/e' },
			null,
		];
		assert.deepStrictEqual(parseOpencodeSessions(rows), [
			{ id: 'ses_first', title: 'First', cwd: '/repo/a', updated: 2, busy: false },
			{ id: 'ses_busy', title: 'Busy', cwd: '/repo/b', updated: 3, busy: true },
			{ id: 'ses_untitled', title: 'ses_untitled', cwd: '/repo/c', updated: 1, busy: false },
		]);
		assert.deepStrictEqual(parseOpencodeSessions('not rows'), []);
	});

	test('finds running opencode TUIs in the process list', () => {
		const processList = [
			'opencode --session ses_d9a645fa9ffeBjn6z6Nu6fUUVl',
			'/usr/local/bin/opencode --session=ses_other --continue',
			'/data/a/x/.nvm/versions/node/v22.20.0/bin/opencode.exe serve --service',
			'sqlite3 -readonly /home/user/.local/share/opencode/opencode.db SELECT 1',
			'node /usr/lib/opencode-server/index.js',
			'/bin/zsh -i',
		].join('\n');
		assert.deepStrictEqual(parseOpencodeProcessSessionIds(processList), ['ses_d9a645fa9ffeBjn6z6Nu6fUUVl', 'ses_other']);
	});

	test('keeps usable agy rows and drops placeholders and malformed ones', () => {
		const rows = [
			{
				conversation_id: 'conv-titled',
				title: '  Fix   bug \n',
				preview: 'First prompt text',
				workspace_uris: JSON.stringify(['file:///Users/dev/my%20repo']),
				last_modified_time: '2026-11-25 07:52:31.413851+00:00',
				status: 'CASCADE_RUN_STATUS_IDLE',
				not_fully_idle: 0,
				app_data_dir: 'antigravity',
			},
			{
				conversation_id: 'conv-preview',
				title: '',
				preview: 'Use preview as title',
				workspace_uris: JSON.stringify(['file:///', 'file:///repo/busy']),
				last_modified_time: '2026-11-26 01:02:03+00:00',
				status: 'CASCADE_RUN_STATUS_RUNNING',
				not_fully_idle: 0,
				app_data_dir: '',
			},
			{
				conversation_id: 'conv-not-idle',
				title: '',
				preview: '',
				workspace_uris: JSON.stringify(['file:///repo/idle']),
				last_modified_time: 1700000000000,
				status: 'CASCADE_RUN_STATUS_IDLE',
				not_fully_idle: 1,
				app_data_dir: 'bad dir;rm -rf',
			},
			{
				conversation_id: 'conv-root-only',
				title: 'Placeholder',
				preview: 'Placeholder',
				workspace_uris: JSON.stringify(['file:///']),
				last_modified_time: '2026-11-25 07:52:31+00:00',
			},
			{
				conversation_id: 'conv-bad-uris',
				title: 'Bad URIs',
				preview: '',
				workspace_uris: 'not json',
				last_modified_time: '2026-11-25 07:52:31+00:00',
			},
			{
				conversation_id: 'conv-zero-time',
				title: 'Zero time',
				preview: '',
				workspace_uris: JSON.stringify(['file:///repo/zero']),
				last_modified_time: '0001-01-01 00:00:00+00:00',
			},
			{
				conversation_id: '',
				title: 'No id',
				workspace_uris: JSON.stringify(['file:///repo/noid']),
				last_modified_time: '2026-11-25 07:52:31+00:00',
			},
			null,
		];
		assert.deepStrictEqual(parseAgySessions(rows, 'antigravity-cli'), [
			{
				id: 'conv-titled',
				title: 'Fix bug',
				preview: 'First prompt text',
				cwd: '/Users/dev/my repo',
				updated: Date.parse('2026-11-25T07:52:31.413851+00:00'),
				busy: false,
				appDataDir: 'antigravity',
			},
			{
				id: 'conv-preview',
				title: 'Use preview as title',
				preview: 'Use preview as title',
				cwd: '/repo/busy',
				updated: Date.parse('2026-11-26T01:02:03+00:00'),
				busy: true,
				appDataDir: 'antigravity-cli',
			},
			{
				id: 'conv-not-idle',
				title: 'conv-not-idle',
				preview: undefined,
				cwd: '/repo/idle',
				updated: 1700000000000,
				busy: true,
				appDataDir: undefined,
			},
		]);
		assert.deepStrictEqual(parseAgySessions('not rows'), []);
	});

	test('finds resumed agy processes in the process list', () => {
		const processList = [
			'agy --conversation 50447ad1-d4f2-4656-a9d4-5f20759a31ab',
			'agy --app_data_dir=antigravity --conversation app-conv-id',
			'/Users/x/.gemini/bin/agy --resume=conv_two --model pro',
			'agy -r conv-three',
			'agy --conversation 50447ad1-d4f2-4656-a9d4-5f20759a31ab',
			'agy --hub --hub-port=64235 --app_data_dir=antigravity',
			'grep agy --resume ignored-grep',
			'myagy --resume ignored-prefix',
			'/bin/zsh -i',
		].join('\n');
		assert.deepStrictEqual(parseAgyProcessSessionIds(processList), [
			'50447ad1-d4f2-4656-a9d4-5f20759a31ab',
			'app-conv-id',
			'conv_two',
			'conv-three',
		]);
	});

	test('extracts open agy presence lock session ids from lsof output', () => {
		const lsofOutput = [
			'p99611',
			'f16',
			'n/Users/x/.gemini/antigravity-cli/presence/50447ad1-d4f2-4656-a9d4-5f20759a31ab.lock',
			'f44',
			'n/Users/x/.gemini/antigravity-cli/presence',
			'p72466',
			'f12',
			'n/Users/x/.gemini/antigravity/presence/de77a1f7-99ee-46a5-9565-207e8bcb77e0.lock',
			'f13',
			'n/Users/x/.gemini/antigravity/presence/50447ad1-d4f2-4656-a9d4-5f20759a31ab.lock',
		].join('\n');
		assert.deepStrictEqual(parseAgyPresenceLockOutput(lsofOutput), [
			'50447ad1-d4f2-4656-a9d4-5f20759a31ab',
			'de77a1f7-99ee-46a5-9565-207e8bcb77e0',
		]);
	});

	test('merges agy sessions across databases keeping newer entries, busy state and appDataDir', () => {
		const merged = mergeAgySessions([
			[
				{ id: 'older-first', title: 'Old', preview: undefined, cwd: '/repo/a', updated: 100, busy: true, appDataDir: 'antigravity-cli' },
				{ id: 'only-cli', title: 'CLI', preview: 'cli', cwd: '/repo/b', updated: 200, busy: false, appDataDir: 'antigravity-cli' },
			],
			[
				{ id: 'older-first', title: 'New', preview: 'new', cwd: '/repo/a', updated: 300, busy: false, appDataDir: 'antigravity' },
				{ id: 'same-ts', title: 'No Preview', preview: undefined, cwd: '/repo/c', updated: 250, busy: false, appDataDir: 'antigravity' },
				{ id: 'same-ts', title: 'With Preview', preview: 'preview', cwd: '/repo/c', updated: 250, busy: true, appDataDir: undefined },
			],
		]);
		assert.deepStrictEqual(merged, [
			{ id: 'older-first', title: 'New', preview: 'new', cwd: '/repo/a', updated: 300, busy: true, appDataDir: 'antigravity' },
			{ id: 'same-ts', title: 'With Preview', preview: 'preview', cwd: '/repo/c', updated: 250, busy: true, appDataDir: 'antigravity' },
			{ id: 'only-cli', title: 'CLI', preview: 'cli', cwd: '/repo/b', updated: 200, busy: false, appDataDir: 'antigravity-cli' },
		]);
	});
});
