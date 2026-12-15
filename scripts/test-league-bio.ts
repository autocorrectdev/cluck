// The long bio: a league-role account may save a profile bio past 160
// (its profile is the league's public face), and so may the holder of a
// Verification Builder badge whose extras carry the long bio; everyone
// else keeps 160, and the exemption covers the bio only. The limit
// decision is bioLimitFor in staff-permissions.ts; updateProfileText
// (rest.ts) applies it, reading the badge off the viewer row. Rejection
// paths return before any database write, so they run here in the
// no-database unit suite; an accepted bio proceeds to the write and
// stops there in this suite — the tests assert it was not refused.
import { describe, expect, test } from "bun:test";
import { BIO_LIMIT, BIO_LIMIT_RAISED, bioLimitFor } from "../src/staff-permissions";
import { updateProfileText } from "../src/rest";

const viewer = (role: string | null, screen_name = "someone") =>
	({ id: "999999999", screen_name, instance: null, role }) as any;
const bio500 = "x".repeat(500);
const LIMIT_ERROR = `description is limited to ${BIO_LIMIT} characters.`;

// an accepted value reaches the database write; with no database in this
// suite that write throws, which is still proof the length gate let it by
const gate = async (v: any, f: Record<string, string>): Promise<string | null> => {
	try {
		return await updateProfileText(v, f);
	} catch {
		return null;
	}
};

describe("bioLimitFor", () => {
	test("a league account gets the raised limit; godmode too", () => {
		expect(bioLimitFor("league", false)).toBe(BIO_LIMIT_RAISED);
		expect(bioLimitFor(null, true)).toBe(BIO_LIMIT_RAISED);
		expect(bioLimitFor("league", true)).toBe(BIO_LIMIT_RAISED);
	});
	test("everyone else keeps 160 — staff roles included", () => {
		for (const role of [null, undefined, "admin", "moderator", "support"]) expect(bioLimitFor(role, false)).toBe(BIO_LIMIT);
	});
});

describe("updateProfileText bio gate", () => {
	test("a league-role viewer saves a 500-char bio", async () => {
		expect(await gate(viewer("league"), { description: bio500 })).toBeNull();
	});
	test("a normal account still gets the 160 error", async () => {
		expect(await updateProfileText(viewer(null), { description: bio500 })).toBe(LIMIT_ERROR);
	});
	test("moderator, support and admin accounts still get the 160 error", async () => {
		for (const role of ["moderator", "support", "admin"]) expect(await updateProfileText(viewer(role), { description: bio500 })).toBe(LIMIT_ERROR);
	});
	test("godmode behavior is unchanged: a 500-char bio still passes", async () => {
		expect(await gate(viewer(null, "a"), { description: bio500 })).toBeNull();
	});
	test("exactly 160 still passes for a normal account", async () => {
		expect(await gate(viewer(null), { description: "x".repeat(160) })).toBeNull();
	});
	test("the exemption is the bio only: a league account's location and website keep their caps", async () => {
		expect(await updateProfileText(viewer("league"), { location: "x".repeat(31) })).toBe("location is limited to 30 characters.");
		expect(await updateProfileText(viewer("league"), { url: `https://${"x".repeat(95)}` })).toBe("url is limited to 100 characters.");
	});
	test("a builder badge with the long-bio extra saves a 500-char bio", async () => {
		const v = { ...viewer(null), builder_badge: { color: "#14b8a6", label: "Gifted.", granted_at: "2026-03-04T00:00:00Z", extras: { bio: true } } };
		expect(await gate(v, { description: bio500 })).toBeNull();
	});
	test("a builder badge without the extra still gets the 160 error, and its location keeps its cap", async () => {
		const v = { ...viewer(null), builder_badge: { color: "#14b8a6", label: "Gifted.", granted_at: "2026-03-04T00:00:00Z", extras: { glow: true } } };
		expect(await updateProfileText(v, { description: bio500 })).toBe(LIMIT_ERROR);
		const vb = { ...viewer(null), builder_badge: { color: "#14b8a6", label: "Gifted.", granted_at: "2026-03-04T00:00:00Z", extras: { bio: true } } };
		expect(await updateProfileText(vb, { location: "x".repeat(31) })).toBe("location is limited to 30 characters.");
	});
});

describe("wiring", () => {
	const read = (name: string) => Bun.file(new URL(`../src/${name}`, import.meta.url)).text();
	test("rest.ts takes the bio limit from bioLimitFor and nothing else changed", async () => {
		const rest = await read("rest.ts");
		expect(rest).toContain('description: ["bio", bioLimitFor(viewer.role, noLimits || !!viewer.builder_badge?.extras?.bio)]');
		expect(rest).toContain('location: ["location", noLimits ? 100_000 : 30]');
		expect(rest).toContain('url: ["website", noLimits ? 100_000 : 100]');
	});
	test("the client lift rides the tidy flag for long-bio viewers", async () => {
		const tidy = await read("tidy.ts");
		const shell = await read("shell.ts");
		expect(tidy).toContain("longBio");
		expect(tidy).toContain("if(T.longBio)document.querySelectorAll('textarea[name=\"description\"]')");
		expect(tidy).toContain("t.maxLength=100000");
		expect(shell).toContain('tidyData(links, godmode, user?.role === "league" || !!user?.builder_badge?.extras?.bio)');
	});
});
