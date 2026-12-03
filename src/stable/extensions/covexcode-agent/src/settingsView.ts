/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readAccountStatus } from './accountLogin';
import { COVEXCODE_MODELS } from './models';
import {
	PERMISSION_STORE_RELATIVE_PATH,
	PermissionStore,
	parsePermissionStore,
	serializePermissionStore,
} from './permissionStore';
import {
	getAlwaysPermissionRules,
	maskApiKey,
	revokePermissionRuleById,
} from './settingsHelpers';

const SECRET_API_KEY = 'covexcode.apiKey';

export interface SettingsAccountStatus {
	readonly email: string | undefined;
	readonly plan: string | undefined;
	readonly signedIn: boolean;
}

export function getCurrentAccountStatus(): SettingsAccountStatus {
	const status = readAccountStatus();
	return {
		email: status.email,
		plan: status.signedIn ? (status.viaCovexcodeProxy ? 'Covexcode Pro' : 'Connected') : undefined,
		signedIn: status.signedIn,
	};
}

function getWorkspaceRoot(): string | undefined {
	return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function permissionFilePath(cwd: string): string {
	return path.join(cwd, PERMISSION_STORE_RELATIVE_PATH);
}

function loadWorkspacePermissionStore(): PermissionStore {
	const cwd = getWorkspaceRoot();
	if (!cwd) {
		return new PermissionStore([]);
	}
	try {
		const raw = fs.readFileSync(permissionFilePath(cwd), 'utf8');
		return new PermissionStore(parsePermissionStore(raw).rules);
	} catch {
		return new PermissionStore([]);
	}
}

function saveWorkspacePermissionStore(store: PermissionStore): void {
	const cwd = getWorkspaceRoot();
	if (!cwd) {
		return;
	}
	const file = permissionFilePath(cwd);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, serializePermissionStore(store.toFile()), 'utf8');
}

let activeSettingsPanel: vscode.WebviewPanel | undefined;

export function openCovexcodeSettings(context: vscode.ExtensionContext, initialTab: string = 'general'): void {
	if (activeSettingsPanel) {
		try {
			activeSettingsPanel.reveal(vscode.ViewColumn.Active);
			activeSettingsPanel.webview.postMessage({ type: 'switchTab', tab: initialTab });
			return;
		} catch {
			activeSettingsPanel = undefined;
		}
	}

	const panel = vscode.window.createWebviewPanel(
		'covexcodeSettings',
		'Covexcode Settings',
		vscode.ViewColumn.Active,
		{
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [],
		}
	);

	activeSettingsPanel = panel;
	panel.iconPath = new vscode.ThemeIcon('settings-gear');

	const accountStatus = getCurrentAccountStatus();
	panel.webview.html = renderSettingsHtml(accountStatus, initialTab, '');
	void context.secrets.get(SECRET_API_KEY).then((rawKey: string | undefined) => {
		const covexcodeCfg = vscode.workspace.getConfiguration('covexcode');
		void panel.webview.postMessage({
			type: 'modelsState',
			currentModel: covexcodeCfg.get<string>('model', ''),
			currentProvider: covexcodeCfg.get<string>('provider', ''),
			maskedApiKey: maskApiKey(rawKey),
		});
	});

	panel.onDidDispose(() => {
		if (activeSettingsPanel === panel) {
			activeSettingsPanel = undefined;
		}
	});

	panel.webview.onDidReceiveMessage(async (msg: { command?: string; type?: string; payload?: any; ruleId?: string }) => {
		try {
			if (msg.type === 'ready') {
				await panel.webview.postMessage({
					type: 'updateAccount',
					status: getCurrentAccountStatus(),
				});
				return;
			}
			if (msg.type === 'getPermissionRules') {
				const store = loadWorkspacePermissionStore();
				const rules = getAlwaysPermissionRules(store);
				await panel.webview.postMessage({ type: 'permissionRules', rules });
				return;
			}
			if (msg.type === 'revokePermissionRule' && typeof msg.ruleId === 'string') {
				const store = loadWorkspacePermissionStore();
				if (revokePermissionRuleById(store, msg.ruleId)) {
					saveWorkspacePermissionStore(store);
				}
				const rules = getAlwaysPermissionRules(store);
				await panel.webview.postMessage({ type: 'permissionRules', rules });
				return;
			}

			switch (msg.command) {
				case 'openVSCodeSettings':
					await vscode.commands.executeCommand('workbench.action.openSettings2');
					break;
				case 'openKeyboardShortcuts':
					await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings');
					break;
				case 'importFromVSCode':
					await vscode.commands.executeCommand('covexcode.importFromVSCode');
					break;
				case 'openCustomizations':
					await vscode.commands.executeCommand('aiCustomization.openManagementEditor', msg.payload?.section);
					break;
				case 'signIn':
					await vscode.commands.executeCommand('covexcode.signIn');
					await panel.webview.postMessage({ type: 'updateAccount', status: getCurrentAccountStatus() });
					break;
				case 'signOut':
					await vscode.commands.executeCommand('covexcode.signOut');
					await panel.webview.postMessage({ type: 'updateAccount', status: getCurrentAccountStatus() });
					break;
				case 'changeProvider': {
					await vscode.commands.executeCommand('covexcode.changeProvider');
					await panel.webview.postMessage({ type: 'updateAccount', status: getCurrentAccountStatus() });
					const covexcodeCfg = vscode.workspace.getConfiguration('covexcode');
					const rawKey = await context.secrets.get(SECRET_API_KEY);
					await panel.webview.postMessage({
						type: 'modelsState',
						currentModel: covexcodeCfg.get<string>('model', ''),
						currentProvider: covexcodeCfg.get<string>('provider', ''),
						maskedApiKey: maskApiKey(rawKey),
					});
					break;
				}
				case 'updateModel':
					if (typeof msg.payload?.model === 'string') {
						await vscode.workspace.getConfiguration('covexcode').update('model', msg.payload.model, vscode.ConfigurationTarget.Global);
					}
					break;
				case 'saveApiKey': {
					const raw = typeof msg.payload?.apiKey === 'string' ? msg.payload.apiKey.trim() : '';
					if (raw) {
						await context.secrets.store(SECRET_API_KEY, raw);
					}
					const covexcodeCfg = vscode.workspace.getConfiguration('covexcode');
					await panel.webview.postMessage({
						type: 'modelsState',
						currentModel: covexcodeCfg.get<string>('model', ''),
						currentProvider: covexcodeCfg.get<string>('provider', ''),
						maskedApiKey: maskApiKey(await context.secrets.get(SECRET_API_KEY)),
					});
					break;
				}
				case 'refreshModels': {
					const covexcodeCfg = vscode.workspace.getConfiguration('covexcode');
					const rawKey = await context.secrets.get(SECRET_API_KEY);
					await panel.webview.postMessage({
						type: 'modelsState',
						currentModel: covexcodeCfg.get<string>('model', ''),
						currentProvider: covexcodeCfg.get<string>('provider', ''),
						maskedApiKey: maskApiKey(rawKey),
					});
					break;
				}
				case 'updatePermissionMode':
					if (msg.payload?.mode) {
						await vscode.workspace.getConfiguration('covexcode').update('permissionMode', msg.payload.mode, vscode.ConfigurationTarget.Global);
					}
					break;
				case 'updateConversationDensity':
					if (msg.payload?.density) {
						// TODO: Chat UI is Code-OSS core workbench DOM (chat.css / chatWidget.ts), not an extension webview;
						// a core workbench patch is needed to apply [data-density="compact"] to .interactive-item-container.
						await vscode.workspace.getConfiguration('covexcode').update('conversationDensity', msg.payload.density, vscode.ConfigurationTarget.Global);
					}
					break;
				case 'toggleStatusBar': {
					const statusConfig = vscode.workspace.getConfiguration('workbench');
					const currentStatus = statusConfig.get<boolean>('statusBar.visible', true);
					await statusConfig.update('statusBar.visible', !currentStatus, vscode.ConfigurationTarget.Global);
					break;
				}
				case 'toggleTitleBar': {
					const cfg = vscode.workspace.getConfiguration('window');
					const current = cfg.get<string>('titleBarStyle', 'custom');
					const next = current === 'custom' ? 'native' : 'custom';
					await cfg.update('titleBarStyle', next, vscode.ConfigurationTarget.Global);
					break;
				}
				case 'updateSetting':
					if (msg.payload?.key !== undefined) {
						const parts = msg.payload.key.split('.');
						const section = parts[0];
						const prop = parts.slice(1).join('.');
						await vscode.workspace.getConfiguration(section).update(prop, msg.payload.val, vscode.ConfigurationTarget.Global);
					}
					break;
			}
		} catch (err) {
			console.error('[CovexcodeSettings] Error executing command:', err);
		}
	});
}

