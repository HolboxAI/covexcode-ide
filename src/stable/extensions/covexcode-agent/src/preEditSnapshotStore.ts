import * as fs from 'node:fs/promises';
import * as nodeFs from 'node:fs';

export interface PreEditSnapshotRecord {
	/** Relative canonical path inside workspace root */
	relativePath: string;
	/** Full filesystem path */
	fsPath: string;
	/** Base64-encoded UTF-8 or binary content before any edits occurred in the session, or undefined if file did not exist */
	contentBase64?: string;
	/** Whether the file existed on disk before the first edit */
	existedBefore: boolean;
	/** Timestamp when snapshot was captured */
	capturedAt: number;
}

export interface PreEditSnapshotStoreHost {
	getWorkspaceRoots(): readonly string[];
	getWorkspaceState<T>(key: string): T | undefined;
	updateWorkspaceState(key: string, value: unknown): Promise<void>;
}

const PRE_EDIT_SNAPSHOT_PREFIX = 'covexcode.preEditSnapshots.';
/** Persisted snapshots are for rollback, not archival: cap a single file at 1 MiB. */
const MAX_SNAPSHOT_FILE_BYTES = 1024 * 1024;

/**
 * Manages persistent pre-edit snapshots for a sessionResource (or sessionId).
 *
 * Requirements:
 * 1. Must be taken BEFORE the first edit to a file.
 * 2. Kept completely separate from the Review Bar's `accepted` record.
 * 3. Persisted in workspaceState (survives window reload, session recycle, and mode switches).
 */
export class PreEditSnapshotStore {
	private readonly memoryCache = new Map<string, Map<string, PreEditSnapshotRecord>>();

	constructor(private readonly host: PreEditSnapshotStoreHost) {}

	private storageKey(sessionResource: string): string {
		return `${PRE_EDIT_SNAPSHOT_PREFIX}${sessionResource}`;
	}

	private getMapForResource(sessionResource: string): Map<string, PreEditSnapshotRecord> {
		let map = this.memoryCache.get(sessionResource);
		if (!map) {
			map = new Map<string, PreEditSnapshotRecord>();
			const raw = this.host.getWorkspaceState<Record<string, PreEditSnapshotRecord>>(this.storageKey(sessionResource));
			if (raw && typeof raw === 'object') {
				for (const [k, v] of Object.entries(raw)) {
					map.set(k, v);
				}
			}
			this.memoryCache.set(sessionResource, map);
		}
		return map;
	}

	private async saveMapForResource(sessionResource: string, map: Map<string, PreEditSnapshotRecord>): Promise<void> {
		const obj: Record<string, PreEditSnapshotRecord> = {};
		for (const [k, v] of map.entries()) {
			obj[k] = v;
		}
		await this.host.updateWorkspaceState(this.storageKey(sessionResource), obj);
	}

	/**
	 * Captures pre-edit snapshot if not already captured for this file in this sessionResource.
	 * Must be called before an edit/write is allowed or executed.
	 */
	async captureIfNeeded(sessionResource: string, fsPath: string, relativePath: string): Promise<boolean> {
		const map = this.getMapForResource(sessionResource);
		if (map.has(relativePath)) {
			return false;
		}

		let existedBefore = false;
		let contentBase64: string | undefined = undefined;

		try {
			if (nodeFs.existsSync(fsPath)) {
				existedBefore = true;
				const stat = await fs.stat(fsPath);
				// A huge file must not bloat workspaceState. The sidecar rollback still
				// runs; for oversized files the snapshot fallback simply has no content
				// to restore, so the file is left as the rollback left it.
				if (stat.size <= MAX_SNAPSHOT_FILE_BYTES) {
					const bytes = await fs.readFile(fsPath);
					contentBase64 = bytes.toString('base64');
				}
			}
		} catch {
			existedBefore = false;
			contentBase64 = undefined;
		}

		const record: PreEditSnapshotRecord = {
			relativePath,
			fsPath,
			contentBase64,
			existedBefore,
			capturedAt: Date.now(),
		};

		map.set(relativePath, record);
		await this.saveMapForResource(sessionResource, map);
		return true;
	}

	getSnapshot(sessionResource: string, relativePath: string): PreEditSnapshotRecord | undefined {
		const map = this.getMapForResource(sessionResource);
		return map.get(relativePath);
	}

	getAllSnapshots(sessionResource: string): readonly PreEditSnapshotRecord[] {
		const map = this.getMapForResource(sessionResource);
		return Array.from(map.values());
	}

	async clear(sessionResource: string): Promise<void> {
		this.memoryCache.delete(sessionResource);
		await this.host.updateWorkspaceState(this.storageKey(sessionResource), undefined);
	}
}
