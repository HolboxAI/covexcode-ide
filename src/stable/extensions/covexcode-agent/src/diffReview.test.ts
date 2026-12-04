/*---------------------------------------------------------------------------------------------
 *  Copyright (c) HolboxAI. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { applyHunkSelection, computeDiffCardData, computeDiffHunks, ensureDiffHunks, parseFileEditToolTitle, renderCollapsibleDiffMarkdown, renderHunksMarkdown, summarizeHunk, TurnDiffTracker } from './diffReview';
import type { DiffHunk, DiffHunkLine, DiffLineChange } from './acpClient';

/**
 * Builds one hunk with correct 1-based `oldNo`/`newNo`, starting from the
 * number of lines preceding the hunk on each side. Mirrors how covexcode's
 * `diff.rs` numbers lines; the tests hand-space hunks far enough apart that
 * covexcode would keep them separate, so the fixtures are what a real
 * `session/request_permission` payload would carry.
 */
function mkHunk(beforeOld: number, beforeNew: number, lines: Array<[DiffLineChange, string]>): DiffHunk {
	let oldNo = beforeOld;
	let newNo = beforeNew;
	return {
		lines: lines.map(([change, text]) => {
			const line: DiffHunkLine = { change, text };
			if (change === 'context') {
				line.oldNo = ++oldNo;
				line.newNo = ++newNo;
			} else if (change === 'added') {
				line.newNo = ++newNo;
			} else {
				line.oldNo = ++oldNo;
			}
			return line;
		}),
	};
}

const NEW_TEXT = 'one\ntwo\nTHREE\nfour\nfive\nsix\nseven\neight\nnine\nTEN\neleven\ntwelve\n';
const OLD_TEXT = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\n';

const HUNK_ONE = mkHunk(0, 0, [
	['context', 'one'],
	['context', 'two'],
	['removed', 'three'],
	['added', 'THREE'],
	['context', 'four'],
	['context', 'five'],
]);
const HUNK_TWO = mkHunk(8, 8, [
	['context', 'nine'],
	['removed', 'ten'],
	['added', 'TEN'],
	['context', 'eleven'],
	['context', 'twelve'],
]);

test('applyHunkSelection() accepts every hunk back to the original newText', () => {
	assert.equal(applyHunkSelection(NEW_TEXT, [HUNK_ONE, HUNK_TWO], [true, true]), NEW_TEXT);
});

test('applyHunkSelection() rejects every hunk back to the old text', () => {
	assert.equal(applyHunkSelection(NEW_TEXT, [HUNK_ONE, HUNK_TWO], [false, false]), OLD_TEXT);
});

