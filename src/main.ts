import {
	App,
	Editor,
	MarkdownPostProcessorContext,
	MarkdownRenderChild,
	MarkdownView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	SettingDefinitionItem,
	TFile,
	setIcon,
} from "obsidian";
import {
	BlockOptions,
	Decision,
	Entry,
	MAJORITIES,
	MAX_MAX_WEIGHT,
	MIN_MAX_WEIGHT,
	Majority,
	Mark,
	Rating,
	Side,
	Tally,
	diffEntries,
	parse,
	parseFenceOptions,
	ratingOf,
	serialize,
	setFenceOption,
	tally,
} from "./model";

// ─── Settings ────────────────────────────────────────────────────────────────

const SYMBOLS = {
	star: { char: "★", label: "Stars ★" },
	heart: { char: "♥", label: "Hearts ♥" },
	dot: { char: "●", label: "Dots ●" },
	diamond: { char: "◆", label: "Diamonds ◆" },
	flame: { char: "🔥", label: "Flames 🔥" },
	bolt: { char: "⚡", label: "Bolts ⚡" },
} as const;
type SymbolKey = keyof typeof SYMBOLS;
/** Weight symbols wrap to the next row in groups of this size. */
const SYMBOL_GROUP = 5;

const DESIGNS = {
	colored: "Colored",
	plain: "Plain",
} as const;
type DesignKey = keyof typeof DESIGNS;

interface ProConSettings {
	design: DesignKey;
	symbol: SymbolKey;
	maxWeight: number;
	/** Default for blocks without `hide-results`/`show-results` on the fence line. */
	hideResults: boolean;
	/** Default for blocks without `1/2-majority`/`2/3-majority` on the fence line. */
	majority: Majority;
}

const DEFAULT_SETTINGS: ProConSettings = {
	design: "colored",
	symbol: "star",
	maxWeight: 5,
	hideResults: false,
	majority: "1/2",
};

const MAJORITY_LABELS: Record<Majority, string> = {
	"1/2": "1/2 majority",
	"2/3": "2/3 majority",
};

const TEMPLATE = [
	"```procon",
	"| Side | Argument          | Weight |",
	"| ---- | ----------------- | ------ |",
	"| pro  | A good reason     | 4      |",
	"| con  | A reason against  | 2      |",
	"```",
	"",
].join("\n");

// ─── Cross-render memory ─────────────────────────────────────────────────────
// Every edit rewrites the file, which makes Obsidian re-render the block from
// scratch. To animate *what changed*, we remember the last state per block.

interface Snapshot {
	entries: Entry[];
	tally: Tally;
	/** Verdict, to detect a flip. */
	outcome: Rating;
}
const memory = new Map<string, Snapshot>();
const focusHints = new Map<string, { side: Side }>();
// Viewport position of the block before a write, so the re-rendered block can be put
// back there. Otherwise the scroll position jumps while the block is rebuilt (phones).
const scrollAnchors = new Map<string, number>();
// Show/hide results clicked per block (true = shown). Editable blocks also write it to
// their fence line, but Obsidian doesn't re-render a block when only that line changes,
// so this holds the state until a render reads the same value from the note. For embeds
// (not writable) it is the only place the state lives.
const shownResults = new Map<string, boolean>();

const RATING_LABELS: Record<Rating, string> = {
	empty: "No verdict yet",
	yes: "Yes",
	maybe: "Maybe",
	no: "No",
};

/** Why the verdict came out this way, worded for the selected majority rule. */
const RATING_REASONS: Record<Majority, Record<Rating, string>> = {
	"1/2": {
		empty: "Add arguments to get a verdict",
		yes: "The pros have more than half of the weight",
		maybe: "Tie: both sides weigh the same",
		no: "The cons have more than half of the weight",
	},
	"2/3": {
		empty: "Add arguments to get a verdict",
		yes: "The pros have at least two thirds of the weight",
		maybe: "Neither side has two thirds of the weight",
		no: "The cons have at least two thirds of the weight",
	},
};

// ─── Plugin ──────────────────────────────────────────────────────────────────

export default class ProConPlugin extends Plugin {
	settings: ProConSettings = DEFAULT_SETTINGS;
	renderers = new Set<DecisionRenderer>();

	async onload() {
		await this.loadSettings();

		this.registerMarkdownCodeBlockProcessor("procon", (source, el, ctx) => {
			ctx.addChild(new DecisionRenderer(this, el, source, ctx));
		});

		this.addCommand({
			id: "insert-decision",
			name: "Insert pro/con decision",
			icon: "scale",
			editorCallback: (editor: Editor) => {
				const cursor = editor.getCursor();
				const prefix = cursor.ch > 0 ? "\n" : "";
				editor.replaceRange(prefix + TEMPLATE, cursor);
			},
		});

		this.addSettingTab(new ProConSettingTab(this.app, this));
	}

