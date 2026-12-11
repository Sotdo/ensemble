/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { parseWaitingSessions } from '../../common/agentSessionProbe.js';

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
});
