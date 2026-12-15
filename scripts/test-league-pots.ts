// The league pots build (Dec 14): the commissioner-set opening line,
// league pot seeding's pool math, and the cash-out price. The money
// movement itself is pinned by the database harness
// (scripts/test-league-pots-db.ts); this suite pins the pure math the
// harness and the pages both rely on.
import { describe, expect, test } from "bun:test";
import { blendedEntryPct, cashOutPrice, cleanLine, lineOdds, poolPayouts, refundOutcomes, type PoolBet } from "../src/league-math";
import { poolSummary } from "../src/league";

const bet = (id: string, side: string, amount: number): PoolBet => ({ id, side, amount });

describe("cleanLine: a commissioner-set opening line", () => {
	test("accepts two whole percentages summing to 100", () => {
		expect(cleanLine(60, 40)).toEqual({ a: 60, b: 40 });
		expect(cleanLine("67", "33")).toEqual({ a: 67, b: 33 });
	});
	test("accepts the walkover edges 0 and 100", () => {
		expect(cleanLine(0, 100)).toEqual({ a: 0, b: 100 });
		expect(cleanLine(100, 0)).toEqual({ a: 100, b: 0 });
	});
	test("refuses anything that is not a line", () => {
		expect(cleanLine(60, 30)).toBeNull(); // doesn't sum to 100
		expect(cleanLine(60.5, 39.5)).toBeNull(); // not whole
		expect(cleanLine(-1, 101)).toBeNull(); // out of range
		expect(cleanLine(101, -1)).toBeNull();
		expect(cleanLine("x", 100)).toBeNull();
		expect(cleanLine(null, 100)).toBeNull();
		expect(cleanLine(50, undefined)).toBeNull();
	});
	test("lineOdds derives decimal odds from the same split", () => {
		expect(lineOdds(50)).toBe(2);
		expect(lineOdds(25)).toBe(4);
		expect(lineOdds(0)).toBeNull();
	});
});

describe("poolPayouts with a league seed in the pot", () => {
	test("winners split stakes + seed pro-rata; losers' stakes are untouched by the split", () => {
		const bets = [bet("1", "a", 300), bet("2", "b", 100)];
		const out = poolPayouts(bets, "a", 500);
		// the only winner takes the whole enlarged pool: 400 stakes + 500 seed
		expect(out.get("1")).toEqual({ payout: 900, status: "won" });
		expect(out.get("2")).toEqual({ payout: 0, status: "lost" });
	});
	test("the seed splits across several winners by stake, exactly", () => {
		const bets = [bet("1", "a", 100), bet("2", "a", 300), bet("3", "b", 200)];
		const out = poolPayouts(bets, "a", 333);
		const paid = [...out.values()].reduce((s, o) => s + o.payout, 0);
		expect(paid).toBe(600 + 333); // every cent of stakes + seed lands
		// shares floor to 233 / 699; the leftover cent goes to the
		// largest fractional remainder — the 300¢ bet (.75 over .25)
		expect(out.get("1")!.payout).toBe(233);
		expect(out.get("2")!.payout).toBe(700);
		expect(out.get("3")).toEqual({ payout: 0, status: "lost" });
	});
	test("no winning backers: stakes refund and the seed is NOT distributed", () => {
		const bets = [bet("1", "a", 300), bet("2", "a", 100)];
		const out = poolPayouts(bets, "b", 500);
		expect(out.get("1")).toEqual({ payout: 300, status: "refunded" });
		expect(out.get("2")).toEqual({ payout: 100, status: "refunded" });
		const paid = [...out.values()].reduce((s, o) => s + o.payout, 0);
		expect(paid).toBe(400); // the seed stays out — the caller returns it
	});
	test("bonus 0 is exactly the old behaviour", () => {
		const bets = [bet("1", "a", 300), bet("2", "b", 100)];
		expect(poolPayouts(bets, "a", 0)).toEqual(poolPayouts(bets, "a"));
		expect(refundOutcomes(bets).get("1")).toEqual({ payout: 300, status: "refunded" });
	});
});

describe("poolSummary with house money", () => {
	test("the seed lifts the total and the odds, never a side's stake or percentage", () => {
		const bets = [{ side: "a", amount_cents: 300, status: "open" }, { side: "b", amount_cents: 100, status: "open" }];
		const plain = poolSummary(bets, ["a", "b"]);
		const seeded = poolSummary(bets, ["a", "b"], 500);
		expect(seeded.total).toBe(900);
		expect(seeded.houseCents).toBe(500);
		expect(seeded.per.map((p) => p.cents)).toEqual(plain.per.map((p) => p.cents));
		expect(seeded.per.map((p) => p.pct)).toEqual(plain.per.map((p) => p.pct));
		expect(seeded.per[0]!.odds).toBe(900 / 300);
		expect(plain.per[0]!.odds).toBe(400 / 300);
	});
	test("a seeded but unstaked pool still shows no percentages", () => {
		const p = poolSummary([], ["a", "b"], 500);
		expect(p.total).toBe(500);
		expect(p.per.every((x) => x.pct === null && x.odds === null)).toBe(true);
	});
});

describe("the cash-out price", () => {
	test("entered at 36%, now 64%: the raw ratio is 1.78x the stake, before the cap", () => {
		// with odds that don't bind (a deep pool on the other side),
		// the price is the raw movement ratio
		expect(cashOutPrice(10000, 36, 64, 99)).toBe(Math.floor(10000 * (64 / 36)));
	});
	test("the win-payout cap binds when the ratio would exceed it", () => {
		// at 64% the side's odds are 100/64 = 1.5625, so a 36→64 move
		// pays the cap, not the 1.78x ratio
		expect(cashOutPrice(10000, 36, 64, 100 / 64)).toBe(Math.floor(10000 * (100 / 64)));
	});
	test("entered at 64%, now 36%: the position is worth 0.56x the stake", () => {
		expect(cashOutPrice(10000, 64, 36, 100 / 36)).toBe(Math.floor(10000 * (36 / 64)));
	});
	test("an unmoved line returns the stake; a dead side returns 0", () => {
		expect(cashOutPrice(5000, 50, 50, 2)).toBe(5000);
		expect(cashOutPrice(5000, 50, 0, null)).toBe(0);
		expect(cashOutPrice(0, 50, 60, 2)).toBe(0);
	});
	test("blended entry is the stake-weighted percentage across a position's bets", () => {
		const bets = [
			{ amount: 100, entryPct: 20 },
			{ amount: 300, entryPct: 40 },
		];
		expect(blendedEntryPct(bets, 50)).toBe(35);
		// a bet with no recorded entry falls back, weighted like the rest
		expect(blendedEntryPct([{ amount: 100, entryPct: null }, { amount: 100, entryPct: 60 }], 40)).toBe(50);
		expect(blendedEntryPct([], 42)).toBe(42);
	});
});
