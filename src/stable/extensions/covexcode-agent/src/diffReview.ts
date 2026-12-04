/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';
import type { DiffHunk, DiffHunkLine, ToolCallContent } from './acpClient';

/**
 * Per-hunk accept/reject: turning a pre-computed hunk split plus a list of
 * "keep this hunk" decisions back into the single file text covexcode should
 * write. Deliberately free of any `vscode` import -- the merge and the label
 * helpers are pure string transforms, so they test under `node --test`
 * without the extension host. The only piece that needs VS Code itself is
 * the QuickPick in `pickHunks` (extension.ts), which calls straight into
 * `applyHunkSelection`.
 */

/**
 * Splits a file's text the way covexcode's own `str::lines()` does, so the
 * reconstruction's line indices line up with the `oldNo`/`newNo` covexcode
 * stamped on every hunk line: split on `\n`, drop the trailing empty string
 * a final newline leaves behind, and treat empty input as zero lines.
 */
function splitLines(text: string): string[] {
	if (text === '') {
		return [];
	}
	const lines = text.split('\n');
	if (lines[lines.length - 1] === '') {
		lines.pop();
	}
	return lines;
}

/**
 * The new-file text with `accepted[i]` applied for every hunk `hunks[i]`.
 *
 * Reconstructs from the full `newText` (the "accept everything" outcome) by
 * walking the hunks in order and swapping each rejected hunk's new-side
 * lines (context + additions, the lines carrying a `newNo`) for its old-side
 * lines (context + removals, the lines carrying an `oldNo`). The hunks
 * already carry both sides, so the original `oldText` is not needed: the
 * removed lines a rejected hunk reverts to are right there on the hunk.
 *
 * Hunks are non-overlapping and sorted, so each one covers a contiguous run
 * of new-file line numbers; the unchanged text between two hunks is read
 * straight out of `newText` (identical to `oldText` there). A hunk with no
 * new-side lines -- only possible when the whole file is being deleted, so
 * there is no context left to anchor it -- sits at whatever line the walk
 * has reached, which for an empty `newText` is position zero.
 */
export function applyHunkSelection(newText: string, hunks: DiffHunk[], accepted: boolean[]): string {
	const newLines = splitLines(newText);
	const result: string[] = [];
	let cursor = 0; // index into `newLines` of the first line not yet emitted

	for (let i = 0; i < hunks.length; i++) {
		const hunk = hunks[i];
		const newSide = hunk.lines.filter(line => line.newNo !== undefined);
		const oldSide = hunk.lines.filter(line => line.oldNo !== undefined).map(line => line.text);

		// First new-side line's number, 0-based. A zero-width hunk (pure
		// removal with no context) starts wherever the walk currently is.
		let start = cursor;
		if (newSide.length > 0) {
			start = newSide[0].newNo! - 1;
			if (start < cursor) {
				start = cursor;
			}
		}

		for (let j = cursor; j < start; j++) {
			result.push(newLines[j]);
		}

		if (accepted[i]) {
			for (const line of newSide) {
				result.push(line.text);
			}
		} else {
			result.push(...oldSide);
		}

		cursor = newSide.length > 0 ? newSide[newSide.length - 1].newNo! : start;
	}

	for (let j = cursor; j < newLines.length; j++) {
		result.push(newLines[j]);
	}
	// Nothing reconstructed means the merge resolved to "no file content":
	// either a whole-file deletion was accepted, or a brand-new file's hunks
	// were all rejected. Either way the answer is empty text, not a stray
	// newline. Otherwise `splitLines` dropped the single trailing empty line
	// a final newline leaves behind, so put it back -- writing a merged file
	// without its final newline would silently mangle almost every file
	// reviewed. Assumes the change does not itself add or remove the file's
	// final newline; such an edit is rare and, when it happens, a rejected
	// hunk keeps the new-side newline rather than the old-side one.
	if (result.length === 0) {
		return '';
	}
	return result.join('\n') + (newText.endsWith('\n') ? '\n' : '');
}

/**
 * One hunk summarized for a QuickPick row -- "2 additions, 1 removal" plus
 * the first changed line's text as a preview, the same tally shape covexcode's
 * own `FileDiff::tally` uses. The caller prefixes the "Hunk N" label; this
 * stays a bare summary so it reads naturally as a picker description.
 */
