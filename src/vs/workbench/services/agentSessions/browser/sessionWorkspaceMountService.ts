/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { WorkspaceService } from '../../configuration/browser/configurationService.js';
import { ISessionWorkspaceMountService } from '../common/agentSessionsWorkspace.js';

export class SessionWorkspaceMountService implements ISessionWorkspaceMountService {

	declare readonly _serviceBrand: undefined;

	constructor(private readonly workspaceService: WorkspaceService) { }

	async mountWorkspace(folder: URI): Promise<void> {
		const workspace = this.workspaceService.getWorkspace();
		if (workspace.folders.length === 1 && isEqual(workspace.folders[0].uri, folder)) {
			return;
		}

		// Re-initialize the workspace under the window's own id, so storage, backups and memory
		// settings stay with the window and the extension host is not restarted.
		// shortcut: one folder per session, multi-root session workspaces come later
		await this.workspaceService.showWorkspace({ id: workspace.id, uri: folder });
	}
}
