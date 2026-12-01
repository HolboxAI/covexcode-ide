/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AcpClient, MultiAgentCapabilities } from './acpClient';
import { currentAgentStateDir } from './agent/stateDir';
import {
	buildPlatformSections,
	parseArtifacts,
	parseDeployments,
	type ArtifactRecord,
	type DeploymentRecord,
	type PlatformNode,
} from './platformModel';

export const PLATFORM_VIEW_ID = 'covexcode.platform.view';

/** The registries change only when the agent runs a deploy/publish tool. */
const POLL_MS = 10_000;

export interface PlatformViewHandle {
	refresh: () => void;
}

export interface PlatformViewDeps {
	getClient: () => AcpClient | undefined;
	getCwd: () => string | undefined;
	getCapabilities: () => MultiAgentCapabilities;
}

export function registerPlatformView(context: vscode.ExtensionContext, deps: PlatformViewDeps): PlatformViewHandle {
	const provider = new PlatformTreeProvider(deps);
	const view = vscode.window.createTreeView(PLATFORM_VIEW_ID, {
		treeDataProvider: provider,
		showCollapseAll: true,
	});

	let timer: ReturnType<typeof setInterval> | undefined;
	const stopPolling = (): void => {
		if (timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
	};
	const startPolling = (): void => {
		stopPolling();
		timer = setInterval(() => provider.refresh(), POLL_MS);
	};
	const visibility = view.onDidChangeVisibility(event => {
		if (event.visible) {
			startPolling();
			provider.refresh();
		} else {
			stopPolling();
		}
	});

	const refresh = (): void => {
		void provider.refresh();
	};
	context.subscriptions.push(
		view,
		visibility,
		{ dispose: stopPolling },
		{ dispose: () => provider.dispose() },
		vscode.commands.registerCommand('covexcode.platform.refresh', refresh),
		vscode.commands.registerCommand('covexcode.platform.openUrl', (node?: PlatformNode) => openUrl(node)),
		vscode.commands.registerCommand('covexcode.platform.copyUrl', (node?: PlatformNode) => copyUrl(node)),
		vscode.commands.registerCommand('covexcode.platform.revealPath', (node?: PlatformNode) => revealPath(node)),
		vscode.commands.registerCommand('covexcode.platform.copyArtifactId', (node?: PlatformNode) => copyArtifactId(node)),
		vscode.commands.registerCommand('covexcode.platform.actions', () => provider.showActions()),
	);

	provider.refresh();
	if (view.visible) {
		startPolling();
	}
	return { refresh };
}

class PlatformTreeProvider implements vscode.TreeDataProvider<PlatformNode> {
	private readonly changed = new vscode.EventEmitter<PlatformNode | undefined>();
	readonly onDidChangeTreeData = this.changed.event;

	private roots: PlatformNode[] = [];
	private loading = false;
	private disposed = false;

	constructor(private readonly deps: PlatformViewDeps) {}

	dispose(): void {
		this.disposed = true;
		this.changed.dispose();
	}

	getChildren(element?: PlatformNode): PlatformNode[] {
		return element ? (element.children ?? []) : this.roots;
	}

	getTreeItem(node: PlatformNode): vscode.TreeItem {
		const collapsible = node.children && node.children.length > 0
			? vscode.TreeItemCollapsibleState.Expanded
			: vscode.TreeItemCollapsibleState.None;
		const item = new vscode.TreeItem(node.label, collapsible);
		item.id = node.id;
		item.description = node.description;
		item.tooltip = node.tooltip;

		switch (node.kind) {
			case 'section':
				item.iconPath = new vscode.ThemeIcon('list-unordered');
				item.contextValue = 'section';
				break;
			case 'deployment':
				item.iconPath = new vscode.ThemeIcon(recordSucceeded(node.status ?? '') ? 'rocket' : 'error');
				item.contextValue = `deployment-${recordSucceeded(node.status ?? '') ? 'success' : 'failed'}`;
				if (node.url) {
					item.command = { command: 'covexcode.platform.openUrl', title: 'Open Deployment', arguments: [node] };
				} else if (node.path) {
					item.command = { command: 'covexcode.platform.revealPath', title: 'Reveal Project', arguments: [node] };
				}
				break;
			case 'artifact':
				item.iconPath = new vscode.ThemeIcon(node.live ? 'globe' : 'clock');
				item.contextValue = `artifact-${node.live ? 'live' : 'expired'}`;
				break;
			default:
				item.iconPath = new vscode.ThemeIcon('info');
				item.contextValue = 'info';
				break;
		}
		return item;
	}

	async refresh(): Promise<void> {
		if (this.loading || this.disposed) {
			return;
		}
		this.loading = true;
		try {
			const dir = currentAgentStateDir();
			const nowSecs = Math.floor(Date.now() / 1000);
			let deployments: DeploymentRecord[] = [];
			let artifacts: ArtifactRecord[] = [];
			let error: string | undefined;

			const deploymentsFile = path.join(dir, 'deployments.jsonl');
			const artifactsFile = path.join(dir, 'artifacts.json');

			try {
				deployments = parseDeployments(await fs.promises.readFile(deploymentsFile, 'utf8'));
			} catch (err) {
				if (!isMissing(err)) {
					error = `deployments.jsonl: ${describeError(err)}`;
				}
			}
			try {
				artifacts = parseArtifacts(await fs.promises.readFile(artifactsFile, 'utf8'), nowSecs);
			} catch (err) {
				if (!isMissing(err)) {
					error = error ? `${error}\nartifacts.json: ${describeError(err)}` : `artifacts.json: ${describeError(err)}`;
				}
			}

			if (this.disposed) {
				return;
			}
			this.roots = buildPlatformSections({ deployments, artifacts, ...(error ? { error } : {}) }, nowSecs);
			this.changed.fire(undefined);
		} finally {
			this.loading = false;
		}
	}

	async showActions(): Promise<void> {
		const client = this.deps.getClient();
		const cwd = this.deps.getCwd();
		if (!client || !cwd) {
			void vscode.window.showInformationMessage('Start a covexcode chat first, then use the Platform actions.');
			return;
		}
		if (!this.deps.getCapabilities().platformActions) {
			void vscode.window.showInformationMessage(
				'Update covexcode to use deploy, publish, database and auth actions from this panel.',
			);
			return;
		}
		type Action = 'deploy' | 'publish' | 'backend' | 'db' | 'auth';
		const pick = await vscode.window.showQuickPick(
			[
				{ label: 'Deploy project…', description: 'vercel or netlify', action: 'deploy' as Action },
				{ label: 'Publish current workspace…', description: 'a static page or artifact', action: 'publish' as Action },
				{ label: 'Deploy backend…', description: 'the project at the workspace root', action: 'backend' as Action },
				{ label: 'Query database…', description: 'run one SQL statement', action: 'db' as Action },
				{ label: 'Enable auth…', description: 'sign-up / sign-in for the published project', action: 'auth' as Action },
			],
			{ placeHolder: 'Platform action' },
		);
		if (!pick) {
			return;
		}
		switch (pick.action) {
			case 'deploy': {
				const target = await vscode.window.showQuickPick(
					[
						{ label: 'Vercel — Preview', provider: 'vercel', production: false },
						{ label: 'Vercel — Production', provider: 'vercel', production: true },
						{ label: 'Netlify — Preview', provider: 'netlify', production: false },
					],
					{ placeHolder: 'Deploy target' },
				);
				if (target) {
					await this.runAction('Deploy project', 'deploy_project', {
						provider: target.provider,
						production: target.production,
					});
				}
				return;
			}
			case 'publish': {
				const target = await vscode.window.showInputBox({
					prompt: 'Path to publish, relative to the workspace',
					value: '.',
				});
				if (target !== undefined) {
					await this.runAction('Publish workspace', 'publish_artifact', { path: target.trim() || '.' });
				}
				return;
			}
			case 'backend': {
				const target = await vscode.window.showInputBox({
					prompt: 'Backend project path, relative to the workspace',
					value: '.',
				});
				if (target !== undefined) {
					await this.runAction('Deploy backend', 'deploy_backend', { path: target.trim() || '.' });
				}
				return;
			}
			case 'db': {
				const sql = await vscode.window.showInputBox({
					prompt: 'SQL statement to run against this project’s database',
					placeHolder: 'select count(*) from users',
				});
				if (sql?.trim()) {
					await this.runAction('Query database', 'db_query', { path: '.', sql: sql.trim() });
				}
				return;
			}
			case 'auth':
				await this.runAction('Enable auth', 'enable_auth', { path: '.' });
				return;
		}
	}

	private async runAction(label: string, tool: string, args: Record<string, unknown>): Promise<void> {
		const client = this.deps.getClient();
		const cwd = this.deps.getCwd();
		if (!client || !cwd) {
			return;
		}
		const confirmed = await vscode.window.showWarningMessage(
			`${label}? This runs through covexcode in this workspace.`,
			{ modal: true },
			'Run',
		);
		if (confirmed !== 'Run') {
			return;
		}
		try {
			const result = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: `covexcode: ${label}`, cancellable: false },
				() => client.invokePlatformTool(cwd, tool, args),
			);
			await this.refresh();
			const choice = await vscode.window.showInformationMessage(
				result.display || `${label} finished.`,
				'Show details',
			);
			if (choice === 'Show details') {
				const document = await vscode.workspace.openTextDocument({
					content: result.content || result.display,
					language: 'markdown',
				});
				await vscode.window.showTextDocument(document, { preview: true });
			}
		} catch (error) {
			void vscode.window.showErrorMessage(`covexcode: ${label} failed — ${describeError(error)}`);
		}
	}
}

