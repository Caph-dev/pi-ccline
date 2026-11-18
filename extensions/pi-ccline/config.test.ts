import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_CONFIG, DEFAULT_STATUS_BADGES, MIN_LIVE_REFRESH_MS, MIN_THROTTLE_MS, configPath, loadConfig, normalizeConfig, resolveStatusBadges, saveConfig } from "./config.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-ccline-config-"));
}

test("uses defaults when the config file is missing", () => {
	assert.deepEqual(loadConfig(join(tempDir(), "config.json")), DEFAULT_CONFIG);
});

test("falls back to defaults on broken JSON instead of throwing", () => {
	const path = join(tempDir(), "config.json");
	writeFileSync(path, "{ not json", "utf8");
	assert.deepEqual(loadConfig(path), DEFAULT_CONFIG);
});

test("normalizes wrong types and clamps the throttle to one second", () => {
	const config = normalizeConfig({
		enabled: "yes",
		binary: "  ",
		timeoutMs: 10,
		refreshThrottleMs: 5,
		liveRefreshMs: 10,
		env: { A: "1", B: 2 },
	});
	assert.equal(config.enabled, true);
	assert.equal(config.binary, null);
	assert.equal(config.timeoutMs, 200);
	assert.equal(config.refreshThrottleMs, MIN_THROTTLE_MS);
	assert.equal(config.liveRefreshMs, MIN_LIVE_REFRESH_MS);
	assert.deepEqual(config.env, { A: "1" });
});

test("liveRefreshMs 0 disables ticker and bad values fall back to the default", () => {
	assert.equal(normalizeConfig({ liveRefreshMs: 0 }).liveRefreshMs, 0);
	assert.equal(normalizeConfig({ liveRefreshMs: "fast" }).liveRefreshMs, DEFAULT_CONFIG.liveRefreshMs);
	assert.equal(normalizeConfig({ liveRefreshMs: 2500 }).liveRefreshMs, 2500);
});

test("keeps valid overrides", () => {
	const config = normalizeConfig({ enabled: false, binary: "/tmp/ccline", timeoutMs: 9000, refreshThrottleMs: 2500 });
	assert.deepEqual(config, {
		enabled: false,
		binary: "/tmp/ccline",
		timeoutMs: 9000,
		refreshThrottleMs: 2500,
		liveRefreshMs: DEFAULT_CONFIG.liveRefreshMs,
		showProvider: DEFAULT_CONFIG.showProvider,
		env: {},
		statusBadges: {},
	});
});

test("ships a built-in poteto-mode badge and lets the config override it field by field", () => {
	assert.deepEqual(DEFAULT_CONFIG.statusBadges, {});
	assert.deepEqual(resolveStatusBadges(undefined), DEFAULT_STATUS_BADGES);

	// Clearing only the icon keeps the built-in color.
	const noIcon = normalizeConfig({ statusBadges: { "pi-herdr-pstack": { icon: "" } } });
	assert.deepEqual(resolveStatusBadges(noIcon.statusBadges), {
		...DEFAULT_STATUS_BADGES,
		"pi-herdr-pstack": { icon: "", color: "accent" },
	});

	// A color-only override reuses the built-in icon.
	const recolored = normalizeConfig({ statusBadges: { "pi-herdr-pstack": { color: "warning" } } });
	assert.deepEqual(resolveStatusBadges(recolored.statusBadges), {
		...DEFAULT_STATUS_BADGES,
		"pi-herdr-pstack": { icon: DEFAULT_STATUS_BADGES["pi-herdr-pstack"]?.icon, color: "warning" },
	});
});

test("ships a built-in badge for pi-search's plain search row", () => {
	const resolved = resolveStatusBadges(undefined);
	assert.deepEqual(resolved.search, { icon: "\uf002", color: "mdLink" });
	// pi-search drives the same key for its docs/context7 rows, so the badge is
	// attached to the key only and a user override still merges field by field.
	assert.deepEqual(resolveStatusBadges(normalizeConfig({ statusBadges: { search: { icon: "" } } }).statusBadges).search, {
		icon: "",
		color: "mdLink",
	});
});

