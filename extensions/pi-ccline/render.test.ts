import assert from "node:assert/strict";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	extensionStatusLine,
	loadingNotice,
	mergeStatusIntoLastLine,
	missingBinaryNotice,
	normalizeFrame,
	noticeFrame,
	sanitizeStatusText,
	withStaleMarker,
} from "./render.ts";

const RED = "\u001b[31m";
const RESET = "\u001b[0m";

test("splits ccline output into footer lines and drops trailing blanks", () => {
	const stdout = `${RED}one${RESET}\n${RED}two${RESET}\n\n`;
	assert.deepEqual(normalizeFrame(stdout, 80), [`${RED}one${RESET}`, `${RED}two${RESET}`]);
});

test("strips carriage returns", () => {
	assert.deepEqual(normalizeFrame("a\r\nb\r\n", 80), ["a", "b"]);
});

test("truncates by visible width, not string length", () => {
	const line = `${RED}${"日".repeat(20)}${RESET}`;
	assert.equal(visibleWidth(line), 40);
	assert.notEqual(line.length, visibleWidth(line));
	const [truncated = ""] = normalizeFrame(line, 10);
	assert.ok(visibleWidth(truncated) <= 10, `visible width was ${visibleWidth(truncated)}`);
});

test("keeps a line that already fits untouched", () => {
	const line = `${RED}abc${RESET}`;
	assert.deepEqual(normalizeFrame(line, 3), [line]);
});

test("narrow widths do not overflow", () => {
	for (const width of [1, 2, 5]) {
		const [line = ""] = normalizeFrame(`${RED}model · dir · 15% · 120k tokens${RESET}`, width);
		assert.ok(visibleWidth(line) <= width, `width ${width} produced ${visibleWidth(line)}`);
	}
});

test("empty output normalizes to no lines so the caller can keep the last frame", () => {
	assert.deepEqual(normalizeFrame("", 80), []);
	assert.deepEqual(normalizeFrame("\n\n", 80), []);
});

test("notices fit the width", () => {
	for (const frame of [loadingNotice(6), missingBinaryNotice(20), noticeFrame("ccline failed: exit 1", 12)]) {
		assert.equal(frame.length, 1);
		assert.ok(visibleWidth(frame[0] ?? "") <= 20);
	}
});

test("stale marker is appended only when it still fits", () => {
	const lines = ["short"];
	assert.deepEqual(withStaleMarker(lines, 20, " ·stale"), ["short ·stale"]);
	assert.deepEqual(withStaleMarker(lines, 7, " ·stale"), ["short"]);
	assert.deepEqual(withStaleMarker([], 20, " ·stale"), []);
});

test("stale marker respects ANSI width on the last line", () => {
	const lines = [`${RED}12345${RESET}`];
	const marked = withStaleMarker(lines, 11, "xx");
	assert.equal(marked.length, 1);
	assert.ok(visibleWidth(marked[0] ?? "") <= 11);
});

test("extension statuses become one sorted row like the built-in footer", () => {
	const statuses = new Map([
		["cursor-fast", "Fast"],
		["alpha", "first"],
	]);
	assert.equal(extensionStatusLine(statuses, 80), "first \u2502 Fast");
});

test("status text is collapsed to a single line", () => {
	assert.equal(sanitizeStatusText("a\nb\tc  \r\nd"), "a b c d");
	assert.equal(extensionStatusLine(new Map([["k", "one\ntwo"]]), 80), "one two");
});

test("blank statuses are dropped and an empty set produces no row", () => {
	assert.equal(extensionStatusLine(new Map([["k", "   "]]) as Map<string, string>, 80), null);
	assert.equal(extensionStatusLine(new Map(), 80), null);
	assert.equal(extensionStatusLine(null, 80), null);
	assert.equal(extensionStatusLine(undefined, 80), null);
});

