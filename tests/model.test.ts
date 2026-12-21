// Run with `npm test` (Node ≥ 22.18 runs TypeScript directly via type stripping).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	diffEntries,
	parse,
	parseFenceOptions,
	parseWeight,
	ratingOf,
	serialize,
	setFenceOption,
	tally,
} from "../src/model.ts";
import type { Entry } from "../src/model.ts";

test("parses sides, weights and an optional title", () => {
	const d = parse(
		[
			"## Move to Berlin?",
			"| Side | Argument | Weight |",
			"|:--|---|--:|",
			"| + | Better jobs | ★★★★ |",
			"| contra | Rent | 3 |",
			"| Pro | Friends | 🔥🔥 |",
			"| nonsense | ignored | 2 |",
		].join("\n")
	);
	assert.equal(d.title, "Move to Berlin?");
	assert.equal(d.level, 2);
	assert.deepEqual(d.entries, [
		{ side: "pro", text: "Better jobs", weight: 4 },
		{ side: "con", text: "Rent", weight: 3 },
		{ side: "pro", text: "Friends", weight: 2 },
	]);
});

test("words in the weight column never count as a weight", () => {
	assert.equal(parseWeight("lots"), 1);
	assert.equal(parseWeight(""), 1);
	assert.equal(parseWeight("0"), 1);
	assert.equal(parseWeight("7"), 7);
});

test("escaped pipes survive a round trip", () => {
	const src = String.raw`| Side | Argument | Weight |
|---|---|---|
| + | Better jobs \| salary | 4 |`;
	const d = parse(src);
	assert.equal(d.entries[0].text, "Better jobs | salary");
	assert.deepEqual(parse(serialize(d)), d);
});

test("serialize keeps the title and its heading level", () => {
	const d = parse("### Title\n| pro | A | 2 |");
	assert.match(serialize(d), /^### Title\n/);
});

test("serialize omits the title line when there is none", () => {
	const out = serialize({ title: "", level: 2, entries: [{ side: "con", text: "B", weight: 1 }] });
	assert.ok(out.startsWith("| Side"));
});

test("tally caps weights at the maximum", () => {
	const entries: Entry[] = [
		{ side: "pro", text: "a", weight: 9 },
		{ side: "con", text: "b", weight: 3 },
	];
	const t = tally(entries, 5);
	assert.deepEqual([t.pro, t.con, t.total], [5, 3, 8]);
});

test("diffEntries marks new, changed and moved entries", () => {
	const prev: Entry[] = [
		{ side: "pro", text: "a", weight: 3 },
		{ side: "con", text: "b", weight: 2 },
	];
	const next: Entry[] = [
		{ side: "pro", text: "a", weight: 5 },
		{ side: "pro", text: "b", weight: 2 },
		{ side: "con", text: "c", weight: 1 },
	];
	assert.deepEqual(diffEntries(prev, next), [
		{ kind: "changed", prevWeight: 3 },
		{ kind: "moved" },
		{ kind: "new" },
	]);
	assert.deepEqual(diffEntries(undefined, next), [null, null, null]);
});

test("1/2 majority: the heavier side wins, a tie is maybe", () => {
	const r = (pro: number, con: number) => ratingOf({ pro, con, total: pro + con }, "1/2");
	assert.equal(r(0, 0), "empty");
	assert.equal(r(5, 4), "yes");
	assert.equal(r(3, 3), "maybe");
	assert.equal(r(4, 5), "no");
	assert.equal(r(0, 1), "no");
});

test("2/3 majority: a side needs twice the weight of the other", () => {
	const r = (pro: number, con: number) => ratingOf({ pro, con, total: pro + con }, "2/3");
	assert.equal(r(0, 0), "empty");
	assert.equal(r(4, 2), "yes");
	assert.equal(r(3, 0), "yes");
	assert.equal(r(5, 3), "maybe");
	assert.equal(r(3, 3), "maybe");
	assert.equal(r(2, 4), "no");
	assert.equal(r(0, 1), "no");
});

test("reads per-block options from the fence line", () => {
	assert.deepEqual(parseFenceOptions("```procon"), {});
	assert.deepEqual(parseFenceOptions("```procon hide-results 2/3-majority"), { hideResults: true, majority: "2/3" });
	assert.deepEqual(parseFenceOptions("~~~~ ProCon Show-Results, 1/2-Majority"), { hideResults: false, majority: "1/2" });
	assert.deepEqual(parseFenceOptions("```procon unknown"), {});
	assert.deepEqual(parseFenceOptions("```procon max-weight=7 2/3-majority"), { maxWeight: 7, majority: "2/3" });
	assert.deepEqual(parseFenceOptions("```procon Max-Weight=99"), { maxWeight: 20 });
	assert.deepEqual(parseFenceOptions("```procon max-weight=20"), { maxWeight: 20 });
	assert.deepEqual(parseFenceOptions("```procon max-weight=1"), { maxWeight: 3 });
	assert.deepEqual(parseFenceOptions("```procon max-weight=x"), {});
});

test("sets one fence option and keeps the others", () => {
	assert.equal(setFenceOption("```procon", "hideResults", false), "```procon show-results");
	assert.equal(setFenceOption("```procon 2/3-majority hide-results", "hideResults", false), "```procon 2/3-majority show-results");
	assert.equal(setFenceOption("```procon 1/2-majority", "majority", "2/3"), "```procon 2/3-majority");
	assert.equal(setFenceOption("  ````procon show-results", "hideResults", true), "  ````procon hide-results");
	assert.equal(setFenceOption("not a fence", "hideResults", true), "not a fence");
	assert.equal(setFenceOption("```procon max-weight=7", "hideResults", false), "```procon max-weight=7 show-results");
});
