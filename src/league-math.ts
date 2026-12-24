// Pure league math (league.ts holds the
// database side). Everything here is side-key based: a "side key" is a
// player's user id for singles, or a team key ("<id>+<id>", ids sorted) for
// doubles, so standings, pools and brackets treat both the same way.

export type GameScore = [number, number];
export type Side = "a" | "b";

export const gamesNeeded = (bestOf: number) => Math.floor(bestOf / 2) + 1;

// A game is won by the side that reached the points target with a lead of
// two (deuce runs long, as it should). Null: the game isn't finished.
export function gameWinner(g: GameScore, pointsToWin: number): Side | null {
	const [a, b] = g;
	if (a >= pointsToWin && a - b >= 2) return "a";
	if (b >= pointsToWin && b - a >= 2) return "b";
	return null;
}

export function validateGames(games: GameScore[], bestOf: number, pointsToWin: number): string | null {
	if (!Array.isArray(games) || !games.length) return "Enter at least one game score.";
	if (games.length > bestOf) return `A best of ${bestOf} has at most ${bestOf} games.`;
	for (const g of games) {
		if (!Array.isArray(g) || g.length !== 2 || !g.every((n) => Number.isInteger(n) && n >= 0 && n <= 999))
			return "Every game score is two whole numbers.";
	}
	// every game but the last must be complete, and no game may be played
	// after the match was already decided
	const need = gamesNeeded(bestOf);
	let wa = 0, wb = 0;
	for (let i = 0; i < games.length; i++) {
		const w = gameWinner(games[i]!, pointsToWin);
		if (!w) return `Game ${i + 1} isn't a finished game (first to ${pointsToWin}, win by two).`;
		if (w === "a") wa++; else wb++;
		if ((wa >= need || wb >= need) && i < games.length - 1) return "The match was already decided before the last game entered.";
	}
	if (wa < need && wb < need) return `Nobody has won ${need} games yet — the match isn't over.`;
	return null;
}

export function matchWinnerSide(games: GameScore[], bestOf: number): Side | null {
	const need = gamesNeeded(bestOf);
	let wa = 0, wb = 0;
	for (const g of games) {
		if (g[0] > g[1]) wa++;
		else if (g[1] > g[0]) wb++;
	}
	if (wa >= need) return "a";
	if (wb >= need) return "b";
	return null;
}

// ------------------------------------------------------------ ladder

// The ladder rule: a winner ranked below the loser takes the loser's spot;
// the loser and everyone between them shift down one. A winner already
// above the loser doesn't move.
export function ladderAfter(order: string[], winner: string, loser: string): string[] {
	const wi = order.indexOf(winner), li = order.indexOf(loser);
	if (wi < 0 || li < 0 || wi <= li) return [...order];
	const out = [...order];
	out.splice(wi, 1);
	out.splice(li, 0, winner);
	return out;
}

// The ladder is derived, never stored: replay every finished result in
// order over the roster's joining order. A corrected result therefore
// recomputes cleanly with no extra bookkeeping.
export function replayLadder(initialOrder: string[], results: { winnerKey: string; loserKey: string }[]): string[] {
	let order = [...initialOrder];
	for (const r of results) order = ladderAfter(order, r.winnerKey, r.loserKey);
	return order;
}

// ---------------------------------------------------------- standings

export type ResultRow = {
	aKey: string;
	bKey: string;
	games: GameScore[];
	winnerKey: string;
};

export type Standing = {
	key: string;
	played: number;
	won: number;
	lost: number;
	gamesWon: number;
	gamesLost: number;
	pointsFor: number;
	pointsAgainst: number;
	streak: number; // +n winning, -n losing, 0 none played
	form: ("W" | "L")[]; // oldest first, last five kept by callers that trim
};

export function computeStandings(results: ResultRow[]): Map<string, Standing> {
	const out = new Map<string, Standing>();
	const get = (key: string): Standing => {
		let s = out.get(key);
		if (!s) {
			s = { key, played: 0, won: 0, lost: 0, gamesWon: 0, gamesLost: 0, pointsFor: 0, pointsAgainst: 0, streak: 0, form: [] };
			out.set(key, s);
		}
		return s;
	};
	for (const r of results) {
		const a = get(r.aKey), b = get(r.bKey);
		a.played++; b.played++;
		for (const [pa, pb] of r.games) {
			a.pointsFor += pa; a.pointsAgainst += pb;
			b.pointsFor += pb; b.pointsAgainst += pa;
			if (pa > pb) { a.gamesWon++; b.gamesLost++; } else if (pb > pa) { b.gamesWon++; a.gamesLost++; }
		}
		const winner = r.winnerKey === r.aKey ? a : b;
		const loser = r.winnerKey === r.aKey ? b : a;
		winner.won++; loser.lost++;
		winner.form.push("W"); loser.form.push("L");
		winner.streak = winner.streak > 0 ? winner.streak + 1 : 1;
		loser.streak = loser.streak < 0 ? loser.streak - 1 : -1;
	}
	return out;
}