function recordSucceeded(status: string): boolean {
	return /^(success|succeeded|ok|deployed)$/i.test(status.trim());
}

function isMissing(error: unknown): boolean {
	return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT';
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function openUrl(node?: PlatformNode): Promise<void> {
	if (!node?.url || !/^https?:\/\//i.test(node.url)) {
		void vscode.window.showInformationMessage('This deployment has no URL to open.');
		return;
	}
	await vscode.env.openExternal(vscode.Uri.parse(node.url));
}

async function copyUrl(node?: PlatformNode): Promise<void> {
	if (!node?.url) {
		return;
	}
	await vscode.env.clipboard.writeText(node.url);
	void vscode.window.showInformationMessage('Deployment URL copied.');
}

async function revealPath(node?: PlatformNode): Promise<void> {
	if (!node?.path) {
		return;
	}
	if (!fs.existsSync(node.path)) {
		void vscode.window.showInformationMessage('That path no longer exists on disk.');
		return;
	}
	await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(node.path));
}

async function copyArtifactId(node?: PlatformNode): Promise<void> {
	if (!node?.artifactId) {
		return;
	}
	await vscode.env.clipboard.writeText(node.artifactId);
	void vscode.window.showInformationMessage(`Artifact id copied: ${node.artifactId}`);
}