function renderSettingsHtml(account: SettingsAccountStatus, initialTab: string, maskedApiKey: string): string {
	const covexcodeCfg = vscode.workspace.getConfiguration('covexcode');
	const workbenchCfg = vscode.workspace.getConfiguration('workbench');
	const windowCfg = vscode.workspace.getConfiguration('window');

	const currentPermMode = covexcodeCfg.get<string>('permissionMode', 'auto');
	const conversationDensity = covexcodeCfg.get<string>('conversationDensity', 'comfortable');
	const statusBarVisible = workbenchCfg.get<boolean>('statusBar.visible', true);
	const waitForMcpAuth = covexcodeCfg.get<boolean>('waitForMcpAuth', false);
	const syncSkillsForCloud = covexcodeCfg.get<boolean>('syncSkillsForCloud', false);
	const titleBarCustom = windowCfg.get<string>('titleBarStyle', 'custom') === 'custom';
	const inlineEnabled = covexcodeCfg.get<boolean>('inlineCompletionEnabled', true);
	const openLocalhostLinks = workbenchCfg.get<boolean>('browser.openLocalhostLinks', true);
	const feedbackEnabled = covexcodeCfg.get<boolean>('feedback.enabled', true);
	const feedbackEndpoint = covexcodeCfg.get<string>('feedback.endpoint', 'https://covexcode.com/api/feedback');
	const currentModel = covexcodeCfg.get<string>('model', '');
	const currentProvider = covexcodeCfg.get<string>('provider', '');

	const modelsJson = JSON.stringify(
		COVEXCODE_MODELS.filter(m => m.isUserSelectable !== false).map(m => ({
			id: m.id,
			name: m.name,
			provider: m.provider,
			detail: m.detail,
			isBYOK: m.isBYOK,
			enabled: true,
		}))
	);

	const email = account.email ?? 'Not signed in';
	const plan = account.plan ?? '';
	const initialInitial = (account.email ? account.email.charAt(0) : '?').toUpperCase();

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Covexcode Settings</title>
<style>
	:root {
		--bg-app: #121212;
		--bg-sidebar: #181818;
		--bg-main: #141414;
		--card-bg: #1c1c1c;
		--border-subtle: #282828;
		--border-strong: #333333;
		--hover-bg: #222222;
		--active-bg: #282828;
		--text-title: #f0f0f0;
		--text-body: #c0c0c0;
		--text-desc: #888888;
		--text-muted: #5e5e5e;
		--accent-blue: #3b82f6;
		--accent-blue-hover: #2563eb;
		--accent-green: #22c55e;
	}

	* {
		box-sizing: border-box;
		margin: 0;
		padding: 0;
		user-select: none;
	}

	body {
		background-color: var(--bg-app);
		color: var(--text-body);
		font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
		font-size: 13px;
		display: flex;
		height: 100vh;
		width: 100vw;
		overflow: hidden;
	}

	/* ================= SIDEBAR ================= */
	.sidebar {
		width: 250px;
		background: var(--bg-sidebar);
		border-right: 1px solid var(--border-subtle);
		display: flex;
		flex-direction: column;
		padding: 16px 12px;
		gap: 12px;
		flex-shrink: 0;
	}

	.account-header {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 6px 8px;
		border-radius: 8px;
		background: #1e1e1e;
		border: 1px solid var(--border-subtle);
	}

	.account-avatar {
		width: 28px;
		height: 28px;
		border-radius: 50%;
		background: #333333;
		color: #ffffff;
		display: flex;
		align-items: center;
		justify-content: center;
		font-weight: 600;
		font-size: 12px;
		flex-shrink: 0;
	}

	.account-info {
		display: flex;
		flex-direction: column;
		overflow: hidden;
		min-width: 0;
	}

	.account-email {
		font-size: 13px;
		font-weight: 500;
		color: var(--text-title);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.account-plan {
		font-size: 12px;
		color: var(--text-desc);
	}

	.search-container {
		position: relative;
		margin-bottom: 4px;
	}

	.search-input {
		width: 100%;
		background: #1e1e1e;
		border: 1px solid var(--border-subtle);
		border-radius: 6px;
		padding: 6px 10px;
		color: var(--text-title);
		font-size: 12px;
		outline: none;
		transition: border-color 0.15s;
	}

	.search-input:focus {
		border-color: #4a4a4a;
	}

	.search-input::placeholder {
		color: var(--text-muted);
	}

	.nav-group {
		display: flex;
		flex-direction: column;
		gap: 1px;
		overflow-y: auto;
		flex: 1;
	}

	.nav-item {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 6px 10px;
		border-radius: 6px;
		cursor: pointer;
		color: var(--text-body);
		font-size: 13px;
		transition: background 0.1s, color 0.1s;
	}

	.nav-item:hover {
		background: var(--hover-bg);
		color: var(--text-title);
	}

	.nav-item.active {
		background: var(--active-bg);
		color: #ffffff;
		font-weight: 500;
	}

	.nav-item svg {
		width: 15px;
		height: 15px;
		stroke: currentColor;
		fill: none;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
		opacity: 0.8;
		flex-shrink: 0;
	}

	.nav-item.active svg {
		opacity: 1;
	}

	.nav-item .external-icon {
		margin-left: auto;
		opacity: 0.5;
		width: 12px;
		height: 12px;
	}

	.nav-divider {
		height: 1px;
		background: var(--border-subtle);
		margin: 8px 6px;
	}

	/* ================= MAIN CONTENT ================= */
	.content {
		flex: 1;
		overflow-y: auto;
		background: var(--bg-main);
		padding: 32px 48px;
		max-width: 960px;
	}

	.tab-panel {
		display: none;
		flex-direction: column;
		gap: 28px;
	}

	.tab-panel.active {
		display: flex;
	}

	.header-title {
		font-size: 22px;
		font-weight: 600;
		color: var(--text-title);
		letter-spacing: -0.2px;
	}

	.section-group {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	.section-header-label {
		font-size: 12.5px;
		font-weight: 600;
		color: var(--text-desc);
		margin-bottom: 2px;
	}

	.card-stack {
		background: var(--card-bg);
		border: 1px solid var(--border-subtle);
		border-radius: 8px;
		overflow: hidden;
	}

	.row-card {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 13px 18px;
		border-bottom: 1px solid var(--border-subtle);
		gap: 16px;
	}

	.row-card:last-child {
		border-bottom: none;
	}

	.row-info {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.row-title {
		font-size: 13.5px;
		font-weight: 500;
		color: var(--text-title);
		display: flex;
		align-items: center;
		gap: 6px;
	}

	.row-desc {
		font-size: 12px;
		color: var(--text-desc);
		line-height: 1.4;
	}

	.row-ctrl {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-shrink: 0;
	}

	/* Buttons */
	.btn {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 5px 14px;
		border-radius: 6px;
		font-size: 12.5px;
		font-weight: 500;
		cursor: pointer;
		border: 1px solid transparent;
		transition: all 0.15s;
		outline: none;
	}

	.btn-secondary {
		background: #282828;
		border: 1px solid #363636;
		color: var(--text-title);
	}

	.btn-secondary:hover {
		background: #323232;
		border-color: #444444;
	}

	.btn-upgrade {
		background: #2a3d5e;
		border: 1px solid #3b527d;
		color: #79a8ff;
	}

	.btn-upgrade:hover {
		background: #334c77;
		border-color: #4a6699;
	}

	.btn-upgrade svg {
		width: 14px;
		height: 14px;
		stroke: currentColor;
	}

	.btn-external-indicator {
		font-size: 11px;
		color: var(--text-muted);
		margin-left: 2px;
	}

	/* Layout Switcher */
	.layout-selector {
		display: flex;
		gap: 14px;
		margin-top: 4px;
	}

	.layout-box {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 6px;
		cursor: pointer;
	}

	.layout-preview {
		width: 64px;
		height: 44px;
		border-radius: 6px;
		border: 1px solid var(--border-subtle);
		background: #181818;
		display: flex;
		padding: 3px;
		gap: 3px;
		transition: border-color 0.15s;
	}

	.layout-box.selected .layout-preview {
		border-color: var(--accent-blue);
		box-shadow: 0 0 0 1px var(--accent-blue);
	}

	.layout-box span {
		font-size: 11.5px;
		color: var(--text-desc);
	}

	.layout-box.selected span {
		color: var(--text-title);
		font-weight: 500;
	}

	.preview-agent .pane-left {
		width: 60%;
		background: #242424;
		border-radius: 3px;
	}
	.preview-agent .pane-right {
		width: 40%;
		background: #2f2f2f;
		border-radius: 3px;
	}
	.preview-editor .pane-left {
		width: 75%;
		background: #2f2f2f;
		border-radius: 3px;
	}
	.preview-editor .pane-right {
		width: 25%;
		background: #242424;
		border-radius: 3px;
	}

	/* Select Dropdown & Select Buttons */
	select, .dropdown, .select-btn {
		-webkit-appearance: none;
		-moz-appearance: none;
		appearance: none;
		background-color: #1e1e1e;
		background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23888888' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><polyline points='6 9 12 15 18 9'></polyline></svg>");
		background-repeat: no-repeat;
		background-position: right 8px center;
		border: 1px solid #2e2e2e;
		color: #e2e2e2;
		padding: 4px 26px 4px 10px;
		border-radius: 6px;
		font-size: 12.5px;
		font-family: inherit;
		outline: none;
		cursor: pointer;
		transition: border-color 0.15s ease, background-color 0.15s ease;
	}

	select:hover, .dropdown:hover, .select-btn:hover {
		border-color: #444444;
		background-color: #242424;
	}

	select:focus, .dropdown:focus, .select-btn:focus {
		border-color: #555555;
	}

	select option {
		background-color: #1a1a1a;
		color: #e2e2e2;
	}

	/* Toggle Switch */
	.switch {
		position: relative;
		display: inline-block;
		width: 38px;
		height: 22px;
	}

	.switch input {
		opacity: 0;
		width: 0;
		height: 0;
	}

	.switch-slider {
		position: absolute;
		cursor: pointer;
		top: 0; left: 0; right: 0; bottom: 0;
		background-color: #313131;
		transition: .2s;
		border-radius: 22px;
	}

	.switch-slider:before {
		position: absolute;
		content: "";
		height: 16px;
		width: 16px;
		left: 3px;
		bottom: 3px;
		background-color: #e0e0e0;
		transition: .2s;
		border-radius: 50%;
	}

	input:checked + .switch-slider {
		background-color: #2ea043;
	}

	input:checked + .switch-slider:before {
		transform: translateX(16px);
		background-color: #ffffff;
	}

	.tag-pill {
		font-size: 10px;
		padding: 1px 5px;
		border-radius: 3px;
		font-weight: 600;
		letter-spacing: 0.3px;
	}

	.tag-pill.new {
		background: #2a3d5e;
		color: #79a8ff;
	}

	.tag-pill.pro {
		background: rgba(55, 148, 255, 0.2);
		color: #3794ff;
	}

	.tag-pill.byok {
		background: rgba(160, 160, 160, 0.2);
		color: #aaaaaa;
	}

	/* Progress bar for Plan & Usage */
	.progress-track {
		width: 100%;
		height: 8px;
		background: #2b2b2b;
		border-radius: 4px;
		overflow: hidden;
		margin: 8px 0;
	}

	.progress-fill {
		height: 100%;
		background: #628cc7;
		border-radius: 4px;
		transition: width 0.3s ease;
	}

	.link-span {
		color: #79a8ff;
		cursor: pointer;
		text-decoration: none;
		font-size: 12px;
	}

	.link-span:hover {
		text-decoration: underline;
	}

	/* Search & Refresh header for Models list */
	.model-search-bar {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-bottom: 8px;
		background: #181818;
		border: 1px solid var(--border-subtle);
		border-radius: 6px;
		padding: 6px 10px;
	}

	.model-search-bar input {
		flex: 1;
		background: transparent;
		border: none;
		outline: none;
		color: var(--text-title);
		font-size: 12.5px;
	}

	.model-search-bar input::placeholder {
		color: var(--text-desc);
	}

	.model-refresh-btn {
		background: transparent;
		border: none;
		color: var(--text-desc);
		cursor: pointer;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 2px;
		border-radius: 4px;
	}

	.model-refresh-btn:hover {
		color: var(--text-title);
	}

	/* Model toggle row styling: border bottom divider */
	.model-toggle-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 11px 14px;
		border-bottom: 1px solid #232323;
		background: #181818;
	}

	.model-toggle-row:last-child {
		border-bottom: none;
	}

	.model-toggle-row .model-name {
		font-size: 13px;
		color: #e0e0e0;
		font-weight: 400;
	}

	/* Tag chip input for keywords */
	.chip-container {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
		background: #181818;
		border: 1px solid var(--border-subtle);
		border-radius: 6px;
		padding: 6px 10px;
		margin-top: 6px;
		min-height: 36px;
	}

	.chip {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		background: #242424;
		border: 1px solid #333333;
		border-radius: 4px;
		padding: 2px 6px;
		font-size: 12px;
		color: var(--text-title);
	}

	.chip .chip-remove {
		cursor: pointer;
		font-size: 14px;
		color: var(--text-desc);
		line-height: 1;
	}

	.chip .chip-remove:hover {
		color: var(--text-title);
	}

	/* Pills & Filter Tabs for Customize (Plugins) */
	.filter-pills-row {
		display: flex;
		align-items: center;
		gap: 6px;
		margin-top: 10px;
		margin-bottom: 20px;
		flex-wrap: wrap;
	}

	.filter-pill {
		background: #181818;
		border: 1px solid var(--border-subtle);
		border-radius: 16px;
		padding: 5px 12px;
		font-size: 12px;
		color: var(--text-desc);
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		transition: all 0.15s ease;
	}

	.filter-pill:hover {
		color: var(--text-title);
		border-color: #383838;
	}

	.filter-pill.active {
		background: #242424;
		color: #ffffff;
		border-color: #444444;
	}

	.filter-pill-dropdown {
		background: #181818;
		border: 1px solid var(--border-subtle);
		border-radius: 16px;
		padding: 5px 10px;
		font-size: 12px;
		color: var(--text-desc);
		display: inline-flex;
		align-items: center;
		gap: 4px;
		cursor: pointer;
	}

	.filter-pill-dropdown:hover {
		color: var(--text-title);
	}

	.filter-divider {
		width: 1px;
		height: 18px;
		background: var(--border-subtle);
		margin: 0 4px;
	}

	/* Empty state banner card */
	.empty-state-card {
		background: #181818;
		border: 1px solid var(--border-subtle);
		border-radius: 8px;
		padding: 40px 24px;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		text-align: center;
		margin-top: 10px;
	}

	.empty-state-title {
		font-size: 14px;
		font-weight: 500;
		color: var(--text-title);
		margin-bottom: 6px;
	}

	.empty-state-desc {
		font-size: 12.5px;
		color: var(--text-desc);
		margin-bottom: 18px;
		max-width: 480px;
	}

	.empty-state-actions {
		display: flex;
		align-items: center;
		gap: 10px;
	}
</style>
</head>
<body>

<!-- SIDEBAR -->
<div class="sidebar">
	<!-- Account info at top -->
	<div class="account-header">
		<div class="account-avatar" id="account-avatar">${initialInitial}</div>
		<div class="account-info">
			<span class="account-email" id="account-email">${escapeHtml(email)}</span>
			<span class="account-plan" id="account-plan">${escapeHtml(plan)}</span>
		</div>
	</div>

	<!-- Search Settings -->
	<div class="search-container">
		<input type="text" class="search-input" placeholder="Search settings ⌘F" oninput="filterSettings(this.value)">
	</div>

	<!-- Navigation Items -->
	<div class="nav-group">
		<!-- General -->
		<div class="nav-item ${initialTab === 'general' ? 'active' : ''}" data-tab="general" onclick="switchTab('general')">
			<svg viewBox="0 0 24 24"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>
			<span>General</span>
		</div>

		<!-- VS Code Settings -->
		<div class="nav-item" onclick="runCommand('openVSCodeSettings')">
			<svg viewBox="0 0 24 24"><path d="M7 17l9.2-9.2M17 17V7H7"/></svg>
			<span>VS Code Settings</span>
			<svg class="external-icon" viewBox="0 0 24 24"><path d="M7 17l9.2-9.2M17 17V7H7"/></svg>
		</div>

		<div class="nav-divider"></div>

		<!-- Plan & Usage -->
		<div class="nav-item ${initialTab === 'plan' ? 'active' : ''}" data-tab="plan" onclick="switchTab('plan')">
			<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M8 14h4"/><path d="M8 17h2"/></svg>
			<span>Plan & Usage</span>
		</div>

		<!-- Agents -->
		<div class="nav-item ${initialTab === 'agents' ? 'active' : ''}" data-tab="agents" onclick="switchTab('agents')">
			<svg viewBox="0 0 24 24"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polygon points="2 17 12 22 22 17"/><polygon points="2 12 12 17 22 12"/></svg>
			<span>Agents</span>
		</div>

		<!-- Cloud Agents -->
		<div class="nav-item ${initialTab === 'cloud-agents' ? 'active' : ''}" data-tab="cloud-agents" onclick="switchTab('cloud-agents')">
			<svg viewBox="0 0 24 24"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>
			<span>Cloud Agents</span>
		</div>

		<!-- Models -->
		<div class="nav-item ${initialTab === 'models' ? 'active' : ''}" data-tab="models" onclick="switchTab('models')">
			<svg viewBox="0 0 24 24"><path d="m21.12 6.4-6-3.87a2 2 0 0 0-2.24 0l-6 3.87A2 2 0 0 0 6 8.09v7.82a2 2 0 0 0 1 1.69l6 3.87a2 2 0 0 0 2.24 0l6-3.87a2 2 0 0 0 1-1.69V8.09a2 2 0 0 0-1.12-1.69Z"/><path d="M12 22V12"/><path d="m3.3 7 8.7 5 8.7-5"/></svg>
			<span>Models</span>
		</div>

		<!-- Voice -->
		<div class="nav-item ${initialTab === 'voice' ? 'active' : ''}" data-tab="voice" onclick="switchTab('voice')">
			<svg viewBox="0 0 24 24"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>
			<span>Voice</span>
		</div>

		<!-- Source Control -->
		<div class="nav-item ${initialTab === 'source-control' ? 'active' : ''}" data-tab="source-control" onclick="switchTab('source-control')">
			<svg viewBox="0 0 24 24"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" y1="9" x2="6" y2="21"/></svg>
			<span>Source Control</span>
		</div>

		<div class="nav-divider"></div>

		<!-- Customize -->
		<div class="nav-item ${initialTab === 'customize' ? 'active' : ''}" data-tab="customize" onclick="switchTab('customize')">
			<svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
			<span>Customize</span>
		</div>

		<!-- Browser & Network -->
		<div class="nav-item ${initialTab === 'browser-network' ? 'active' : ''}" data-tab="browser-network" onclick="switchTab('browser-network')">
			<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
			<span>Browser & Network</span>
		</div>

		<!-- Code Intelligence -->
		<div class="nav-item ${initialTab === 'code-intelligence' ? 'active' : ''}" data-tab="code-intelligence" onclick="switchTab('code-intelligence')">
			<svg viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>
			<span>Code Intelligence</span>
		</div>

		<!-- Beta -->
		<div class="nav-item ${initialTab === 'beta' ? 'active' : ''}" data-tab="beta" onclick="switchTab('beta')">
			<svg viewBox="0 0 24 24"><path d="M10 2v7.31L4.69 18.6A2 2 0 0 0 6.4 22h11.2a2 2 0 0 0 1.71-3.4L14 9.31V2"/></svg>
			<span>Beta</span>
		</div>

		<div class="nav-divider"></div>

		<!-- Docs -->
		<div class="nav-item" onclick="switchTab('general')">
			<svg viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
			<span>Docs</span>
			<svg class="external-icon" viewBox="0 0 24 24"><path d="M7 17l9.2-9.2M17 17V7H7"/></svg>
		</div>

		<!-- Upgrade to Pro -->
		<div class="nav-item" onclick="runCommand('signIn')">
			<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4"/><path d="M12 16V8"/></svg>
			<span>Upgrade to Pro</span>
		</div>
	</div>
</div>

<!-- MAIN CONTENT -->
<div class="content">

	<!-- TAB: GENERAL -->
	<div id="tab-general" class="tab-panel ${initialTab === 'general' ? 'active' : ''}">
		<div class="header-title">General</div>

		<!-- Account Section -->
		<div class="card-stack">
			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Covexcode Account</div>
					<div class="row-desc">Manage your account and billing</div>
				</div>
				<div class="row-ctrl">
					<button class="btn btn-secondary" id="sign-in-btn" style="${account.signedIn ? 'display:none;' : ''}" onclick="runCommand('signIn')">Sign In <span class="btn-external-indicator">↗</span></button>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Upgrade to Pro</div>
					<div class="row-desc">Entry-level plan with access to premium models, unlimited Tab completions, and more.</div>
				</div>
				<div class="row-ctrl">
					<button class="btn btn-upgrade" onclick="runCommand('signIn')">
						<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4"/><path d="M12 16V8"/></svg>
						Upgrade
					</button>
				</div>
			</div>
		</div>

		<!-- Preferences Section -->
		<div class="section-group">
			<div class="section-header-label">Preferences</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Editor Settings</div>
						<div class="row-desc">Configure font, formatting, minimap and more</div>
					</div>
					<div class="row-ctrl">
						<button class="btn btn-secondary" onclick="runCommand('openVSCodeSettings')">Open</button>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Keyboard Shortcuts</div>
						<div class="row-desc">Configure keyboard shortcuts</div>
					</div>
					<div class="row-ctrl">
						<button class="btn btn-secondary" onclick="runCommand('openKeyboardShortcuts')">Open</button>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Import Settings from VS Code</div>
						<div class="row-desc">Import settings, extensions, and keybindings from VS Code</div>
					</div>
					<div class="row-ctrl">
						<button class="btn btn-secondary" onclick="runCommand('importFromVSCode')">Import</button>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Reset "Don't Ask Again" Dialogs</div>
						<div class="row-desc">See warnings and tips that you've hidden</div>
					</div>
					<div class="row-ctrl">
						<button class="btn btn-secondary" onclick="runCommand('openVSCodeSettings')">Show</button>
					</div>
				</div>
			</div>
		</div>

		<!-- Layout Section -->
		<div class="section-group">
			<div class="section-header-label">Layout</div>
			<div class="card-stack">
				<div class="row-card" style="align-items: flex-start; flex-direction: column; gap: 8px;">
					<div class="row-info">
						<div class="row-title">Window Layout</div>
						<div class="row-desc">Switch between Agent and Editor default layouts</div>
					</div>
					<div class="layout-selector">
						<div class="layout-box" onclick="selectLayout('agent')">
							<div class="layout-preview preview-agent">
								<div class="pane-left"></div>
								<div class="pane-right"></div>
							</div>
							<span>Agent</span>
						</div>
						<div class="layout-box selected" onclick="selectLayout('editor')">
							<div class="layout-preview preview-editor">
								<div class="pane-left"></div>
								<div class="pane-right"></div>
							</div>
							<span>Editor</span>
						</div>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Conversation Density</div>
						<div class="row-desc">Choose how much detail Agent tool calls show in the conversation</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown" onchange="updateDensity(this.value)">
							<option value="comfortable" ${conversationDensity === 'comfortable' || conversationDensity === 'detailed' ? 'selected' : ''}>Comfortable</option>
							<option value="compact" ${conversationDensity === 'compact' ? 'selected' : ''}>Compact</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Title Bar</div>
						<div class="row-desc">Use custom title bar style</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" ${titleBarCustom ? 'checked' : ''} onchange="runCommand('toggleTitleBar')">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Status Bar</div>
						<div class="row-desc">Show status bar at the bottom of the window</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" ${statusBarVisible ? 'checked' : ''} onchange="runCommand('toggleStatusBar')">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Review Control Location</div>
						<div class="row-desc">Show inline diff review controls in top level breadcrumbs or floating island</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown">
							<option selected>Breadcrumb</option>
							<option>Floating Island</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Auto-Hide Editor When Empty</div>
						<div class="row-desc">When all editors are closed, hide the editor area and maximize chat</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Open Chat as Editor Tabs <span class="tag-pill new">NEW</span></div>
						<div class="row-desc">Show chats as editor tabs inside the chat area instead of the legacy stacked view</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>

		<!-- Startup Section -->
		<div class="section-group">
			<div class="section-header-label">Startup</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Window Restoration</div>
						<div class="row-desc">Controls which windows Covexcode restores on startup</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown">
							<option selected>Default</option>
							<option>All</option>
							<option>None</option>
						</select>
					</div>
				</div>
			</div>
		</div>

		<!-- Notifications Section -->
		<div class="section-group">
			<div class="section-header-label">Notifications</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">System Notifications</div>
						<div class="row-desc">Show system notifications when Agent completes or needs attention</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Menu Bar Icon</div>
						<div class="row-desc">Show Covexcode in menu bar</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Completion Sound</div>
						<div class="row-desc">Play a sound when agents finish or need attention</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>

		<!-- Privacy Section -->
		<div class="section-group">
			<div class="section-header-label">Privacy</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Enable Feedback</div>
						<div class="row-desc">Enable feedback features (reject feedback and /feedback command).</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" id="feedback-enabled-toggle" ${feedbackEnabled ? 'checked' : ''} onchange="toggleFeedbackEnabled(this.checked)">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card" id="feedback-endpoint-row" style="${feedbackEnabled ? '' : 'display:none;'}">
					<div class="row-info">
						<div class="row-title">Feedback Endpoint (optional)</div>
						<div class="row-desc">Endpoint URL for submitting feedback.</div>
					</div>
					<div class="row-ctrl">
						<input type="text" class="search-input" style="width: 240px;" value="${escapeHtml(feedbackEndpoint)}" placeholder="https://covexcode.com/api/feedback" onchange="runCommand('updateSetting', { key: 'covexcode.feedback.endpoint', val: this.value })">
					</div>
				</div>
			</div>
		</div>

		<!-- Log Out -->
		<div>
			<button class="btn btn-secondary" id="sign-out-btn" style="${account.signedIn ? '' : 'display:none;'}" onclick="runCommand('signOut')">Log Out</button>
		</div>
	</div>

	<!-- TAB: PLAN & USAGE -->
	<div id="tab-plan" class="tab-panel ${initialTab === 'plan' ? 'active' : ''}">
		<div class="header-title">Plan & Usage</div>

		<!-- Included Usage Card -->
		<div class="card-stack">
			<div class="row-card" style="flex-direction: column; align-items: stretch; gap: 8px;">
				<div style="display: flex; justify-content: space-between; align-items: center;">
					<span class="row-title">Included Usage</span>
					<span style="font-size: 13px; font-weight: 600; color: var(--text-title);">35%</span>
				</div>
				<div class="progress-track">
					<div class="progress-fill" style="width: 35%;"></div>
				</div>
				<div class="row-desc" style="color: var(--text-desc);">Resets Dec 16, 2026</div>
			</div>
		</div>

		<!-- Premium Card -->
		<div class="card-stack">
			<div class="row-card" style="flex-direction: column; align-items: flex-start; gap: 12px; padding: 18px;">
				<div class="row-title" style="font-size: 14.5px;">Premium</div>
				<div class="row-desc" style="color: var(--text-body);">Covexcode, Grok Bot, Grok, and X in one plan, with more coding usage.</div>
				<div>
					<button class="btn btn-secondary" onclick="runCommand('signIn')">Upgrade to Premium</button>
				</div>
			</div>
		</div>
	</div>

	<!-- TAB: AGENTS -->
	<div id="tab-agents" class="tab-panel ${initialTab === 'agents' ? 'active' : ''}">
		<div class="header-title">Agents</div>

		<!-- Wait for MCP Authentication & Sync Skills -->
		<div class="card-stack">
			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Wait for MCP Authentication</div>
					<div class="row-desc">Wait indefinitely to authenticate when prompted. When off, skip authentication prompts after 30 seconds.</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox" ${waitForMcpAuth ? 'checked' : ''} onchange="runCommand('updateSetting', { key: 'covexcode.waitForMcpAuth', val: this.checked })">
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Sync Skills for Cloud Agents</div>
					<div class="row-desc">Covexcode syncs your local skills so they can be used with Cloud Agents. Turn this off to disable syncing.</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox" ${syncSkillsForCloud ? 'checked' : ''} onchange="runCommand('updateSetting', { key: 'covexcode.syncSkillsForCloud', val: this.checked })">
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>
		</div>

		<!-- Conversation Section -->
		<div class="section-group">
			<div class="section-header-label">Conversation</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Text Size</div>
						<div class="row-desc">Adjust the conversation text size</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown">
							<option selected>Default</option>
							<option>Small</option>
							<option>Large</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Submit with ⌘ + Enter</div>
						<div class="row-desc">⌘Enter submits chat, Enter inserts a newline, and primary actions move to ⌥⌘Enter</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Default Model</div>
						<div class="row-desc">What model new agents use by default</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown">
							<option selected>Covexcode Default</option>
							<option>DeepSeek Flash</option>
							<option>Grok 4.7</option>
							<option>Claude 3.5 Sonnet</option>
							<option>GPT-4o</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">New Messages</div>
						<div class="row-desc">Choose the default behavior of messages sent while Agent is working</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown">
							<option selected>Queue</option>
							<option>Interrupt</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Manually Sent Messages from Queue</div>
						<div class="row-desc">Choose the default behavior of messages sent from the queue</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown">
							<option selected>Interrupt</option>
							<option>Queue</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Code Block Word Wrap</div>
						<div class="row-desc">Wrap long lines in Agent conversation code blocks</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Agent Autocomplete</div>
						<div class="row-desc">Contextual suggestions while prompting Agent</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Auto-Approve Mode Transitions</div>
						<div class="row-desc">Allow agent to switch to modes like Plan or Debug without asking. When off, Covexcode asks first, but skips if unanswered within 15 seconds.</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>

		<!-- Execution and Approvals Section -->
		<div class="section-group">
			<div class="section-header-label">Execution and Approvals</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Run Mode</div>
						<div class="row-desc">Choose how Agents run tools like command execution, MCP, and file writes.<br><br>Many commands will run automatically inside the sandbox, and a classifier will run for the actions that cannot run in the sandbox. Allowlists are still respected.<br><br><span class="link-span">Learn more</span></div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown" onchange="runCommand('updatePermissionMode', { mode: this.value })">
							<option value="auto" ${currentPermMode === 'auto' ? 'selected' : ''}>Auto-Review (with Sandbox)</option>
							<option value="manual" ${currentPermMode === 'manual' ? 'selected' : ''}>Ask Every Time</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Read Access</div>
						<div class="row-desc">Control whether agents can read files outside the workspace without approval</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown">
							<option selected>System</option>
							<option>Ask</option>
							<option>Block</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">File-Deletion Protection</div>
						<div class="row-desc">Prevent Agent from deleting files automatically</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">External-File Protection</div>
						<div class="row-desc">Prevent Agent from creating or modifying files outside of the workspace automatically</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card" style="flex-direction: column; align-items: stretch; gap: 10px;">
					<div style="display: flex; justify-content: space-between; align-items: center; cursor: pointer;" onclick="toggleAllowlist()">
						<div class="row-info">
							<div class="row-title">Allowlist Options</div>
							<div class="row-desc">Manage saved always-allowed / denied permission rules from .covexcode/permissions.json.</div>
						</div>
						<div class="row-ctrl">
							<span id="allowlist-chevron" style="cursor: pointer; color: var(--text-desc); font-size: 13px;">⌄</span>
						</div>
					</div>
					<div id="allowlist-panel" style="display: none; border-top: 1px solid var(--border-subtle); padding-top: 10px;">
						<div id="allowlist-rules-list" class="row-desc">Loading...</div>
					</div>
				</div>
			</div>
		</div>

		<!-- Applying Changes Section -->
		<div class="section-group">
			<div class="section-header-label">Applying Changes</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Inline Diffs</div>
						<div class="row-desc">Show inline diff decorations in the editor instead of only showing changes in the review panel</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Jump to Next Diff on Accept</div>
						<div class="row-desc">Automatically jump to the next diff when accepting changes with ⌘Y</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Auto Format on Agent Finish</div>
						<div class="row-desc">Automatically format files when the agent finishes</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>

		<!-- Terminal and Editing Section -->
		<div class="section-group">
			<div class="section-header-label">Terminal and Editing</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Legacy Terminal Tool</div>
						<div class="row-desc">Use the legacy terminal tool in agent mode, for use on systems with unsupported shell configurations</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Toolbar on Selection</div>
						<div class="row-desc">Show the Add to Chat button when selecting code</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Themed Diff Backgrounds</div>
						<div class="row-desc">Use themed background colors for inline code diffs</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Terminal Hint</div>
						<div class="row-desc">Show an Open worktree link in the Terminal when the Agent works in a worktree</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>

		<!-- Third-Party Imports Section -->
		<div class="section-group">
			<div class="section-header-label">Third-Party Imports</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Include Third-Party Plugins, Skills, and Other Configs</div>
						<div class="row-desc">Automatically import agent configs from other tools</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>

		<!-- Context and Tools Section -->
		<div class="section-group">
			<div class="section-header-label">Context and Tools</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Web Search Tool</div>
						<div class="row-desc">Allow Agent to search the web for relevant information</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Auto-Accept Web Search</div>
						<div class="row-desc">Skip approval dialog; Agent may run web searches automatically</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Web Fetch Tool</div>
						<div class="row-desc">Allow Agent to fetch content from URLs</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>
	</div>

	<!-- TAB: MODELS -->
	<div id="tab-models" class="tab-panel ${initialTab === 'models' ? 'active' : ''}">
		<div class="header-title">Models</div>
		<p class="row-desc" style="margin-top: -16px; margin-bottom: 20px;">Choose which models appear in the model picker</p>

		<!-- Task Models Section -->
		<div class="section-group">
			<div class="section-header-label">Task Models</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">
							Explore Subagent Model
							<svg style="width:14px;height:14px;vertical-align:middle;opacity:0.6;display:inline-block;margin-left:4px;" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
						</div>
						<div class="row-desc">Choose a model or use the cost- and availability-aware default</div>
					</div>
					<div class="row-ctrl">
						<select class="select-btn">
							<option>Default</option>
							<option>Claude Sonnet 4.6</option>
							<option>GPT-5.4</option>
							<option>DeepSeek Flash</option>
						</select>
					</div>
				</div>
			</div>
		</div>

		<!-- Projects Section -->
		<div class="section-group">
			<div class="section-header-label">Projects</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Default Project coordinator model</div>
						<div class="row-desc">The model a new Project's coordinator starts on</div>
					</div>
					<div class="row-ctrl">
						<select class="select-btn">
							<option>Default</option>
							<option>Claude Sonnet 4.6</option>
							<option>GPT-5.4</option>
						</select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Default Project worker model</div>
						<div class="row-desc">The model a coordinator's workers start on when it names none</div>
					</div>
					<div class="row-ctrl">
						<select class="select-btn">
							<option>Same as coordinator</option>
							<option>Default</option>
							<option>Claude Sonnet 4.6</option>
						</select>
					</div>
				</div>
			</div>
		</div>

		<!-- Provider, Current Model & API Key -->
		<div class="section-group">
			<div class="section-header-label">Active Configuration</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Current Model</div>
						<div class="row-desc">Model selected for Covexcode chat and inline edits</div>
					</div>
					<div class="row-ctrl">
						<select class="dropdown" id="current-model-select" onchange="runCommand('updateModel', { model: this.value })"></select>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Provider</div>
						<div class="row-desc" id="current-provider-desc">${escapeHtml(currentProvider ? `Active provider: ${currentProvider}` : 'Configure provider, endpoint, and model')}</div>
					</div>
					<div class="row-ctrl">
						<button class="btn btn-secondary" onclick="runCommand('changeProvider')">Change Provider</button>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">API Key</div>
						<div class="row-desc" id="api-key-status">${escapeHtml(maskedApiKey ? `Stored key: ${maskedApiKey}` : 'No API key stored (optional for included credits)')}</div>
					</div>
					<div class="row-ctrl" style="display:flex; gap:8px; align-items:center;">
						<input type="password" id="api-key-input" class="search-input" style="width: 180px;" placeholder="${escapeHtml(maskedApiKey || 'Enter API key')}">
						<button class="btn btn-secondary" onclick="saveApiKeyInput()">Save</button>
					</div>
				</div>
			</div>
		</div>

		<!-- Model List with Search & Refresh -->
		<div class="section-group" style="margin-top: 24px;">
			<div class="model-search-bar">
				<input type="text" placeholder="Add or search model" oninput="filterModelToggles(this.value)">
				<button class="model-refresh-btn" title="Refresh Models" onclick="runCommand('refreshModels')">
					<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/></svg>
				</button>
			</div>

			<div id="model-list-container" class="card-stack" style="background:#181818; border: 1px solid var(--border-subtle); border-radius: 8px; overflow: hidden; gap: 0;"></div>
		</div>
	</div>

	<!-- TAB: VOICE -->
	<div id="tab-voice" class="tab-panel ${initialTab === 'voice' ? 'active' : ''}">
		<div class="header-title">Voice</div>

		<div class="card-stack">
			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Agent Voice</div>
					<div class="row-desc">Default voice for voice chats. Changing the voice plays a short sample.</div>
				</div>
				<div class="row-ctrl" style="display:flex; align-items:center; gap:8px;">
					<select class="select-btn">
						<option>Ara</option>
						<option>Alloy</option>
						<option>Echo</option>
						<option>Fable</option>
						<option>Onyx</option>
						<option>Nova</option>
						<option>Shimmer</option>
					</select>
					<button class="model-refresh-btn" title="Play Voice Sample" style="padding:4px;">
						<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
					</button>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Speed</div>
					<div class="row-desc">How quickly the voice speaks in voice chats.</div>
				</div>
				<div class="row-ctrl">
					<select class="select-btn">
						<option>0.75x</option>
						<option selected>1x</option>
						<option>1.25x</option>
						<option>1.5x</option>
					</select>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Language</div>
					<div class="row-desc">Language used in voice chats.</div>
				</div>
				<div class="row-ctrl">
					<select class="select-btn">
						<option selected>Auto-detect</option>
						<option>English</option>
						<option>Spanish</option>
						<option>French</option>
						<option>German</option>
						<option>Japanese</option>
						<option>Chinese</option>
					</select>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Microphone</div>
					<div class="row-desc">Microphone used in voice chats.</div>
				</div>
				<div class="row-ctrl">
					<select class="select-btn">
						<option selected>System Default</option>
						<option>Built-in Microphone</option>
					</select>
				</div>
			</div>

			<div class="row-card" style="flex-direction:column; align-items:flex-start;">
				<div class="row-info" style="width:100%;">
					<div class="row-title">Submit Keywords</div>
					<div class="row-desc">Words that send your prompt while you dictate. Voice chats ignore them.</div>
				</div>
				<div class="chip-container" style="width:100%;">
					<span class="chip">
						submit
						<span class="chip-remove" onclick="this.parentElement.remove()">×</span>
					</span>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Status chimes</div>
					<div class="row-desc">Play subtle tones when a task is sent, a result arrives after silence, the agent needs a decision, or an error occurs.</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox" checked>
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>
		</div>
	</div>

	<!-- TAB: CLOUD AGENTS -->
	<div id="tab-cloud-agents" class="tab-panel ${initialTab === 'cloud-agents' ? 'active' : ''}">
		<div class="header-title">Cloud Agents</div>
		<p class="row-desc" style="margin-top: -16px; margin-bottom: 20px;">Manage cloud-hosted autonomous background agents and environments.</p>

		<div class="card-stack">
			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Enable Cloud Agents</div>
					<div class="row-desc">Allow running complex multi-step coding workflows in managed cloud sandboxes</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox" checked>
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Max Concurrent Cloud Tasks</div>
					<div class="row-desc">Maximum number of parallel cloud subagents allowed per workspace</div>
				</div>
				<div class="row-ctrl">
					<select class="select-btn">
						<option selected>3 (Default)</option>
						<option>5</option>
						<option>10</option>
					</select>
				</div>
			</div>
		</div>
	</div>

	<!-- TAB: SOURCE CONTROL -->
	<div id="tab-source-control" class="tab-panel ${initialTab === 'source-control' ? 'active' : ''}">
		<div class="header-title">Source Control</div>
		<p class="row-desc" style="margin-top: -16px; margin-bottom: 20px;">Configure Git and version control behaviors during agent executions.</p>

		<div class="card-stack">
			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Auto-Stage Agent Changes</div>
					<div class="row-desc">Automatically stage changes in git when an agent completes a task</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox">
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>

			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Generate Commit Messages</div>
					<div class="row-desc">Use Covexcode to generate semantic git commit messages automatically</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox" checked>
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>
		</div>
	</div>

	<!-- TAB: CUSTOMIZE (PLUGINS & EXTENSIONS) -->
	<div id="tab-customize" class="tab-panel ${initialTab === 'customize' ? 'active' : ''}">
		<div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 6px;">
			<div class="model-search-bar" style="flex: 1; margin-bottom: 0;">
				<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="opacity: 0.6; margin-right: 4px;"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
				<input type="text" placeholder="Search Plugins, Skills, MCPs...">
			</div>
			<button class="btn btn-primary" style="background:#f0f0f0; color:#121212; border-radius:18px; padding:7px 16px; font-weight:500; font-size:12.5px; border:none;" onclick="runCommand('openCustomizations')">
				Browse Marketplace
			</button>
		</div>

		<div class="filter-pills-row">
			<div class="filter-pill-dropdown">
				<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
				<span>All</span>
				<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
			</div>
			<div class="filter-divider"></div>
			<div class="filter-pill active">Plugins</div>
			<div class="filter-pill">MCPs</div>
			<div class="filter-pill">Skills</div>
			<div class="filter-pill">Subagents</div>
			<div class="filter-pill">Rules</div>
			<div class="filter-pill">Commands</div>
			<div class="filter-pill">Hooks</div>
		</div>

		<div class="empty-state-card">
			<div class="empty-state-title">Extend Covexcode with Plugins</div>
			<div class="empty-state-desc">Plugins bundle rules, skills, subagents, commands, MCP servers, and hooks into one installable package.</div>
			<div class="empty-state-actions">
				<button class="btn btn-primary" style="background:#f0f0f0; color:#121212; border-radius:6px; padding:6px 14px; font-size:12.5px; border:none;" onclick="runCommand('openCustomizations')">
					+ Add
				</button>
				<button class="btn btn-secondary" style="border-radius:6px; padding:6px 14px; font-size:12.5px;" onclick="runCommand('openCustomizations')">
					Documentation
				</button>
			</div>
		</div>
	</div>

	<!-- TAB: BROWSER & NETWORK -->
	<div id="tab-browser-network" class="tab-panel ${initialTab === 'browser-network' ? 'active' : ''}">
		<div class="header-title">Browser & Network</div>
		<p class="row-desc" style="margin-top: -16px; margin-bottom: 20px;">Configure proxy settings, internal network routing, and web browser integration.</p>

		<div class="card-stack">
			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Integrated Browser Preview</div>
					<div class="row-desc">Allow Covexcode to preview localhost web applications in an integrated tab</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox" ${openLocalhostLinks ? 'checked' : ''} onchange="runCommand('updateSetting', { key: 'workbench.browser.openLocalhostLinks', val: this.checked })">
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>
		</div>
	</div>

	<!-- TAB: CODE INTELLIGENCE -->
	<div id="tab-code-intelligence" class="tab-panel ${initialTab === 'code-intelligence' ? 'active' : ''}">
		<div class="header-title">Code Intelligence</div>

		<!-- Tab Section -->
		<div class="section-group">
			<div class="section-header-label">Tab</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Covexcode Tab</div>
						<div class="row-desc">Context-aware, multi-line suggestions around your cursor based on recent edits</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" ${inlineEnabled ? 'checked' : ''} onchange="runCommand('updateSetting', { key: 'covexcode.inlineCompletionEnabled', val: this.checked })">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">
							Partial Accepts
							<svg style="width:14px;height:14px;vertical-align:middle;opacity:0.6;display:inline-block;margin-left:4px;" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
						</div>
						<div class="row-desc">Accept the next word of a suggestion via ⌘→</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Suggestions While Commenting</div>
						<div class="row-desc">Allow Tab to trigger while in a comment region</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Whitespace-Only Suggestions</div>
						<div class="row-desc">Suggest edits like new lines and indentation that modify whitespace only</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Imports</div>
						<div class="row-desc">Automatically import necessary modules for TypeScript</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Auto Import for Python <span class="tag-pill pro" style="font-size:10px; padding:1px 5px; margin-left:4px;">BETA</span></div>
						<div class="row-desc">Enable auto import for Python. This is a beta feature.</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Ignored Files</div>
						<div class="row-desc">Glob patterns for files where Covexcode Tab will not suggest</div>
					</div>
					<div class="row-ctrl">
						<input type="text" placeholder="e.g., *.md, **/generated/" class="search-input" style="width: 190px;">
					</div>
				</div>
			</div>
		</div>

		<!-- Codebase Section -->
		<div class="section-group">
			<div class="section-header-label">Codebase</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Ignore Files in .covexcodeignore</div>
						<div class="row-desc">Files to exclude from indexing in addition to .gitignore. <a href="#" class="link-span" onclick="return false;">View included files.</a></div>
					</div>
					<div class="row-ctrl">
						<button class="btn btn-secondary">Edit</button>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Index Repositories for Instant Grep</div>
						<div class="row-desc">Automatically index repositories to speed up Grep searches. All data is stored locally.</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox" checked>
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>

		<!-- Ignore Files Section -->
		<div class="section-group">
			<div class="section-header-label">Ignore Files</div>
			<div class="card-stack">
				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Hierarchical Covexcode Ignore</div>
						<div class="row-desc">Apply .covexcodeignore files to all subdirectories. Changing this setting requires restarting Covexcode.</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>

				<div class="row-card">
					<div class="row-info">
						<div class="row-title">Ignore Symlinks in Covexcode Ignore Search</div>
						<div class="row-desc">Use with caution. Skip symlinks during .covexcodeignore file discovery. Enable only when all .covexcodeignore files are reachable without symlinks. Changing this setting requires restarting Covexcode.</div>
					</div>
					<div class="row-ctrl">
						<label class="switch">
							<input type="checkbox">
							<span class="switch-slider"></span>
						</label>
					</div>
				</div>
			</div>
		</div>
	</div>

	<!-- TAB: BETA -->
	<div id="tab-beta" class="tab-panel ${initialTab === 'beta' ? 'active' : ''}">
		<div class="header-title">Beta</div>
		<p class="row-desc" style="margin-top: -16px; margin-bottom: 20px;">Experimental features and capabilities currently in preview testing.</p>

		<div class="card-stack">
			<div class="row-card">
				<div class="row-info">
					<div class="row-title">Fast Apply Mode</div>
					<div class="row-desc">Experimental multi-hunk speculative applying mechanism</div>
				</div>
				<div class="row-ctrl">
					<label class="switch">
						<input type="checkbox" checked>
						<span class="switch-slider"></span>
					</label>
				</div>
			</div>
		</div>
	</div>

</div>

<script>
	const vscode = acquireVsCodeApi();
	const MODELS = ${modelsJson};
	let activeModel = ${JSON.stringify(currentModel)};
	let activeProvider = ${JSON.stringify(currentProvider)};
	let activeMaskedKey = ${JSON.stringify(maskedApiKey)};
	let allowlistExpanded = false;

	function escapeHtmlClient(str) {
		return String(str ?? '')
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	function runCommand(command, payload) {
		vscode.postMessage({ command, payload });
	}

	function switchTab(tabId) {
		document.querySelectorAll('.nav-item').forEach(el => {
			if (el.getAttribute('data-tab') === tabId) {
				el.classList.add('active');
			} else {
				el.classList.remove('active');
			}
		});
		document.querySelectorAll('.tab-panel').forEach(el => el.classList.remove('active'));
		
		const targetPanel = document.getElementById('tab-' + tabId);
		if (targetPanel) {
			targetPanel.classList.add('active');
		}
	}

	function selectLayout(mode) {
		document.querySelectorAll('.layout-box').forEach(el => el.classList.remove('selected'));
		if (event?.currentTarget) {
			event.currentTarget.classList.add('selected');
		}
	}

	function updateDensity(density) {
		runCommand('updateConversationDensity', { density });
	}

	function toggleFeedbackEnabled(enabled) {
		runCommand('updateSetting', { key: 'covexcode.feedback.enabled', val: enabled });
		const row = document.getElementById('feedback-endpoint-row');
		if (row) {
			row.style.display = enabled ? '' : 'none';
		}
	}

	function saveApiKeyInput() {
		const input = document.getElementById('api-key-input');
		if (input && input.value.trim()) {
			runCommand('saveApiKey', { apiKey: input.value.trim() });
			input.value = '';
		}
	}

	function renderModels() {
		const selectEl = document.getElementById('current-model-select');
		if (selectEl) {
			selectEl.innerHTML = MODELS.map(m => {
				const selected = m.id === activeModel ? 'selected' : '';
				return '<option value="' + escapeHtmlClient(m.id) + '" ' + selected + '>' + escapeHtmlClient(m.name) + '</option>';
			}).join('');
		}

		const providerDesc = document.getElementById('current-provider-desc');
		if (providerDesc) {
			providerDesc.textContent = activeProvider
				? 'Active provider: ' + activeProvider
				: 'Configure provider, endpoint, and model';
		}

		const keyStatus = document.getElementById('api-key-status');
		const keyInput = document.getElementById('api-key-input');
		if (keyStatus) {
			keyStatus.textContent = activeMaskedKey
				? 'Stored key: ' + activeMaskedKey
				: 'No API key stored (optional for included credits)';
		}
		if (keyInput) {
			keyInput.placeholder = activeMaskedKey || 'Enter API key';
		}

		const listEl = document.getElementById('model-list-container');
		if (listEl) {
			listEl.innerHTML = MODELS.map(m => {
				const isSelected = m.id === activeModel;
				return '<div class="model-toggle-row">'
					+ '<div><span class="model-name">' + escapeHtmlClient(m.name) + '</span>'
					+ '<div class="row-desc" style="font-size:11px;">' + escapeHtmlClient(m.provider + (m.detail ? ' · ' + m.detail : '')) + '</div></div>'
					+ '<button class="btn btn-secondary" data-model-id="' + escapeHtmlClient(m.id) + '" onclick="selectModelFromList(this.getAttribute(\\'data-model-id\\'))">'
					+ (isSelected ? 'Selected' : 'Use')
					+ '</button>'
					+ '</div>';
			}).join('');
		}
	}

	function selectModelFromList(modelId) {
		activeModel = modelId;
		runCommand('updateModel', { model: modelId });
		renderModels();
	}

	function toggleAllowlist() {
		allowlistExpanded = !allowlistExpanded;
		const panel = document.getElementById('allowlist-panel');
		const chevron = document.getElementById('allowlist-chevron');
		if (panel) {
			panel.style.display = allowlistExpanded ? 'block' : 'none';
		}
		if (chevron) {
			chevron.textContent = allowlistExpanded ? '⌃' : '⌄';
		}
		if (allowlistExpanded) {
			vscode.postMessage({ type: 'getPermissionRules' });
		}
	}

	function renderPermissionRules(rules) {
		const container = document.getElementById('allowlist-rules-list');
		if (!container) {
			return;
		}
		if (!rules || rules.length === 0) {
			container.innerHTML = '<div class="row-desc">No saved permissions.</div>';
			return;
		}
		container.innerHTML = rules.map(rule => {
			const dateStr = rule.createdAt ? String(rule.createdAt).slice(0, 10) : '';
			return '<div style="display:flex; justify-content:space-between; align-items:center; padding:6px 0; border-bottom:1px solid var(--border-subtle); gap:8px;">'
				+ '<div style="font-size:12px; color:var(--text-body); overflow:hidden; text-overflow:ellipsis;">'
				+ '<strong>' + escapeHtmlClient(rule.kind) + '</strong> | '
				+ '<code>' + escapeHtmlClient(rule.pattern) + '</code> | '
				+ '<span style="color:var(--text-desc);">' + escapeHtmlClient(dateStr) + '</span>'
				+ '</div>'
				+ '<button class="btn btn-secondary" data-rule-id="' + escapeHtmlClient(rule.id) + '" onclick="revokePermissionRule(this.getAttribute(\\'data-rule-id\\'))">Revoke</button>'
				+ '</div>';
		}).join('');
	}

	function revokePermissionRule(ruleId) {
		vscode.postMessage({ type: 'revokePermissionRule', ruleId });
	}

	function filterSettings(query) {
		query = query.toLowerCase().trim();
		document.querySelectorAll('.row-card').forEach(card => {
			const text = card.textContent.toLowerCase();
			card.style.display = text.includes(query) ? '' : 'none';
		});
	}

	function filterModelToggles(query) {
		query = query.toLowerCase().trim();
		document.querySelectorAll('.model-toggle-row').forEach(row => {
			const text = row.querySelector('.model-name')?.textContent.toLowerCase() || '';
			row.style.display = text.includes(query) ? 'flex' : 'none';
		});
	}

	window.addEventListener('message', event => {
		const msg = event.data;
		switch (msg.type) {
			case 'switchTab':
				switchTab(msg.tab);
				break;
			case 'updateAccount': {
				const { email, plan, signedIn } = msg.status ?? {};
				const emailEl = document.getElementById('account-email');
				const planEl = document.getElementById('account-plan');
				const avatarEl = document.getElementById('account-avatar');
				const signInBtn = document.getElementById('sign-in-btn');
				const signOutBtn = document.getElementById('sign-out-btn');
				if (emailEl) {
					emailEl.textContent = email ?? 'Not signed in';
				}
				if (planEl) {
					planEl.textContent = plan ?? '';
				}
				if (avatarEl) {
					avatarEl.textContent = (email ? email.charAt(0) : '?').toUpperCase();
				}
				if (signInBtn) {
					signInBtn.style.display = signedIn ? 'none' : '';
				}
				if (signOutBtn) {
					signOutBtn.style.display = signedIn ? '' : 'none';
				}
				break;
			}
			case 'modelsState':
				activeModel = msg.currentModel ?? activeModel;
				activeProvider = msg.currentProvider ?? activeProvider;
				activeMaskedKey = msg.maskedApiKey ?? activeMaskedKey;
				renderModels();
				break;
			case 'permissionRules':
				renderPermissionRules(msg.rules);
				break;
		}
	});

	renderModels();
	vscode.postMessage({ type: 'ready' });
</script>

</body>
</html>`;
}

function escapeHtml(str: string | undefined | null): string {
	if (!str) {
		return '';
	}
	return String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}