// The opponent with the most wins over `key`, or null if nobody has beaten
// them (or they haven't played).
export function nemesisOf(results: ResultRow[], key: string): { key: string; wins: number } | null {
	const beaten = new Map<string, number>();
	for (const r of results) {
		if (r.aKey !== key && r.bKey !== key) continue;
		if (r.winnerKey !== key) beaten.set(r.winnerKey, (beaten.get(r.winnerKey) ?? 0) + 1);
	}
	let best: { key: string; wins: number } | null = null;
	for (const [k, wins] of beaten) if (!best || wins > best.wins || (wins === best.wins && k < best.key)) best = { key: k, wins };
	return best;
}

export function headToHead(results: ResultRow[], k1: string, k2: string): { k1Wins: number; k2Wins: number; meetings: ResultRow[] } {
	const meetings = results.filter((r) => (r.aKey === k1 && r.bKey === k2) || (r.aKey === k2 && r.bKey === k1));
	return {
		k1Wins: meetings.filter((r) => r.winnerKey === k1).length,
		k2Wins: meetings.filter((r) => r.winnerKey === k2).length,
		meetings,
	};
}

// ------------------------------------------------------------- pools

export type PoolBet = { id: string; side: string; amount: number };
export type PoolOutcome = { payout: number; status: "won" | "lost" | "refunded" };

// Parimutuel settlement: the winning side's bettors split the whole pool in
// proportion to their stake. Shares are floored to whole cents; the cents
// left over go one each to the winners with the largest fractional
// remainders (ties: larger stake first, then the earlier bet), so the pool
// always pays out exactly. If nobody backed the winner — or there are no
// bets at all — every stake is refunded instead.
// bonus is league seed money in the pot (league_market_seeds): a house
// contribution with no side. It enlarges what the winning side splits —
// winners share stakes + bonus pro-rata by the same rule, losers' stakes
// untouched — and when nobody backed the winner it is NOT distributed
// (stakes refund as usual; the caller returns the seed to its account).
export function poolPayouts(bets: PoolBet[], winSide: string, bonus = 0): Map<string, PoolOutcome> {
	const out = new Map<string, PoolOutcome>();
	const total = bets.reduce((s, b) => s + b.amount, 0) + bonus;
	const winners = bets.filter((b) => b.side === winSide);
	const winStake = winners.reduce((s, b) => s + b.amount, 0);
	if (!bets.length) return out;
	if (!winStake) {
		for (const b of bets) out.set(b.id, { payout: b.amount, status: "refunded" });
		return out;
	}
	const shares = winners.map((b) => {
		const exact = (total * b.amount) / winStake;
		return { bet: b, floor: Math.floor(exact), frac: exact - Math.floor(exact) };
	});
	let paid = shares.reduce((s, x) => s + x.floor, 0);
	const order = [...shares].sort((x, y) => y.frac - x.frac || y.bet.amount - x.bet.amount || (x.bet.id < y.bet.id ? -1 : 1));
	for (const s of order) {
		if (paid >= total) break;
		s.floor++; paid++;
	}
	for (const s of shares) out.set(s.bet.id, { payout: s.floor, status: "won" });
	for (const b of bets) if (b.side !== winSide) out.set(b.id, { payout: 0, status: "lost" });
	return out;
}

// Decimal odds a side pays right now: pool total over that side's stake.
// Null when the side has no stake yet (nothing to divide by).
export const poolOdds = (total: number, sideStake: number): number | null => (sideStake > 0 ? total / sideStake : null);

// Seed odds before any money is in: strength is the ladder field size minus
// the position (top of the ladder is strongest), probabilities proportional
// to strength, decimal odds are the reciprocal. Returns decimal odds for A.
export function seedOdds(posA: number, posB: number, field: number): { a: number; b: number } {
	const sA = Math.max(1, field - posA), sB = Math.max(1, field - posB);
	return { a: (sA + sB) / sA, b: (sA + sB) / sB };
}

// ------------------------------------------------------------ access

export type AccessInput = {
	isRoot: boolean;
	isAdmin: boolean;
	viewerId: string;
	memberIds: ReadonlySet<string>;
	// user id -> the id of the account that manages it (users.managed_by)
	managedBy: ReadonlyMap<string, string>;
	// (member id, approver id) pairs from the godmode login-approver links
	approverPairs: readonly (readonly [string, string])[];
};

export type Access = { allowed: boolean; commissioner: boolean; via: string | null };