export function summarizeHunk(hunk: DiffHunk): string {
	let added = 0;
	let removed = 0;
	let preview = '';
	for (const line of hunk.lines) {
		if (line.change === 'added') {
			added++;
			if (!preview) {
				preview = line.text;
			}
		} else if (line.change === 'removed') {
			removed++;
			if (!preview) {
				preview = line.text;
			}
		}
	}
	const parts: string[] = [];
	if (added) {
		parts.push(`${added} addition${added === 1 ? '' : 's'}`);
	}
	if (removed) {
		parts.push(`${removed} removal${removed === 1 ? '' : 's'}`);
	}
	const tally = parts.length ? parts.join(', ') : 'no changes';
	return `${tally} — ${preview}`;
}

/**
 * The hunks as a single fenced `diff` block for the in-chat preview, marked
 * `+`/`-`/space exactly like a unified diff (and like covexcode's own diff
 * test helper renders them). Returns plain markdown text; the caller wraps
 * it in a `vscode.MarkdownString`.
 */
export function renderHunksMarkdown(hunks: DiffHunk[]): string {
	const lines: string[] = ['```diff'];
	for (let i = 0; i < hunks.length; i++) {
		for (const line of hunks[i].lines) {
			const mark = line.change === 'added' ? '+' : line.change === 'removed' ? '-' : ' ';
			lines.push(`${mark}${line.text}`);
		}
		if (i < hunks.length - 1) {
			lines.push('');
		}
	}
	lines.push('```');
	return lines.join('\n');
}

/**
 * Renders hunks as a collapsible diff card:
 * - Header with filename and +N / -M addition/deletion badges.
 * - Initial preview of up to `previewLimit` lines (default 4).
 * - If more lines exist, a collapsible `<details><summary>▾ Show more (N lines)</summary>...</details>`.
 */
export function renderCollapsibleDiffMarkdown(
	hunks: DiffHunk[],
	filePath?: string,
	previewLimit = 4,
): string {
	const allLines: string[] = [];
	let addedCount = 0;
	let removedCount = 0;

	for (let i = 0; i < hunks.length; i++) {
		for (const line of hunks[i].lines) {
			const mark = line.change === 'added' ? '+' : line.change === 'removed' ? '-' : ' ';
			if (line.change === 'added') {
				addedCount++;
			} else if (line.change === 'removed') {
				removedCount++;
			}
			allLines.push(`${mark}${line.text}`);
		}
		if (i < hunks.length - 1) {
			allLines.push('');
		}
	}

	const parts: string[] = [];

	if (filePath) {
		const baseName = filePath.split(/[/\\]/).pop() ?? filePath;
		const badge = `\`+${addedCount}\` \`-${removedCount}\``;
		parts.push(`$(file) **${baseName}** &nbsp; ${badge}`);
	}

	if (allLines.length <= previewLimit) {
		parts.push('```diff\n' + allLines.join('\n') + '\n```');
	} else {
		const previewLines = allLines.slice(0, previewLimit);
		const remainingCount = allLines.length - previewLimit;

		parts.push(
			'```diff\n' +
			previewLines.join('\n') +
			'\n```\n\n' +
			'<details class="covexcode-diff-details">\n' +
			`<summary class="covexcode-diff-summary"><span class="covexcode-show-more">▾ Show more (${remainingCount} lines)</span><span class="covexcode-show-less">▴ Show less</span></summary>\n\n` +
			'```diff\n' +
			allLines.join('\n') +
			'\n```\n' +
			'</details>'
		);
	}

	return parts.join('\n\n');
}


export interface DiffCardHunkLine {
	t: 'add' | 'del' | 'ctx';
	text: string;
}

export interface DiffCardHunk {
	newStart: number;
	lines: DiffCardHunkLine[];
}

export interface DiffCardData {
	toolCallId: string;
	path: string; // normalized, workspace-relative
	isNewFile: boolean;
	added: number;
	removed: number;
	hunks: DiffCardHunk[];
	status: 'streaming' | 'awaiting-permission' | 'applied' | 'rejected' | 'failed';
	permission?: { requestId: string };
}

/**
 * Computes structured DiffCardData from raw diff hunks with 3 context lines per hunk.
 * For new files, every line is treated as an add. Zero counts are properly tallied.
 */
