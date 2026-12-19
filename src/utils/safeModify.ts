import { type App, Notice, TextFileView, type TFile } from "obsidian";
import { around } from "monkey-around";
import { mergeThreeWay } from "./mergeText";

/**
 * Save `data` to a note without undoing changes made outside Obsidian.
 *
 * `base` is the file content the edits started from. Obsidian on Android does
 * not notice files changed while it is in the background (a git sync, for
 * example), so the buffer can be days old. Re-read the file, and when it is no
 * longer `base`, merge the edits into it instead of writing the buffer over it.
 */
export async function safeModify(
	app: App,
	file: TFile,
	base: string | null | undefined,
	data: string
): Promise<string> {
	const disk = await app.vault.read(file);
	if (disk === data) return disk;
	// Nothing was edited here: whatever is on disk is newer.
	if (data === base) return disk;
	const merged =
		base == null || disk === base ? data : mergeThreeWay(base, data, disk);
	if (merged !== disk) await app.vault.modify(file, merged);
	return merged;
}

/**
 * Put the same check under Obsidian's own editors. Every TextFileView save and
 * every embedded-note save ends in writeData(file, data, lastSavedData), which
 * writes the buffer without looking at the file.
 */
export function guardWriteData(proto: any): () => void {
	if (typeof proto?.writeData !== "function") return () => {};
	return around(proto, {
		writeData: (next: any) =>
			async function (this: any, file: TFile, data: string, base: string) {
				if (file.extension !== "md" || base == null)
					return next.call(this, file, data, base);
				const disk: string = await this.app.vault.read(file);
				if (disk === base || disk === data)
					return next.call(this, file, data, base);
				const merged = mergeThreeWay(base, data, disk);
				if (merged !== disk) await next.call(this, file, merged, base);
				new Notice(
					`${file.basename} changed on disk; merged your edits into it.`
				);
				// The view still shows its own text. Load the merged file once this
				// save has finished; onModify ignores events while saving.
				const reload = () => {
					if (this.file !== file) return;
					if (this.saving || this.savePromise) {
						window.setTimeout(reload, 50);
						return;
					}
					this.onModify?.(file);
				};
				window.setTimeout(reload, 0);
			},
	});
}

export const guardTextFileViews = () => guardWriteData(TextFileView.prototype);