// Who counts as the league (the commissioner) by account role: an admin,
// or an account with the league role — a role that exists only for this
// and carries no staff powers anywhere else (staff-permissions.ts).
// Moderators and support are staff, but they are not the league.
export const commissionerRole = (role: string | null | undefined): boolean => role === "admin" || role === "league";

// Resolution order: root/admins/league-role accounts are commissioners; then a direct listing;
// then affiliation — the viewer is a managed alt of a member, a member is
// a managed alt of the viewer, or a godmode login-approver link joins the
// viewer and a member in either direction.
export function resolveAccess(input: AccessInput): Access {
	const { isRoot, isAdmin, viewerId, memberIds, managedBy, approverPairs } = input;
	if (isRoot || isAdmin) return { allowed: true, commissioner: true, via: "commissioner" };
	if (memberIds.has(viewerId)) return { allowed: true, commissioner: false, via: "member" };
	const manager = managedBy.get(viewerId);
	if (manager && memberIds.has(manager)) return { allowed: true, commissioner: false, via: "alt-of-member" };
	for (const m of memberIds) if (managedBy.get(m) === viewerId) return { allowed: true, commissioner: false, via: "member-is-alt" };
	for (const [member, approver] of approverPairs) {
		if (member === viewerId && memberIds.has(approver)) return { allowed: true, commissioner: false, via: "approver-link" };
		if (approver === viewerId && memberIds.has(member)) return { allowed: true, commissioner: false, via: "approver-link" };
	}
	return { allowed: false, commissioner: false, via: null };
}

// --------------------------------------------------------- handicaps

// A handicap is a head start: the player begins every game on that many
// points, and the scorekeeper's taps add on top. Stored game scores are the
// actual table scores (head start included), so gameWinner needs no
// handicap knowledge.
export const startScore = (handicapA: number, handicapB: number): GameScore => [Math.max(0, handicapA), Math.max(0, handicapB)];
export const applyPoints = (start: GameScore, scoredA: number, scoredB: number): GameScore => [start[0] + scoredA, start[1] + scoredB];

// ------------------------------------------------------------ doubles

export const teamKey = (ids: string[]): string => [...ids].sort().join("+");
export const teamMembers = (key: string): string[] => key.split("+");

// A player's doubles record with each partner, from team results.
export function doublesPartners(results: ResultRow[], playerId: string): Map<string, { played: number; won: number; lost: number }> {
	const out = new Map<string, { played: number; won: number; lost: number }>();
	for (const r of results) {
		for (const mine of [r.aKey, r.bKey]) {
			const members = teamMembers(mine);
			if (!members.includes(playerId) || members.length !== 2) continue;
			const partner = members.find((m) => m !== playerId)!;
			const row = out.get(partner) ?? { played: 0, won: 0, lost: 0 };
			row.played++;
			if (r.winnerKey === mine) row.won++; else row.lost++;
			out.set(partner, row);
		}
	}
	return out;
}

// --------------------------------------------------------- tournament

// Standard seeding order for a bracket of `size` (a power of two): the
// order first-round slots are filled so seed 1 meets the last seed, 2 the
// second-last, and the top seeds are kept apart until late rounds.
export function seedOrder(size: number): number[] {
	if (size <= 1) return [1];
	const half = seedOrder(size / 2);
	const out: number[] = [];
	for (const s of half) out.push(s, size + 1 - s);
	return out;
}

export type BracketSlot = {
	round: number; // 1-based
	slot: number; // 0-based within the round
	aSeed: number | null;
	bSeed: number | null;
	aKey: string | null; // null while a feeder match is undecided (or a bye)
	bKey: string | null;
	bye: "a" | "b" | null; // the side that walks over on a bye
};

// Plan round 1 for seeds in order (seeds[0] is seed 1). The field is padded
// to the next power of two; slots past the field are byes for the top
// seeds, who walk straight into round 2.
export function bracketPlan(seeds: string[]): { size: number; rounds: number; firstRound: BracketSlot[] } {
	const n = seeds.length;
	let size = 1;
	while (size < n) size *= 2;
	const rounds = Math.max(1, Math.round(Math.log2(size)));
	const order = seedOrder(size);
	const firstRound: BracketSlot[] = [];
	for (let i = 0; i < size / 2; i++) {
		const sa = order[i * 2]!, sb = order[i * 2 + 1]!;
		const aKey = sa <= n ? seeds[sa - 1]! : null;
		const bKey = sb <= n ? seeds[sb - 1]! : null;
		firstRound.push({
			round: 1, slot: i,
			aSeed: sa <= n ? sa : null, bSeed: sb <= n ? sb : null,
			aKey, bKey,
			bye: aKey && !bKey ? "a" : bKey && !aKey ? "b" : null,
		});
	}
	return { size, rounds, firstRound };
}