export function computeDiffCardData(
	toolCallId: string,
	filePath: string,
	hunks: DiffHunk[] | undefined,
	status: DiffCardData['status'],
	permissionRequestId?: string,
	isNewFileExplicit?: boolean,
): DiffCardData {
	let added = 0;
	let removed = 0;
	const cardHunks: DiffCardHunk[] = [];

	const isNew = isNewFileExplicit ?? (hunks?.length ? hunks.every(h => (h.lines ?? []).every(l => l.change === 'added')) : false);

	if (hunks && hunks.length > 0) {
		for (const h of hunks) {
			const lines: DiffCardHunkLine[] = [];
			const rawLines = h.lines ?? [];
			let firstNewStart: number | undefined;

			for (const l of rawLines) {
				if (l.newNo !== undefined && firstNewStart === undefined) {
					firstNewStart = l.newNo;
				}

				if (isNew || l.change === 'added') {
					lines.push({ t: 'add', text: l.text.replace(/\r$/, "") });
					added++;
				} else if (l.change === 'removed') {
					lines.push({ t: 'del', text: l.text.replace(/\r$/, "") });
					removed++;
				} else {
					lines.push({ t: 'ctx', text: l.text.replace(/\r$/, "") });
				}
			}

			cardHunks.push({
				newStart: firstNewStart ?? 1,
				lines,
			});
		}
	}

	return {
		toolCallId,
		path: filePath.replace(/^[\\/]+/, ''),
		isNewFile: isNew,
		added,
		removed,
		hunks: cardHunks,
		status,
		permission: permissionRequestId ? { requestId: permissionRequestId } : undefined,
	};
}

/**
 * Ensures non-empty diff hunks when `hunks` is absent or contains only empty line arrays,
 * synthesizing added/removed lines from `oldText`/`newText` so brand-new or un-hunked edits
 * still render a full diff preview card.
 */
export function ensureDiffHunks(
	hunks: DiffHunk[] | undefined,
	oldText: string | undefined,
	newText: string,
): DiffHunk[] | undefined {
	if (hunks && hunks.some(h => h.lines && h.lines.length > 0)) {
		return hunks;
	}
	const splitLines = (text: string): string[] => {
		const normalized = text.replace(/\r\n/g, '\n');
		const parts = normalized.split('\n');
		if (parts.length > 1 && parts[parts.length - 1] === '') {
			parts.pop();
		}
		return parts;
	};
	if (oldText === undefined) {
		if (!newText) {
			return undefined;
		}
		return [{
			lines: splitLines(newText).map((text, idx) => ({
				change: 'added' as const,
				newNo: idx + 1,
				text,
			})),
		}];
	}
	if (oldText === newText) {
		return undefined;
	}
	const oldLines = oldText ? splitLines(oldText) : [];
	const newLines = newText ? splitLines(newText) : [];
	const lines: DiffHunk['lines'] = [
		...oldLines.map((text, idx) => ({ change: 'removed' as const, oldNo: idx + 1, text })),
		...newLines.map((text, idx) => ({ change: 'added' as const, newNo: idx + 1, text })),
	];
	return lines.length > 0 ? [{ lines }] : undefined;
}

const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const MAX_BASELINE_FILE_BYTES = 128 * 1024;
const MAX_BASELINE_FILES = 500;
const MAX_BASELINE_DEPTH = 4;
const MAX_BASELINE_MS = 20;
const MAX_LCS_CELLS = 2_500_000;
const MAX_NEW_FILE_DIFF_LINES = 600;
const SKIPPED_BASELINE_DIRS = new Set([
	'.git',
	'node_modules',
	'dist',
	'out',
	'out-build',
	'out-test',
	'out-vscode',
	'out-vscode-min',
	'target',
	'.next',
	'.cache',
	'.venv',
	'venv',
]);

export interface ParsedFileEditTool {
	op: 'edit' | 'write';
	filePath: string;
}

/**
 * Extracts `{ op, filePath }` from ACP `tool_call` titles emitted for file
 * modifications (`"edit <path>"` or `"write <path>"`). Returns `undefined` for
 * non-file tools (`read`, `list`, `$ ...`, etc.).
 */
export function parseFileEditToolTitle(title: string): ParsedFileEditTool | undefined {
	const match = /^(edit|write)\s+(.+)$/i.exec(title.trim());
	if (!match) {
		return undefined;
	}
	const filePath = match[2].trim();
	if (!filePath) {
		return undefined;
	}
	return {
		op: match[1].toLowerCase() as 'edit' | 'write',
		filePath,
	};
}

