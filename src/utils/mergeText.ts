import { diff_match_patch } from "diff-match-patch";

type Hunk = { bStart: number; bEnd: number; oStart: number; oEnd: number };

function splitLines(text: string) {
	return text === "" ? [] : text.split(/(?<=\n)/);
}

// Line-level diff of base -> other: the changed regions plus, for every
// unchanged base line, its index in `other`.
function lineDiff(base: string[], other: string[]) {
	const ids = new Map<string, string>();
	const encode = (lines: string[]) =>
		lines
			.map((line) => {
				if (!ids.has(line))
					ids.set(line, String.fromCharCode(ids.size + 1));
				return ids.get(line);
			})
			.join("");
	const dmp = new diff_match_patch();
	dmp.Diff_Timeout = 0;
	const diffs = dmp.diff_main(encode(base), encode(other), false);

	const hunks: Hunk[] = [];
	const map = new Array<number>(base.length).fill(-1);
	let b = 0;
	let o = 0;
	for (const [op, chars] of diffs) {
		const n = chars.length;
		if (op === 0) {
			for (let i = 0; i < n; i++) map[b + i] = o + i;
			b += n;
			o += n;
			continue;
		}
		const last = hunks[hunks.length - 1];
		const hunk =
			last && last.bEnd === b && last.oEnd === o
				? last
				: { bStart: b, bEnd: b, oStart: o, oEnd: o };
		if (hunk !== last) hunks.push(hunk);
		if (op === -1) hunk.bEnd = b += n;
		else hunk.oEnd = o += n;
	}
	return { hunks, map };
}

function mergeLine(base: string, local: string, disk: string) {
	const dmp = new diff_match_patch();
	const [merged, applied] = dmp.patch_apply(
		dmp.patch_make(base, local),
		disk
	);
	return applied.every(Boolean) ? merged : disk;
}

// How alike two lines are, 0..1, by edit distance.
function similarity(a: string, b: string) {
	// A line that kept its text and only gained something (tags, a date) is
	// the same line, however long the addition.
	const core = a.trim();
	if (core.length >= 4 && b.includes(core)) return 0.95;
	const dmp = new diff_match_patch();
	const distance = dmp.diff_levenshtein(dmp.diff_main(a, b));
	return 1 - distance / Math.max(a.length, b.length, 1);
}

/**
 * Three-way merge of a note: apply the local edits (base -> local) to the
 * version now on disk (base -> disk), line by line. Lines only one side
 * changed take that side. When both sides changed the same lines, a 1:1 line
 * edit is merged within the line (a ticked box on a line that gained a tag);
 * otherwise the disk lines are kept and the local lines are added after them,
 * so neither side's text is lost.
 */
export function mergeThreeWay(base: string, local: string, disk: string) {
	const baseLines = splitLines(base);
	const localLines = splitLines(local);
	const diskLines = splitLines(disk);
	const toLocal = lineDiff(baseLines, localLines);
	const toDisk = lineDiff(baseLines, diskLines);

	// Where a base position (before base line i) falls in the disk text.
	const diskPos = (i: number): number => {
		if (i < baseLines.length && toDisk.map[i] >= 0) return toDisk.map[i];
		if (i > 0 && toDisk.map[i - 1] >= 0) return toDisk.map[i - 1] + 1;
		if (i >= baseLines.length) return diskLines.length;
		const hunk = toDisk.hunks.find((h) => h.bStart <= i && i <= h.bEnd);
		return hunk ? hunk.oEnd : diskLines.length;
	};

	const edits: { start: number; end: number; lines: string[] }[] = [];
	for (const h of toLocal.hunks) {
		const newLines = localLines.slice(h.oStart, h.oEnd);
		const overlap = toDisk.hunks.filter((d) =>
			h.bStart === h.bEnd
				? d.bStart < h.bStart && h.bStart < d.bEnd
				: d.bStart < h.bEnd && h.bStart < d.bEnd
		);
		if (overlap.length === 0) {
			const start = diskPos(h.bStart);
			edits.push({ start, end: start + (h.bEnd - h.bStart), lines: newLines });
			continue;
		}
		const d = overlap[0];
		const sameShape =
			overlap.length === 1 &&
			d.bStart === h.bStart &&
			d.bEnd === h.bEnd &&
			h.bEnd - h.bStart === newLines.length &&
			d.oEnd - d.oStart === newLines.length;
		if (sameShape) {
			edits.push({
				start: d.oStart,
				end: d.oEnd,
				lines: newLines.map((line, i) =>
					mergeLine(baseLines[h.bStart + i], line, diskLines[d.oStart + i])
				),
			});
		} else if (h.bEnd - h.bStart === newLines.length) {
			// Same number of lines on the local side: each local line edits one
			// base line. Find where that base line went on disk, either unchanged
			// or as the most similar line inside the changed disk region (for
			// example a todo that gained tags while new todos were added above).
			const used = new Set<number>();
			const targets = newLines.map((_, i) => {
				const b = h.bStart + i;
				if (toDisk.map[b] >= 0) return toDisk.map[b];
				const region = overlap.find((d) => d.bStart <= b && b < d.bEnd);
				if (!region) return -1;
				let best = -1;
				let bestScore = 0.6;
				for (let j = region.oStart; j < region.oEnd; j++) {
					const score = similarity(baseLines[b], diskLines[j]);
					if (!used.has(j) && score > bestScore) {
						best = j;
						bestScore = score;
					}
				}
				if (best >= 0) used.add(best);
				return best;
			});
			newLines.forEach((line, i) => {
				const j = targets[i];
				const b = h.bStart + i;
				if (j >= 0) {
					edits.push({
						start: j,
						end: j + 1,
						lines: [mergeLine(baseLines[b], line, diskLines[j])],
					});
				}
				// Base line deleted on disk: the deletion wins over a local edit.
			});
		} else {
			const end = overlap[overlap.length - 1].oEnd;
			const kept = new Set(diskLines.slice(overlap[0].oStart, end));
			edits.push({
				start: end,
				end,
				lines: newLines.filter((line) => !kept.has(line)),
			});
		}
	}

	const out = diskLines.slice();
	edits
		.sort((a, b) => b.start - a.start)
		.forEach((e) => out.splice(e.start, e.end - e.start, ...e.lines));
	return out.join("");
}
