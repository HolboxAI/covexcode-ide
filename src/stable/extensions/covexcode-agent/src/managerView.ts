/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { AcpClient, AgentDefinitionView, MailboxMessage, MultiAgentCapabilities, TaskView, TeammateView } from './acpClient';
import type { AgentActivityTracker } from './agentActivity';
import { buildManagerSections, type ManagerNode } from './managerModel';

export const MANAGER_VIEW_ID = 'covexcode.manager.view';

/** How often the persisted registries are re-read while the view is visible. */
const POLL_MS = 5_000;

export interface ManagerViewDeps {
	getClient: () => AcpClient | undefined;
	getCwd: () => string | undefined;
	getCapabilities: () => MultiAgentCapabilities;
	getTracker: () => AgentActivityTracker;
}

export interface ManagerViewHandle {
	refresh: () => void;
}

export function registerManagerView(context: vscode.ExtensionContext, deps: ManagerViewDeps): ManagerViewHandle {
	const provider = new ManagerTreeProvider(deps);
	const view = vscode.window.createTreeView(MANAGER_VIEW_ID, {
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
		vscode.commands.registerCommand('covexcode.manager.refresh', refresh),
		vscode.commands.registerCommand('covexcode.manager.showReport', (node?: ManagerNode) => provider.showReport(node)),
		vscode.commands.registerCommand('covexcode.manager.stopTeammate', (node?: ManagerNode) => provider.stopTeammate(node)),
		vscode.commands.registerCommand('covexcode.manager.retryTeammate', (node?: ManagerNode) => provider.retryTeammate(node)),
		vscode.commands.registerCommand('covexcode.manager.teammateActions', (node?: ManagerNode) => provider.teammateActions(node)),
	);

	provider.refresh();
	if (view.visible) {
		startPolling();
	}
	return { refresh };
}

class ManagerTreeProvider implements vscode.TreeDataProvider<ManagerNode> {
	private readonly changed = new vscode.EventEmitter<ManagerNode | undefined>();
	readonly onDidChangeTreeData = this.changed.event;

	private roots: ManagerNode[] = [];
	private loading = false;
	private disposed = false;

	constructor(private readonly deps: ManagerViewDeps) {}

	dispose(): void {
		this.disposed = true;
		this.changed.dispose();
	}

	getChildren(element?: ManagerNode): ManagerNode[] {
		if (!element) {
			return this.roots;
		}
		return element.children ?? [];
	}

	getTreeItem(node: ManagerNode): vscode.TreeItem {
		const collapsible = node.children && node.children.length > 0
			? vscode.TreeItemCollapsibleState.Expanded
			: vscode.TreeItemCollapsibleState.None;
		const item = new vscode.TreeItem(node.label, collapsible);
		item.id = node.id;
		item.description = node.description;
		item.tooltip = node.tooltip;
		item.contextValue = node.kind;
		switch (node.kind) {
			case 'section':
				item.iconPath = new vscode.ThemeIcon('list-unordered');
				break;
			case 'running':
				item.iconPath = new vscode.ThemeIcon('sync~spin');
				break;
			case 'teammate': {
				const state = node.teammateState ?? 'stopped';
				item.iconPath = new vscode.ThemeIcon(
					state === 'running' ? 'sync~spin'
						: state === 'finished' ? 'pass'
							: state === 'interrupted' ? 'warning'
								: 'circle-slash',
				);
				item.contextValue = `teammate-${state}`;
				item.command = {
					command: 'covexcode.manager.teammateActions',
					title: 'Teammate Actions',
					arguments: [node],
				};
				break;
			}
			case 'task':
				item.iconPath = new vscode.ThemeIcon(
					node.taskStatus === 'done' ? 'pass'
						: node.taskStatus === 'in_progress' ? 'sync~spin'
							: 'circle-outline',
				);
				break;
			case 'agent':
				item.iconPath = new vscode.ThemeIcon('person');
				break;
			case 'message':
				item.iconPath = new vscode.ThemeIcon('mail');
				break;
			default:
				item.iconPath = new vscode.ThemeIcon('info');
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
			const client = this.deps.getClient();
			const cwd = this.deps.getCwd();
			const capabilities = this.deps.getCapabilities();
			let teammates: TeammateView[] = [];
			let tasks: TaskView[] = [];
			let agents: AgentDefinitionView[] = [];
			let messages: MailboxMessage[] = [];
			let error: string | undefined;

			if (client && cwd) {
				const settled = await Promise.allSettled([
					capabilities.teammates ? client.listTeammates(cwd) : Promise.resolve([] as TeammateView[]),
					capabilities.tasks ? client.listTasks(cwd) : Promise.resolve([] as TaskView[]),
					capabilities.subagents ? client.listAgents(cwd) : Promise.resolve([] as AgentDefinitionView[]),
					capabilities.mailbox ? client.inbox(cwd, 'lead') : Promise.resolve([] as MailboxMessage[]),
				]);
				const [teamResult, taskResult, agentResult, mailboxResult] = settled;
				if (teamResult.status === 'fulfilled') {
					teammates = teamResult.value;
				}
				if (taskResult.status === 'fulfilled') {
					tasks = taskResult.value;
				}
				if (agentResult.status === 'fulfilled') {
					agents = agentResult.value;
				}
				if (mailboxResult.status === 'fulfilled') {
					messages = mailboxResult.value;
				}
				const firstFailure = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
				if (firstFailure) {
					error = describeError(firstFailure.reason);
				}
			}

			if (this.disposed) {
				return;
			}
			this.roots = buildManagerSections({
				connected: Boolean(client && cwd),
				hint: cwd ? 'Send a chat message to start covexcode.' : 'Open a folder to use the Manager.',
				capabilities: {
					subagents: capabilities.subagents,
					teammates: capabilities.teammates,
					tasks: capabilities.tasks,
					mailbox: capabilities.mailbox,
				},
				running: this.deps.getTracker().list(),
				teammates,
				tasks,
				agents,
				messages,
				error,
			});
			this.changed.fire(undefined);
		} catch (error) {
			if (!this.disposed) {
				this.roots = buildManagerSections({
					connected: false,
					hint: describeError(error),
					capabilities: { subagents: false, teammates: false, tasks: false, mailbox: false },
					running: [],
					teammates: [],
					tasks: [],
					agents: [],
					messages: [],
				});
				this.changed.fire(undefined);
			}
		} finally {
			this.loading = false;
		}
	}

	private ready(): { client: AcpClient; cwd: string } | undefined {
		const client = this.deps.getClient();
		const cwd = this.deps.getCwd();
		if (!client || !cwd) {
			void vscode.window.showInformationMessage('Start a covexcode chat first, then reopen the Manager.');
			return undefined;
		}
		return { client, cwd };
	}

	async teammateActions(node?: ManagerNode): Promise<void> {
		if (!node?.teammateId) {
			return;
		}
		const items: { label: string; action: 'report' | 'stop' | 'retry' }[] = [];
		if (node.hasReport) {
			items.push({ label: 'Show report', action: 'report' });
		}
		items.push(node.teammateState === 'running'
			? { label: 'Stop', action: 'stop' }
			: { label: 'Retry', action: 'retry' });
		const pick = await vscode.window.showQuickPick(items, {
			placeHolder: `${node.label} — ${node.teammateState ?? 'stopped'}`,
		});
		if (!pick) {
			return;
		}
		if (pick.action === 'report') {
			await this.showReport(node);
		} else if (pick.action === 'stop') {
			await this.stopTeammate(node);
		} else {
			await this.retryTeammate(node);
		}
	}

	async showReport(node?: ManagerNode): Promise<void> {
		const id = node?.teammateId;
		const ready = this.ready();
		if (!id || !ready) {
			return;
		}
		try {
			const report = await ready.client.teammateReport(ready.cwd, id);
			if (!report.trim()) {
				void vscode.window.showInformationMessage('This teammate has no report yet.');
				return;
			}
			const document = await vscode.workspace.openTextDocument({ content: report, language: 'markdown' });
			await vscode.window.showTextDocument(document, { preview: true });
		} catch (error) {
			void vscode.window.showErrorMessage(`Could not read the report: ${describeError(error)}`);
		}
	}

	async stopTeammate(node?: ManagerNode): Promise<void> {
		const id = node?.teammateId;
		const ready = this.ready();
		if (!id || !ready) {
			return;
		}
		try {
			const summary = await ready.client.stopTeammate(ready.cwd, id);
			void vscode.window.showInformationMessage(summary || 'Teammate stopped.');
			await this.refresh();
		} catch (error) {
			void vscode.window.showErrorMessage(`Could not stop the teammate: ${describeError(error)}`);
		}
	}

	async retryTeammate(node?: ManagerNode): Promise<void> {
		const id = node?.teammateId;
		const ready = this.ready();
		if (!id || !ready) {
			return;
		}
		try {
			const started = await ready.client.retryTeammate(ready.cwd, id);
			void vscode.window.showInformationMessage(`Retried as ${started.name} (${started.id}).`);
			await this.refresh();
		} catch (error) {
			void vscode.window.showErrorMessage(`Could not retry the teammate: ${describeError(error)}`);
		}
	}
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