/**
 * Builds `DiffHunk[]` (matching `protocol.rs`'s 1-based `oldNo`/`newNo`
 * schema with `contextLines` of surrounding context) when the ACP sidecar
 * completed an `edit` or `write` without emitting a `diff` payload (such as
 * under Bypass Approvals).
 */
export function computeDiffHunks(
	oldText: string | undefined,
	newText: string,
	contextLines = 3,
): DiffHunk[] {
	if (oldText === undefined) {
		const newLines = splitLines(newText).slice(0, MAX_NEW_FILE_DIFF_LINES);
		if (newLines.length === 0) {
			return [];
		}
		return [{
			lines: newLines.map((text, idx) => ({
				change: 'added',
				newNo: idx + 1,
				text,
			})),
		}];
	}

	if (oldText === newText) {
		return [];
	}

	const oldLines = splitLines(oldText);
	const newLines = splitLines(newText);

	let prefix = 0;
	const minLen = Math.min(oldLines.length, newLines.length);
	while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
		prefix++;
	}

	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
	) {
		suffix++;
	}

	const ops: DiffHunkLine[] = [];
	for (let i = 0; i < prefix; i++) {
		ops.push({ change: 'context', oldNo: i + 1, newNo: i + 1, text: oldLines[i] });
	}

	const midOld = oldLines.slice(prefix, oldLines.length - suffix);
	const midNew = newLines.slice(prefix, newLines.length - suffix);

	if (midOld.length * midNew.length <= MAX_LCS_CELLS) {
		const m = midOld.length;
		const n = midNew.length;
		const dp = new Int32Array((m + 1) * (n + 1));
		const stride = n + 1;
		for (let i = m - 1; i >= 0; i--) {
			const rowOffset = i * stride;
			const nextRowOffset = (i + 1) * stride;
			for (let j = n - 1; j >= 0; j--) {
				if (midOld[i] === midNew[j]) {
					dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
				} else {
					const down = dp[nextRowOffset + j];
					const right = dp[rowOffset + j + 1];
					dp[rowOffset + j] = down >= right ? down : right;
				}
			}
		}

		let i = 0;
		let j = 0;
		while (i < m && j < n) {
			if (midOld[i] === midNew[j]) {
				ops.push({
					change: 'context',
					oldNo: prefix + i + 1,
					newNo: prefix + j + 1,
					text: midOld[i],
				});
				i++;
				j++;
			} else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
				ops.push({ change: 'removed', oldNo: prefix + i + 1, text: midOld[i] });
				i++;
			} else {
				ops.push({ change: 'added', newNo: prefix + j + 1, text: midNew[j] });
				j++;
			}
		}
		while (i < m) {
			ops.push({ change: 'removed', oldNo: prefix + i + 1, text: midOld[i] });
			i++;
		}
		while (j < n) {
			ops.push({ change: 'added', newNo: prefix + j + 1, text: midNew[j] });
			j++;
		}
	} else {
		for (let i = 0; i < midOld.length; i++) {
			ops.push({ change: 'removed', oldNo: prefix + i + 1, text: midOld[i] });
		}
		for (let j = 0; j < midNew.length; j++) {
			ops.push({ change: 'added', newNo: prefix + j + 1, text: midNew[j] });
		}
	}

	const oldSuffixBase = oldLines.length - suffix;
	const newSuffixBase = newLines.length - suffix;
	for (let k = 0; k < suffix; k++) {
		ops.push({
			change: 'context',
			oldNo: oldSuffixBase + k + 1,
			newNo: newSuffixBase + k + 1,
			text: oldLines[oldSuffixBase + k],
		});
	}

	// Partition flat op stream into hunks with surrounding context, merging overlapping spans.
	const changeIndices: number[] = [];
	for (let idx = 0; idx < ops.length; idx++) {
		if (ops[idx].change !== 'context') {
			changeIndices.push(idx);
		}
	}
	if (changeIndices.length === 0) {
		return [];
	}

	const hunks: DiffHunk[] = [];
	let spanStart = Math.max(0, changeIndices[0] - contextLines);
	let spanEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);

	for (let c = 1; c < changeIndices.length; c++) {
		const nextStart = Math.max(0, changeIndices[c] - contextLines);
		const nextEnd = Math.min(ops.length - 1, changeIndices[c] + contextLines);
		if (nextStart <= spanEnd + 1) {
			spanEnd = nextEnd;
		} else {
			hunks.push({ lines: ops.slice(spanStart, spanEnd + 1) });
			spanStart = nextStart;
			spanEnd = nextEnd;
		}
	}
	hunks.push({ lines: ops.slice(spanStart, spanEnd + 1) });
	return hunks;
}

