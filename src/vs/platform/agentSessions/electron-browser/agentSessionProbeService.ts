/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { registerMainProcessRemoteService } from '../../ipc/electron-browser/services.js';
import { AGENT_SESSION_PROBE_CHANNEL, IAgentSessionProbeService } from '../common/agentSessionProbe.js';

registerMainProcessRemoteService(IAgentSessionProbeService, AGENT_SESSION_PROBE_CHANNEL);