// Where a match's winner goes: the next round's slot floor(slot/2), as its
// A side when this slot is even, its B side when odd.
export const nextSlot = (round: number, slot: number): { round: number; slot: number; side: Side } => ({
	round: round + 1,
	slot: Math.floor(slot / 2),
	side: slot % 2 === 0 ? "a" : "b",
});

// The wooden spoon, deterministically: among entrants who lost the first
// match they played, take the worst game differential (games won minus
// games lost across the tournament); ties break on the worst point
// differential, then on the highest seed number. Null when every entrant
// won at least one match (or nobody lost one).
export function woodenSpoon(
	entrants: { key: string; seed: number }[],
	results: (ResultRow & { round: number })[],
): string | null {
	const won = new Set<string>();
	const lostFirst = new Map<string, number>(); // key -> round of first loss
	for (const r of results) {
		const loser = r.winnerKey === r.aKey ? r.bKey : r.aKey;
		won.add(r.winnerKey);
		if (!lostFirst.has(loser)) lostFirst.set(loser, r.round);
	}
	const seedOf = new Map(entrants.map((e) => [e.key, e.seed]));
	const candidates = entrants.filter((e) => lostFirst.has(e.key) && !won.has(e.key)).map((e) => e.key);
	if (!candidates.length) return null;
	const standings = computeStandings(results);
	const score = (key: string) => {
		const s = standings.get(key);
		return {
			key,
			games: s ? s.gamesWon - s.gamesLost : 0,
			points: s ? s.pointsFor - s.pointsAgainst : 0,
			seed: seedOf.get(key) ?? 0,
		};
	};
	return candidates
		.map(score)
		.sort((x, y) => x.games - y.games || x.points - y.points || y.seed - x.seed)[0]!.key;
}

// -------------------------------------------------------------- props

export type PropDef = {
	key: string;
	label: (bestOf: number) => string;
	options: string[];
	line?: (bestOf: number) => number;
	settle: (ctx: { games: GameScore[]; bestOf: number; winnerSide: Side }) => string | null;
};

// The prop set is data-driven: add an entry and it gets a pool, a bet form
// and settlement everywhere props are offered. A settle() returning null
// means the reported scores can't decide it, and that pool refunds.
export const PROPS: PropDef[] = [
	{
		key: "decider",
		label: (bestOf) => `Goes to a deciding game (${bestOf} played)`,
		options: ["yes", "no"],
		settle: ({ games, bestOf }) => (games.length === bestOf ? "yes" : "no"),
	},
	{
		key: "sweep",
		label: () => "Winner drops no game",
		options: ["yes", "no"],
		settle: ({ games, winnerSide }) => {
			const loserGames = games.filter((g) => (winnerSide === "a" ? g[1] > g[0] : g[0] > g[1])).length;
			return loserGames === 0 ? "yes" : "no";
		},
	},
	{
		key: "total_games",
		label: (bestOf) => `Total games over/under ${gamesNeeded(bestOf) + 0.5}`,
		options: ["over", "under"],
		line: (bestOf) => gamesNeeded(bestOf) + 0.5,
		settle: ({ games, bestOf }) => (games.length > gamesNeeded(bestOf) + 0.5 ? "over" : "under"),
	},
];

export const propDef = (key: string): PropDef | undefined => PROPS.find((p) => p.key === key);

// Every bettor's stake back, whole — the outcome for voided custom bets,
// cancelled matches and corrected results.
export function refundOutcomes(bets: PoolBet[]): Map<string, PoolOutcome> {
	const out = new Map<string, PoolOutcome>();
	for (const b of bets) out.set(b.id, { payout: b.amount, status: "refunded" });
	return out;
}

// Split cents as evenly as possible; the first shares take the remainder
// cents, one each. Used for an Equicoin prize won by a doubles team.
export function splitEvenly(total: number, n: number): number[] {
	if (n <= 0) return [];
	const base = Math.floor(total / n);
	const out = Array.from({ length: n }, () => base);
	for (let i = 0; i < total - base * n; i++) out[i]!++;
	return out;
}

// ------------------------------------------------------- custom bets

export type CustomBetAuto = {
	key: string;
	label: string;
	needs: "margin" | "line";
	// 'a' is the first labelled side (yes / over), 'b' the second (no / under)
	settle: (ctx: { games: GameScore[]; bestOf: number; winnerSide: Side }, params: { margin?: number; line?: number }) => "a" | "b" | null;
};