export interface TurnDiffDirEntry {
	name: string;
	isDirectory: boolean;
	isFile: boolean;
}

export interface TurnDiffFsDeps {
	existsSync(target: string): boolean;
	statSize(target: string): number;
	readUtf8(target: string): string;
	readdirSync?(dir: string): TurnDiffDirEntry[];
}

const DEFAULT_TURN_DIFF_FS: TurnDiffFsDeps = {
	existsSync: target => fs.existsSync(target),
	statSize: target => fs.statSync(target).size,
	readUtf8: target => fs.readFileSync(target, 'utf8'),
	readdirSync: dir => fs.readdirSync(dir, { withFileTypes: true }).map(entry => ({
		name: entry.name,
		isDirectory: entry.isDirectory(),
		isFile: entry.isFile(),
	})),
};

interface PendingFileTool {
	filePath: string;
	absPath: string;
	op: 'edit' | 'write';
	beforeText: string | undefined;
}

/**
 * Tracks pre-edit file contents for `edit`/`write` ACP tool calls within one
 * turn so that when Bypass Approvals omits `content.diff`, completion still
 * synthesizes exact `DiffHunk[]` for inline diff cards.
 *
 * Because the ACP sidecar executes fast tool calls right around emitting
 * `tool_call(in_progress)`, reading disk only on `tool_call` can race with the
 * write itself. Capturing a time-budgeted baseline before `session/prompt`
 * (plus recording `walkedDirs` so newly created files/folders are known not to
 * have existed at turn start) eliminates that race.
 */
export class TurnDiffTracker {
	private readonly latestByAbsPath = new Map<string, string | undefined>();
	private readonly walkedDirs = new Set<string>();
	private readonly pending = new Map<string, PendingFileTool>();
	private readonly rootAbs: string;

	constructor(
		private readonly cwd: string,
		private readonly fsDeps: TurnDiffFsDeps = DEFAULT_TURN_DIFF_FS,
	) {
		this.rootAbs = path.resolve(cwd);
		this.captureWorkspaceBaseline();
	}

	/**
	 * Snapshots deep paths referenced by read-only tools (`read <path>`,
	 * `list <dir>`) before subsequent edits hit them.
	 */
	observeToolTitle(title: string): void {
		const readMatch = /^read\s+(.+)$/i.exec(title.trim());
		if (readMatch) {
			const relPath = readMatch[1].trim();
			if (relPath) {
				const absPath = path.isAbsolute(relPath) ? relPath : path.resolve(this.cwd, relPath);
				if (!this.latestByAbsPath.has(absPath)) {
					this.latestByAbsPath.set(absPath, this.safeReadFile(absPath, MAX_SNAPSHOT_BYTES));
				}
			}
			return;
		}
		const listMatch = /^list\s+(.+)$/i.exec(title.trim());
		if (listMatch && this.fsDeps.readdirSync) {
			const relDir = listMatch[1].trim();
			if (relDir) {
				const absDir = path.isAbsolute(relDir) ? relDir : path.resolve(this.cwd, relDir);
				this.snapshotDirImmediate(absDir);
			}
		}
	}

	captureBefore(toolCallId: string, title: string): { filePath: string; isNewFile: boolean } | undefined {
		const parsed = parseFileEditToolTitle(title);
		if (!parsed) {
			return undefined;
		}
		const absPath = path.isAbsolute(parsed.filePath) ? parsed.filePath : path.resolve(this.cwd, parsed.filePath);
		const beforeText = this.resolveBeforeText(absPath);
		this.pending.set(toolCallId, {
			filePath: parsed.filePath,
			absPath,
			op: parsed.op,
			beforeText,
		});
		return { filePath: parsed.filePath, isNewFile: beforeText === undefined };
	}

	getPending(toolCallId: string): { filePath: string; isNewFile: boolean } | undefined {
		const entry = this.pending.get(toolCallId);
		if (!entry) {
			return undefined;
		}
		return { filePath: entry.filePath, isNewFile: entry.beforeText === undefined };
	}