test("a long status row is truncated by visible width with the dim ellipsis", () => {
	const row = extensionStatusLine(new Map([["k", "日".repeat(20)]]), 10, "...");
	assert.ok(row !== null);
	assert.ok(visibleWidth(row) <= 10, `visible width was ${visibleWidth(row ?? "")}`);
	assert.ok((row ?? "").replace(/\u001b\[[0-9;]*m/g, "").endsWith("..."));
});

test("a badge adds its icon and color to the matching status key only", () => {
	const statuses = new Map([
		["mcp", "connected"],
		["pi-herdr-pstack", "poteto-mode"],
	]);
	const line = extensionStatusLine(statuses, 80, "…", {
		badges: { "pi-herdr-pstack": { icon: "R", color: "accent" } },
		colorize: (color, text) => `[${color}]${text}`,
	});
	assert.equal(line, "connected \u2502 [accent]R poteto-mode");
});

test("a strip prefix replaces a leading stand-in glyph and nothing else", () => {
	const badges = { "workspace-history": { icon: "C", color: "muted", stripPrefix: "\u27f2" } };
	const colorize = (color: string, text: string) => `[${color}]${text}`;
	const line = extensionStatusLine(new Map([["workspace-history", "\u27f2 history"]]), 80, "\u2026", { badges, colorize });
	assert.equal(line, "[muted]C history");
	// The failure wording loses the same arrow and keeps its reason.
	const failed = extensionStatusLine(
		new Map([["workspace-history", "\u27f2 history: snapshot failed"]]),
		80,
		"\u2026",
		{ badges, colorize },
	);
	assert.equal(failed, "[muted]C history: snapshot failed");
	// No replacement icon means the sender's arrow stays: clearing the badge
	// must bring the original wording back.
	const cleared = extensionStatusLine(
		new Map([["workspace-history", "\u27f2 history"]]),
		80,
		"\u2026",
		{ badges: { "workspace-history": { icon: "", color: "muted", stripPrefix: "\u27f2" } }, colorize },
	);
	assert.equal(cleared, "[muted]\u27f2 history");
	// A prefix mid-text, or text the sender already styled, stays as sent.
	const kept = extensionStatusLine(new Map([["workspace-history", "see \u27f2 history"]]), 80, "\u2026", { badges, colorize });
	assert.equal(kept, "[muted]C see \u27f2 history");
	const styled = extensionStatusLine(new Map([["workspace-history", `${RED}\u27f2 history${RESET}`]]), 80, "\u2026", { badges, colorize });
	assert.equal(styled, `[muted]C ${RED}\u27f2 history${RESET}`);
});

test("a status that colors itself keeps its colors and gets a colored icon", () => {
	const statuses = new Map([["pi-herdr-pstack", `${RED}poteto-mode${RESET}`]]);
	const line = extensionStatusLine(statuses, 80, "…", {
		badges: { "pi-herdr-pstack": { icon: "R", color: "accent" } },
		colorize: (color, text) => `[${color}]${text}`,
	});
	assert.equal(line, `[accent]R ${RED}poteto-mode${RESET}`);
});

test("a self-colored status is not touched at all when its badge has no icon", () => {
	const styled = `${RED}poteto-mode${RESET}`;
	const line = extensionStatusLine(new Map([["pi-herdr-pstack", styled]]), 80, "…", {
		badges: { "pi-herdr-pstack": { icon: "", color: "accent" } },
		colorize: (color, text) => `[${color}]${text}`,
	});
	assert.equal(line, styled);
});

test("an unknown theme token falls back to the plain badge label", () => {
	const line = extensionStatusLine(new Map([["k", "v"]]), 80, "…", {
		badges: { k: { icon: "R", color: "nope" } },
		colorize: () => {
			throw new Error("Unknown theme color: nope");
		},
	});
	assert.equal(line, "R v");
});

test("an icon with no color still shows, and an empty icon adds no gap", () => {
	const badges = { a: { icon: "R" }, b: { icon: "", color: "accent" } };
	const line = extensionStatusLine(new Map([["a", "one"], ["b", "two"]]), 80, "…", {
		badges,
		colorize: (color, text) => `[${color}]${text}`,
	});
	assert.equal(line, "R one \u2502 [accent]two");
});

test("only own badge entries are applied, never inherited object members", () => {
	const line = extensionStatusLine(new Map([["toString", "v"]]), 80, "…", {
		badges: {},
		colorize: (color, text) => `[${color}]${text}`,
	});
	assert.equal(line, "v");
});

test("the badge counts toward the truncated width", () => {
	const row = extensionStatusLine(new Map([["k", "日".repeat(10)]]), 10, "...", {
		badges: { k: { icon: "R", color: "accent" } },
		colorize: (color, text) => `\u001b[35m${text}\u001b[39m`,
	});
	assert.ok(row !== null);
	assert.ok(visibleWidth(row) <= 10, `visible width was ${visibleWidth(row ?? "")}`);
});

test("a status that still fits is merged into the last ccline line", () => {
	const lines = ["model 15% · 120k", "main ✓"];
	assert.deepEqual(mergeStatusIntoLastLine(lines, "poteto-mode", 40), ["model 15% · 120k", "main ✓ │ poteto-mode"]);
});

test("a merged status keeps the frame untouched when it does not fit", () => {
	const lines = ["model 15% · 120k"];
	assert.equal(mergeStatusIntoLastLine(lines, "poteto-mode", 18), null);
	// One column of room for the separating space is still not enough.
	assert.equal(mergeStatusIntoLastLine(["123456789012345678"], "x", 21), null);
	assert.deepEqual(mergeStatusIntoLastLine(["123456789012345678"], "x", 22), ["123456789012345678 │ x"]);
});

test("merging measures ANSI styling and wide glyphs by visible width", () => {
	const lines = [`${RED}${"日".repeat(5)}${RESET}`];
	const merged = mergeStatusIntoLastLine(lines, `${RED}status${RESET}`, 19);
	assert.equal(merged?.length, 1);
	assert.ok(visibleWidth(merged?.[0] ?? "") <= 19, `visible width was ${visibleWidth(merged?.[0] ?? "")}`);
	// 5 wide glyphs = 10 cells, so 12 cells of room leaves no space for " status".
	assert.equal(mergeStatusIntoLastLine(lines, "status", 18), null);
});

test("merging needs a line to attach to and drops nothing when there is no status", () => {
	assert.equal(mergeStatusIntoLastLine([], "status", 80), null);
	assert.equal(mergeStatusIntoLastLine(["model"], null, 80), null);
});

test("a status too wide for the whole footer is never merged", () => {
	const lines = ["model"];
	assert.equal(mergeStatusIntoLastLine(lines, "日".repeat(20), 20), null);
});

test("the bar between two statuses counts toward truncation and merging", () => {
	// "aa │ bb" is 7 cells. At width 6 the ellipsis takes 3, which leaves the
	// first 3 cells (`aa `) and cuts the bar. The ellipsis carries its own reset,
	// so the comparison is on the text with escapes removed.
	const row = extensionStatusLine(new Map([["a", "aa"], ["b", "bb"]]), 6, "...");
	const plain = (row ?? "").replace(/\u001b\[[0-9;]*m/g, "");
	assert.equal(plain, "aa ...");
	assert.ok(visibleWidth(row ?? "") <= 6);
	// The merged form adds the same 3-cell bar, so 12 cells fit and 11 do not.
	assert.deepEqual(mergeStatusIntoLastLine(["aa"], "bb │ cc", 12), ["aa │ bb │ cc"]);
	assert.equal(mergeStatusIntoLastLine(["aa"], "bb │ cc", 11), null);
});