// The auto-derivable outcomes a member-made bet can settle itself from the
// reported scores. Anything else settles by hand (creator, commissioner
// override) or is voided for a refund.
export const CUSTOM_BET_AUTOS: CustomBetAuto[] = [
	{
		key: "margin_game",
		label: "A game is decided by N or more points",
		needs: "margin",
		settle: ({ games }, { margin }) => {
			if (!margin || margin < 1) return null;
			return games.some(([a, b]) => Math.abs(a - b) >= margin) ? "a" : "b";
		},
	},
	{
		key: "total_points",
		label: "Total points in the match, over/under a line",
		needs: "line",
		settle: ({ games }, { line }) => {
			if (line == null) return null;
			const total = games.reduce((s, [a, b]) => s + a + b, 0);
			return total > line ? "a" : "b";
		},
	},
];

export const customBetAuto = (key: string | null | undefined): CustomBetAuto | undefined => CUSTOM_BET_AUTOS.find((a) => a.key === key);

// ----------------------------------------------------- custom awards

// Who may hand out an instance of a member-made award: its creator, or the
// commissioner. System awards have no creator and are commissioner-only.
export const canGiveAward = (input: { commissioner: boolean; actorId: string; defCreatorId: string | null }): boolean =>
	input.commissioner || (input.defCreatorId != null && input.defCreatorId === input.actorId);

// ------------------------------------------------------------ the sport

// The league's sport: a preset carries the branding and the default match
// format; any other name is a custom sport with the generic format. The
// label follows the setting — nothing in the UI hard-codes a sport.
export type SportInfo = { name: string; emoji: string; bestOf: number; pointsToWin: number; custom: boolean };
export const SPORT_PRESETS: readonly SportInfo[] = [
	{ name: "Ping Pong", emoji: "🏓", bestOf: 5, pointsToWin: 11, custom: false },
];
export const DEFAULT_SPORT = "Ping Pong";
export const sportInfo = (sport: string | null | undefined): SportInfo => {
	const name = (sport ?? "").trim();
	const preset = SPORT_PRESETS.find((p) => p.name.toLowerCase() === (name || DEFAULT_SPORT).toLowerCase());
	if (preset) return preset;
	return { name, emoji: "🏆", bestOf: 5, pointsToWin: 11, custom: true };
};
// the league's default title for a sport, used until the league renames it
export const defaultLeagueName = (sportName: string) => `Family ${sportName} League`;

// ---------------------------------------------------------- vote types

// Vote categories are data (league_vote_defs); these two are the seeded
// built-ins every league starts with.
export const BUILTIN_VOTE_DEFS: readonly { key: string; title: string }[] = [
	{ key: "mvp", title: "MVP" },
	{ key: "trash_talk", title: "Best Trash Talk" },
];
// a custom vote's key, from its title: "Best Serve!" -> "best_serve"
export const slugVoteKey = (title: string): string => {
	const key = title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40).replace(/_+$/g, "");
	return key || "vote";
};

// ------------------------------------------------------------- ballots
// A ballot is a vote window with league-set rules: a candidate list
// (null = every league member), a results-visibility setting and an
// optional auto-close time. The enforcement lives here as pure checks
// so the rules are testable without a database; league.ts loads the
// rows and asks.

export type BallotVoteCheck = {
	status: string; // the window's status
	closesAt: string | null; // ISO auto-close time, or null
	now: number; // ms epoch
	member: boolean; // the voter belongs to the league
	candidates: readonly string[] | null; // null = every league member
	choiceIsMember: boolean; // the choice is a league member (the pool when candidates is null)
	choice: string; // the candidate's user id
	voterId: string;
	alreadyVoted: boolean;
};

// why this vote can't be cast, or null when it can. One member, one
// vote, never for yourself — a second vote is refused, not changed.
export const ballotVoteProblem = (c: BallotVoteCheck): string | null => {
	if (c.status !== "open") return "That vote isn't open.";
	if (c.closesAt && c.now >= Date.parse(c.closesAt)) return "That vote has closed.";
	if (!c.member) return "Only league members can vote in this ballot.";
	if (c.choice === c.voterId) return "You can't vote for yourself.";
	if (c.alreadyVoted) return "You've already voted — each member gets one vote.";
	if (c.candidates ? !c.candidates.includes(c.choice) : !c.choiceIsMember) return "Vote for one of the candidates on this ballot.";
	return null;
};

// who may see a ballot's counts and voter tags: the league always,
// everyone once it closes, and everyone while it's open only when the
// league set results to show live.
export const ballotResultsVisible = (input: { status: string; showResults: string; commissioner: boolean }): boolean =>
	input.commissioner || input.status === "closed" || input.showResults === "live";

