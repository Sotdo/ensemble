/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { parseOpencodeProcessSessionIds, parseOpencodeSessions, parseWaitingSessions } from '../../common/agentSessionProbe.js';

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
});
