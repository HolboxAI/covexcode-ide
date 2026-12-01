/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * The Platform view's data: covexcode's local records of what this machine
 * deployed and published.
 *
 * Deliberately vscode-free, like `managerModel.ts`. The formats are owned by
 * the CLI (`src/deploy/history.rs` and `src/artifacts.rs`), so parsing is the
 * part worth unit-testing; the panel only renders the result.
 *
 * Neither file contains secrets: `Deployment` has no token field by design,
 * and `artifacts.json` is a path → { id, published_at } registry. The token
 * registries (`deploy.json`, `db.json`) are deliberately not read here.
 */

/** One finished deployment, matching covexcode's `Deployment`. */
export interface DeploymentRecord {
	date: string;
	at: number;
	project: string;
	path: string;
	provider: string;
	target: string;
	status: string;
	url?: string;
	env_keys: string[];
	detail?: string;
}

/** One published artifact, from `artifacts.json`. */
export interface ArtifactRecord {
	/** Canonical path that was published. */
	path: string;
	id: string;
	publishedAt: number;
	/** Whether the link is still inside covexcode's 48-hour window. */
	live: boolean;
}

export const ARTIFACT_EXPIRY_SECS = 48 * 60 * 60;

export type PlatformNodeKind = 'section' | 'info' | 'deployment' | 'artifact';

export interface PlatformNode {
	kind: PlatformNodeKind;
	id: string;
	label: string;
	description?: string;
	tooltip?: string;
	children?: PlatformNode[];
	/** Target of the open/copy-url commands. */
	url?: string;
	/** Target of the reveal command. */
	path?: string;
	/** Target of the copy-id command. */
	artifactId?: string;
	/** Deployment status, for the row icon. */
	status?: string;
	/** Artifact link is still inside the expiry window. */
	live?: boolean;
}

export interface PlatformInput {
	deployments: readonly DeploymentRecord[];
	artifacts: readonly ArtifactRecord[];
	/** A registry file existed but could not be read. */
	error?: string;
}

function section(id: string, label: string, children: PlatformNode[]): PlatformNode {
	return { kind: 'section', id, label, children };
}

function info(id: string, label: string, description?: string): PlatformNode {
	return { kind: 'info', id, label, description };
}

/** Last path segment, for both POSIX and Windows separators. */
export function baseName(filePath: string): string {
	const trimmed = filePath.replace(/[\\/]+$/, '');
	const parts = trimmed.split(/[\\/]/);
	return parts[parts.length - 1] || trimmed;
}

export function formatAge(secondsAgo: number): string {
	const seconds = Math.max(0, Math.floor(secondsAgo));
	if (seconds < 60) {
		return 'just now';
	}
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) {
		return `${minutes}m ago`;
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 48) {
		return `${hours}h ago`;
	}
	return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Parse `deployments.jsonl`. Bad lines are skipped rather than failing the
 * whole list — the CLI writes this file best-effort (see its module doc), so
 * one truncated line must not hide every deployment.
 */
export function parseDeployments(text: string, limit = 50): DeploymentRecord[] {
	const out: DeploymentRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		let value: unknown;
		try {
			value = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (typeof value !== 'object' || value === null) {
			continue;
		}
		const row = value as Record<string, unknown>;
		if (typeof row.project !== 'string' || typeof row.provider !== 'string' || typeof row.status !== 'string') {
			continue;
		}
		out.push({
			date: typeof row.date === 'string' ? row.date : '',
			at: typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : 0,
			project: row.project,
			path: typeof row.path === 'string' ? row.path : '',
			provider: row.provider,
			target: typeof row.target === 'string' ? row.target : '',
			status: row.status,
			...(typeof row.url === 'string' && row.url ? { url: row.url } : {}),
			env_keys: Array.isArray(row.env_keys) ? row.env_keys.filter((k): k is string => typeof k === 'string') : [],
			...(typeof row.detail === 'string' && row.detail ? { detail: row.detail } : {}),
		});
	}
	return out
		.sort((a, b) => b.at - a.at || a.project.localeCompare(b.project))
		.slice(0, Math.max(0, limit));
}

/**
 * Parse `artifacts.json`. The CLI stores a map keyed by canonical path, so
 * two publishes of the same path collapse to the newest — which is exactly
 * what it means: one link per path.
 */
export function parseArtifacts(text: string, nowSecs: number): ArtifactRecord[] {
	if (!text.trim()) {
		return [];
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error('artifacts.json is not valid JSON');
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return [];
	}
	const out: ArtifactRecord[] = [];
	for (const [artifactPath, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry !== 'object' || entry === null) {
			continue;
		}
		const row = entry as Record<string, unknown>;
		if (typeof row.id !== 'string' || typeof row.published_at !== 'number') {
			continue;
		}
		out.push({
			path: artifactPath,
			id: row.id,
			publishedAt: row.published_at,
			live: row.published_at + ARTIFACT_EXPIRY_SECS > nowSecs,
		});
	}
	return out.sort((a, b) => b.publishedAt - a.publishedAt || a.path.localeCompare(b.path));
}

export function buildPlatformSections(input: PlatformInput, nowSecs: number): PlatformNode[] {
	const sections: PlatformNode[] = [];

	const deployments = input.deployments.map((record): PlatformNode => {
		const when = record.at > 0 ? ` · ${formatAge(nowSecs - record.at)}` : record.date ? ` · ${record.date}` : '';
		const target = record.target ? ` ${record.target}` : '';
		const tooltip = [
			record.path,
			record.detail,
			record.env_keys.length > 0 ? `env: ${record.env_keys.join(', ')}` : undefined,
		].filter(Boolean).join('\n\n');
		return {
			kind: 'deployment',
			id: `deployment:${record.at}:${record.project}:${record.provider}`,
			label: record.project,
			description: `${record.status} · ${record.provider}${target}${when}`,
			...(tooltip ? { tooltip } : {}),
			...(record.url ? { url: record.url } : {}),
			...(record.path ? { path: record.path } : {}),
			status: record.status,
		};
	});
	sections.push(
		section(
			'deployments',
			'Deployments',
			deployments.length > 0 ? deployments : [info('deployments-empty', 'No deployments yet', 'Ask covexcode to deploy a project.')],
		),
	);

	const artifacts = input.artifacts.map((record): PlatformNode => ({
		kind: 'artifact',
		id: `artifact:${record.id}`,
		label: baseName(record.path),
		description: `${record.live ? 'live' : 'expired'} · published ${formatAge(nowSecs - record.publishedAt)}`,
		tooltip: `${record.path}\n\nartifact id: ${record.id}`,
		path: record.path,
		artifactId: record.id,
		live: record.live,
	}));
	sections.push(
		section(
			'published',
			'Published',
			artifacts.length > 0 ? artifacts : [info('published-empty', 'Nothing published yet', 'Ask covexcode to publish a page or artifact.')],
		),
	);

	if (input.error) {
		sections.unshift(section('problem', 'Problem', [info('problem-info', 'Some data could not be read', input.error)]));
	}
	return sections;
}
