import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { GODMODE_SCRIPT } from "../src/tidy";

// The angel badge glitches (Dec 13, 2026): the badge picture never loaded,
// and in a post's header the godmode script dressed the broken picture up
// as an avatar — a gold-ringed pill with the badge's alt text ("Godmo…")
// clipped inside it, floating over the name row.
//
// Two causes, both guarded here:
//  1. server.ts claimed /public/godmode-badge AFTER the public folder's
//     handler, whose name check 404s a name with no file extension — so
//     the route never ran and every badge <img> 404'd.
//  2. GODMODE_SCRIPT's treatAvatar only skipped pictures inside
//     [data-testid='UserName'], but the pinned client calls that row
//     User-Name in the builds that matter (badges.ts knows both), so the
//     badge picture — which rides the author's name link — was wrapped,
//     ringed and clip-pathed like an avatar.

// admin first, like scripts/wire-probe.ts: godmode.ts sits in an import
// cycle that only initialises safely in this order
await import("../src/admin");
const { angelBadgeImage, badgeSvg } = await import("../src/godmode");

test("the badge route is claimed before the public folder handler", async () => {
	const source = await Bun.file(new URL("../src/server.ts", import.meta.url)).text();
	const badge = source.indexOf('p === "/public/godmode-badge"');
	const folder = source.indexOf('p.startsWith("/public/")');
	expect(badge).toBeGreaterThan(-1);
	expect(folder).toBeGreaterThan(-1);
	expect(badge).toBeLessThan(folder);
});

test("the default angel badge is the built-in gold wing, served as SVG", () => {
	const img = angelBadgeImage();
	expect(img.type).toBe("image/svg+xml");
	const svg = String(img.body);
	expect(svg.startsWith("<svg")).toBe(true);
	expect(svg).toContain('viewBox="0 0 24 24"');
	expect(svg).toContain("#e2b719");
});

test("badgeSvg honours the chosen mark and colour, and falls back safely", () => {
	expect(badgeSvg("star", "#123abc")).toContain("#123abc");
	expect(badgeSvg("star", "#123abc")).not.toBe(badgeSvg("wing", "#123abc"));
	// an unknown mark or a non-hex colour falls back to the gold wing
	expect(badgeSvg("nonsense", "red")).toBe(badgeSvg("wing", "#e2b719"));
});

test("the godmode script still parses", () => {
	expect(() => new Function(GODMODE_SCRIPT)).not.toThrow();
});

// Run GODMODE_SCRIPT over a post shaped like the pinned client's: an
// avatar link holding only the picture, and a name row (either testid
// spelling) whose name link carries the name text and the badge picture.
function harness(rowTestid: string) {
	const { document } = parseHTML(
		`<html><head></head><body><article data-testid="tweet">` +
			`<div><a href="/a"><img class="avatar" src="/profile_images/a_normal.jpg" alt=""></a></div>` +
			`<div><div data-testid="${rowTestid}"><a href="/a"><span>admin</span><img class="badge" src="https://cluck.example.com/public/godmode-badge" alt="Godmode"></a>` +
			`<a href="/a/status/123"><time>Nov 27</time></a></div>` +
			`<div data-testid="tweetText">admin test</div></div></article></body></html>`,
	);
	const style = {
		avatar_shape: "circle", avatar_shape_alt1: "", avatar_shape_alt2: "", avatar_overlays: [],
		avatar_morph: false, avatar_spin: false, avatar_hover: false,
		ring_style: "solid", ring_color: "#e2b719", name_font: "default", name_gradient: false,
		name_from: "#f6c453", name_to: "#fff3b0", initial: "A",
	};
	const window: any = {
		__XITTER__: { csrf: "test", tidy: { godmode: { names: ["a"], styles: { a: style }, checkmarks: [], emoji: {}, badge: { label: "Godmode", color: "#e2b719" }, spotlight: null, mood: null, invite: null, root: false, peek: false, bless: false } } },
		matchMedia: () => ({ matches: true }),
	};
	const observer = function (this: any) { this.observe = () => {}; } as any;
	const run = new Function("window", "document", "location", "fetch", "sessionStorage", "MutationObserver", "requestAnimationFrame", "setInterval", GODMODE_SCRIPT);
	run(
		window, document, { pathname: "/a" },
		async () => Response.json({}),
		{ getItem: () => null, setItem: () => {} },
		observer, () => {}, () => 0,
	);
	return { document };
}

for (const rowTestid of ["User-Name", "UserName"]) {
	test(`the badge picture is not avatar-treated in a post header (${rowTestid})`, () => {
		const { document } = harness(rowTestid);
		const badge = document.querySelector("img.badge") as any;
		// untouched: still inside the name link, no wrapper, no clip
		expect(badge.closest(".xg-av")).toBeNull();
		expect(badge.parentElement.tagName).toBe("A");
		expect(badge.style.clipPath ?? "").toBe("");
		// while the real avatar still gets its ring and shape
		const avatar = document.querySelector("img.avatar") as any;
		const wrap = avatar.closest(".xg-av");
		expect(wrap).not.toBeNull();
		expect(wrap.classList.contains("xg-ring-solid")).toBe(true);
		expect(avatar.style.clipPath).toContain("circle");
	});
}