// counts -> percentages and the winner set. A tie at the top is a tie:
// every side on the max count is a winner, never a coin flip.
export const tallyBallot = (rows: readonly { side: string; votes: number }[]): { total: number; winners: string[]; rows: { side: string; votes: number; pct: number }[] } => {
	const total = rows.reduce((s, r) => s + r.votes, 0);
	const max = rows.reduce((m, r) => Math.max(m, r.votes), 0);
	const winners = max > 0 ? rows.filter((r) => r.votes === max).map((r) => r.side) : [];
	return { total, winners, rows: rows.map((r) => ({ side: r.side, votes: r.votes, pct: total ? Math.round((r.votes / total) * 100) : 0 })) };
};

// -------------------------------------------------------- player colors

// A player's accent color: scorekeeper buttons, the score bug/strip,
// match cards, bracket entries, their side of the tale of the tape. An
// accent only — never a background for body text.
export const PLAYER_COLORS: readonly string[] = [
	"#1d9bf0", "#e2b719", "#00ba7c", "#f4212e", "#a259ff", "#ff7a1a",
	"#17c3b2", "#ff5da2", "#8bd450", "#ffd166", "#4cc9f0", "#ef476f",
];
export const isHexColor = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
export const defaultColorFor = (index: number): string => PLAYER_COLORS[((index % PLAYER_COLORS.length) + PLAYER_COLORS.length) % PLAYER_COLORS.length]!;
// the color a player shows: their stored pick, or their roster default
export const playerColor = (stored: unknown, rosterIndex: number): string => (isHexColor(stored) ? stored.toLowerCase() : defaultColorFor(rosterIndex));

// ------------------------------------------------------ betting markets

// The key a bet belongs to, for open/close and void: the winner pool, one
// prop, or one custom market.
export const marketKeyOf = (bet: { prop_key?: string | null; custom_bet_id?: string | null }): string =>
	bet.custom_bet_id != null ? `custom:${bet.custom_bet_id}` : bet.prop_key ? `prop:${bet.prop_key}` : "winner";
// whether a market on a match takes bets right now: the match must still
// be scheduled (betting closes at live), the league must not have closed
// betting on the match, and the market itself must not be closed/voided
export const bettingOpenFor = (input: { status: string; matchClosed: boolean; closures: ReadonlySet<string> }, marketKey: string): boolean =>
	input.status === "scheduled" && !input.matchClosed && !input.closures.has(marketKey);

// ------------------------------------------- per-league commissioners

// The commissioner rule for ONE league (multi-league model): the root
// superadmin and instance admins run every league; the league role runs
// a league only where the account is on that league's operator list.
// Anyone else the operator list names, without the role, gets nothing —
// the list alone is not a grant.
export const isLeagueCommissioner = (input: { isRoot: boolean; role: string | null | undefined; isOperator: boolean }): boolean =>
	input.isRoot || input.role === "admin" || (input.role === "league" && input.isOperator);

// Who may SEE a league's stats: its people (members, players, operators,
// commissioners — resolveAccess's allowed) always; everyone else only
// when the league is public. Private leagues are invisible to outsiders,
// directory included.
export const canViewLeague = (input: { isPublic: boolean; allowed: boolean }): boolean => input.isPublic || input.allowed;

// ------------------------------------------------------ player stat line

export type PlayerStatLine = {
	played: number; won: number; lost: number;
	gamesWon: number; gamesLost: number;
	pointsFor: number; pointsAgainst: number;
	avgPointsPerGame: number; // points scored per game played, one decimal
	pointDiff: number;
	streak: number; // current, + winning / - losing
	longestWinStreak: number;
	form: ("W" | "L")[];
	recent: { opponentKey: string; games: GameScore[]; won: boolean }[]; // newest first, up to 10
};

// The full X-style stat line for one side key, derived from results:
// record, games, points for/against, per-game average, differential,
// current and longest streaks, and the game-by-game recent log.
export function playerStats(results: ResultRow[], key: string): PlayerStatLine {
	const s = computeStandings(results).get(key);
	let run = 0, longest = 0;
	const recent: PlayerStatLine["recent"] = [];
	for (const r of results) {
		if (r.aKey !== key && r.bKey !== key) continue;
		run = r.winnerKey === key ? run + 1 : 0;
		longest = Math.max(longest, run);
	}
	for (let i = results.length - 1; i >= 0 && recent.length < 10; i--) {
		const r = results[i]!;
		if (r.aKey !== key && r.bKey !== key) continue;
		recent.push({ opponentKey: r.aKey === key ? r.bKey : r.aKey, games: r.games, won: r.winnerKey === key });
	}
	const gamesPlayed = (s?.gamesWon ?? 0) + (s?.gamesLost ?? 0);
	return {
		played: s?.played ?? 0, won: s?.won ?? 0, lost: s?.lost ?? 0,
		gamesWon: s?.gamesWon ?? 0, gamesLost: s?.gamesLost ?? 0,
		pointsFor: s?.pointsFor ?? 0, pointsAgainst: s?.pointsAgainst ?? 0,
		avgPointsPerGame: gamesPlayed ? Math.round(((s?.pointsFor ?? 0) / gamesPlayed) * 10) / 10 : 0,
		pointDiff: (s?.pointsFor ?? 0) - (s?.pointsAgainst ?? 0),
		streak: s?.streak ?? 0, longestWinStreak: longest,
		form: (s?.form ?? []).slice(-5),
		recent,
	};
}