	onunload() {
		memory.clear();
		focusHints.clear();
		scrollAnchors.clear();
		shownResults.clear();
	}

	async loadSettings() {
		const data = ((await this.loadData()) ?? {}) as Partial<ProConSettings>;
		const s: ProConSettings = { ...DEFAULT_SETTINGS, ...data };
		// Guard against stale or hand-edited values in data.json
		if (!(s.design in DESIGNS)) s.design = DEFAULT_SETTINGS.design;
		if (!(s.symbol in SYMBOLS)) s.symbol = DEFAULT_SETTINGS.symbol;
		if (typeof s.maxWeight !== "number" || s.maxWeight < MIN_MAX_WEIGHT || s.maxWeight > MAX_MAX_WEIGHT) {
			s.maxWeight = DEFAULT_SETTINGS.maxWeight;
		}
		if (typeof s.hideResults !== "boolean") s.hideResults = DEFAULT_SETTINGS.hideResults;
		if (!MAJORITIES.includes(s.majority)) s.majority = DEFAULT_SETTINGS.majority;
		this.settings = s;
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.renderers.forEach((r) => r.render());
	}
}

// ─── Renderer ────────────────────────────────────────────────────────────────

class DecisionRenderer extends MarkdownRenderChild {
	private decision: Decision;
	private key = "";
	/** Maximum weight for this block: the fence line's max-weight=N, else the setting. */
	private maxWeight = DEFAULT_SETTINGS.maxWeight;

	constructor(
		private plugin: ProConPlugin,
		containerEl: HTMLElement,
		private source: string,
		private ctx: MarkdownPostProcessorContext
	) {
		super(containerEl);
		this.decision = parse(source);
	}

	onload() {
		this.plugin.renderers.add(this);
		this.render();
	}

	onunload() {
		this.plugin.renderers.delete(this);
	}

	private get app(): App {
		return this.plugin.app;
	}

	private computeKey(): string {
		const info = this.ctx.getSectionInfo(this.containerEl);
		return `${this.ctx.sourcePath}::${info ? info.lineStart : this.decision.title}`;
	}

	render() {
		const { settings } = this.plugin;
		const d = this.decision;
		const el = this.containerEl;
		this.key = this.computeKey();
		const prev = memory.get(this.key);
		const info = this.ctx.getSectionInfo(el);
		const editable = !!info;
		const opts: BlockOptions = info ? parseFenceOptions(info.text.split(/\r?\n/)[info.lineStart] ?? "") : {};
		const majority = opts.majority ?? settings.majority;
		const hideResults = opts.hideResults ?? settings.hideResults;
		this.maxWeight = opts.maxWeight ?? settings.maxWeight;
		// Results stay hidden until revealed; a block that opts in or out on its fence
		// line gets a button to hide them again.
		const clicked = shownResults.get(this.key);
		// The note has caught up with the click: the fence line is the source again
		if (clicked !== undefined && opts.hideResults === !clicked) shownResults.delete(this.key);
		const hidden = clicked !== undefined ? !clicked : hideResults;
		const canHide = !hidden && (opts.hideResults !== undefined || settings.hideResults || clicked !== undefined);

		el.empty();
		el.addClass("procon-host");
		const root = el.createDiv({ cls: "procon" });
		root.dataset.symbol = settings.symbol;
		if (settings.design === "plain") root.addClass("is-plain");
		if (!editable) root.addClass("is-readonly");
		if (!prev) root.addClass("is-intro");
		if (hidden) root.addClass("is-results-hidden");
		this.isolateEvents(root);

		// Columns
		const marks = diffEntries(prev?.entries, d.entries);
		const cols = root.createDiv({ cls: "procon-columns" });
		const t = tally(d.entries, this.maxWeight);
		const inputs: Partial<Record<Side, HTMLInputElement>> = {};
		for (const side of ["pro", "con"] as Side[]) {
			inputs[side] = this.renderColumn(cols, side, marks, t, editable, !prev, hidden);
		}

		// Result
		const outcome = ratingOf(t, majority);
		if (!hidden) this.renderVerdict(root, t, outcome, majority, canHide, prev);
		else if (d.entries.length > 0) this.renderReveal(root);

		memory.set(this.key, { entries: d.entries.map((e) => ({ ...e })), tally: t, outcome });

		const anchor = scrollAnchors.get(this.key);
		if (anchor !== undefined) {
			scrollAnchors.delete(this.key);
			keepInView(el, anchor);
		}

		const hint = focusHints.get(this.key);
		if (hint) {
			focusHints.delete(this.key);
			const input = inputs[hint.side];
			if (input) whenConnected(input, () => input.focus());
		}
	}

