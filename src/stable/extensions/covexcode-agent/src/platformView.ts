/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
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

export function registerPlatformView(context: vscode.ExtensionContext): PlatformViewHandle {
	const provider = new PlatformTreeProvider();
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
