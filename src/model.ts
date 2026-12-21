export type Side = "pro" | "con";

export interface Entry {
	side: Side;
	text: string;
	weight: number;
}

export interface Decision {
	title: string;
	/** Heading level of the title, 1–6 (number of `#`). */
	level: number;
	entries: Entry[];
}

const PRO_WORDS = /^(pro|pros|\+|yes|for|👍)$/i;
const CON_WORDS = /^(con|cons|contra|-|−|no|against|👎)$/i;
const SEPARATOR_CELL = /^:?-{1,}:?$/;

export function parseSide(cell: string): Side | null {
	const c = cell.trim();
	if (PRO_WORDS.test(c)) return "pro";
	if (CON_WORDS.test(c)) return "con";
	return null;
}

/** Accepts "3", "★★★", "***", "🔥🔥" … — anything countable. */
export function parseWeight(cell: string | undefined): number {
	const c = (cell ?? "").trim();
	if (!c) return 1;
	const num = parseInt(c, 10);
	if (!isNaN(num)) return Math.max(1, num);
	// Only count symbol runs like "★★★" — never words.
	if (/[\p{L}\p{N}]/u.test(c)) return 1;
	const symbols = Array.from(c.replace(/[☆○◇♡\s️]/g, "")).length;
	return Math.max(1, symbols);
}

/** Splits a table row on unescaped pipes and drops the outer empty cells. */
export function splitRow(line: string): string[] {
	const cells: string[] = [];
	let current = "";
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "\\" && line[i + 1] === "|") {
			current += "|";
			i++;
		} else if (ch === "|") {
			cells.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	cells.push(current);
	const trimmed = line.trim();
	if (trimmed.startsWith("|")) cells.shift();
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
	return cells.map((c) => c.trim());
}

