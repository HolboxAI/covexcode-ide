/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../../base/common/codicons.js';
import { URI } from '../../../../../base/common/uri.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { ILabelService } from '../../../../../platform/label/common/label.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { IChatService } from '../../../../../workbench/contrib/chat/common/chatService/chatService.js';
import { ILanguageModelsService } from '../../../../../workbench/contrib/chat/common/languageModels.js';
import { ILanguageModelToolsService } from '../../../../../workbench/contrib/chat/common/tools/languageModelToolsService.js';
import { localize } from '../../../../../nls.js';
import { ISessionType } from '../../../../services/sessions/common/session.js';
import { LocalChatSessionsProvider, LocalSessionType } from '../../localChatSessions/browser/localChatSessionsProvider.js';

/**
 * Covexcode's sessions provider for the Agents window.
 *
 * The workbench's local-chat provider already wraps in-process chat sessions
 * (`IChatService`) and, in this fork, those sessions run the default chat
 * agent — the covexcode extension. Reusing that machinery keeps workspace
 * resolution, persistence, model selection and the chat widget intact while
 * presenting the provider and its session type under the product's own
 * identity. It deliberately keeps the underlying session-type id (`local`):
 * that id is the workbench chat session type and is referenced by chat
 * actions outside this provider, so only the label and icon are rebranded.
 */
export const CovexcodeSessionType: ISessionType = {
	id: LocalSessionType.id,
	label: localize('covexcodeSession', "Covexcode"),
	icon: Codicon.rocket,
};

export class CovexcodeSessionsProvider extends LocalChatSessionsProvider {

	override readonly label = localize('covexcodeSessionsProvider', "Covexcode");
	override readonly icon = Codicon.rocket;
	override readonly sessionTypes: readonly ISessionType[] = [CovexcodeSessionType];

	constructor(
		@IChatService chatService: IChatService,
		@IInstantiationService instantiationService: IInstantiationService,
		@ILanguageModelsService languageModelsService: ILanguageModelsService,
		@ILanguageModelToolsService toolsService: ILanguageModelToolsService,
		@IConfigurationService configurationService: IConfigurationService,
		@ILabelService labelService: ILabelService,
		@ILogService logService: ILogService,
		@IStorageService storageService: IStorageService,
		@IDialogService dialogService: IDialogService,
	) {
		super(
			chatService,
			instantiationService,
			languageModelsService,
			toolsService,
			configurationService,
			labelService,
			logService,
			storageService,
			dialogService,
		);
	}

	override getSessionTypes(_workspaceUri: URI): ISessionType[] {
		return [CovexcodeSessionType];
	}
}
