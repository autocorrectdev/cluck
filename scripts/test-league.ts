// Unit tests for the ping pong league's pure math (league-math.ts):
// games, the ladder rule, standings, parimutuel pools, access resolution,
// brackets and byes, props, handicaps, doubles and the wooden spoon —
// plus the league role: a commissioner in the league, a nobody everywhere
// else (staff-permissions.ts).
// The database paths in league.ts follow the v1/v2 escrow patterns and,
// like them, are bundle-verified only in this sandbox (no live Postgres).
import { describe, expect, test } from "bun:test";
import {
	applyPoints, awardImagePath, bettingOpenFor, bracketPlan, canGiveAward, canViewLeague, commissionerRole, computeStandings, CUSTOM_BET_AUTOS, defaultColorFor, doublesPartners, gameWinner,
	gamesNeeded, headToHead, impliedPercents, isHexColor, isLeagueCommissioner, ladderAfter, marketKeyOf, matchWinnerSide, nemesisOf, nextSlot, playerColor, playerStats, poolPayouts, PROPS, refundOutcomes,
	replayLadder, resolveAccess, seedOdds, seedOrder, seedPercents, slugVoteKey, sportInfo, splitEvenly, startScore, teamKey, validateGames, woodenSpoon,
	type GameScore, type ResultRow,
} from "../src/league-math";
import { GRANTABLE, PERMISSIONS, RANK, allows, isAssignableRole, isStaffRole, mayRun } from "../src/staff-permissions";

const G = (...pairs: [number, number][]): GameScore[] => pairs as GameScore[];
const R = (aKey: string, bKey: string, games: GameScore[], winnerKey: string): ResultRow => ({ aKey, bKey, games, winnerKey });

describe("games", () => {
	test("a game needs the target and two clear points", () => {
		expect(gameWinner([11, 9], 11)).toBe("a");
		expect(gameWinner([11, 10], 11)).toBeNull();
		expect(gameWinner([12, 10], 11)).toBe("a");
		expect(gameWinner([9, 11], 11)).toBe("b");
		expect(gameWinner([10, 10], 11)).toBeNull();
	});
	test("validation rejects unfinished and over-long matches", () => {
		expect(validateGames(G([11, 5], [11, 5]), 5, 11)).toMatch(/won 3 games/);
		expect(validateGames(G([11, 5], [11, 5], [11, 5], [11, 5]), 5, 11)).toMatch(/already decided/);
		expect(validateGames(G([11, 5], [5, 11], [11, 5], [5, 11], [11, 5]), 5, 11)).toBeNull();
		expect(matchWinnerSide(G([11, 5], [5, 11], [11, 5], [5, 11], [11, 5]), 5)).toBe("a");
		expect(gamesNeeded(5)).toBe(3);
		expect(gamesNeeded(3)).toBe(2);
	});
});