test('applyHunkSelection() keeps only the accepted hunks and leaves the gap unchanged', () => {
	const keepSecondOnly = applyHunkSelection(NEW_TEXT, [HUNK_ONE, HUNK_TWO], [false, true]);
	assert.equal(keepSecondOnly, 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nTEN\neleven\ntwelve\n');

	const keepFirstOnly = applyHunkSelection(NEW_TEXT, [HUNK_ONE, HUNK_TWO], [true, false]);
	assert.equal(keepFirstOnly, 'one\ntwo\nTHREE\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\n');
});

test('applyHunkSelection() preserves a missing trailing newline', () => {
	const noTrailingNewline = 'a\nb\nC';
	const hunk = mkHunk(0, 0, [['context', 'a'], ['context', 'b'], ['removed', 'c'], ['added', 'C']]);
	assert.equal(applyHunkSelection(noTrailingNewline, [hunk], [true]), 'a\nb\nC');
	assert.equal(applyHunkSelection(noTrailingNewline, [hunk], [false]), 'a\nb\nc');
});

test('applyHunkSelection() handles a brand-new file: accept keeps it, reject empties it', () => {
	const hunk = mkHunk(0, 0, [['added', 'x'], ['added', 'y'], ['added', 'z']]);
	assert.equal(applyHunkSelection('x\ny\nz\n', [hunk], [true]), 'x\ny\nz\n');
	assert.equal(applyHunkSelection('x\ny\nz\n', [hunk], [false]), '');
});

test('applyHunkSelection() restores a wholly deleted file when the hunk is rejected', () => {
	const hunk = mkHunk(0, 0, [['removed', 'x'], ['removed', 'y']]);
	assert.equal(applyHunkSelection('', [hunk], [true]), '');
	assert.equal(applyHunkSelection('', [hunk], [false]), 'x\ny');
});

test('summarizeHunk() tallies the change and previews the first changed line', () => {
	assert.equal(summarizeHunk(HUNK_ONE), '1 addition, 1 removal — three');
	assert.equal(summarizeHunk(mkHunk(0, 0, [['added', 'a'], ['added', 'b']])), '2 additions — a');
	assert.equal(summarizeHunk(mkHunk(0, 0, [['removed', 'a']])), '1 removal — a');
	assert.equal(summarizeHunk(mkHunk(0, 0, [['context', 'a']])), 'no changes — ');
});

test('renderHunksMarkdown() renders a unified-diff fenced block', () => {
	const single = mkHunk(0, 0, [['context', 'a'], ['removed', 'b'], ['added', 'c']]);
	assert.equal(renderHunksMarkdown([single]), '```diff\n a\n-b\n+c\n```');
});

test('renderCollapsibleDiffMarkdown() renders short diff without details toggle', () => {
	const single = mkHunk(0, 0, [['context', 'a'], ['removed', 'b'], ['added', 'c']]);
	const res = renderCollapsibleDiffMarkdown([single], 'app.js', 4);
	assert.ok(res.includes('$(file) **app.js** &nbsp; `+1` `-1`'));
	assert.ok(res.includes('```diff\n a\n-b\n+c\n```'));
	assert.ok(!res.includes('<details>'));
});

test('renderCollapsibleDiffMarkdown() renders long diff with details toggle after previewLimit', () => {
	const lines: [DiffLineChange, string][] = [
		['removed', 'old1'],
		['added', 'new1'],
		['added', 'new2'],
		['added', 'new3'],
		['added', 'new4'],
		['added', 'new5'],
	];
	const hunk = mkHunk(0, 0, lines);
	const res = renderCollapsibleDiffMarkdown([hunk], 'src/main.ts', 4);
	assert.ok(res.includes('$(file) **main.ts** &nbsp; `+5` `-1`'));
	assert.ok(res.includes('```diff\n-old1\n+new1\n+new2\n+new3\n```'));
	assert.ok(res.includes('<details class="covexcode-diff-details">'));
	assert.ok(res.includes('class="covexcode-show-more">▾ Show more (2 lines)</span>'));
	assert.ok(res.includes('class="covexcode-show-less">▴ Show less</span>'));
	assert.ok(res.includes('+new4\n+new5'));
});

test('renderCollapsibleDiffMarkdown() handles diffs with only additions (new file)', () => {
	const hunk = mkHunk(0, 0, [['added', 'line 1'], ['added', 'line 2']]);
	const res = renderCollapsibleDiffMarkdown([hunk], 'newfile.js', 4);
	assert.ok(res.includes('$(file) **newfile.js** &nbsp; `+2` `-0`'));
	assert.ok(res.includes('```diff\n+line 1\n+line 2\n```'));
	assert.ok(!res.includes('<details>'));
});

test('renderCollapsibleDiffMarkdown() handles diffs with only removals (file deletion)', () => {
	const hunk = mkHunk(0, 0, [['removed', 'line 1'], ['removed', 'line 2']]);
	const res = renderCollapsibleDiffMarkdown([hunk], 'deleted.js', 4);
	assert.ok(res.includes('$(file) **deleted.js** &nbsp; `+0` `-2`'));
	assert.ok(res.includes('```diff\n-line 1\n-line 2\n```'));
});


test('computeDiffCardData() tallies added and removed lines correctly', () => {
	const hunks = [{
		lines: [
			{ change: 'context' as const, newNo: 1, text: 'ctx1' },
			{ change: 'removed' as const, text: 'old' },
			{ change: 'added' as const, newNo: 2, text: 'new1' },
			{ change: 'added' as const, newNo: 3, text: 'new2' },
		]
	}];
	const data = computeDiffCardData('tc-1', 'src/app.js', hunks, 'applied');
	assert.equal(data.toolCallId, 'tc-1');
	assert.equal(data.path, 'src/app.js');
	assert.equal(data.added, 2);
	assert.equal(data.removed, 1);
	assert.equal(data.isNewFile, false);
	assert.equal(data.hunks.length, 1);
	assert.equal(data.hunks[0].newStart, 1);
	assert.deepEqual(data.hunks[0].lines, [
		{ t: 'ctx', text: 'ctx1' },
		{ t: 'del', text: 'old' },
		{ t: 'add', text: 'new1' },
		{ t: 'add', text: 'new2' },
	]);
});

test('computeDiffCardData() treats all lines as add for brand-new files', () => {
	const hunks = [{
		lines: [
			{ change: 'added' as const, newNo: 1, text: 'line 1' },
			{ change: 'added' as const, newNo: 2, text: 'line 2' },
			{ change: 'added' as const, newNo: 3, text: 'line 3' },
		]
	}];
	const data = computeDiffCardData('tc-2', 'new.txt', hunks, 'streaming', undefined, true);
	assert.equal(data.isNewFile, true);
	assert.equal(data.added, 3);
	assert.equal(data.removed, 0);
	assert.equal(data.hunks[0].lines.every(l => l.t === 'add'), true);
});

test('computeDiffCardData() handles empty or undefined hunks gracefully', () => {
	const data = computeDiffCardData('tc-3', 'empty.ts', undefined, 'awaiting-permission', 'req-99');
	assert.equal(data.added, 0);
	assert.equal(data.removed, 0);
	assert.equal(data.hunks.length, 0);
	assert.deepEqual(data.permission, { requestId: 'req-99' });
});


test('computeDiffCardData() handles zero-count deletions (additions only)', () => {
	const hunks = [{
		lines: [
			{ change: 'context' as const, newNo: 1, text: 'ctx line' },
			{ change: 'added' as const, newNo: 2, text: 'only added' }
		]
	}];
	const data = computeDiffCardData('tc-add', 'add.ts', hunks, 'applied');
	assert.equal(data.added, 1);
	assert.equal(data.removed, 0);
	assert.equal(data.isNewFile, false);
});

test('computeDiffCardData() handles zero-count additions (deletions only)', () => {
	const hunks = [{
		lines: [
			{ change: 'context' as const, newNo: 1, text: 'ctx line' },
			{ change: 'removed' as const, text: 'deleted line' }
		]
	}];
	const data = computeDiffCardData('tc-del', 'del.ts', hunks, 'applied');
	assert.equal(data.added, 0);
	assert.equal(data.removed, 1);
	assert.equal(data.isNewFile, false);
});

test('computeDiffCardData() strips CRLF line endings cleanly', () => {
	const hunks = [{
		lines: [
			{ change: 'context' as const, newNo: 1, text: 'line\r' },
			{ change: 'added' as const, newNo: 2, text: 'added with crlf\r' }
		]
	}];
	const data = computeDiffCardData('tc-crlf', 'crlf.ts', hunks, 'applied');
	assert.equal(data.hunks[0].lines[0].text, 'line');
	assert.equal(data.hunks[0].lines[1].text, 'added with crlf');
});

test('computeDiffCardData() handles large 500-line diffs without performance degradation', () => {
	const lines = [];
	for (let i = 1; i <= 500; i++) {
		lines.push({ change: (i % 2 === 0 ? 'added' as const : 'context' as const), newNo: i, text: `line ${i}` });
	}
	const hunks = [{ lines }];
	const t0 = performance.now();
	const data = computeDiffCardData('tc-large', 'large.ts', hunks, 'applied');
	const dur = performance.now() - t0;
	assert.equal(data.added, 250);
	assert.equal(data.hunks[0].lines.length, 500);
	assert.ok(dur < 10, `Expected under 10ms, took ${dur}ms`);
});

test('computeDiffCardData() handles binary and non-text diffs with empty hunks', () => {
	const data = computeDiffCardData('tc-bin', 'image.png', undefined, 'applied');
	assert.equal(data.added, 0);
	assert.equal(data.removed, 0);
	assert.equal(data.hunks.length, 0);
	assert.equal(data.path, 'image.png');
});

test('parseFileEditToolTitle() parses edit and write titles and skips non-file tools', () => {
	assert.deepEqual(parseFileEditToolTitle('edit src/app.js'), { op: 'edit', filePath: 'src/app.js' });
	assert.deepEqual(parseFileEditToolTitle('write demo_site_v2/about.html'), { op: 'write', filePath: 'demo_site_v2/about.html' });
	assert.equal(parseFileEditToolTitle('read package.json'), undefined);
	assert.equal(parseFileEditToolTitle('$ npm test'), undefined);
});

test('computeDiffHunks() synthesizes accurate hunks for new files and edits', () => {
	const newHunks = computeDiffHunks(undefined, 'line1\nline2\n');
	assert.equal(newHunks.length, 1);
	assert.deepEqual(newHunks[0].lines, [
		{ change: 'added', newNo: 1, text: 'line1' },
		{ change: 'added', newNo: 2, text: 'line2' },
	]);

	const editHunks = computeDiffHunks('a\nb\nc\nd\ne\n', 'a\nb\nX\nd\ne\n', 1);
	assert.equal(editHunks.length, 1);
	assert.deepEqual(editHunks[0].lines, [
		{ change: 'context', oldNo: 2, newNo: 2, text: 'b' },
		{ change: 'removed', oldNo: 3, text: 'c' },
		{ change: 'added', newNo: 3, text: 'X' },
		{ change: 'context', oldNo: 4, newNo: 4, text: 'd' },
	]);
});

test('TurnDiffTracker tracks sequential Bypass edits without missing hunks', () => {
	const repoRoot = path.resolve('/repo');
	const helloPath = path.join(repoRoot, 'hello.js');
	const pagePath = path.join(repoRoot, 'sub', 'page.html');
	const files = new Map<string, string>([
		[helloPath, 'const v = 1;\n'],
	]);
	const tracker = new TurnDiffTracker(repoRoot, {
		existsSync: p => files.has(p),
		statSize: p => (files.get(p) ?? '').length,
		readUtf8: p => files.get(p) ?? '',
	});

	const started = tracker.captureBefore('tc-1', 'edit hello.js');
	assert.deepEqual(started, { filePath: 'hello.js', isNewFile: false });
	files.set(helloPath, 'const v = 2;\n');
	const diff1 = tracker.finalize('tc-1');
	assert.ok(diff1);
	assert.equal(diff1.path, 'hello.js');
	const card1 = computeDiffCardData('tc-1', diff1.path, diff1.hunks, 'applied');
	assert.equal(card1.added, 1);
	assert.equal(card1.removed, 1);

	const newStarted = tracker.captureBefore('tc-2', 'write sub/page.html');
	assert.deepEqual(newStarted, { filePath: 'sub/page.html', isNewFile: true });
	files.set(pagePath, '<h1>Hi</h1>\n');
	const diff2 = tracker.finalize('tc-2');
	assert.ok(diff2);
	const card2 = computeDiffCardData('tc-2', diff2.path, diff2.hunks, 'applied', undefined, diff2.oldText === undefined);
	assert.equal(card2.isNewFile, true);
	assert.equal(card2.added, 1);
	assert.equal(card2.removed, 0);
});

test('TurnDiffTracker baseline beats fast Rust write race for existing and new subdir files', () => {
	const repoRoot = path.resolve('/repo');
	const appPath = path.join(repoRoot, 'app.js');
	const indexPath = path.join(repoRoot, 'demo_site_v2', 'index.html');
	const files = new Map<string, string>([
		[appPath, 'const v = 1;\n'],
	]);
	const tracker = new TurnDiffTracker(repoRoot, {
		existsSync: p => files.has(p),
		statSize: p => (files.get(p) ?? '').length,
		readUtf8: p => files.get(p) ?? '',
		readdirSync: dir => {
			if (dir === repoRoot) {
				return [{ name: 'app.js', isDirectory: false, isFile: true }];
			}
			return [];
		},
	});

	// Simulate Rust writing BOTH files to disk BEFORE tool_call(in_progress) reaches Node!
	files.set(appPath, 'const v = 2;\n');
	files.set(indexPath, '<h1>Hello</h1>\n<p>World</p>\n');

	const editStarted = tracker.captureBefore('tc-edit', 'edit app.js');
	assert.deepEqual(editStarted, { filePath: 'app.js', isNewFile: false });
	const editDiff = tracker.finalize('tc-edit');
	assert.ok(editDiff);
	const editCard = computeDiffCardData('tc-edit', editDiff.path, editDiff.hunks, 'applied');
	assert.equal(editCard.added, 1);
	assert.equal(editCard.removed, 1);

	const writeStarted = tracker.captureBefore('tc-new', 'write demo_site_v2/index.html');
	assert.deepEqual(writeStarted, { filePath: 'demo_site_v2/index.html', isNewFile: true });
	const writeDiff = tracker.finalize('tc-new');
	assert.ok(writeDiff);
	const writeCard = computeDiffCardData('tc-new', writeDiff.path, writeDiff.hunks, 'applied', undefined, writeDiff.oldText === undefined);
	assert.equal(writeCard.isNewFile, true);
	assert.equal(writeCard.added, 2);
	assert.equal(writeCard.removed, 0);
});

test('ensureDiffHunks() synthesizes hunks when absent or empty for new and edited files', () => {
	const newFileHunks = ensureDiffHunks(undefined, undefined, ':root {\n  --ink: #111;\n}\n');
	assert.ok(newFileHunks && newFileHunks.length === 1);
	assert.equal(newFileHunks[0].lines.length, 3);
	assert.equal(newFileHunks[0].lines[0].change, 'added');
	assert.equal(newFileHunks[0].lines[0].newNo, 1);

	const emptyLineHunks = ensureDiffHunks([{ lines: [] }], undefined, 'line1\nline2\n');
	assert.ok(emptyLineHunks && emptyLineHunks.length === 1);
	assert.equal(emptyLineHunks[0].lines.length, 2);

	const modifiedHunks = ensureDiffHunks(undefined, 'old\n', 'new\n');
	assert.ok(modifiedHunks && modifiedHunks.length === 1);
	assert.equal(modifiedHunks[0].lines[0].change, 'removed');
	assert.equal(modifiedHunks[0].lines[1].change, 'added');

	const existing = [{ lines: [{ change: 'added' as const, newNo: 1, text: 'x' }] }];
	assert.equal(ensureDiffHunks(existing, undefined, 'x\n'), existing);
});
