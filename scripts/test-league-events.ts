// Custom events (league.ts / league-math.ts): free-standing questions
// a league takes bets on. Covered here without a database: who may run
// them (the commissioner rule composed the way leagueAccess composes
// it), the outcome keys, the payout estimate against the settlement
// split it previews, the pool percentages a snapshot records, and the
// history chart's rendering.
import { describe, expect, test } from "bun:test";
import { estimatePayout, eventChartSvg, isLeagueCommissioner, outcomeKey, poolPayouts, resolveAccess } from "../src/league-math";
import { poolSummary } from "../src/league";

// leagueAccess's composition: root travels separately; the per-league
// commissioner rule fills resolveAccess's admin slot
const accessFor = (input: { isRoot?: boolean; role?: string | null; isOperator?: boolean; viewerId?: string; memberIds?: string[] }) =>
	resolveAccess({
		isRoot: !!input.isRoot,
		isAdmin: isLeagueCommissioner({ isRoot: false, role: input.role ?? null, isOperator: !!input.isOperator }),
		viewerId: input.viewerId ?? "7",
		memberIds: new Set(input.memberIds ?? []),
		managedBy: new Map(),
		approverPairs: [],
	});

describe("who can create and run custom events", () => {
	test("the root account runs events on a league it doesn't operate or belong to", () => {
		const a = accessFor({ isRoot: true });
		expect(a.allowed).toBe(true);
		expect(a.commissioner).toBe(true);
	});
	test("an instance admin runs events on any league", () => {
		const a = accessFor({ role: "admin" });
		expect(a.commissioner).toBe(true);
	});
	test("a league-role operator runs events on its own league", () => {
		const a = accessFor({ role: "league", isOperator: true });
		expect(a.commissioner).toBe(true);
	});
	test("a league-role account that doesn't operate the league cannot", () => {
		const a = accessFor({ role: "league", isOperator: false, memberIds: ["7"] });
		expect(a.allowed).toBe(true); // as a member it can still bet
		expect(a.commissioner).toBe(false);
	});
	test("an ordinary member can never create events", () => {
		const a = accessFor({ memberIds: ["7"] });
		expect(a.allowed).toBe(true);
		expect(a.commissioner).toBe(false);
	});
	test("an outsider gets nothing", () => {
		const a = accessFor({});
		expect(a.allowed).toBe(false);
		expect(a.commissioner).toBe(false);
	});
	test("staff who aren't admins or the league aren't commissioners", () => {
		for (const role of ["moderator", "support"]) expect(accessFor({ role, isOperator: true }).commissioner).toBe(false);
	});
});

describe("outcome keys", () => {
	test("labels slugify", () => {
		expect(outcomeKey("Yes, definitely!", new Set())).toBe("yes-definitely");
		expect(outcomeKey("  Kiss the trophy  ", new Set())).toBe("kiss-the-trophy");
	});
	test("collisions get numbered, never overwritten", () => {
		const taken = new Set(["yes"]);
		expect(outcomeKey("Yes", taken)).toBe("yes-2");
		expect(outcomeKey("Yes", new Set(["yes", "yes-2"]))).toBe("yes-3");
	});
	test("a label with nothing slug-able still gets a key", () => {
		expect(outcomeKey("!!!", new Set())).toBe("outcome");
	});
});

describe("the payout estimate is the settlement split", () => {
	// estimatePayout previews poolPayouts with the new stake counted in
	// both the pool and its side; on these pools it lands exactly
	const settleNewBet = (existing: { side: string; amount: number }[], stake: number, side: string) => {
		const bets = [...existing.map((b, i) => ({ id: String(i + 1), ...b })), { id: "new", side, amount: stake }];
		return poolPayouts(bets, side).get("new")!.payout;
	};
	test("a lone backer of the winner takes the whole pool", () => {
		const existing = [{ side: "no", amount: 700 }];
		expect(estimatePayout(700, 0, 300)).toBe(1000);
		expect(settleNewBet(existing, 300, "yes")).toBe(1000);
	});
	test("a proportional share of a split pool", () => {
		const existing = [{ side: "yes", amount: 300 }, { side: "no", amount: 700 }];
		expect(estimatePayout(1000, 300, 200)).toBe(480);
		expect(settleNewBet(existing, 200, "yes")).toBe(480);
	});
	test("a third outcome joins without moving the others' shares", () => {
		const existing = [{ side: "yes", amount: 100 }, { side: "no", amount: 333 }];
		// the new outcome's backer, if it wins, takes the whole pool
		expect(estimatePayout(433, 0, 100)).toBe(533);
		expect(settleNewBet(existing, 100, "maybe")).toBe(533);
		// and the yes pool's split is computed from the same totals
		expect(estimatePayout(433, 100, 100)).toBe(Math.floor((533 * 100) / 200));
	});
	test("no stake, no estimate", () => {
		expect(estimatePayout(1000, 300, 0)).toBe(0);
	});
});

describe("pool percentages (what a snapshot records)", () => {
	const bet = (side: string, amount_cents: number) => ({ side, amount_cents, status: "open" });
	test("a late outcome starts empty and takes nothing from the others", () => {
		const before = poolSummary([bet("yes", 300), bet("no", 700)], ["yes", "no"]);
		const after = poolSummary([bet("yes", 300), bet("no", 700)], ["yes", "no", "maybe"]);
		expect(after.total).toBe(before.total);
		expect(after.per.find((p) => p.side === "yes")).toEqual(before.per.find((p) => p.side === "yes"));
		expect(after.per.find((p) => p.side === "maybe")).toEqual({ side: "maybe", cents: 0, odds: null, pct: 0 });
	});
	test("percentages sum to exactly 100 across three outcomes", () => {
		const pool = poolSummary([bet("a", 100), bet("b", 100), bet("c", 100)], ["a", "b", "c"]);
		expect(pool.per.reduce((s, p) => s + (p.pct ?? 0), 0)).toBe(100);
	});
	test("an empty pool has no line yet", () => {
		const pool = poolSummary([], ["yes", "no"]);
		expect(pool.total).toBe(0);
		expect(pool.per.every((p) => p.pct === null)).toBe(true);
	});
});

describe("the history chart", () => {
	const outcomes = [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }];
	const snaps = [
		{ at: "2026-12-14T10:00:00Z", pcts: { yes: null, no: null } },
		{ at: "2026-12-14T11:00:00Z", pcts: { yes: 75, no: 25 } },
		{ at: "2026-12-14T12:00:00Z", pcts: { yes: 60, no: 40 } },
	];
	test("one line per outcome, percentages on the axis", () => {
		const svg = eventChartSvg(snaps, outcomes);
		expect(svg).toContain("<polyline");
		expect((svg.match(/<polyline/g) ?? []).length).toBe(2);
		expect(svg).toContain("%</text>");
	});
	test("a late outcome's line starts when it appears", () => {
		const three = [...outcomes, { key: "maybe", label: "Maybe" }];
		const withLate = [...snaps, { at: "2026-12-14T13:00:00Z", pcts: { yes: 50, no: 30, maybe: 20 } }];
		const svg = eventChartSvg(withLate, three);
		// the late outcome has a single point: a dot, not a line
		expect((svg.match(/<polyline/g) ?? []).length).toBe(2);
		expect(svg).toContain("<circle");
	});
	test("no history is a placeholder, and a sparkline stays bare", () => {
		expect(eventChartSvg([], outcomes)).toContain("No line yet");
		const spark = eventChartSvg(snaps, outcomes, { spark: true });
		expect(spark).toContain("<polyline");
		expect(spark).not.toContain("%</text>");
	});
});
