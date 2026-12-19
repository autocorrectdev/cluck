import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { TIDY_SCRIPT } from "../src/tidy";

// The phone layout has no side bar for navLinks() to clone into, so
// TIDY_SCRIPT's drawerLinks puts the where:"nav" entries in the drawer
// the avatar opens. The drawer only exists in the real client on a
// phone, so this extracts the function exactly as the browser receives
// it and runs it against the two shapes the drawer's list is known to
// take — entries bare, and entries alone in a row wrapper — plus the
// desktop-only document it must leave alone.
function drawerLinksSource(): string {
	const start = TIDY_SCRIPT.indexOf("function drawerLinks()");
	expect(start).toBeGreaterThan(-1);
	const end = TIDY_SCRIPT.indexOf("\n\t}\n", start);
	expect(end).toBeGreaterThan(start);
	return TIDY_SCRIPT.slice(start, end + 3);
}

const LINKS = [
	{ href: "/sports", text: "Sports", icon: "M5 5", where: "nav" },
	{ href: "/betting", text: "Betting", icon: "M6 6", iconOn: "M7 7", where: "nav" },
	{ href: "/account/money", text: "Equicoins", icon: "M8 8", where: "nav" },
	{ href: "/account/decor", text: "Decor", icon: "M9 9", where: "settings" },
];

function run(html: string) {
	const { document } = parseHTML(html);
	const leave = (a: any, href: string) => { a.setAttribute("href", href); a.setAttribute("data-xitter-link", ""); };
	const drawerLinks = new Function("document", "T", "leave", `${drawerLinksSource()}\nreturn drawerLinks;`)(document, { links: LINKS }, leave) as () => void;
	return { document, drawerLinks };
}

const profile = (label = "Profile") => `<a data-testid="AppTabBar_Profile_Link" href="/me"><svg viewBox="0 0 24 24"><path d="M1 1"/></svg><span>${label}</span></a>`;
const bookmarks = `<a href="/i/bookmarks"><svg viewBox="0 0 24 24"><path d="M2 2"/></svg><span>Bookmarks</span></a>`;
const header = `<header role="banner"><nav>${profile()}</nav></header>`;

test("drawer entries land as their own rows, before Profile, once", () => {
	const { document, drawerLinks } = run(`${header}<div class="drawer"><div class="row">${profile()}</div><div class="row">${bookmarks}</div></div>`);
	drawerLinks();
	const rows = [...document.querySelectorAll(".drawer > .row")];
	expect(rows.length).toBe(5);
	const navs = rows.slice(0, 3).map((r) => r.querySelector("a"));
	expect(navs.map((a) => a?.getAttribute("data-xitter-nav"))).toEqual(["/sports", "/betting", "/account/money"]);
	expect(navs.map((a) => a?.getAttribute("href"))).toEqual(["/sports", "/betting", "/account/money"]);
	for (const a of navs) expect(a?.hasAttribute("data-xitter-drawer")).toBe(true);
	expect(navs[0]?.querySelector("span")?.textContent).toBe("Sports");
	expect(navs[0]?.querySelector("svg path")?.getAttribute("d")).toBe("M5 5");
	// the settings-only link is not a nav entry
	expect(document.querySelector('a[data-xitter-nav="/account/decor"]')).toBeNull();
	// the desktop side bar is untouched
	expect(document.querySelectorAll("header nav a").length).toBe(1);
	// a second pass (the drawer staying open across tidy runs) adds nothing
	drawerLinks();
	expect(document.querySelectorAll(".drawer > .row").length).toBe(5);
});

test("drawer entries land before a bare Profile anchor", () => {
	const { document, drawerLinks } = run(`${header}<div class="drawer">${profile()}${bookmarks}</div>`);
	drawerLinks();
	const kids = [...document.querySelectorAll(".drawer > a")];
	expect(kids.map((a) => a.getAttribute("data-xitter-nav") || a.getAttribute("href"))).toEqual(["/sports", "/betting", "/account/money", "/me", "/i/bookmarks"]);
	drawerLinks();
	expect(document.querySelectorAll(".drawer > a").length).toBe(5);
});

test("no drawer, no injection — the side bar's Profile link is navLinks' alone", () => {
	const { document, drawerLinks } = run(header);
	drawerLinks();
	expect(document.querySelector("[data-xitter-nav]")).toBeNull();
});

test("Bookmarks is the fallback template when the drawer has no Profile entry", () => {
	const { document, drawerLinks } = run(`${header}<div class="drawer">${bookmarks}</div>`);
	drawerLinks();
	const navs = [...document.querySelectorAll(".drawer a[data-xitter-nav]")];
	expect(navs.map((a) => a.getAttribute("data-xitter-nav"))).toEqual(["/sports", "/betting", "/account/money"]);
});