	// ── Columns & entries ──

	private renderColumn(
		cols: HTMLElement,
		side: Side,
		marks: Mark[],
		t: Tally,
		editable: boolean,
		intro: boolean,
		hidden: boolean
	): HTMLInputElement | undefined {
		const d = this.decision;
		const col = cols.createDiv({ cls: `procon-col procon-col-${side}` });

		const head = col.createDiv({ cls: "procon-col-head" });
		setIcon(head.createSpan({ cls: "procon-col-icon" }), side === "pro" ? "thumbs-up" : "thumbs-down");
		head.createSpan({ cls: "procon-col-label", text: side === "pro" ? "Pro" : "Con" });
		const count = d.entries.filter((e) => e.side === side).length;
		head.createSpan({ cls: "procon-col-count", text: `${count}` });
		// The sums give the result away, so they hide with it
		if (!hidden) {
			const sum = head.createSpan({ cls: "procon-col-sum" });
			sum.createSpan({ text: "Σ " });
			const sumNum = sum.createSpan({ text: String(side === "pro" ? t.pro : t.con) });
			const prevSum = memory.get(this.key)?.tally[side];
			if (prevSum !== undefined) animateNumber(sumNum, prevSum, side === "pro" ? t.pro : t.con);
		}

		const list = col.createDiv({ cls: "procon-list" });
		list.dataset.side = side;
		let n = 0;
		d.entries.forEach((e, i) => {
			if (e.side !== side) return;
			this.renderEntry(list, e, i, marks[i], editable, intro ? n++ : -1);
		});
		if (count === 0) {
			list.createDiv({
				cls: "procon-empty",
				text: side === "pro" ? "No arguments in favour yet" : "No arguments against yet",
			});
		}

		if (!editable) return undefined;
		const add = col.createDiv({ cls: "procon-add" });
		setIcon(add.createSpan({ cls: "procon-add-icon" }), "plus");
		const input = add.createEl("input", {
			type: "text",
			placeholder: side === "pro" ? "Add a pro…" : "Add a con…",
		});
		let submitted = false;
		input.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				submitted = true;
				// Keep the field focused, so the user can type the next one
				this.addEntry(side, input.value, side);
			} else if (ev.key === "Escape") {
				input.value = "";
				input.blur();
			}
		});
		// Clicking or tapping elsewhere adds the typed text too, so it isn't lost
		input.addEventListener("blur", (ev) => {
			if (submitted) return;
			// Moving straight to the other add field: keep the focus there after the re-render
			const next = ev.relatedTarget as HTMLElement | null;
			const nextAdd = next && this.containerEl.contains(next) ? next.closest(".procon-add") : null;
			const focusSide: Side | undefined = nextAdd ? (nextAdd.closest(".procon-col-con") ? "con" : "pro") : undefined;
			this.addEntry(side, input.value, focusSide);
		});
		return input;
	}

	private renderEntry(list: HTMLElement, e: Entry, index: number, mark: Mark, editable: boolean, introOrder: number) {
		const card = list.createDiv({ cls: `procon-item procon-item-${e.side}` });
		card.dataset.index = String(index);
		if (mark) card.addClass(`is-${mark.kind}`);
		if (introOrder >= 0) card.setCssProps({ "--pc-delay": `${80 + introOrder * 55}ms` });

		if (editable) {
			const grip = card.createDiv({ cls: "procon-grip", attr: { "aria-label": "Drag to move" } });
			setIcon(grip, "grip-vertical");
			grip.addEventListener("pointerdown", (ev) => this.startDrag(ev, grip, card, index));
		}

		const text = card.createDiv({ cls: "procon-text", text: e.text });
		text.dataset.placeholder = "Empty argument";
		this.makeEditable(text, e.text, editable, (v) => {
			if (!v) this.removeEntry(index, card);
			else this.updateEntry(index, { text: v });
		});

		this.renderWeight(card, e, index, mark, editable);

		if (editable) {
			const actions = card.createDiv({ cls: "procon-actions" });
			const flip = actions.createEl("button", {
				cls: "procon-btn clickable-icon",
				attr: { "aria-label": e.side === "pro" ? "Move to con" : "Move to pro" },
			});
			setIcon(flip, "arrow-left-right");
			flip.addEventListener("click", () =>
				this.updateEntry(index, { side: e.side === "pro" ? "con" : "pro" })
			);
			const del = actions.createEl("button", {
				cls: "procon-btn procon-btn-delete clickable-icon",
				attr: { "aria-label": "Remove" },
			});
			setIcon(del, "x");
			del.addEventListener("click", () => this.removeEntry(index, card));
		}
	}

	private renderWeight(card: HTMLElement, e: Entry, index: number, mark: Mark, editable: boolean) {
		const max = this.maxWeight;
		const char = SYMBOLS[this.plugin.settings.symbol]?.char ?? "★";
		const weight = Math.min(e.weight, max);
		const prevWeight = mark?.prevWeight !== undefined ? Math.min(mark.prevWeight, max) : weight;

		const wrap = card.createDiv({
			cls: "procon-weight",
			attr: {
				role: "slider",
				"aria-label": "Weight",
				"aria-valuemin": "1",
				"aria-valuemax": String(max),
				"aria-valuenow": String(weight),
			},
		});
		if (editable) wrap.tabIndex = 0;

		// Symbols come in groups of 5 that wrap as a unit, so a high max weight breaks into
		// rows (5 + 5) instead of squeezing the text.
		const syms: HTMLElement[] = [];
		let group: HTMLElement = wrap;
		for (let i = 1; i <= max; i++) {
			if (i % SYMBOL_GROUP === 1) group = wrap.createSpan({ cls: "procon-sym-group" });
			const s = group.createSpan({ cls: "procon-sym", text: char });
			if (i <= weight) s.addClass("is-filled");
			if (i > prevWeight && i <= weight) {
				s.addClass("is-pop");
				s.setCssProps({ "--pc-delay": `${(i - prevWeight - 1) * 60}ms` });
			} else if (i <= prevWeight && i > weight) {
				s.addClass("is-drop");
			}
			syms.push(s);
			if (!editable) continue;
			s.addEventListener("mouseenter", () =>
				syms.forEach((x, j) => x.toggleClass("is-preview", j < i))
			);
			s.addEventListener("click", () => this.updateEntry(index, { weight: i }));
		}
		wrap.createSpan({ cls: "procon-weight-num", text: String(weight) });

		if (!editable) return;
		wrap.addEventListener("mouseleave", () => syms.forEach((x) => x.removeClass("is-preview")));
		wrap.addEventListener("keydown", (ev) => {
			let next = weight;
			if (ev.key === "ArrowRight" || ev.key === "ArrowUp") next = Math.min(max, weight + 1);
			else if (ev.key === "ArrowLeft" || ev.key === "ArrowDown") next = Math.max(1, weight - 1);
			else if (/^[1-9]$/.test(ev.key)) next = Math.min(max, Number(ev.key));
			else return;
			ev.preventDefault();
			if (next !== weight) this.updateEntry(index, { weight: next });
		});
	}

	// ── Verdict ──

	private renderVerdict(
		root: HTMLElement,
		t: Tally,
		outcome: Rating,
		majority: Majority,
		canHide: boolean,
		prev: Snapshot | undefined
	) {
		const box = root.createDiv({ cls: `procon-verdict is-${outcome}` });
		if (prev && prev.outcome !== outcome) box.addClass("is-flipped");

		const body = box.createDiv({ cls: "procon-verdict-body" });

		// Verdict line, naming the majority rule it was decided by
		const text = body.createDiv({ cls: "procon-rating" });
		text.createSpan({ cls: "procon-rating-label", text: RATING_LABELS[outcome] });
		text.createSpan({ cls: "procon-rating-detail", text: RATING_REASONS[majority][outcome] });
		text.createSpan({ cls: "procon-rating-rule", text: MAJORITY_LABELS[majority] });

		// Tug-of-war meter
		// The fill widths come from --pc-share (0–100) in CSS; changing it animates the bar.
		const meter = body.createDiv({ cls: "procon-meter" });
		meter.createDiv({ cls: "procon-meter-pro" });
		meter.createDiv({ cls: "procon-meter-con" });
		const share = (x: Tally) => (x.total ? (x.pro / x.total) * 100 : 50);
		const from = prev ? share(prev.tally) : 50;
		const to = share(t);
		meter.setCssProps({ "--pc-share": String(from) });
		whenConnected(meter, () => meter.setCssProps({ "--pc-share": String(to) }));

		const legend = body.createDiv({ cls: "procon-meter-legend" });
		const l = legend.createSpan({ cls: "procon-legend-pro" });
		const lNum = l.createSpan({ text: String(t.pro) });
		l.createSpan({ text: ` pro · ${Math.round(to)}%` });
		if (canHide) {
			const hide = legend.createEl("button", {
				cls: "procon-btn procon-hide clickable-icon",
				attr: { "aria-label": "Hide results" },
			});
			setIcon(hide, "eye-off");
			hide.addEventListener("click", () => void this.setRevealed(false));
		}
		const r = legend.createSpan({ cls: "procon-legend-con" });
		r.createSpan({ text: `${Math.round(100 - to)}% · ` });
		const rNum = r.createSpan({ text: String(t.con) });
		r.createSpan({ text: " con" });
		animateNumber(lNum, prev ? prev.tally.pro : 0, t.pro);
		animateNumber(rNum, prev ? prev.tally.con : 0, t.con);
	}

	/** Stands in for the result while it is hidden. */
	private renderReveal(root: HTMLElement) {
		const box = root.createDiv({ cls: "procon-verdict procon-reveal-box" });
		const btn = box.createEl("button", { cls: "procon-reveal" });
		setIcon(btn.createSpan({ cls: "procon-reveal-icon" }), "eye");
		btn.createSpan({ text: "Show results" });
		btn.addEventListener("click", () => void this.setRevealed(true));
	}

	/** Shows or hides the results, stored on the fence line (or in memory for embeds). */
	private async setRevealed(show: boolean) {
		shownResults.set(this.key, show);
		if (this.ctx.getSectionInfo(this.containerEl)) {
			// Editable blocks keep the state in the note itself, so it survives reloads
			await this.rewrite(() =>
				writeFence(this.app, this.ctx, this.containerEl, (line) => setFenceOption(line, "hideResults", !show))
			);
		}
		// Obsidian doesn't re-render the block for a changed fence line, so do it here
		this.render();
	}

	// ── Editing helpers ──

	private makeEditable(el: HTMLElement, original: string, editable: boolean, onCommit: (v: string) => void) {
		if (!editable) return;
		el.contentEditable = "plaintext-only";
		el.spellcheck = true;
		el.enterKeyHint = "done"; // Enter commits, so show "Done" on phone keyboards
		el.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				el.blur();
			} else if (ev.key === "Escape") {
				el.textContent = original;
				el.blur();
			}
		});
		el.addEventListener("blur", () => {
			const v = (el.textContent ?? "").replace(/\s+/g, " ").trim();
			if (v !== original) onCommit(v);
		});
	}

	/** Keep CodeMirror (Live Preview) from reacting to clicks and keys inside the widget. */
	private isolateEvents(root: HTMLElement) {
		const events = [
			"mousedown", "mouseup", "click", "dblclick", "pointerdown", "pointerup",
			"touchstart", "touchend", "contextmenu",
			"keydown", "keyup", "keypress", "beforeinput", "input",
			"paste", "cut", "copy",
		];
		for (const name of events) root.addEventListener(name, (ev) => ev.stopPropagation());
	}

	/**
	 * Pointer-based drag (works with mouse, pen and touch — HTML5 drag & drop
	 * does not work on phones). The card follows the pointer; on release it is
	 * moved to the column/position under the pointer.
	 */
	private startDrag(ev: PointerEvent, grip: HTMLElement, card: HTMLElement, index: number) {
		if (ev.button !== 0) return;
		ev.preventDefault();
		grip.setPointerCapture(ev.pointerId);
		const startX = ev.clientX;
		const startY = ev.clientY;
		let moved = false;
		let drop: { side: Side; before: number | null } | null = null;

		const onMove = (e: PointerEvent) => {
			const dx = e.clientX - startX;
			const dy = e.clientY - startY;
			if (!moved && Math.hypot(dx, dy) < 5) return;
			moved = true;
			card.addClass("is-dragging");
			card.setCssProps({ "--pc-drag-x": `${dx}px`, "--pc-drag-y": `${dy}px` });
			drop = this.showDropTarget(e.clientX, e.clientY);
		};
		const onEnd = (e: PointerEvent) => {
			grip.removeEventListener("pointermove", onMove);
			grip.removeEventListener("pointerup", onEnd);
			grip.removeEventListener("pointercancel", onEnd);
			if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
			card.removeClass("is-dragging");
			card.setCssProps({ "--pc-drag-x": "", "--pc-drag-y": "" });
			this.clearDropIndicators();
			if (moved && drop && e.type === "pointerup") this.moveEntry(index, drop.side, drop.before);
		};
		grip.addEventListener("pointermove", onMove);
		grip.addEventListener("pointerup", onEnd);
		grip.addEventListener("pointercancel", onEnd);
	}

	/** Highlights where a dragged card would land and returns that position. */
	private showDropTarget(x: number, y: number): { side: Side; before: number | null } | null {
		this.clearDropIndicators();
		const lists = Array.from(this.containerEl.querySelectorAll<HTMLElement>(".procon-list"));
		for (const list of lists) {
			const col = list.closest(".procon-col") ?? list;
			const r = col.getBoundingClientRect();
			if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
			const cards = Array.from(list.querySelectorAll<HTMLElement>(".procon-item:not(.is-dragging)"));
			const target = cards.find((c) => {
				const cr = c.getBoundingClientRect();
				return y < cr.top + cr.height / 2;
			});
			if (target) target.addClass("is-drop-before");
			else list.addClass("is-drop-end");
			return {
				side: list.dataset.side as Side,
				before: target ? Number(target.dataset.index) : null,
			};
		}
		return null;
	}

	private clearDropIndicators() {
		this.containerEl.querySelectorAll(".is-drop-before").forEach((x) => x.removeClass("is-drop-before"));
		this.containerEl.querySelectorAll(".is-drop-end").forEach((x) => x.removeClass("is-drop-end"));
	}

	// ── Mutations ──

	/** Adds an entry; `focusSide` is the add field to focus after the re-render. */
	private addEntry(side: Side, raw: string, focusSide?: Side) {
		let text = raw.replace(/\s+/g, " ").trim();
		if (!text) return;
		const max = this.maxWeight;
		let weight = Math.ceil(max / 2);
		// Quick weight: "Better salary !4"
		const m = text.match(/\s*!(\d+)$/);
		if (m) {
			weight = Math.min(max, Math.max(1, Number(m[1])));
			text = text.slice(0, m.index).trim();
		}
		const entries = this.decision.entries.slice();
		let last = -1;
		entries.forEach((e, i) => e.side === side && (last = i));
		entries.splice(last >= 0 ? last + 1 : entries.length, 0, { side, text, weight });
		void this.commit({ ...this.decision, entries }, focusSide ? { side: focusSide } : undefined);
	}

	private updateEntry(index: number, patch: Partial<Entry>) {
		const entries = this.decision.entries.map((e, i) => (i === index ? { ...e, ...patch } : e));
		void this.commit({ ...this.decision, entries });
	}

	private removeEntry(index: number, card: HTMLElement) {
		card.addClass("is-removing");
		window.setTimeout(() => {
			const entries = this.decision.entries.filter((_, i) => i !== index);
			void this.commit({ ...this.decision, entries });
		}, 260);
	}

	private moveEntry(from: number, side: Side, before: number | null) {
		const entries = this.decision.entries.map((e) => ({ ...e }));
		const [item] = entries.splice(from, 1);
		item.side = side;
		let at: number;
		if (before !== null) {
			at = before > from ? before - 1 : before;
		} else {
			let last = -1;
			entries.forEach((e, i) => e.side === side && (last = i));
			at = last >= 0 ? last + 1 : entries.length;
		}
		entries.splice(at, 0, item);
		void this.commit({ ...this.decision, entries });
	}

	private async commit(next: Decision, focus?: { side: Side }) {
		const text = serialize(next);
		if (text === this.source.trim()) {
			this.decision = next;
			return;
		}
		if (focus) focusHints.set(this.key, focus);
		await this.rewrite(() => writeBlock(this.app, this.ctx, this.containerEl, text), !!focus);
	}

	/** Runs a write that re-renders the block, keeping its scroll position. */
	private async rewrite(write: () => Promise<boolean>, keepFocus = false) {
		// A focused star/button sits inside the editor's content, so the editor thinks it
		// has focus and resets its cursor on the rewrite, which scrolls on phones.
		const active = this.containerEl.ownerDocument.activeElement;
		if (!keepFocus && active && this.containerEl.contains(active)) (active as HTMLElement).blur();
		scrollAnchors.set(this.key, this.containerEl.getBoundingClientRect().top);
		const ok = await write();
		if (!ok) {
			focusHints.delete(this.key);
			scrollAnchors.delete(this.key);
			new Notice("Couldn't find this decision in the file. Please edit it in source mode.");
		}
	}
}

