/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { parseOpencodeSessions, parseWaitingSessions } from '../../common/agentSessionProbe.js';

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
			{ id: 'ses_first', title: 'First', directory: '/repo/a', time_updated: 2 },
			{ id: 'ses_untitled', title: '', directory: '/repo/b', time_updated: 1 },
			{ id: '', title: 'No id', directory: '/repo/c', time_updated: 0 },
			{ id: 'ses_no_directory', title: 'No directory', time_updated: 0 },
			{ id: 'ses_no_time', title: 'No time', directory: '/repo/e' },
			null,
		];
		assert.deepStrictEqual(parseOpencodeSessions(rows), [
			{ id: 'ses_first', title: 'First', cwd: '/repo/a', updated: 2 },
			{ id: 'ses_untitled', title: 'ses_untitled', cwd: '/repo/b', updated: 1 },
		]);
		assert.deepStrictEqual(parseOpencodeSessions('not rows'), []);
	});
});