// ------------------------------------------------- implied probabilities

// Parimutuel implied probability, Kalshi-style: a side's share of the
// pool as a whole percentage. Largest-remainder rounding, so the sides
// always sum to exactly 100. Null when the pool is empty (no line yet).
export function impliedPercents(amounts: number[]): number[] | null {
	const total = amounts.reduce((s, a) => s + a, 0);
	if (total <= 0) return null;
	const raw = amounts.map((a) => (a / total) * 100);
	const out = raw.map((r) => Math.floor(r));
	let left = 100 - out.reduce((s, n) => s + n, 0);
	const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((x, y) => y.frac - x.frac || x.i - y.i);
	for (const o of order) {
		if (left <= 0) break;
		out[o.i]!++; left--;
	}
	return out;
}

// The opening line before any money is in: the seed odds' strengths as a
// percentage split (seedOdds' implied shares sum to 1 by construction).
export function seedPercents(posA: number, posB: number, field: number): number[] {
	const sA = Math.max(1, field - posA), sB = Math.max(1, field - posB);
	return impliedPercents([sA, sB])!;
}

// A commissioner-set opening line: two whole percentages, each 0–100,
// summing to exactly 100 (0 and 100 are allowed — a walkover line).
// Anything else is not a line; the caller refuses it.
export function cleanLine(a: unknown, b: unknown): { a: number; b: number } | null {
	if (a == null || b == null || a === "" || b === "") return null;
	const x = typeof a === "number" ? a : Number(a);
	const y = typeof b === "number" ? b : Number(b);
	if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
	if (x < 0 || x > 100 || y < 0 || y > 100) return null;
	if (x + y !== 100) return null;
	return { a: x, b: y };
}

// Decimal odds a percentage of the line implies: 100 over the percent.
// A 0% side has no odds (it can never pay), like an unstaked pool side.
export const lineOdds = (pct: number): number | null => (pct > 0 ? 100 / pct : null);

// ------------------------------------------------------- custom events

// An outcome's key, from its label: the label slugified, made unique
// against the keys the event already has. Outcomes are added over an
// event's life, so the key — never the label — is what bets name.
export function outcomeKey(label: string, taken: ReadonlySet<string>): string {
	const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "") || "outcome";
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) {
		const key = `${base.slice(0, 36)}-${n}`;
		if (!taken.has(key)) return key;
	}
}

// What a new bet pays if its side wins, estimated before it lands: the
// bet joins the pool, then takes its proportional share of the whole —
// the split poolPayouts performs at settlement, with the new stake
// counted in both the pool and its side. An estimate: the pool keeps
// moving until betting closes, and settlement's remainder cents can
// shift a share by a cent or two.
export const estimatePayout = (poolTotal: number, sideTotal: number, stake: number): number =>
	stake > 0 ? Math.floor(((poolTotal + stake) * stake) / (sideTotal + stake)) : 0;

// A position's blended entry: the stake-weighted implied percentage
// across its bets, each bet's entry being the % its side showed at the
// moment it was placed (recorded on the bet row). Bets placed before
// entries were recorded fall back to the given percentage.
export function blendedEntryPct(bets: { amount: number; entryPct: number | null }[], fallback: number): number {
	let stake = 0, weighted = 0;
	for (const b of bets) {
		stake += b.amount;
		weighted += b.amount * (b.entryPct ?? fallback);
	}
	return stake > 0 ? weighted / stake : fallback;
}

// The cash-out price of a whole position, the league buying the
// ticket: pure parimutuel expected value always equals the stake, so
// the price follows the line instead — stake scaled by how far the
// side's implied percentage has moved since entry (current ÷ blended
// entry). Capped at what the position would pay if its side won right
// now (stake × the side's current odds), floored at 0, whole cents.
export function cashOutPrice(stake: number, entryPct: number, currentPct: number, currentOdds: number | null): number {
	if (!(stake > 0) || !(entryPct > 0) || !(currentPct > 0)) return 0;
	const raw = (stake * currentPct) / entryPct;
	const cap = currentOdds != null && currentOdds > 0 ? stake * currentOdds : raw;
	return Math.max(0, Math.floor(Math.min(raw, cap)));
}