	recordKnownDiff(diff: Extract<ToolCallContent, { type: 'diff' }>): void {
		const absPath = path.isAbsolute(diff.path) ? diff.path : path.resolve(this.cwd, diff.path);
		this.latestByAbsPath.set(absPath, diff.newText);
	}

	finalize(toolCallId: string): Extract<ToolCallContent, { type: 'diff' }> | undefined {
		const entry = this.pending.get(toolCallId);
		if (!entry) {
			return undefined;
		}
		this.pending.delete(toolCallId);
		const afterText = this.safeReadFile(entry.absPath, MAX_SNAPSHOT_BYTES);
		if (afterText === undefined) {
			return undefined;
		}
		this.latestByAbsPath.set(entry.absPath, afterText);
		const hunks = computeDiffHunks(entry.beforeText, afterText);
		return {
			type: 'diff',
			path: entry.filePath,
			oldText: entry.beforeText,
			newText: afterText,
			hunks,
		};
	}

	cancel(toolCallId: string): void {
		this.pending.delete(toolCallId);
	}

	private resolveBeforeText(absPath: string): string | undefined {
		if (this.latestByAbsPath.has(absPath)) {
			return this.latestByAbsPath.get(absPath);
		}
		if (this.hasWalkedMissingAncestor(absPath)) {
			return undefined;
		}
		return this.safeReadFile(absPath, MAX_SNAPSHOT_BYTES);
	}

	private hasWalkedMissingAncestor(absPath: string): boolean {
		let cur = path.dirname(absPath);
		while (cur.startsWith(this.rootAbs)) {
			if (this.walkedDirs.has(cur)) {
				return true;
			}
			const parent = path.dirname(cur);
			if (parent === cur) {
				break;
			}
			cur = parent;
		}
		return false;
	}

	private captureWorkspaceBaseline(): void {
		if (!this.fsDeps.readdirSync) {
			return;
		}
		const deadline = Date.now() + MAX_BASELINE_MS;
		const queue: Array<{ dir: string; depth: number }> = [{ dir: this.rootAbs, depth: 0 }];
		let captured = 0;

		while (queue.length > 0 && captured < MAX_BASELINE_FILES && Date.now() <= deadline) {
			const next = queue.shift()!;
			let entries: TurnDiffDirEntry[];
			try {
				entries = this.fsDeps.readdirSync(next.dir);
			} catch {
				continue;
			}
			this.walkedDirs.add(next.dir);
			for (const entry of entries) {
				if (captured >= MAX_BASELINE_FILES || Date.now() > deadline) {
					break;
				}
				const full = path.join(next.dir, entry.name);
				if (entry.isDirectory) {
					if (!SKIPPED_BASELINE_DIRS.has(entry.name) && next.depth < MAX_BASELINE_DEPTH) {
						queue.push({ dir: full, depth: next.depth + 1 });
					}
				} else if (entry.isFile && !this.latestByAbsPath.has(full)) {
					const content = this.safeReadFile(full, MAX_BASELINE_FILE_BYTES);
					if (content !== undefined) {
						this.latestByAbsPath.set(full, content);
						captured++;
					}
				}
			}
		}
	}

	private snapshotDirImmediate(absDir: string): void {
		if (!this.fsDeps.readdirSync || this.walkedDirs.has(absDir)) {
			return;
		}
		try {
			const entries = this.fsDeps.readdirSync(absDir);
			this.walkedDirs.add(absDir);
			for (const entry of entries) {
				if (entry.isFile) {
					const full = path.join(absDir, entry.name);
					if (!this.latestByAbsPath.has(full)) {
						const content = this.safeReadFile(full, MAX_BASELINE_FILE_BYTES);
						if (content !== undefined) {
							this.latestByAbsPath.set(full, content);
						}
					}
				}
			}
		} catch {
			// Ignore missing/unreadable directory
		}
	}

	private safeReadFile(absPath: string, maxBytes: number): string | undefined {
		try {
			if (!this.fsDeps.existsSync(absPath)) {
				return undefined;
			}
			if (this.fsDeps.statSize(absPath) > maxBytes) {
				return undefined;
			}
			const text = this.fsDeps.readUtf8(absPath);
			if (text.includes('\0')) {
				return undefined;
			}
			return text;
		} catch {
			return undefined;
		}
	}
}