test("ships a built-in badge for pi-ssh-remote's host line", () => {
	// pi-ssh-remote colors that status itself (`accent` connected, `warning`
	// reconnecting), so the icon is the only part the badge decides.
	assert.deepEqual(resolveStatusBadges(undefined)["ssh-remote"], { icon: "\uf233", color: "accent" });
	assert.deepEqual(resolveStatusBadges(normalizeConfig({ statusBadges: { "ssh-remote": { color: "warning" } } }).statusBadges)["ssh-remote"], {
		icon: "\uf233",
		color: "warning",
	});
});

test("ships a built-in clock for pi-workspace-history's plain history row", () => {
	// The extension sends `\u27f2 history` unstyled. The clock replaces that arrow,
	// which Nerd Fonts do not carry, and `muted` keeps an always-on row quieter.
	assert.deepEqual(resolveStatusBadges(undefined)["workspace-history"], { icon: "\uf017", color: "muted", stripPrefix: "\u27f2" });
	// A color override keeps the built-in icon and the prefix it replaces.
	assert.deepEqual(
		resolveStatusBadges(normalizeConfig({ statusBadges: { "workspace-history": { color: "accent" } } }).statusBadges)["workspace-history"],
		{ icon: "\uf017", color: "accent", stripPrefix: "\u27f2" },
	);
});

test("ships a built-in bolt for pi-cursor-provider's Fast status", () => {
	assert.deepEqual(resolveStatusBadges(undefined)["cursor-fast"], { icon: "\uf0e7", color: "accent" });
	assert.deepEqual(resolveStatusBadges(normalizeConfig({ statusBadges: { "cursor-fast": { color: "success" } } }).statusBadges)["cursor-fast"], {
		icon: "\uf0e7",
		color: "success",
	});
});

test("badges can be added for other status keys, and unusable entries are dropped", () => {
	const config = normalizeConfig({
		statusBadges: {
			"cursor-fast": { color: "success" },
			" cursor-fast ": { color: "error" },
			["x".repeat(65)]: { icon: "y" },
			mcp: { icon: "\n\t" },
			broken: 5,
			"": { icon: "x" },
		},
	});
	// Keys are matched verbatim against `setStatus` keys, so a padded or oversized
	// key is dropped rather than rewritten into something that can only miss.
	assert.deepEqual(config.statusBadges, { "cursor-fast": { color: "success" } });
});

test("prototype-named keys stay own data properties", () => {
	// Only JSON can carry an own `__proto__` key; an object literal would set the prototype.
	const raw = JSON.parse('{"statusBadges":{"constructor":{"icon":"C"},"__proto__":{"color":"error"}}}');
	const config = normalizeConfig(raw);
	const resolved = resolveStatusBadges(config.statusBadges);
	assert.equal(Object.hasOwn(resolved, "constructor"), true);
	assert.equal(Object.hasOwn(resolved, "__proto__"), true);
	assert.equal(Object.getPrototypeOf(resolved), Object.prototype);
	assert.deepEqual(resolved.constructor, { icon: "C", color: "" });
	assert.deepEqual(resolved["__proto__"], { icon: "", color: "error" });
});

test("a badge icon is cleaned and capped instead of breaking the status row", () => {
	const [icon = ""] = Object.values(normalizeConfig({ statusBadges: { k: { icon: "  \u001b[31mabcde  " } } }).statusBadges);
	assert.deepEqual(icon, { icon: "abcd" });
	assert.deepEqual(normalizeConfig({ statusBadges: [] }).statusBadges, {});
	assert.deepEqual(normalizeConfig({ statusBadges: "none" }).statusBadges, {});
});

test("showProvider defaults on and ignores non-boolean values", () => {
	assert.equal(DEFAULT_CONFIG.showProvider, true);
	assert.equal(normalizeConfig({}).showProvider, true);
	assert.equal(normalizeConfig({ showProvider: false }).showProvider, false);
	assert.equal(normalizeConfig({ showProvider: "no" }).showProvider, true);
});

test("round-trips through saveConfig and loadConfig", () => {
	const home = tempDir();
	const config = { ...DEFAULT_CONFIG, enabled: false, binary: "/opt/ccline", env: { FOO: "bar" } };
	assert.equal(saveConfig(config, configPath(home)), true);
	assert.deepEqual(loadConfig(configPath(home)), config);
});

test("saveConfig reports failure instead of throwing", () => {
	const home = tempDir();
	const path = join(home, "file-as-dir", "config.json");
	writeFileSync(join(home, "file-as-dir"), "blocked", "utf8");
	assert.equal(saveConfig(DEFAULT_CONFIG, path), false);
});
