/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import type { AgentDefinitionView, MailboxMessage, TaskView, TeammateView } from './acpClient';
import type { TrackedAgent } from './agentActivity';

/**
 * The Manager view's data, reduced to plain tree nodes.
 *
 * Deliberately vscode-free: the panel's grouping, state mapping and empty
 * states are the parts worth testing, and keeping them here means the tests
 * run without an extension host (same split as `agentPanels.ts`).
 */
export interface ManagerCapabilities {
	subagents: boolean;
	teammates: boolean;
	tasks: boolean;
	mailbox: boolean;
}

export type TeammateState = 'running' | 'finished' | 'stopped' | 'interrupted';

export type ManagerNodeKind =
	| 'section'
	| 'info'
	| 'running'
	| 'teammate'
	| 'task'
	| 'agent'
	| 'message';

export interface ManagerNode {
	kind: ManagerNodeKind;
	id: string;
	label: string;
	description?: string;
	tooltip?: string;
	children?: ManagerNode[];
	/** Teammate rows carry the job id so a command can act on them. */
	teammateId?: string;
	teammateState?: TeammateState;
	hasReport?: boolean;
	taskStatus?: TaskView['status'];
}

export interface ManagerInput {
	connected: boolean;
	/** Shown when `connected` is false; names the missing prerequisite. */
	hint?: string;
	capabilities: ManagerCapabilities;
	running: readonly TrackedAgent[];
	teammates: readonly TeammateView[];
	tasks: readonly TaskView[];
	agents: readonly AgentDefinitionView[];
	messages: readonly MailboxMessage[];
	/** A registry read failed; data below it is what did come back. */
	error?: string;
}

/** The persisted job's state, most-terminal first. */
export function teammateState(job: TeammateView): TeammateState {
	if (job.interrupted) {
		return 'interrupted';
	}
	if (job.running) {
		return 'running';
	}
	return job.has_report ? 'finished' : 'stopped';
}

function section(id: string, label: string, children: ManagerNode[], description?: string): ManagerNode {
	return { kind: 'section', id, label, description, children };
}

function info(id: string, label: string, description?: string): ManagerNode {
	return { kind: 'info', id, label, description };
}

function firstLine(text: string, max = 90): string {
	const line = text.trim().split(/\r?\n/, 1)[0] ?? '';
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function buildManagerSections(input: ManagerInput): ManagerNode[] {
	if (!input.connected) {
		return [
			section('status', 'Status', [
				info('not-connected', 'Not connected', input.hint ?? 'Send a chat message to start covexcode.'),
			]),
		];
	}

	const sections: ManagerNode[] = [];

	// Running is a live, window-local signal: it can be present even on an
	// agent build that predates the persisted registries.
	if (input.running.length > 0) {
		sections.push(
			section(
				'running',
				'Running now',
				input.running.map(agent => ({
					kind: 'running',
					id: `running:${agent.id}`,
					label: agent.title,
					description: agent.state === 'running' ? (agent.lastStep ?? 'running') : agent.state,
					tooltip: agent.lastStep ?? agent.outcome ?? agent.title,
				})),
				String(input.running.length),
			),
		);
	}

	if (input.capabilities.teammates) {
		sections.push(
			section(
				'teammates',
				'Teammates',
				input.teammates.length === 0
					? [info('teammates-empty', 'No teammate jobs', 'Ask for a background subagent.')]
					: input.teammates.map(job => {
						const state = teammateState(job);
						const parts = [state, `${job.elapsed_secs}s`];
						if (job.has_report) {
							parts.push('report');
						}
						if (job.remote) {
							parts.push('other process');
						}
						return {
							kind: 'teammate' as const,
							id: `teammate:${job.id}`,
							label: job.name,
							description: parts.join(' · '),
							tooltip: job.task,
							teammateId: job.id,
							teammateState: state,
							hasReport: job.has_report,
						};
					}),
				input.teammates.length > 0 ? String(input.teammates.length) : undefined,
			),
		);
	}

	if (input.capabilities.tasks) {
		sections.push(
			section(
				'tasks',
				'Tasks',
				input.tasks.length === 0
					? [info('tasks-empty', 'No tasks yet')]
					: input.tasks.map(task => {
						const parts = [task.status.replace('_', ' ')];
						if (task.owner) {
							parts.push(task.owner);
						}
						if (task.depends_on.length > 0) {
							parts.push(`after ${task.depends_on.join(', ')}`);
						}
						return {
							kind: 'task' as const,
							id: `task:${task.id}`,
							label: task.title,
							description: parts.join(' · '),
							tooltip: [task.description, task.note].filter(Boolean).join('\n\n'),
							taskStatus: task.status,
						};
					}),
				input.tasks.length > 0 ? String(input.tasks.length) : undefined,
			),
		);
	}

	if (input.capabilities.mailbox && input.messages.length > 0) {
		sections.push(
			section(
				'mailbox',
				'Inbox',
				input.messages.map(message => ({
					kind: 'message' as const,
					id: `message:${message.id}`,
					label: `${message.from}: ${firstLine(message.body)}`,
					description: message.at,
					tooltip: message.body,
				})),
				String(input.messages.length),
			),
		);
	}

	if (input.capabilities.subagents) {
		sections.push(
			section(
				'agents',
				'Agent types',
				input.agents.length === 0
					? [info('agents-empty', 'No agent definitions')]
					: input.agents.map(agent => ({
						kind: 'agent' as const,
						id: `agent:${agent.name}`,
						label: agent.name,
						description: agent.writes ? 'writes · worktree' : 'read-only',
						tooltip: [agent.description, agent.verify ? `verify: ${agent.verify}` : undefined, agent.prompt]
							.filter(Boolean)
							.join('\n\n'),
					})),
			),
		);
	}

	if (input.error) {
		sections.unshift(section('problem', 'Problem', [info('problem-info', 'Some data could not be read', input.error)]));
	}

	const registryMissing =
		!input.capabilities.subagents &&
		!input.capabilities.teammates &&
		!input.capabilities.tasks &&
		!input.capabilities.mailbox;
	if (sections.length === 0) {
		sections.push(
			section('status', 'Status', [
				registryMissing
					? info(
							'registry-missing',
							'This covexcode build has no multi-agent registry',
							'Update covexcode to see agents, tasks and teammates here.',
						)
					: info('empty', 'Nothing yet', 'No agents, tasks or teammates have been recorded for this workspace.'),
			]),
		);
	}

	return sections;
}