describe("ladder", () => {
	test("a winner below takes the loser's spot, the middle shifts down one", () => {
		expect(ladderAfter(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
		expect(ladderAfter(["a", "b", "c", "d"], "c", "b")).toEqual(["a", "c", "b", "d"]);
	});
	test("a winner already above doesn't move; strangers don't move", () => {
		expect(ladderAfter(["a", "b", "c"], "a", "c")).toEqual(["a", "b", "c"]);
		expect(ladderAfter(["a", "b", "c"], "x", "b")).toEqual(["a", "b", "c"]);
	});
	test("replay rebuilds the ladder from results in order", () => {
		const order = replayLadder(["a", "b", "c", "d"], [
			{ winnerKey: "d", loserKey: "a" }, // d jumps to the top
			{ winnerKey: "c", loserKey: "a" }, // c takes a's spot (now 2nd)
		]);
		expect(order).toEqual(["d", "c", "a", "b"]);
	});
});

describe("standings", () => {
	const results = [
		R("a", "b", G([11, 5], [11, 5], [11, 5]), "a"),
		R("b", "c", G([11, 9], [9, 11], [11, 9], [11, 7]), "b"),
		R("a", "c", G([5, 11], [5, 11], [5, 11]), "c"),
		R("a", "b", G([11, 1], [11, 1], [11, 1]), "a"),
	];
	test("records, games, streaks and form", () => {
		const s = computeStandings(results);
		expect(s.get("a")).toMatchObject({ played: 3, won: 2, lost: 1, gamesWon: 6, gamesLost: 3, streak: 1 });
		expect(s.get("a")!.form).toEqual(["W", "L", "W"]);
		expect(s.get("b")).toMatchObject({ played: 3, won: 1, lost: 2, streak: -1 });
		expect(s.get("c")).toMatchObject({ played: 2, won: 1, lost: 1, streak: 1 });
	});
	test("nemesis and head-to-head", () => {
		expect(nemesisOf(results, "a")).toEqual({ key: "c", wins: 1 });
		expect(nemesisOf(results, "c")).toEqual({ key: "b", wins: 1 });
		const h = headToHead(results, "a", "b");
		expect(h.k1Wins).toBe(2);
		expect(h.k2Wins).toBe(0);
		expect(h.meetings.length).toBe(2);
	});
});

describe("pools", () => {
	const bets = [
		{ id: "1", side: "a", amount: 300 },
		{ id: "2", side: "a", amount: 100 },
		{ id: "3", side: "b", amount: 600 },
	];
	test("winners split the whole pool in proportion to stake, exactly", () => {
		const out = poolPayouts(bets, "a");
		expect(out.get("1")).toEqual({ payout: 750, status: "won" });
		expect(out.get("2")).toEqual({ payout: 250, status: "won" });
		expect(out.get("3")).toEqual({ payout: 0, status: "lost" });
	});
	test("remainder cents go to the largest fractional shares", () => {
		const out = poolPayouts([
			{ id: "1", side: "a", amount: 100 },
			{ id: "2", side: "a", amount: 100 },
			{ id: "3", side: "a", amount: 100 },
			{ id: "4", side: "b", amount: 100 },
		], "a");
		const paid = [...out.values()].reduce((s, o) => s + o.payout, 0);
		expect(paid).toBe(400); // the pool always pays out exactly
		const payouts = [...out.entries()].filter(([, o]) => o.status === "won").map(([, o]) => o.payout).sort();
		expect(payouts).toEqual([133, 133, 134]);
	});
	test("a one-sided pool refunds every stake", () => {
		const out = poolPayouts(bets, "nobody");
		for (const b of bets) expect(out.get(b.id)).toEqual({ payout: b.amount, status: "refunded" });
	});
	test("refunds return stakes whole (voids and cancellations)", () => {
		const out = refundOutcomes(bets);
		for (const b of bets) expect(out.get(b.id)).toEqual({ payout: b.amount, status: "refunded" });
	});
	test("seed odds favour the higher ladder spot", () => {
		const o = seedOdds(0, 3, 4);
		expect(o.a).toBeLessThan(o.b);
		expect(o.a).toBeGreaterThan(1);
	});
	test("even splits carry the remainder on the first shares", () => {
		expect(splitEvenly(100, 3)).toEqual([34, 33, 33]);
		expect(splitEvenly(101, 2)).toEqual([51, 50]);
	});
});

describe("access resolution", () => {
	const base = {
		isRoot: false, isAdmin: false, viewerId: "9",
		memberIds: new Set(["1", "2"]),
		managedBy: new Map<string, string>([["5", "1"], ["2", "9"]]),
		approverPairs: [["1", "7"], ["8", "2"]] as [string, string][],
	};
	test("root and admins are commissioners", () => {
		expect(resolveAccess({ ...base, isRoot: true }).commissioner).toBe(true);
		expect(resolveAccess({ ...base, isAdmin: true }).via).toBe("commissioner");
	});
	test("a listed account is a member", () => {
		expect(resolveAccess({ ...base, viewerId: "1" })).toMatchObject({ allowed: true, via: "member" });
	});
	test("a managed alt of a member gets in", () => {
		expect(resolveAccess({ ...base, viewerId: "5" })).toMatchObject({ allowed: true, via: "alt-of-member" });
	});
	test("the manager of a member alt gets in", () => {
		expect(resolveAccess({ ...base, viewerId: "9" })).toMatchObject({ allowed: true, via: "member-is-alt" });
	});
	test("a login-approver link works in both directions", () => {
		expect(resolveAccess({ ...base, viewerId: "7" })).toMatchObject({ allowed: true, via: "approver-link" });
		expect(resolveAccess({ ...base, viewerId: "8" })).toMatchObject({ allowed: true, via: "approver-link" });
	});
	test("everyone else is denied", () => {
		expect(resolveAccess({ ...base, viewerId: "42" })).toMatchObject({ allowed: false, via: null });
	});
});

describe("tournament bracket", () => {
	test("seed order keeps the top seeds apart", () => {
		expect(seedOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
		expect(seedOrder(4)).toEqual([1, 4, 2, 3]);
	});
	test("a full field of 8 has no byes and standard pairings", () => {
		const plan = bracketPlan(["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]);
		expect(plan.rounds).toBe(3);
		expect(plan.firstRound.map((s) => [s.aKey, s.bKey])).toEqual([["s1", "s8"], ["s4", "s5"], ["s2", "s7"], ["s3", "s6"]]);
		expect(plan.firstRound.every((s) => !s.bye)).toBe(true);
	});
	test("a field of 5 gives the top three seeds byes", () => {
		const plan = bracketPlan(["s1", "s2", "s3", "s4", "s5"]);
		expect(plan.size).toBe(8);
		const byes = plan.firstRound.filter((s) => s.bye);
		expect(byes.map((s) => (s.bye === "a" ? s.aKey : s.bKey))).toEqual(["s1", "s2", "s3"]);
		const played = plan.firstRound.filter((s) => !s.bye);
		expect(played.length).toBe(1);
		expect([played[0]!.aKey, played[0]!.bKey]).toEqual(["s4", "s5"]);
	});
	test("winners feed the next round's slots", () => {
		expect(nextSlot(1, 0)).toEqual({ round: 2, slot: 0, side: "a" });
		expect(nextSlot(1, 3)).toEqual({ round: 2, slot: 1, side: "b" });
		expect(nextSlot(2, 1)).toEqual({ round: 3, slot: 0, side: "b" });
	});
	test("the wooden spoon: first-match losers, worst game differential", () => {
		const entrants = ["s1", "s2", "s3", "s4"].map((key, i) => ({ key, seed: i + 1 }));
		const results = [
			{ ...R("s1", "s4", G([11, 2], [11, 2], [11, 2]), "s1"), round: 1 }, // s4: -3 games, -27 pts
			{ ...R("s2", "s3", G([11, 9], [11, 9], [9, 11], [11, 9]), "s2"), round: 1 }, // s3: -2 games
			{ ...R("s1", "s2", G([11, 5], [11, 5], [11, 5]), "s1"), round: 2 },
		];
		expect(woodenSpoon(entrants, results)).toBe("s4");
	});
});

describe("props settle from the reported scores", () => {
	const ctx = (games: GameScore[], winnerSide: "a" | "b") => ({ games, bestOf: 5, winnerSide });
	test("decider", () => {
		const def = PROPS.find((p) => p.key === "decider")!;
		expect(def.settle(ctx(G([11, 1], [11, 1], [11, 1]), "a"))).toBe("no");
		expect(def.settle(ctx(G([11, 1], [1, 11], [11, 1], [1, 11], [11, 1]), "a"))).toBe("yes");
	});
	test("sweep", () => {
		const def = PROPS.find((p) => p.key === "sweep")!;
		expect(def.settle(ctx(G([11, 1], [11, 1], [11, 1]), "a"))).toBe("yes");
		expect(def.settle(ctx(G([11, 1], [1, 11], [11, 1], [11, 1]), "a"))).toBe("no");
	});
	test("total games over/under the format line", () => {
		const def = PROPS.find((p) => p.key === "total_games")!;
		expect(def.line!(5)).toBe(3.5);
		expect(def.settle(ctx(G([11, 1], [11, 1], [11, 1]), "a"))).toBe("under");
		expect(def.settle(ctx(G([11, 1], [1, 11], [11, 1], [11, 1]), "a"))).toBe("over");
	});
	test("custom market auto-rules: margin and total points, null when unusable", () => {
		const margin = CUSTOM_BET_AUTOS.find((a) => a.key === "margin_game")!;
		expect(margin.settle(ctx(G([11, 3], [11, 5], [11, 5]), "a"), { margin: 8 })).toBe("a");
		expect(margin.settle(ctx(G([11, 9], [11, 9], [11, 9]), "a"), { margin: 8 })).toBe("b");
		expect(margin.settle(ctx(G([11, 3], [11, 5], [11, 5]), "a"), {})).toBeNull();
		const total = CUSTOM_BET_AUTOS.find((a) => a.key === "total_points")!;
		expect(total.settle(ctx(G([11, 9], [11, 9], [11, 9]), "a"), { line: 55.5 })).toBe("a");
		expect(total.settle(ctx(G([11, 1], [11, 1], [11, 1]), "a"), { line: 55.5 })).toBe("b");
	});
});

describe("handicaps", () => {
	test("the head start is the game's starting score; taps add on top", () => {
		const start = startScore(5, 0);
		expect(start).toEqual([5, 0]);
		const end = applyPoints(start, 6, 9);
		expect(end).toEqual([11, 9]);
		expect(gameWinner(end, 11)).toBe("a"); // 6 scored points + 5 head start wins the game
	});
});

describe("doubles", () => {
	test("team keys sort their members", () => {
		expect(teamKey(["9", "3"])).toBe(teamKey(["3", "9"]));
	});
	const results = [
		R(teamKey(["1", "2"]), teamKey(["3", "4"]), G([11, 5], [11, 5], [11, 5]), teamKey(["1", "2"])),
		R(teamKey(["1", "3"]), teamKey(["2", "4"]), G([5, 11], [5, 11], [5, 11]), teamKey(["2", "4"])),
	];
	test("team standings are tracked under team keys, apart from singles", () => {
		const s = computeStandings(results);
		expect(s.get(teamKey(["1", "2"]))).toMatchObject({ played: 1, won: 1 });
		expect(s.get(teamKey(["2", "4"]))).toMatchObject({ played: 1, won: 1 });
		expect(s.has("1")).toBe(false);
	});
	test("a player's doubles record splits by partner", () => {
		const partners = doublesPartners(results, "1");
		expect(partners.get("2")).toEqual({ played: 1, won: 1, lost: 0 });
		expect(partners.get("3")).toEqual({ played: 1, won: 0, lost: 1 });
	});
});

describe("custom awards", () => {
	test("only the league side can give one: commissioner, or the def's creator", () => {
		expect(canGiveAward({ commissioner: true, actorId: "9", defCreatorId: "1" })).toBe(true);
		expect(canGiveAward({ commissioner: false, actorId: "1", defCreatorId: "1" })).toBe(true);
		expect(canGiveAward({ commissioner: false, actorId: "2", defCreatorId: "1" })).toBe(false);
		expect(canGiveAward({ commissioner: false, actorId: "1", defCreatorId: null })).toBe(false);
	});
});

describe("the league role", () => {
	const nobody = {
		isRoot: false, isAdmin: false, viewerId: "42",
		memberIds: new Set<string>(), managedBy: new Map<string, string>(), approverPairs: [] as [string, string][],
	};
	// league.ts feeds commissionerRole(viewer.role) into resolveAccess as
	// isAdmin; these tests pin both halves of that wiring
	test("a league-role account is a commissioner, like an admin", () => {
		expect(commissionerRole("league")).toBe(true);
		expect(commissionerRole("admin")).toBe(true);
		const access = resolveAccess({ ...nobody, isAdmin: commissionerRole("league") });
		expect(access).toMatchObject({ allowed: true, commissioner: true, via: "commissioner" });
	});
	test("moderators and support are staff, but they are not the league", () => {
		expect(commissionerRole("moderator")).toBe(false);
		expect(commissionerRole("support")).toBe(false);
		expect(commissionerRole(null)).toBe(false);
		expect(commissionerRole(undefined)).toBe(false);
		const access = resolveAccess({ ...nobody, isAdmin: commissionerRole("moderator") });
		expect(access).toMatchObject({ allowed: false, commissioner: false, via: null });
	});
	test("the league role is not a staff role: no rank, no permission, no panel action", () => {
		expect(isStaffRole("league")).toBe(false);
		expect(isStaffRole("admin")).toBe(true);
		expect(isStaffRole("moderator")).toBe(true);
		expect(isStaffRole("support")).toBe(true);
		expect(isStaffRole(null)).toBe(false);
		expect("league" in RANK).toBe(false);
		expect(GRANTABLE).not.toContain("league");
		for (const key of Object.keys(PERMISSIONS)) expect(allows("league", key)).toBe(false);
		// a spread of panel actions at every floor, incl. role changes and settings
		for (const [action, floor] of [["me", "support"], ["users", "support"], ["deletePost", "moderator"], ["setStatus", "moderator"], ["setRole", "admin"], ["saveStaffPermissions", "admin"], ["security", "admin"]] as const)
			expect(mayRun("league", action, floor)).toBe(false);
	});
	test("an admin can assign the league role — and only the known roles", () => {
		expect(isAssignableRole("league")).toBe(true);
		expect(isAssignableRole("admin")).toBe(true);
		expect(isAssignableRole("moderator")).toBe(true);
		expect(isAssignableRole("support")).toBe(true);
		expect(isAssignableRole(null)).toBe(true);
		expect(isAssignableRole("owner")).toBe(false);
		expect(isAssignableRole("superadmin")).toBe(false);
		expect(isAssignableRole("")).toBe(false);
	});
	// the gates a pure function can't reach: the panel page and its API
	// refuse non-staff roles in server.ts/admin.ts, and league.ts takes
	// its per-league commissioner flag from isLeagueCommissioner — pin
	// the wiring in the source so a future `!!viewer.role` can't quietly
	// reopen them
	test("the panel gates and the league wiring use the role helpers (source check)", async () => {
		const read = (name: string) => Bun.file(new URL(`../src/${name}`, import.meta.url)).text();
		const server = await read("server.ts");
		expect(server).toContain('isStaffRole(viewer?.role)');
		expect(server).not.toContain('&& viewer?.role) {');
		const admin = await read("admin.ts");
		expect(admin).toContain("if (!isAssignableRole(role))");
		expect(admin).toContain("!isStaffRole(viewer?.role)");
		const league = await read("league.ts");
		expect(league).toContain("isLeagueCommissioner({");
		// inside leagueAccess itself, the role may only enter through the
		// helper (needLeagueCreator's own admin check for creating a
		// league is instance-level and lives elsewhere in the file)
		const accessFn = league.slice(league.indexOf("export async function leagueAccess"), league.indexOf("const needViewer"));
		expect(accessFn).toContain("isLeagueCommissioner({");
		expect(accessFn).not.toContain('viewer.role === "admin"');
	});
});

describe("multi-league: per-league commissioners and public viewing", () => {
	test("root and admins run every league; the league role only where it operates", () => {
		expect(isLeagueCommissioner({ isRoot: true, role: null, isOperator: false })).toBe(true);
		expect(isLeagueCommissioner({ isRoot: false, role: "admin", isOperator: false })).toBe(true);
		expect(isLeagueCommissioner({ isRoot: false, role: "league", isOperator: true })).toBe(true);
		// the role without the listing, and the listing without the role, are both nothing
		expect(isLeagueCommissioner({ isRoot: false, role: "league", isOperator: false })).toBe(false);
		expect(isLeagueCommissioner({ isRoot: false, role: null, isOperator: true })).toBe(false);
		expect(isLeagueCommissioner({ isRoot: false, role: "moderator", isOperator: true })).toBe(false);
		expect(isLeagueCommissioner({ isRoot: false, role: "support", isOperator: true })).toBe(false);
	});
	test("public leagues are viewable by anyone; private ones only by their people", () => {
		expect(canViewLeague({ isPublic: true, allowed: false })).toBe(true);
		expect(canViewLeague({ isPublic: false, allowed: false })).toBe(false);
		expect(canViewLeague({ isPublic: false, allowed: true })).toBe(true);
		expect(canViewLeague({ isPublic: true, allowed: true })).toBe(true);
	});
	test("two leagues' standings are computed from separate result sets", () => {
		const leagueA = [R("a", "b", G([11, 5], [11, 5], [11, 5]), "a")];
		const leagueB = [R("a", "b", G([5, 11], [5, 11], [5, 11]), "b"), R("a", "b", G([5, 11], [5, 11], [5, 11]), "b")];
		expect(computeStandings(leagueA).get("a")).toMatchObject({ played: 1, won: 1 });
		expect(computeStandings(leagueB).get("a")).toMatchObject({ played: 2, won: 0 });
		expect(computeStandings(leagueB).get("b")).toMatchObject({ played: 2, won: 2 });
	});
});

describe("the sport setting", () => {
	test("the Ping Pong preset carries its format; a custom sport gets the generic one", () => {
		expect(sportInfo("Ping Pong")).toMatchObject({ emoji: "🏓", bestOf: 5, pointsToWin: 11, custom: false });
		expect(sportInfo("ping pong").custom).toBe(false);
		expect(sportInfo("")).toMatchObject({ name: "Ping Pong", custom: false });
		expect(sportInfo(null).name).toBe("Ping Pong");
		expect(sportInfo("Pickleball")).toMatchObject({ name: "Pickleball", bestOf: 5, pointsToWin: 11, custom: true });
	});
});

describe("custom vote types", () => {
	test("keys slug from titles", () => {
		expect(slugVoteKey("Best Serve!")).toBe("best_serve");
		expect(slugVoteKey("Biggest Meltdown")).toBe("biggest_meltdown");
		expect(slugVoteKey("  ---  ")).toBe("vote");
		expect(slugVoteKey("MVP")).toBe("mvp");
	});
});

describe("player colors", () => {
	test("hex validation, distinct roster defaults, stored pick wins", () => {
		expect(isHexColor("#1d9bf0")).toBe(true);
		expect(isHexColor("1d9bf0")).toBe(false);
		expect(isHexColor("#12345")).toBe(false);
		expect(isHexColor("red")).toBe(false);
		const defaults = new Set(Array.from({ length: 12 }, (_, i) => defaultColorFor(i)));
		expect(defaults.size).toBe(12);
		expect(playerColor("#FF0000", 3)).toBe("#ff0000");
		expect(playerColor(null, 3)).toBe(defaultColorFor(3));
		expect(playerColor("junk", 0)).toBe(defaultColorFor(0));
	});
});

describe("betting markets: keys, open state, implied percentages", () => {
	test("a bet's market key", () => {
		expect(marketKeyOf({})).toBe("winner");
		expect(marketKeyOf({ prop_key: "sweep" })).toBe("prop:sweep");
		expect(marketKeyOf({ custom_bet_id: "42" })).toBe("custom:42");
		expect(marketKeyOf({ prop_key: "sweep", custom_bet_id: "42" })).toBe("custom:42");
	});
	test("a market takes bets only while scheduled, unclosed at both levels", () => {
		const base = { status: "scheduled", matchClosed: false, closures: new Set<string>() };
		expect(bettingOpenFor(base, "winner")).toBe(true);
		expect(bettingOpenFor({ ...base, status: "live" }, "winner")).toBe(false);
		expect(bettingOpenFor({ ...base, matchClosed: true }, "winner")).toBe(false);
		expect(bettingOpenFor({ ...base, closures: new Set(["prop:sweep"]) }, "prop:sweep")).toBe(false);
		expect(bettingOpenFor({ ...base, closures: new Set(["prop:sweep"]) }, "winner")).toBe(true);
	});
	test("implied percentages are pool shares and always sum to 100", () => {
		expect(impliedPercents([300, 100])).toEqual([75, 25]);
		expect(impliedPercents([1, 1, 1])).toEqual([34, 33, 33]);
		expect(impliedPercents([0, 0])).toBeNull();
		for (const amounts of [[7, 13, 29], [100, 1], [3, 3, 3, 3, 3]]) {
			const pct = impliedPercents(amounts)!;
			expect(pct.reduce((s, n) => s + n, 0)).toBe(100);
		}
	});
	test("the opening line favours the higher seed and sums to 100", () => {
		const pct = seedPercents(0, 3, 4);
		expect(pct[0]! + pct[1]!).toBe(100);
		expect(pct[0]).toBeGreaterThan(pct[1]!);
	});
});

describe("the full player stat line", () => {
	const results = [
		R("a", "b", G([11, 5], [11, 5], [11, 5]), "a"),
		R("a", "c", G([11, 9], [9, 11], [11, 9], [11, 7]), "a"),
		R("b", "a", G([11, 1], [11, 1], [11, 1]), "b"),
		R("a", "b", G([11, 2], [11, 2], [11, 2]), "a"),
		R("c", "a", G([3, 11], [3, 11], [3, 11]), "a"),
	];
	test("points, average, differential, streaks and the recent log", () => {
		const s = playerStats(results, "a");
		expect(s).toMatchObject({ played: 5, won: 4, lost: 1, gamesWon: 12, gamesLost: 4 });
		expect(s.pointsFor).toBe(144); // 33 + 42 + 3 + 33 + 33 across the five matches
		expect(s.pointsAgainst).toBe(99);
		expect(s.pointDiff).toBe(45);
		expect(s.avgPointsPerGame).toBe(9); // 144 points over 16 games
		expect(s.streak).toBe(2); // lost to b, then won twice
		expect(s.longestWinStreak).toBe(2);
		expect(s.recent.length).toBe(5);
		expect(s.recent[0]).toMatchObject({ opponentKey: "c", won: true }); // newest first
		expect(s.recent[4]).toMatchObject({ opponentKey: "b", won: true });
	});
	test("a player with no games gets an empty line", () => {
		expect(playerStats(results, "zzz")).toMatchObject({ played: 0, pointsFor: 0, longestWinStreak: 0, recent: [] });
	});
});

describe("award pictures", () => {
	test("a definition's picture lives at its public path", () => {
		expect(awardImagePath("123")).toBe("/public/league-award/123");
	});
});

describe("the new league wiring (source checks)", () => {
	test("home links, per-league gates, outsider betting and the controls tab", async () => {
		const read = (name: string) => Bun.file(new URL(`../src/${name}`, import.meta.url)).text();
		const sports = await read("sports.html");
		const betting = await read("betting.html");
		expect(sports).toContain('href="/home"');
		expect(betting).toContain('href="/home"');
		// the league title follows the sport setting, never a hard-coded sport
		expect(sports).toContain("L.sport.emoji");
		expect(sports).not.toContain('"🏓 " + esc(d.name)');
		const league = await read("league.ts");
		// outsider bets: only a public league with the toggle on, checked in placeBet
		expect(league).toContain("access.isPublic && access.outsiderBetting");
		// betting controls are commissioner-gated, in the betting API
		expect(league).toContain("controls: async (b)");
		expect(league).toContain("marketVoid: async (b)");
		// commissioner actions carry a league id end to end
		expect(league).toContain("needCommissioner(viewer, leagueId)");
		// the league bio is stored whole — no slice on the bio path
		const bioAt = league.indexOf("setBio: async");
		expect(league.slice(bioAt, bioAt + 400)).not.toContain("slice(");
		const schema = await read("schema.sql");
		expect(schema).toContain("create table if not exists leagues");
		expect(schema).toContain("create table if not exists league_operators");
		expect(schema).toContain("outsider_betting boolean not null default false");
		expect(schema).toContain("show_biggest_bets boolean not null default false");
	});
});
