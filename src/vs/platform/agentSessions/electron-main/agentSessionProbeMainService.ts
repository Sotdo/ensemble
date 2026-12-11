/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { IAgentSessionProbeService } from '../common/agentSessionProbe.js';

const CACHE_TTL_MS = 10_000;
const TIMEOUT_MS = 3_000;
const MAX_BUFFER = 2 * 1024 * 1024;

export class AgentSessionProbeMainService implements IAgentSessionProbeService {

	declare readonly _serviceBrand: undefined;

	private cache: { at: number; stdout: string } | undefined;
	private inFlight: Promise<string> | undefined;

	async runAgentsJson(): Promise<string> {
		if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) {
			return this.cache.stdout;
		}
		this.inFlight ??= this.run().then(stdout => {
			this.cache = { at: Date.now(), stdout };
			return stdout;
		}).finally(() => {
			this.inFlight = undefined;
		});
		return this.inFlight;
	}

	private run(): Promise<string> {
		return new Promise(resolve => {
			// shortcut: `claude` comes from the app's PATH and runs without a shell; an npm `.cmd` shim on Windows is missed until launcher detection lands
			execFile('claude', ['agents', '--json'], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }, (error, stdout) => resolve(error ? '' : String(stdout)));
		});
	}
}