export function parse(source: string): Decision {
	let title = "";
	let level = 2;
	const entries: Entry[] = [];
	for (const raw of source.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith("|")) {
			const cells = splitRow(line);
			if (cells.length < 2) continue;
			if (cells.every((c) => c === "" || SEPARATOR_CELL.test(c))) continue;
			const side = parseSide(cells[0]);
			if (!side) continue; // header row or garbage
			entries.push({ side, text: cells[1] ?? "", weight: parseWeight(cells[2]) });
		} else if (!title) {
			const hashes = line.match(/^(#{1,6})\s*/);
			if (hashes) level = hashes[1].length;
			title = line.replace(/^#+\s*/, "").replace(/^title:\s*/i, "");
		}
	}
	return { title, level, entries };
}

const escapeCell = (s: string) => s.replace(/\|/g, "\\|");

export function serialize(d: Decision): string {
	const rows = [
		["Side", "Argument", "Weight"],
		...d.entries.map((e) => [e.side, escapeCell(e.text), String(e.weight)]),
	];
	const widths = [0, 1, 2].map((col) => Math.max(3, ...rows.map((r) => r[col].length)));
	const fmt = (r: string[]) => "| " + r.map((c, i) => c.padEnd(widths[i])).join(" | ") + " |";
	const lines: string[] = [];
	if (d.title.trim()) lines.push(`${"#".repeat(d.level)} ${d.title.trim()}`);
	lines.push(fmt(rows[0]));
	lines.push("| " + widths.map((w) => "-".repeat(w)).join(" | ") + " |");
	for (const r of rows.slice(1)) lines.push(fmt(r));
	return lines.join("\n");
}

export interface Tally {
	pro: number;
	con: number;
	total: number;
}

export function tally(entries: Entry[], maxWeight: number): Tally {
	let pro = 0;
	let con = 0;
	for (const e of entries) {
		const w = Math.min(e.weight, maxWeight);
		if (e.side === "pro") pro += w;
		else con += w;
	}
	return { pro, con, total: pro + con };
}

/** Share of the total weight a side needs to win the verdict. */
export type Majority = "1/2" | "2/3";

export const MAJORITIES: readonly Majority[] = ["1/2", "2/3"];

export type Rating = "empty" | "yes" | "maybe" | "no";

/**
 * Yes/maybe/no verdict.
 * - "1/2": the side with more weight wins; a tie is "maybe".
 * - "2/3": a side needs at least two thirds of the weight, i.e. twice as much as the
 *   other side (the method behind markusfisch/Libra); anything else is "maybe".
 */
export function ratingOf(t: Tally, majority: Majority): Rating {
	if (t.total === 0) return "empty";
	const factor = majority === "2/3" ? 2 : 1;
	if (majority === "1/2" && t.pro === t.con) return "maybe";
	if (t.pro >= factor * t.con) return "yes";
	if (t.con >= factor * t.pro) return "no";
	return "maybe";
}

// ─── Per-block options on the fence line ───────────────────────────────────
// ```procon hide-results 2/3-majority max-weight=7
// Each option has a word per value (max-weight takes a number); a missing option
// uses the global setting.

/** Range of the maximum weight, globally and per block. */
export const MIN_MAX_WEIGHT = 3;
export const MAX_MAX_WEIGHT = 20;

interface WordOptions {
	hideResults?: boolean;
	majority?: Majority;
}

export interface BlockOptions extends WordOptions {
	maxWeight?: number;
}

const OPTION_WORDS: { [K in keyof WordOptions]-?: Record<string, NonNullable<WordOptions[K]>> } = {
	hideResults: { "hide-results": true, "show-results": false },
	majority: { "1/2-majority": "1/2", "2/3-majority": "2/3" },
};

const MAX_WEIGHT_WORD = /^max-weight=(\d+)$/;

const FENCE_LINE = /^(\s*(?:`{3,}|~{3,})\s*procon)(.*)$/i;

export function parseFenceOptions(line: string): BlockOptions {
	const m = line.match(FENCE_LINE);
	const opts: Record<string, unknown> = {};
	if (!m) return opts;
	for (const word of m[2].toLowerCase().split(/[\s,]+/)) {
		for (const [key, words] of Object.entries(OPTION_WORDS)) {
			if (word in words) opts[key] = (words as Record<string, unknown>)[word];
		}
		const max = word.match(MAX_WEIGHT_WORD);
		if (max) opts.maxWeight = Math.min(MAX_MAX_WEIGHT, Math.max(MIN_MAX_WEIGHT, Number(max[1])));
	}
	return opts;
}

/** Returns the fence line with `key` set to `value`, keeping every other word. */
export function setFenceOption<K extends keyof WordOptions>(
	line: string,
	key: K,
	value: NonNullable<BlockOptions[K]>
): string {
	const m = line.match(FENCE_LINE);
	if (!m) return line;
	const words: Record<string, unknown> = OPTION_WORDS[key];
	const word = Object.keys(words).find((w) => words[w] === value);
	if (!word) return line;
	const kept = m[2]
		.trim()
		.split(/\s+/)
		.filter((w) => w && !(w.toLowerCase() in words));
	kept.push(word);
	return `${m[1]} ${kept.join(" ")}`;
}

export type Mark = { kind: "new" | "changed" | "moved"; prevWeight?: number } | null;

/** Works out which entries are new / re-weighted / moved compared to the previous render. */
export function diffEntries(prev: Entry[] | undefined, next: Entry[]): Mark[] {
	if (!prev) return next.map(() => null);
	const used = new Set<number>();
	const marks: (Mark | undefined)[] = next.map((e) => {
		const i = prev.findIndex((p, j) => !used.has(j) && p.side === e.side && p.text === e.text);
		if (i < 0) return undefined;
		used.add(i);
		return prev[i].weight !== e.weight ? { kind: "changed", prevWeight: prev[i].weight } : null;
	});
	return marks.map((m, idx) => {
		if (m !== undefined) return m;
		const e = next[idx];
		const j = prev.findIndex((p, k) => !used.has(k) && p.text === e.text && p.side !== e.side);
		if (j >= 0) {
			used.add(j);
			return { kind: "moved" };
		}
		return prev.length === next.length ? { kind: "changed" } : { kind: "new" };
	});
}