// ─── File writing ────────────────────────────────────────────────────────────

function findSourceEditor(app: App, path: string): Editor | null {
	let found: Editor | null = null;
	app.workspace.iterateAllLeaves((leaf) => {
		const v = leaf.view;
		if (!found && v instanceof MarkdownView && v.file?.path === path && v.getMode() === "source") {
			found = v.editor;
		}
	});
	return found;
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*procon\b/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

async function writeBlock(app: App, ctx: MarkdownPostProcessorContext, el: HTMLElement, content: string) {
	const info = ctx.getSectionInfo(el);
	const file = app.vault.getAbstractFileByPath(ctx.sourcePath);
	if (!info || !(file instanceof TFile)) return false;
	const { lineStart, lineEnd } = info;

	const editor = findSourceEditor(app, file.path);
	if (editor) {
		if (!FENCE_OPEN.test(editor.getLine(lineStart)) || !FENCE_CLOSE.test(editor.getLine(lineEnd))) return false;
		editor.replaceRange(content + "\n", { line: lineStart + 1, ch: 0 }, { line: lineEnd, ch: 0 });
		return true;
	}

	let ok = false;
	await app.vault.process(file, (data) => {
		const eol = data.includes("\r\n") ? "\r\n" : "\n";
		const lines = data.split(/\r?\n/);
		if (!FENCE_OPEN.test(lines[lineStart] ?? "") || !FENCE_CLOSE.test(lines[lineEnd] ?? "")) return data;
		lines.splice(lineStart + 1, lineEnd - lineStart - 1, ...content.split("\n"));
		ok = true;
		return lines.join(eol);
	});
	return ok;
}

/** Rewrites the block's opening fence line (where the per-block options live). */
async function writeFence(app: App, ctx: MarkdownPostProcessorContext, el: HTMLElement, edit: (line: string) => string) {
	const info = ctx.getSectionInfo(el);
	const file = app.vault.getAbstractFileByPath(ctx.sourcePath);
	if (!info || !(file instanceof TFile)) return false;
	const { lineStart } = info;

	const editor = findSourceEditor(app, file.path);
	if (editor) {
		const line = editor.getLine(lineStart);
		if (!FENCE_OPEN.test(line)) return false;
		editor.replaceRange(edit(line), { line: lineStart, ch: 0 }, { line: lineStart, ch: line.length });
		return true;
	}

	let ok = false;
	await app.vault.process(file, (data) => {
		const eol = data.includes("\r\n") ? "\r\n" : "\n";
		const lines = data.split(/\r?\n/);
		if (!FENCE_OPEN.test(lines[lineStart] ?? "")) return data;
		lines[lineStart] = edit(lines[lineStart]);
		ok = true;
		return lines.join(eol);
	});
	return ok;
}

// ─── Small utilities ─────────────────────────────────────────────────────────

/** Runs `cb` one frame after `el` is in the DOM and laid out, so CSS transitions fire. */
function whenConnected(el: HTMLElement, cb: () => void, tries = 120) {
	if (el.isConnected) {
		el.getBoundingClientRect();
		window.requestAnimationFrame(() => window.requestAnimationFrame(cb));
	} else if (tries > 0) {
		window.requestAnimationFrame(() => whenConnected(el, cb, tries - 1));
	} else {
		cb();
	}
}

/**
 * Scrolls the nearest scroll container so `el` sits at viewport offset `top` again.
 * Corrects before the first paint after `el` is attached, then on every scroll event
 * for a moment, so a jump is undone before it is drawn (a visible jump makes
 * Obsidian mobile flash its toolbar). Stops as soon as the user scrolls.
 */
function keepInView(el: HTMLElement, top: number, duration = 400) {
	let scroller: HTMLElement | null = null;
	let end = 0;
	let frames = 0;
	const done = new AbortController();
	const correct = () => {
		if (!scroller || !el.isConnected) return;
		const drift = el.getBoundingClientRect().top - top;
		if (Math.abs(drift) > 1) scroller.scrollTop += drift;
	};
	const step = (now: number) => {
		if (done.signal.aborted) return;
		if (!scroller) {
			// Not attached yet: check again next frame (still before that frame is painted)
			if (!el.isConnected) {
				if (++frames < 120) window.requestAnimationFrame(step);
				return;
			}
			scroller = scrollParent(el);
			if (!scroller) return;
			const opts = { passive: true, signal: done.signal };
			scroller.addEventListener("scroll", correct, opts);
			scroller.addEventListener("wheel", () => done.abort(), opts);
			scroller.addEventListener("touchstart", () => done.abort(), opts);
			end = now + duration;
			frames = 0;
		}
		correct();
		// At least a few frames, in case frames are throttled
		if (now < end || ++frames < 5) window.requestAnimationFrame(step);
		else done.abort();
	};
	step(performance.now());
}

function scrollParent(el: HTMLElement): HTMLElement | null {
	for (let p = el.parentElement; p; p = p.parentElement) {
		const { overflowY } = getComputedStyle(p);
		if ((overflowY === "auto" || overflowY === "scroll") && p.scrollHeight > p.clientHeight) return p;
	}
	return (el.ownerDocument.scrollingElement as HTMLElement | null) ?? null;
}

function animateNumber(el: HTMLElement, from: number, to: number, duration = 700) {
	if (from === to || el.closest(".is-plain")) {
		el.textContent = String(to);
		return;
	}
	el.textContent = String(from);
	whenConnected(el, () => {
		const start = performance.now();
		const step = (now: number) => {
			const p = Math.min(1, (now - start) / duration);
			const eased = 1 - Math.pow(1 - p, 3);
			el.textContent = String(Math.round(from + (to - from) * eased));
			if (p < 1) window.requestAnimationFrame(step);
		};
		window.requestAnimationFrame(step);
	});
}

// ─── Settings tab ────────────────────────────────────────────────────────────

const SETTING_TEXT = {
	design: {
		name: "Design",
		desc: "Colored uses colors and animations; plain is a quiet look with minimal color and no animations.",
	},
	symbol: { name: "Weight symbol", desc: "How argument weights are drawn." },
	maxWeight: {
		name: "Maximum weight",
		desc: "Number of symbols per argument. Higher weights in the file are capped to this. Override per decision with max-weight=N after procon on the code block's first line.",
	},
	hideResults: {
		name: "Hide results until revealed",
		desc: "Show a button instead of the result until you click it, so the result doesn't sway you while you collect arguments. Override per decision with hide-results or show-results after procon on the code block's first line.",
	},
	majority: {
		name: "Verdict",
		desc: "How much of the total weight a side needs for a yes or no. 1/2 majority: the heavier side wins, a tie is maybe. 2/3 majority: a side needs at least two thirds of the weight (twice as much as the other side), otherwise maybe. Override per decision with 1/2-majority or 2/3-majority after procon on the code block's first line.",
	},
};

class ProConSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: ProConPlugin) {
		super(app, plugin);
	}

	/** Obsidian 1.13+: declarative settings, which also show up in the settings search. */
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				...SETTING_TEXT.design,
				control: { type: "dropdown", key: "design", options: { ...DESIGNS } },
			},
			{
				...SETTING_TEXT.symbol,
				control: {
					type: "dropdown",
					key: "symbol",
					options: Object.fromEntries(Object.entries(SYMBOLS).map(([key, s]) => [key, s.label])),
				},
			},
			{
				...SETTING_TEXT.maxWeight,
				control: { type: "slider", key: "maxWeight", min: MIN_MAX_WEIGHT, max: MAX_MAX_WEIGHT, step: 1 },
			},
			{
				...SETTING_TEXT.majority,
				control: { type: "dropdown", key: "majority", options: { ...MAJORITY_LABELS } },
			},
			{
				...SETTING_TEXT.hideResults,
				control: { type: "toggle", key: "hideResults" },
			},
		];
	}

	getControlValue(key: string): unknown {
		return this.plugin.settings[key as keyof ProConSettings];
	}

	async setControlValue(key: string, value: unknown) {
		this.plugin.settings = { ...this.plugin.settings, [key]: value };
		await this.plugin.saveSettings();
	}

	/** Obsidian before 1.13 renders the tab imperatively. Not called when getSettingDefinitions() is used. */
	display() {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName(SETTING_TEXT.design.name)
			.setDesc(SETTING_TEXT.design.desc)
			.addDropdown((dd) => {
				for (const [key, label] of Object.entries(DESIGNS)) dd.addOption(key, label);
				dd.setValue(this.plugin.settings.design).onChange(async (v) => {
					this.plugin.settings.design = v as DesignKey;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName(SETTING_TEXT.symbol.name)
			.setDesc(SETTING_TEXT.symbol.desc)
			.addDropdown((dd) => {
				for (const [key, s] of Object.entries(SYMBOLS)) dd.addOption(key, s.label);
				dd.setValue(this.plugin.settings.symbol).onChange(async (v) => {
					this.plugin.settings.symbol = v as SymbolKey;
					await this.plugin.saveSettings();
				});
			});

		// Shows the slider value inline, like the declarative slider does on 1.13+.
		let valueEl: HTMLElement | undefined;
		const maxWeight = new Setting(containerEl)
			.setName(SETTING_TEXT.maxWeight.name)
			.setDesc(SETTING_TEXT.maxWeight.desc)
			.addSlider((sl) =>
				sl
					.setLimits(MIN_MAX_WEIGHT, MAX_MAX_WEIGHT, 1)
					.setValue(this.plugin.settings.maxWeight)
					.onChange(async (v) => {
						if (valueEl) valueEl.textContent = String(v);
						this.plugin.settings.maxWeight = v;
						await this.plugin.saveSettings();
					})
			);
		valueEl = maxWeight.controlEl.createSpan({ text: String(this.plugin.settings.maxWeight) });

		new Setting(containerEl)
			.setName(SETTING_TEXT.majority.name)
			.setDesc(SETTING_TEXT.majority.desc)
			.addDropdown((dd) => {
				for (const [key, label] of Object.entries(MAJORITY_LABELS)) dd.addOption(key, label);
				dd.setValue(this.plugin.settings.majority).onChange(async (v) => {
					this.plugin.settings.majority = v as Majority;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName(SETTING_TEXT.hideResults.name)
			.setDesc(SETTING_TEXT.hideResults.desc)
			.addToggle((tg) =>
				tg.setValue(this.plugin.settings.hideResults).onChange(async (v) => {
					this.plugin.settings.hideResults = v;
					await this.plugin.saveSettings();
				})
			);
	}
}