// Line colours for the event chart, in outcome order.
export const EVENT_CHART_COLORS = ["#f2385f", "#ffa53d", "#2fbf71", "#1d9bf0", "#a259ff", "#e2b719", "#ff7ab8", "#4dd0e1"];

const svgEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The market view's history chart, Kalshi-style: one coloured line per
// outcome tracking its implied percentage across the recorded
// snapshots, on the dark panel with a percentage axis. Rendered here,
// server-side, as inline SVG — no chart library. A null percentage (the
// pool was empty, or the outcome didn't exist yet) breaks the line
// rather than inventing a value. The y range hugs the data (padded to
// whole tens, at least 20 points tall) so a 64/36 race reads like one.
export function eventChartSvg(snapshots: { at: string; pcts: Record<string, number | null> }[], outcomes: { key: string; label: string }[], opts?: { spark?: boolean }): string {
	const spark = !!opts?.spark;
	const W = 640, H = spark ? 64 : 210, L = spark ? 2 : 8, R = spark ? 2 : 40, T = spark ? 4 : 10, B = spark ? 4 : 22;
	const iw = W - L - R, ih = H - T - B;
	const vals: number[] = [];
	for (const s of snapshots) for (const o of outcomes) { const v = s.pcts[o.key]; if (v != null) vals.push(v); }
	if (!snapshots.length || !outcomes.length || !vals.length)
		return spark
			? `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="No betting history yet" style="display:block"></svg>`
			: `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="No betting history yet" style="display:block"><text x="${W / 2}" y="${H / 2}" fill="#71767b" font-size="13" text-anchor="middle">No line yet — the first bet draws it.</text></svg>`;
	let lo = Math.max(0, Math.floor((Math.min(...vals) - 5) / 10) * 10);
	let hi = Math.min(100, Math.ceil((Math.max(...vals) + 5) / 10) * 10);
	if (hi - lo < 20) { lo = Math.max(0, lo - 10); hi = Math.min(100, hi + 10); }
	if (hi <= lo) { lo = 0; hi = 100; }
	const times = snapshots.map((s) => new Date(s.at).getTime());
	const t0 = times[0]!, t1 = times[times.length - 1]!;
	const x = (i: number) => L + (times.length === 1 || t1 === t0 ? iw / 2 : ((times[i]! - t0) / (t1 - t0)) * iw);
	const y = (v: number) => T + ih - ((v - lo) / (hi - lo)) * ih;
	let g = "";
	if (!spark) {
		for (const gv of [lo, Math.round((lo + hi) / 2), hi]) {
			const gy = y(gv);
			g += `<line x1="${L}" y1="${gy.toFixed(1)}" x2="${L + iw}" y2="${gy.toFixed(1)}" stroke="#2f3336" stroke-dasharray="2 4"/><text x="${L + iw + 6}" y="${(gy + 4).toFixed(1)}" fill="#71767b" font-size="11">${gv}%</text>`;
		}
		const fmtDay = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
		g += `<text x="${L}" y="${H - 6}" fill="#71767b" font-size="11">${fmtDay(t0)}</text>`;
		if (t1 !== t0) g += `<text x="${L + iw}" y="${H - 6}" fill="#71767b" font-size="11" text-anchor="end">${fmtDay(t1)}</text>`;
	}
	outcomes.forEach((o, oi) => {
		const color = EVENT_CHART_COLORS[oi % EVENT_CHART_COLORS.length]!;
		let run: string[] = [];
		const flush = () => { if (run.length === 1) g += `<circle cx="${run[0]!.split(",")[0]}" cy="${run[0]!.split(",")[1]}" r="2.5" fill="${color}"/>`; else if (run.length > 1) g += `<polyline points="${run.join(" ")}" fill="none" stroke="${color}" stroke-width="2"/>`; run = []; };
		snapshots.forEach((s, i) => {
			const v = s.pcts[o.key];
			if (v == null) { flush(); return; }
			run.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
		});
		flush();
		const last = [...snapshots].reverse().find((s) => s.pcts[o.key] != null);
		if (last) {
			const li = snapshots.lastIndexOf(last);
			g += `<circle cx="${x(li).toFixed(1)}" cy="${y(last.pcts[o.key]!).toFixed(1)}" r="3" fill="${color}"/>`;
		}
		g += `<title>${svgEsc(o.label)}</title>`;
	});
	return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Implied percentage history" style="display:block">${g}</svg>`;
}

// ------------------------------------------------------ award pictures

// An award definition's uploaded picture lives at this URL (league.ts
// serves it; the route sits above the public-folder handler in server.ts,
// the godmode-badge lesson). Instances reference the definition, so
// replacing the picture updates every display.
export const awardImagePath = (defId: string) => `/public/league-award/${defId}`;
