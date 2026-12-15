// The pool contract (league.ts): every market object the betting and
// sports APIs return carries a pool — an empty one when the market has
// nothing in it yet. Regression coverage for the Betting tab throwing
// "Cannot read properties of undefined (reading 'per')" on a match
// card: the payload builders are fed a setup-state event and a
// pool-less match and must hand back well-formed pools, and the pool
// math itself is pinned so the guarantee can't quietly change numbers.
import { describe, expect, test } from "bun:test";
import { emptyPool, ensurePool, ensurePools, poolSummary } from "../src/league";

const bet = (side: string, amount_cents: number, status = "open") => ({ side, amount_cents, status });

describe("the empty pool", () => {
	test("has the poolSummary shape with nothing in it", () => {
		expect(emptyPool()).toEqual({ total: 0, houseCents: 0, seeded: false, per: [] });
		expect(poolSummary([], [])).toEqual(emptyPool());
	});
	test("an event with outcomes but no bets gets a per-side zero pool", () => {
		const p = poolSummary([], ["yes", "no"]);
		expect(p.total).toBe(0);
		expect(p.per).toEqual([
			{ side: "yes", cents: 0, odds: null, pct: null },
			{ side: "no", cents: 0, odds: null, pct: null },
		]);
	});
});

describe("pool math is unchanged", () => {
	test("totals, odds and implied percentages for a live pool", () => {
		const p = poolSummary([bet("a", 300), bet("b", 100)], ["a", "b"]);
		expect(p.total).toBe(400);
		expect(p.per).toEqual([
			{ side: "a", cents: 300, odds: 400 / 300, pct: 75 },
			{ side: "b", cents: 100, odds: 4, pct: 25 },
		]);
	});
	test("refunded and voided stakes stay out of the pool", () => {
		const p = poolSummary([bet("a", 300), bet("a", 500, "refunded"), bet("b", 100, "won")], ["a", "b"]);
		expect(p.total).toBe(400);
		expect(p.per[0]).toMatchObject({ side: "a", cents: 300 });
	});
});

describe("ensurePool on event-shaped payloads", () => {
	test("a setup-state event (no pool yet) gains a well-formed one", () => {
		const ev: any = { id: "5", status: "setup", outcomes: [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }] };
		const out = ensurePool(ev);
		expect(out.pool).toEqual({ total: 0, houseCents: 0, seeded: false, per: [] });
		expect(Array.isArray(out.pool.per)).toBe(true);
	});
	test("an event that already carries a pool keeps it untouched", () => {
		const pool = poolSummary([bet("yes", 250)], ["yes", "no"]);
		const ev: any = { id: "6", status: "open", outcomes: [], pool };
		expect(ensurePool(ev).pool).toBe(pool);
	});
});

describe("ensurePools on match payloads", () => {
	test("a pool-less match gains a well-formed pool in every family", () => {
		const pools: any = { winner: { open: true }, props: [{ key: "decider", open: true }], customs: [{ id: "9", open: false }] };
		const out = ensurePools(pools);
		expect(out.winner.per).toEqual([]);
		expect(out.winner.total).toBe(0);
		expect(out.winner.open).toBe(true); // the market's own fields survive
		expect(out.props[0].pool).toEqual({ total: 0, houseCents: 0, seeded: false, per: [] });
		expect(out.customs[0].pool).toEqual({ total: 0, houseCents: 0, seeded: false, per: [] });
	});
	test("a match with real pools keeps every number", () => {
		const winner = { ...poolSummary([bet("7", 300), bet("9", 100)], ["7", "9"]), open: true };
		const pools: any = { winner, props: [{ key: "sweep", pool: poolSummary([bet("yes", 50)], ["yes", "no"]) }], customs: [] };
		const out = ensurePools(pools);
		expect(out.winner).toBe(winner);
		expect(out.winner.total).toBe(400);
		expect(out.props[0].pool.total).toBe(50);
	});
});
