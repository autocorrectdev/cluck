// Leagues: the instance hosts many of them, living on /sports (the
// Sports tab, a public directory plus each league's pages) and /betting
// (the Betting tab).
//
// Permission model (cole, Dec 13, as amended the same evening):
// - VIEWING: a league is PUBLIC by default — any signed-in account can
//   browse its games, tournaments, standings and player stats, and its
//   betting markets in aggregate (pools, implied probabilities, volume;
//   never who bet what). An operator can flip the league PRIVATE: then
//   only its people see it exists at all, and every read answers with a
//   data-free denial.
// - PARTICIPATION (playing, voting, wagering) is per league: the member
//   allowlist plus affiliation (league-math.resolveAccess) — an
//   affiliated account of a member gets in too. Roster players are
//   members with a player dashboard; listed non-roster accounts are
//   spectators with the same view + wagering rights. A public league
//   may also open OUTSIDER BETTING (a per-league toggle, default off):
//   then any signed-in account may wager on it. Private leagues never
//   take outsider bets.
// - CREATION AND MANAGEMENT are the league's operators only — the
//   commissioner rule (league-math.isLeagueCommissioner): root @a and
//   instance admins run every league; an account with the league staff
//   role (a role with no powers anywhere else) runs the leagues where
//   it is on the operator list. Only the league creates games, bet
//   markets (winner pools, props, custom markets), awards and prizes.
//   Creating a NEW league is root/admin work.
// Every API action re-checks access for the league it touches, so no
// league data leaks off the pages.
//
// Standings and the ladder are derived from finished matches on every
// read (league-math), never stored — a corrected result recomputes
// cleanly. Bets escrow into their match's pool at placement and settle
// parimutuel from the reported scores.

import { audit } from "./admin";
import type { Viewer } from "./auth";
import { sql } from "./db";
import { newId } from "./ids";
import {
	awardImagePath, ballotResultsVisible, ballotVoteProblem, bettingOpenFor, blendedEntryPct, bracketPlan, BUILTIN_VOTE_DEFS, canGiveAward, canViewLeague, cashOutPrice, cleanLine, commissionerRole, computeStandings, customBetAuto, defaultLeagueName, doublesPartners, eventChartSvg,
	gameWinner, headToHead, impliedPercents, isHexColor, isLeagueCommissioner, lineOdds, marketKeyOf, matchWinnerSide, nemesisOf, nextSlot, outcomeKey, playerColor, playerStats, poolOdds, poolPayouts, PROPS, propDef, refundOutcomes,
	replayLadder, resolveAccess, seedPercents, slugVoteKey, sportInfo, splitEvenly, startScore, tallyBallot, teamKey, teamMembers, validateGames, woodenSpoon, type SportInfo,
	type Access, type GameScore, type ResultRow, type Side,
} from "./league-math";
import { accountFor, balanceOf, creditWallet, debitWallet, escrowAccount, feedAccount, MoneyError } from "./money";
import { settings } from "./settings";
import { isRootViewer } from "./superadmins";

export class LeagueError extends Error {}

const idOk = (v: unknown): v is string => typeof v === "string" && /^\d{1,19}$/.test(v);

// ------------------------------------------------------------- access

export type LeagueAccess = Access & {
	member: boolean; isPlayer: boolean; isOperator: boolean;
	canView: boolean; leagueId: string; isPublic: boolean; outsiderBetting: boolean;
};

export const DEFAULT_LEAGUE_ID = "1";

export async function leagueRow(leagueId: string) {
	if (!idOk(leagueId)) throw new LeagueError("No such league.");
	const [l] = await sql`select * from leagues where id = ${leagueId}::bigint`;
	if (!l) throw new LeagueError("No such league.");
	return l;
}

// The league's public face: name, sport (branding + default format) and
// its toggles, from the leagues row.
export async function leagueMeta(leagueId: string): Promise<{ id: string; name: string; bio: string; sport: SportInfo; isPublic: boolean; outsiderBetting: boolean; showBiggestBets: boolean; autoProps: boolean }> {
	const l = await leagueRow(leagueId);
	return {
		id: String(l.id), name: l.name, bio: l.bio ?? "", sport: sportInfo(l.sport),
		isPublic: !!l.public, outsiderBetting: !!l.outsider_betting, showBiggestBets: !!l.show_biggest_bets,
		autoProps: l.auto_props !== false,
	};
}

export async function leagueAccess(viewer: Viewer | null, leagueId: string = DEFAULT_LEAGUE_ID): Promise<LeagueAccess> {
	const base: LeagueAccess = { allowed: false, commissioner: false, via: null, member: false, isPlayer: false, isOperator: false, canView: false, leagueId, isPublic: false, outsiderBetting: false };
	if (!viewer) return base;
	const [league] = await sql`select public, outsider_betting from leagues where id = ${leagueId}::bigint`;
	if (!league) return base;
	const members = (await sql`select user_id::text as id from league_members where league_id = ${leagueId}::bigint`) as { id: string }[];
	const memberIds = new Set(members.map((m) => m.id));
	const managedBy = new Map<string, string>();
	{
		const ids = [...memberIds];
		const rows = (await sql`select id::text as id, managed_by::text as mgr from users
			where managed_by is not null and (id = ${viewer.id}::bigint or managed_by = ${viewer.id}::bigint
				or id = any(${sql.array(ids, "INT8")}) or managed_by = any(${sql.array(ids, "INT8")}))`) as { id: string; mgr: string }[];
		for (const r of rows) if (r.mgr) managedBy.set(r.id, r.mgr);
	}
	// godmode login-approver links join two accounts by name; resolve the
	// pairs that touch the viewer or a member to ids
	const approverPairs: [string, string][] = [];
	const approvers = settings().superadmins?.approvers ?? {};
	const names = new Set<string>([viewer.screen_name.toLowerCase()]);
	if (Object.keys(approvers).length) {
		const memberNames = memberIds.size
			? ((await sql`select screen_name from users where id = any(${sql.array([...memberIds], "INT8")})`) as { screen_name: string }[]).map((r) => r.screen_name.toLowerCase())
			: [];
		for (const n of memberNames) names.add(n);
		const wanted = Object.entries(approvers).filter(([a, b]) => names.has(a.toLowerCase()) || names.has(String(b).toLowerCase()));
		for (const [a, b] of wanted) {
			const ua = await accountFor(a).catch(() => null);
			const ub = await accountFor(String(b)).catch(() => null);
			if (ua && ub && !ua.instance && !ub.instance) approverPairs.push([ua.id, ub.id]);
		}
	}
	const operators = (await sql`select user_id::text as id from league_operators where league_id = ${leagueId}::bigint`) as { id: string }[];
	const isOperator = operators.some((o) => o.id === viewer.id);
	const isRoot = isRootViewer(viewer);
	const access = resolveAccess({
		isRoot,
		// the per-league commissioner rule: admins always; the league
		// role only where this account operates this league
		isAdmin: isLeagueCommissioner({ isRoot: false, role: viewer.role, isOperator }),
		viewerId: viewer.id,
		memberIds,
		managedBy,
		approverPairs,
	});
	const [player] = access.allowed ? await sql`select user_id from league_players where league_id = ${leagueId}::bigint and user_id = ${viewer.id}::bigint` : [undefined];
	return {
		...access, member: access.allowed, isPlayer: !!player, isOperator,
		canView: canViewLeague({ isPublic: !!league.public, allowed: access.allowed }),
		leagueId, isPublic: !!league.public, outsiderBetting: !!league.outsider_betting,
	};
}

// Viewing a league's stats: its people always, anyone when it's public.
// The denial is data-free — a private league doesn't confirm it exists.
const needViewer = async (viewer: Viewer | null, leagueId: string): Promise<LeagueAccess> => {
	const a = await leagueAccess(viewer, leagueId);
	if (!viewer || !a.canView) throw new LeagueError("This league is private — your account isn't on its list.");
	return a;
};
const needMember = async (viewer: Viewer | null, leagueId: string): Promise<LeagueAccess> => {
	const a = await leagueAccess(viewer, leagueId);
	if (!viewer || !a.allowed) throw new LeagueError("This league is private — your account isn't on its list.");
	return a;
};
const needCommissioner = async (viewer: Viewer | null, leagueId: string): Promise<LeagueAccess> => {
	const a = await needMember(viewer, leagueId);
	if (!a.commissioner) throw new LeagueError("Only the league can do that.");
	return a;
};
// Creating a league is instance-level: root @a or an instance admin.
const needLeagueCreator = (viewer: Viewer | null) => {
	if (!viewer || !(isRootViewer(viewer) || viewer.role === "admin")) throw new LeagueError("Only an instance admin can create a league.");
};

// -------------------------------------------------------------- users

type UserInfo = { id: string; screen_name: string; name: string; avatar_url: string };
export async function usersByIds(ids: string[]): Promise<Map<string, UserInfo>> {
	const out = new Map<string, UserInfo>();
	const unique = [...new Set(ids)];
	if (unique.length) {
		const rows = (await sql`select id::text as id, screen_name, name, coalesce(avatar_url, '') as avatar_url from users where id = any(${sql.array(unique, "INT8")})`) as UserInfo[];
		for (const r of rows) out.set(r.id, r);
	}
	return out;
}
const info = (users: Map<string, UserInfo>, id: string): UserInfo => users.get(id) ?? { id, screen_name: "gone", name: "Gone", avatar_url: "" };

async function localAccount(handle: unknown): Promise<UserInfo> {
	const u = await accountFor(String(handle ?? ""));
	if (!u || u.instance) throw new LeagueError(`There's no account here called ${String(handle ?? "")}.`);
	return { id: u.id, screen_name: u.screen_name, name: u.name, avatar_url: "" };
}

// ------------------------------------------------------------- shapes

export const sideKeyOf = (m: any, side: Side): string =>
	m.kind === "doubles" ? teamKey((side === "a" ? m.team_a : m.team_b) as string[]) : String(side === "a" ? m.player_a : m.player_b);
export const sidePlayersOf = (m: any, side: Side): string[] =>
	m.kind === "doubles" ? ((side === "a" ? m.team_a : m.team_b) as string[]) : [String(side === "a" ? m.player_a : m.player_b)];

// A display label for a side key (a player id, or a team key "id+id"),
// from the league's roster and user rows.
export function labelForKey(key: string, users: Map<string, UserInfo>, roster: Map<string, any>): string {
	return teamMembers(key).map((id) => {
		const r = roster.get(id), u = info(users, id);
		const nick = r?.nickname ?? "";
		return nick ? `${nick} (@${u.screen_name})` : `@${u.screen_name}`;
	}).join(" & ");
}

export async function rosterRows(leagueId: string) {
	const rows = (await sql`select p.user_id::text as id, p.nickname, p.style, p.handicap, p.color, p.created_at, u.screen_name, u.name, coalesce(u.avatar_url, '') as avatar_url
		from league_players p join users u on u.id = p.user_id where p.league_id = ${leagueId}::bigint order by p.created_at, p.user_id`) as any[];
	// each row's resolved accent color: their pick, or the roster default
	// for their spot in the joining order
	rows.forEach((r, i) => { r._idx = i; r.color = playerColor(r.color, i); });
	return rows;
}

export async function finishedResults(leagueId: string, kind?: "singles" | "doubles"): Promise<ResultRow[]> {
	const rows = (await sql`select * from league_matches where league_id = ${leagueId}::bigint and status = 'finished' ${kind ? sql`and kind = ${kind}` : sql``}
		order by finished_at, id`) as any[];
	return rows.map((m) => ({
		aKey: sideKeyOf(m, "a"),
		bKey: sideKeyOf(m, "b"),
		games: (m.games ?? []) as GameScore[],
		winnerKey: sideKeyOf(m, m.winner_side as Side),
	}));
}

export function shapeSide(m: any, side: Side, users: Map<string, UserInfo>, roster: Map<string, any>) {
	const players = sidePlayersOf(m, side).map((id) => {
		const u = info(users, id), r = roster.get(id);
		return { id, screen_name: u.screen_name, name: u.name, avatar_url: u.avatar_url ?? "", nickname: r?.nickname ?? "", handicap: Number(r?.handicap ?? 0), color: playerColor(r?.color, r?._idx ?? 0) };
	});
	const label = players.map((p) => (p.nickname ? `${p.nickname} (@${p.screen_name})` : `@${p.screen_name}`)).join(" & ");
	return { key: sideKeyOf(m, side), players, label, handicap: Number(side === "a" ? m.handicap_a : m.handicap_b) };
}

export async function shapeMatch(m: any, users: Map<string, UserInfo>, roster: Map<string, any>) {
	const a = shapeSide(m, "a", users, roster), b = shapeSide(m, "b", users, roster);
	return {
		id: String(m.id), leagueId: String(m.league_id ?? DEFAULT_LEAGUE_ID), kind: m.kind, status: m.status, bettingClosed: !!m.betting_closed,
		a, b,
		scheduledAt: m.scheduled_at, bestOf: Number(m.best_of), pointsToWin: Number(m.points_to_win),
		games: m.games ?? [], live: m.status === "live" ? { a: Number(m.live_a), b: Number(m.live_b) } : null,
		winner: m.winner_side ? (m.winner_side === "a" ? a.key : b.key) : null,
		tournamentId: m.tournament_id ? String(m.tournament_id) : null,
		round: m.t_round, slot: m.t_slot, seedA: m.seed_a, seedB: m.seed_b,
		line: m.line_a != null && m.line_b != null ? { a: Number(m.line_a), b: Number(m.line_b) } : null,
		postId: m.post_id ? String(m.post_id) : null,
		createdBy: m.created_by ? String(m.created_by) : null,
		createdAt: m.created_at, finishedAt: m.finished_at,
	};
}

async function collectUsers(matches: any[]): Promise<Map<string, UserInfo>> {
	const ids: string[] = [];
	for (const m of matches) ids.push(...sidePlayersOf(m, "a"), ...sidePlayersOf(m, "b"));
	return usersByIds(ids);
}
const rosterMap = (rows: any[]) => new Map(rows.map((r) => [r.id, r]));

// Pool summary for one market (winner, one prop, or one custom bet).
// Aggregate only — totals, odds and the implied probability per side
// (Kalshi-style: a side's share of the pool as a whole percentage, the
// sides summing to exactly 100). No bettor identities ever ride along.
// houseCents is league seed money in the pot (league_market_seeds): it
// has no side, so it lifts the displayed total — and with it the odds
// every side pays — without moving any side's stake or percentage.
export function poolSummary(bets: any[], sides: string[], houseCents = 0) {
	const totals = new Map<string, number>(sides.map((s) => [s, 0]));
	let total = 0;
	for (const b of bets) {
		if (b.status !== "open" && b.status !== "won" && b.status !== "lost") continue;
		totals.set(b.side, (totals.get(b.side) ?? 0) + Number(b.amount_cents));
		total += Number(b.amount_cents);
	}
	const grand = total + houseCents;
	const pcts = impliedPercents(sides.map((s) => totals.get(s) ?? 0));
	return { total: grand, houseCents, seeded: false, per: [...totals.entries()].map(([side, cents], i) => ({ side, cents, odds: poolOdds(grand, cents), pct: pcts ? pcts[i]! : null })) };
}

// The contract the betting and sports pages render against: every
// market object carries a pool, always. A market with nothing in it
// yet — a custom event still in setup, a match nobody has bet on —
// gets the empty pool rather than no pool at all, so the pages never
// have to guess whether pool exists. (The pages once read a pool off
// an object that didn't carry one the way they expected, and the
// whole Betting tab threw on it.)
export const emptyPool = () => poolSummary([], []);
export function ensurePool<T extends { pool?: ReturnType<typeof poolSummary> | null }>(o: T): T {
	if (!o.pool) o.pool = emptyPool();
	return o;
}
// A match's three market families: prop and custom entries carry their
// pool on .pool (ensurePool), while the winner entry IS the pool, so
// it is checked for the pool's own fields instead.
export function ensurePools<P extends { winner: any; props: any[]; customs: any[] }>(pools: P): P {
	if (!pools.winner || !Array.isArray(pools.winner.per)) pools.winner = { ...emptyPool(), open: false, ...(pools.winner ?? {}) };
	for (const p of pools.props) ensurePool(p);
	for (const c of pools.customs) ensurePool(c);
	return pools;
}

// ----------------------------------------------------------- money in

type Tx = typeof sql;

// Stakes and seeds move through the instance's escrow account
// (money.ts escrowAccount): in at placement/seeding, out at
// settlement/void. The transfer rows are the payment-history trail —
// the hold a bettor sees in their Equicoins history is the transfer
// into escrow, and it resolves when the payout/refund row lands, so
// the escrow balance is always exactly the open stakes plus the
// active seeds. Wallet rows are touched before the escrow row in both
// directions, so two flows can never lock them in opposite orders.
async function escrowIn(tx: Tx, fromId: string, cents: number, note: string, idem: string) {
	if (cents <= 0) return;
	const esc = await escrowAccount(tx);
	await debitWallet(tx, fromId, cents, "this");
	await creditWallet(tx, esc, cents);
	await tx`insert into money_transfers (id, sender_id, recipient_id, amount_cents, note, idem, federation_status)
		values (${newId()}::bigint, ${fromId}::bigint, ${esc}::bigint, ${cents}, ${note.slice(0, 140)}, ${idem}, 'complete') on conflict do nothing`;
}
async function escrowOut(tx: Tx, toId: string, cents: number, note: string, idem: string) {
	if (cents <= 0) return;
	const esc = await escrowAccount(tx);
	await creditWallet(tx, toId, cents);
	await tx`update money_wallets set balance_cents = balance_cents - ${cents} where user_id = ${esc}::bigint`;
	await tx`insert into money_transfers (id, sender_id, recipient_id, amount_cents, note, idem, federation_status)
		values (${newId()}::bigint, ${esc}::bigint, ${toId}::bigint, ${cents}, ${note.slice(0, 140)}, ${idem}, 'complete') on conflict do nothing`;
}

// ------------------------------------------------------- league seeds
// A commissioner's pot seeding (league_market_seeds): house money with
// no side, recorded per market. Active seeds ride their market's pool
// total; settlement either pays them out with the pool or returns
// them, and a void always returns them.

const seedSum = (rows: any[]) => rows.reduce((s, r) => s + Number(r.amount_cents), 0);

async function activeSeedsTx(tx: Tx, where: { matchId?: string; eventId?: string; marketKey?: string }): Promise<any[]> {
	return (await tx`select * from league_market_seeds where status = 'active'
		${where.matchId ? tx`and match_id = ${where.matchId}::bigint` : tx``}
		${where.eventId ? tx`and event_id = ${where.eventId}::bigint` : tx``}
		${where.marketKey ? tx`and market_key = ${where.marketKey}` : tx``} for update`) as any[];
}

// Settlement: the winning side had backers → the seed paid out inside
// their payouts (mark it paid; the money leaves with theirs). No
// backers, a void, an annulled settlement → the seed goes back to the
// account that put it in, in full.
async function resolveSeedsTx(tx: Tx, seeds: any[], paidOut: boolean, label: string) {
	for (const s of seeds) {
		if (paidOut) {
			await tx`update league_market_seeds set status = 'paid', resolved_at = now() where id = ${s.id}::bigint`;
		} else {
			await escrowOut(tx, String(s.seeded_by), Number(s.amount_cents), `League seed returned — ${label}`, `seedback:${s.id}`);
			await tx`update league_market_seeds set status = 'returned', resolved_at = now() where id = ${s.id}::bigint`;
		}
	}
}
const returnSeedsTx = (tx: Tx, seeds: any[], label: string) => resolveSeedsTx(tx, seeds, false, label);

// Active seed totals per market key, for the read paths (pools).
async function seedTotalsForMatch(matchId: string): Promise<Map<string, number>> {
	const rows = (await sql`select market_key, sum(amount_cents)::bigint as total from league_market_seeds
		where match_id = ${matchId}::bigint and status = 'active' group by market_key`) as any[];
	return new Map(rows.map((r) => [r.market_key as string, Number(r.total)]));
}
async function seedTotalForEvent(eventId: string, db: Tx = sql): Promise<number> {
	const [r] = await db`select coalesce(sum(amount_cents), 0)::bigint as total from league_market_seeds
		where event_id = ${eventId}::bigint and status = 'active'`;
	return Number(r?.total ?? 0);
}

async function applyOutcomes(tx: Tx, bets: any[], outcomes: Map<string, { payout: number; status: string }>, note = "Bet payout") {
	for (const b of bets) {
		const o = outcomes.get(String(b.id));
		if (!o) continue;
		if (o.payout > 0)
			await escrowOut(tx, String(b.bettor_id), o.payout, o.status === "refunded" ? "Bet refund" : note, `${o.status === "refunded" ? "refund" : "payout"}:${b.id}`);
		await tx`update league_bets set status = ${o.status}, payout_cents = ${o.payout} where id = ${b.id}::bigint`;
	}
}

// Settle every open pool on a finished match: the winner pool, each prop
// pool (a prop the scores can't decide refunds), and any custom market
// whose outcome is derivable. Manual custom markets stay open for the
// league to settle or void.
export async function settlePoolsTx(tx: Tx, m: any, games: GameScore[]) {
	const bets = (await tx`select * from league_bets where match_id = ${m.id}::bigint and status = 'open' for update`) as any[];
	const winnerKey = sideKeyOf(m, m.winner_side as Side);
	const byPool = new Map<string, any[]>();
	for (const b of bets) {
		const key = b.custom_bet_id ? `custom:${b.custom_bet_id}` : b.prop_key ? `prop:${b.prop_key}` : "winner";
		byPool.set(key, [...(byPool.get(key) ?? []), b]);
	}
	const poolBets = (rows: any[]) => rows.map((b) => ({ id: String(b.id), side: String(b.side), amount: Number(b.amount_cents) }));
	// each pool settles with its league seed in the pot: the winners
	// split stakes + seed (poolPayouts' bonus); a pool nobody won —
	// or one the scores can't decide — refunds its stakes and the
	// seed goes back to the account that seeded it
	const settleOne = async (key: string, rows: any[], win: string | null, note: string, seedLabel: string) => {
		const seeds = await activeSeedsTx(tx, { matchId: String(m.id), marketKey: key });
		const outcomes = win ? poolPayouts(poolBets(rows), win, seedSum(seeds)) : refundOutcomes(poolBets(rows));
		await applyOutcomes(tx, rows, outcomes, note);
		await resolveSeedsTx(tx, seeds, [...outcomes.values()].some((o) => o.status === "won"), seedLabel);
	};
	for (const [key, rows] of byPool) {
		if (key === "winner") {
			await settleOne(key, rows, winnerKey, "Payout — match winner", "match winner");
		} else if (key.startsWith("prop:")) {
			const def = propDef(key.slice(5));
			const win = def?.settle({ games, bestOf: Number(m.best_of), winnerSide: m.winner_side as Side }) ?? null;
			const label = def?.label(Number(m.best_of)) ?? "prop";
			await settleOne(key, rows, win, `Payout — ${label}`, label);
		}
	}
	const customs = (await tx`select * from league_custom_bets where match_id = ${m.id}::bigint and status = 'open'`) as any[];
	for (const c of customs) {
		const auto = customBetAuto(c.auto_key);
		if (!auto) continue;
		const win = auto.settle({ games, bestOf: Number(m.best_of), winnerSide: m.winner_side as Side }, c.auto_params ?? {});
		const rows = byPool.get(`custom:${c.id}`) ?? [];
		await settleOne(`custom:${c.id}`, rows, win, `Payout — ${c.question}`, c.question);
		await tx`update league_custom_bets set status = ${win ? "settled" : "void"}, winner_option = ${win}, settled_at = now() where id = ${c.id}::bigint`;
	}
	await tx`update league_matches set settled = true where id = ${m.id}::bigint`;
}

// Every open bet on a match back to its bettor (cancel / void paths),
// and every seed on the match back to the account that seeded it.
export async function refundMatchBetsTx(tx: Tx, matchId: string) {
	const bets = (await tx`select * from league_bets where match_id = ${matchId}::bigint and status = 'open' for update`) as any[];
	await applyOutcomes(tx, bets, refundOutcomes(bets.map((b) => ({ id: String(b.id), side: String(b.side), amount: Number(b.amount_cents) }))));
	await returnSeedsTx(tx, await activeSeedsTx(tx, { matchId }), "match");
}

// Reverse a settlement for a result correction: winners give their payout
// back (the wallet floor is zero, so the clawback takes what's there —
// play money, documented), every bettor's stake is returned, and all bets
// on the match end refunded. Bets never re-settle after a correction.
// The money runs through escrow like every other league flow: payouts
// are clawed back into it, stakes and seeds are paid out of it, and if
// a winner already spent their payout the shortfall is minted into
// escrow (the same documented play-money fudge as the floor-zero
// clawback) so the escrow balance still equals the open stakes plus
// the active seeds afterwards.
export async function unwindSettlementTx(tx: Tx, matchId: string) {
	const bets = (await tx`select * from league_bets where match_id = ${matchId}::bigint and status in ('won', 'lost') for update`) as any[];
	const esc = await escrowAccount(tx);
	for (const b of bets) {
		const payout = Number(b.payout_cents);
		if (b.status === "won" && payout > 0) {
			const [w] = await tx`select balance_cents from money_wallets where user_id = ${b.bettor_id}::bigint for update`;
			const back = Math.min(payout, Number(w?.balance_cents ?? 0));
			if (back > 0) {
				await tx`update money_wallets set balance_cents = balance_cents - ${back} where user_id = ${b.bettor_id}::bigint`;
				await creditWallet(tx, esc, back);
			}
		}
	}
	const seeds = (await tx`select * from league_market_seeds where match_id = ${matchId}::bigint and status in ('active', 'paid') for update`) as any[];
	const owed = bets.reduce((s, b) => s + Number(b.amount_cents), 0) + seedSum(seeds);
	const [ew] = await tx`select balance_cents from money_wallets where user_id = ${esc}::bigint`;
	if (Number(ew?.balance_cents ?? 0) < owed) await creditWallet(tx, esc, owed - Number(ew?.balance_cents ?? 0));
	for (const b of bets) {
		await escrowOut(tx, String(b.bettor_id), Number(b.amount_cents), "Bet refund", `refund:${b.id}`);
		await tx`update league_bets set status = 'refunded', payout_cents = 0 where id = ${b.id}::bigint`;
	}
	await resolveSeedsTx(tx, seeds, false, "match");
	await tx`update league_custom_bets set status = 'void', settled_at = now() where match_id = ${matchId}::bigint and status = 'settled'`;
}

// ------------------------------------------------------------- posts

// A match's conversation: one post by whoever created the match, replies
// attach to it. Inserted directly (the archive-import shape) — creating a
// league post must not eat the creator's rate limits or post counters'
// usual paths.
async function postAs(tx: Tx, authorId: string, text: string, replyTo?: { id: string; authorId: string }): Promise<string> {
	const id = newId();
	await tx`insert into posts (id, user_id, text, reply_to_id, reply_to_user_id, conversation_id, source)
		values (${id}::bigint, ${authorId}::bigint, ${text.slice(0, 2000)},
			${replyTo ? replyTo.id : null}::bigint, ${replyTo ? replyTo.authorId : null}::bigint,
			${replyTo ? replyTo.id : id}::bigint, 'league')`;
	return id;
}

const matchTitle = (emoji: string, aLabel: string, bLabel: string, bestOf: number) => `${emoji} ${aLabel} vs ${bLabel} — best of ${bestOf}`;

// ----------------------------------------------------------- matches

export type MatchSpec = {
	leagueId: string;
	kind: "singles" | "doubles";
	aIds: string[];
	bIds: string[];
	scheduledAt?: string | null;
	bestOf?: number;
	pointsToWin?: number;
	handicapA?: number;
	handicapB?: number;
	tournamentId?: string | null;
	round?: number | null;
	slot?: number | null;
	seedA?: number | null;
	seedB?: number | null;
	// a commissioner-set opening line for the winner market (whole
	// percentages summing to 100); null = the ladder-derived line
	lineA?: number | null;
	lineB?: number | null;
};

export async function createMatchTx(tx: Tx, creator: Viewer, spec: MatchSpec): Promise<any> {
	const bestOf = [1, 3, 5, 7, 9].includes(Number(spec.bestOf)) ? Number(spec.bestOf) : 5;
	const pointsToWin = [11, 15, 21].includes(Number(spec.pointsToWin)) ? Number(spec.pointsToWin) : 11;
	const roster = rosterMap(await rosterRows(spec.leagueId));
	const users = await usersByIds([...spec.aIds, ...spec.bIds]);
	const id = newId();
	const start = startScore(spec.handicapA ?? defaultHandicap(spec.aIds, roster), spec.handicapB ?? defaultHandicap(spec.bIds, roster));
	// the league's auto-props toggle is read once, here, and stamped on
	// the match: later flips of the toggle never reach back into
	// matches that already exist
	const [lgRow] = await tx`select auto_props from leagues where id = ${spec.leagueId}::bigint`;
	const propsEnabled = lgRow?.auto_props !== false;
	const [m] = await tx`insert into league_matches (id, league_id, kind, player_a, player_b, team_a, team_b, handicap_a, handicap_b,
			scheduled_at, best_of, points_to_win, live_a, live_b, tournament_id, t_round, t_slot, seed_a, seed_b, created_by, props_enabled, line_a, line_b)
		values (${id}::bigint, ${spec.leagueId}::bigint, ${spec.kind},
			${spec.kind === "singles" ? spec.aIds[0]! : null}::bigint, ${spec.kind === "singles" ? spec.bIds[0]! : null}::bigint,
			${spec.kind === "doubles" ? JSON.stringify(spec.aIds) : null}::text::jsonb, ${spec.kind === "doubles" ? JSON.stringify(spec.bIds) : null}::text::jsonb,
			${spec.handicapA ?? defaultHandicap(spec.aIds, roster)}, ${spec.handicapB ?? defaultHandicap(spec.bIds, roster)},
			${spec.scheduledAt ? new Date(spec.scheduledAt) : null}, ${bestOf}, ${pointsToWin}, ${start[0]}, ${start[1]},
			${spec.tournamentId ?? null}::bigint, ${spec.round ?? null}, ${spec.slot ?? null}, ${spec.seedA ?? null}, ${spec.seedB ?? null},
			${creator.id}::bigint, ${propsEnabled}, ${spec.lineA ?? null}, ${spec.lineB ?? null})
		returning *`;
	const shaped = await shapeMatch(m, users, roster);
	const [lg] = await tx`select sport from leagues where id = ${spec.leagueId}::bigint`;
	const when = spec.scheduledAt ? ` · ${new Date(spec.scheduledAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "";
	const postId = await postAs(tx, creator.id, `${matchTitle(sportInfo(lg?.sport).emoji, shaped.a.label, shaped.b.label, bestOf)}${when}\n\nFollow it live and place your bets: /sports/match/${id}`);
	await tx`update league_matches set post_id = ${postId}::bigint where id = ${id}::bigint`;
	return { ...m, post_id: postId };
}

// A side's head start: a singles player's roster handicap; a doubles
// team's is the sum of its players' (the commissioner can override per
// match at creation).
function defaultHandicap(ids: string[], roster: Map<string, any>): number {
	return ids.reduce((s, id) => s + Number(roster.get(id)?.handicap ?? 0), 0);
}

export async function getMatch(matchId: string) {
	if (!idOk(matchId)) throw new LeagueError("Choose a match.");
	const [m] = await sql`select * from league_matches where id = ${matchId}::bigint`;
	if (!m) throw new LeagueError("No such match.");
	return m;
}

// Finish a match from a full set of game scores: validate, record, settle
// every pool, announce the result on the match post, advance tournaments.
export async function finishMatchTx(tx: Tx, m: any, games: GameScore[], actor: Viewer) {
	const problem = validateGames(games, Number(m.best_of), Number(m.points_to_win));
	if (problem) throw new LeagueError(problem);
	const side = matchWinnerSide(games, Number(m.best_of));
	if (!side) throw new LeagueError("Those scores don't decide the match.");
	await tx`update league_matches set status = 'finished', games = ${JSON.stringify(games)}::text::jsonb,
		winner_side = ${side}, finished_at = now() where id = ${m.id}::bigint`;
	const done = { ...m, status: "finished", games, winner_side: side };
	await settlePoolsTx(tx, done, games);
	if (m.post_id) {
		const users = await collectUsers([done]);
		const roster = rosterMap(await rosterRows(String(m.league_id ?? DEFAULT_LEAGUE_ID)));
		const shaped = await shapeMatch(done, users, roster);
		const winnerLabel = side === "a" ? shaped.a.label : shaped.b.label;
		const score = games.map(([a, b]) => `${a}–${b}`).join(", ");
		await postAs(tx, String(m.created_by ?? actor.id), `🏆 ${winnerLabel} wins it — ${score}.`, { id: String(m.post_id), authorId: String(m.created_by ?? actor.id) });
	}
	if (m.tournament_id) await advanceTournamentTx(tx, done, actor);
	return done;
}

// --------------------------------------------------------- tournament

type Entrant = { key: string; players: string[]; seed: number };

export async function createTournament(creator: Viewer, leagueId: string, input: { name?: unknown; description?: unknown; kind?: unknown; entrants?: unknown; bestOf?: unknown; pointsToWin?: unknown }) {
	const name = String(input.name ?? "").trim().slice(0, 120);
	if (!name) throw new LeagueError("Give the tournament a name.");
	const description = String(input.description ?? "").slice(0, 2000);
	const kind = input.kind === "doubles" ? "doubles" : "singles";
	const raw = Array.isArray(input.entrants) ? input.entrants : [];
	if (raw.length < 2 || raw.length > 64) throw new LeagueError("A tournament needs 2 to 64 entrants.");
	const entrants: Entrant[] = [];
	for (const [i, e] of raw.entries()) {
		const handles = kind === "doubles" ? (Array.isArray(e) ? e : []) : [e];
		if (handles.length !== (kind === "doubles" ? 2 : 1)) throw new LeagueError("Each entrant is one handle (singles) or a pair of handles (doubles).");
		const ids: string[] = [];
		for (const h of handles) ids.push((await localAccount(h)).id);
		entrants.push({ key: kind === "doubles" ? teamKey(ids) : ids[0]!, players: ids, seed: i + 1 });
	}
	if (new Set(entrants.map((e) => e.key)).size !== entrants.length) throw new LeagueError("An entrant is in there twice.");
	const id = newId();
	await sql.begin(async (tx) => {
		await tx`insert into league_tournaments (id, league_id, name, description, entrants, created_by) values (${id}::bigint, ${leagueId}::bigint, ${name}, ${description}, ${JSON.stringify(entrants)}::text::jsonb, ${creator.id}::bigint)`;
		const plan = bracketPlan(entrants.map((e) => e.key));
		const byKey = new Map(entrants.map((e) => [e.key, e]));
		for (const slot of plan.firstRound) {
			if (slot.bye || !slot.aKey || !slot.bKey) continue;
			await createMatchTx(tx, creator, {
				leagueId, kind, aIds: byKey.get(slot.aKey)!.players, bIds: byKey.get(slot.bKey)!.players,
				bestOf: Number(input.bestOf) || 5, pointsToWin: Number(input.pointsToWin) || 11,
				tournamentId: id, round: 1, slot: slot.slot, seedA: slot.aSeed, seedB: slot.bSeed,
			});
		}
		// a round-2 slot fed by two byes is ready right away
		for (let s = 0; s < plan.size / 4; s++) await maybeCreateNextTx(tx, id, 1, s * 2, creator, Number(input.bestOf) || 5, Number(input.pointsToWin) || 11);
	});
	return { id };
}

// The key a bracket slot feeds forward: its match's winner, or the bye
// side walking over. Null while undecided.
async function feederKeyTx(tx: Tx, tournamentId: string, plan: ReturnType<typeof bracketPlan>, round: number, slot: number): Promise<{ key: string; players: string[]; seed: number | null } | null> {
	if (round === 1) {
		const s = plan.firstRound[slot];
		if (!s) return null;
		if (s.bye) {
			const key = (s.bye === "a" ? s.aKey : s.bKey)!;
			const seed = s.bye === "a" ? s.aSeed : s.bSeed;
			const players = key.includes("+") ? key.split("+") : [key];
			return { key, players, seed };
		}
	}
	const [m] = await tx`select * from league_matches where tournament_id = ${tournamentId}::bigint and t_round = ${round} and t_slot = ${slot}`;
	if (!m || m.status !== "finished") return null;
	const side = m.winner_side as Side;
	return { key: sideKeyOf(m, side), players: sidePlayersOf(m, side), seed: side === "a" ? m.seed_a : m.seed_b };
}

async function maybeCreateNextTx(tx: Tx, tournamentId: string, round: number, feederSlot: number, actor: Viewer, bestOf = 5, pointsToWin = 11) {
	const [t] = await tx`select * from league_tournaments where id = ${tournamentId}::bigint`;
	if (!t || t.status !== "open") return;
	const entrants = (t.entrants ?? []) as Entrant[];
	const plan = bracketPlan(entrants.map((e) => e.key));
	const next = nextSlot(round, feederSlot);
	if (next.round > plan.rounds) return;
	const [existing] = await tx`select id from league_matches where tournament_id = ${tournamentId}::bigint and t_round = ${next.round} and t_slot = ${next.slot}`;
	if (existing) return;
	const a = await feederKeyTx(tx, tournamentId, plan, round, next.slot * 2);
	const b = await feederKeyTx(tx, tournamentId, plan, round, next.slot * 2 + 1);
	if (!a || !b) return;
	const kind = a.players.length === 2 ? "doubles" : "singles";
	await createMatchTx(tx, actor, {
		leagueId: String(t.league_id ?? DEFAULT_LEAGUE_ID),
		kind, aIds: a.players, bIds: b.players, bestOf, pointsToWin,
		tournamentId, round: next.round, slot: next.slot, seedA: a.seed, seedB: b.seed,
	});
}

async function advanceTournamentTx(tx: Tx, m: any, actor: Viewer) {
	const [t] = await tx`select * from league_tournaments where id = ${m.tournament_id}::bigint`;
	if (!t) return;
	const entrants = (t.entrants ?? []) as Entrant[];
	const plan = bracketPlan(entrants.map((e) => e.key));
	if (Number(m.t_round) >= plan.rounds) {
		// the final: champion, finalist and wooden spoon are all known now
		const champion = sideKeyOf(m, m.winner_side as Side);
		const finalist = sideKeyOf(m, m.winner_side === "a" ? "b" : "a");
		await tx`update league_tournaments set status = 'finished', champion_side = ${champion}, finished_at = now() where id = ${t.id}::bigint`;
		const results = ((await tx`select * from league_matches where tournament_id = ${t.id}::bigint and status = 'finished' order by finished_at, id`) as any[])
			.map((r) => ({ aKey: sideKeyOf(r, "a"), bKey: sideKeyOf(r, "b"), games: (r.games ?? []) as GameScore[], winnerKey: sideKeyOf(r, r.winner_side as Side), round: Number(r.t_round ?? 1) }));
		const spoon = woodenSpoon(entrants, results);
		for (const [side, label] of [[champion, "Tournament Champion"], [finalist, "Tournament Finalist"], ...(spoon ? [[spoon, "Wooden Spoon"] as [string, string]] : [])]) {
			await giveAwardTx(tx, actor, { leagueId: String(t.league_id ?? DEFAULT_LEAGUE_ID), sideKey: side, label, tournamentId: String(t.id), note: String(t.name) });
		}
		return;
	}
	await maybeCreateNextTx(tx, String(m.tournament_id), Number(m.t_round), Number(m.t_slot), actor, Number(m.best_of), Number(m.points_to_win));
}

// An award instance into a trophy case: singles winners get a user row,
// teams a team_key row.
export async function giveAwardTx(tx: Tx, actor: Viewer, input: { leagueId?: string | null; sideKey: string; label: string; note?: string; defId?: string | null; tournamentId?: string | null }) {
	const isTeam = input.sideKey.includes("+");
	await tx`insert into league_awards (id, league_id, user_id, team_key, def_id, label, note, tournament_id, awarded_by)
		values (${newId()}::bigint, ${input.leagueId ?? null}::bigint, ${isTeam ? null : input.sideKey}::bigint, ${isTeam ? input.sideKey : null},
			${input.defId ?? null}::bigint, ${input.label}, ${input.note ?? ""}, ${input.tournamentId ?? null}::bigint, ${actor.id}::bigint)`;
}

// Close a ballot and settle it: the winner set is recorded on the
// window (every candidate tied at the top — a tie stays a tie), and
// the def's award goes out only on a single outright winner. Shared
// by the commissioner's close button and the auto-close below, so
// both paths settle identically. Idempotent: a window that is no
// longer open is left alone.
async function finalizeVoteWindowTx(tx: Tx, w: any, actor: Viewer): Promise<{ winner: string | null; winners: string[] }> {
	const rows = (await tx`select choice_side, count(*)::int as n from league_votes where window_id = ${w.id}::bigint group by choice_side`) as any[];
	const tally = tallyBallot(rows.map((r) => ({ side: String(r.choice_side), votes: r.n })));
	const winner = tally.winners.length === 1 ? tally.winners[0]! : null;
	await tx`update league_vote_windows set status = 'closed', closed_at = now(), winners = ${JSON.stringify(tally.winners)}::text::jsonb where id = ${w.id}::bigint`;
	if (winner) {
		const [def] = await tx`select title from league_vote_defs where id = ${w.def_id}::bigint`;
		await giveAwardTx(tx, actor, { leagueId: String(w.league_id ?? DEFAULT_LEAGUE_ID), sideKey: winner, label: def?.title ?? w.award, defId: w.def_id ? String(w.def_id) : null, tournamentId: w.tournament_id ? String(w.tournament_id) : null, note: "Voted by the league" });
	}
	return { winner, winners: tally.winners };
}

// Ballots whose auto-close time has passed close themselves the next
// time anyone looks — the lazy-settlement pattern the auctions use,
// so no scheduler has to run for a family league.
async function autoCloseDueBallots(leagueId: string, actor: Viewer): Promise<void> {
	const due = (await sql`select id from league_vote_windows where league_id = ${leagueId}::bigint and status = 'open' and closes_at is not null and closes_at <= now()`) as any[];
	for (const d of due) {
		await sql.begin(async (tx) => {
			const [w] = await tx`select * from league_vote_windows where id = ${d.id}::bigint for update`;
			if (!w || w.status !== "open") return;
			await finalizeVoteWindowTx(tx, w, actor);
		});
		await audit(actor, "league_vote_close", String(d.id), { auto: true });
	}
}

// --------------------------------------------------------- read data

// The winner market's opening line before any money is in: a
// commissioner's override when the match carries one, else the
// ladder-derived strength split. Percentages for sides a and b.
function openingLine(m: any, ladderPos: Map<string, number>, fieldSize: number): { a: number; b: number } {
	if (m.line_a != null && m.line_b != null) return { a: Number(m.line_a), b: Number(m.line_b) };
	const pct = seedPercents(ladderPos.get(sideKeyOf(m, "a")) ?? fieldSize - 1, ladderPos.get(sideKeyOf(m, "b")) ?? fieldSize - 1, Math.max(2, fieldSize));
	return { a: pct[0]!, b: pct[1]! };
}

async function poolsForMatch(m: any, ladderPos: Map<string, number>, fieldSize: number) {
	const bets = (await sql`select * from league_bets where match_id = ${m.id}::bigint`) as any[];
	const closures = new Set(((await sql`select market_key from league_market_closures where match_id = ${m.id}::bigint`) as any[]).map((r) => r.market_key as string));
	const removals = new Set(((await sql`select market_key from league_market_removals where match_id = ${m.id}::bigint`) as any[]).map((r) => r.market_key as string));
	const seeds = await seedTotalsForMatch(String(m.id));
	const openFor = (key: string) => bettingOpenFor({ status: m.status, matchClosed: !!m.betting_closed, closures }, key);
	const aKey = sideKeyOf(m, "a"), bKey = sideKeyOf(m, "b");
	const winnerBets = bets.filter((b) => !b.prop_key && !b.custom_bet_id);
	const winner = { ...poolSummary(winnerBets, [aKey, bKey], seeds.get("winner") ?? 0), open: openFor("winner") };
	// before any bettor money is in, the displayed line is the opening
	// line — a commissioner's override when the match carries one,
	// else the ladder-derived split — with odds derived from the same
	// split. League seed money in the pot doesn't move the line (it
	// has no side); it only lifts the pool total above.
	const stakeTotal = winnerBets.reduce((s, b) => s + (b.status === "open" || b.status === "won" || b.status === "lost" ? Number(b.amount_cents) : 0), 0);
	if (stakeTotal === 0 && m.status === "scheduled") {
		const line = openingLine(m, ladderPos, fieldSize);
		winner.per = [{ side: aKey, cents: 0, odds: lineOdds(line.a), pct: line.a }, { side: bKey, cents: 0, odds: lineOdds(line.b), pct: line.b }];
		winner.seeded = true;
	}
	// the auto props exist only where the match was created with them
	// (its league's toggle at creation time) and the league hasn't
	// deleted the individual market since
	const props = m.props_enabled === false ? [] : PROPS.filter((def) => !removals.has(`prop:${def.key}`)).map((def) => ({
		key: def.key, label: def.label(Number(m.best_of)), options: def.options,
		line: def.line ? def.line(Number(m.best_of)) : null,
		pool: poolSummary(bets.filter((b) => b.prop_key === def.key), def.options, seeds.get(`prop:${def.key}`) ?? 0),
		open: openFor(`prop:${def.key}`),
	}));
	const customs = (await sql`select c.*, u.screen_name as creator from league_custom_bets c join users u on u.id = c.creator_id
		where c.match_id = ${m.id}::bigint order by c.id`) as any[];
	return ensurePools({
		winner,
		props,
		customs: customs.map((c) => ({
			id: String(c.id), question: c.question, labelA: c.label_a, labelB: c.label_b, creator: c.creator,
			status: c.status, winnerOption: c.winner_option, autoKey: c.auto_key,
			open: c.status === "open" && openFor(`custom:${c.id}`),
			pool: poolSummary(bets.filter((b) => String(b.custom_bet_id) === String(c.id)), ["a", "b"], seeds.get(`custom:${c.id}`) ?? 0),
		})),
	});
}

// ----------------------------------------------------- your position
// A bettor's open position on one market: their open bets on one side
// (a position is per side — all of them cash out together), what they
// paid in, the blended entry percentage across those bets, and what
// the league would buy the whole position back for right now.
export type Position = { side: string; staked: number; entryPct: number; currentPct: number | null; cashOut: number; pnl: number };
export function positionFor(bets: any[], pool: ReturnType<typeof poolSummary>, fallbackPct: number): Position[] {
	const bySide = new Map<string, any[]>();
	for (const b of bets) if (b.status === "open") bySide.set(String(b.side), [...(bySide.get(String(b.side)) ?? []), b]);
	const out: Position[] = [];
	for (const [side, rows] of bySide) {
		const staked = rows.reduce((s, b) => s + Number(b.amount_cents), 0);
		const per = pool.per.find((p) => p.side === side);
		const currentPct = per?.pct ?? null;
		const entryPct = blendedEntryPct(
			rows.map((b) => ({ amount: Number(b.amount_cents), entryPct: b.entry_pct == null ? null : Number(b.entry_pct) })),
			currentPct ?? fallbackPct,
		);
		const cashOut = currentPct != null ? cashOutPrice(staked, entryPct, currentPct, per?.odds ?? null) : 0;
		out.push({ side, staked, entryPct, currentPct, cashOut, pnl: cashOut - staked });
	}
	return out;
}

// What a bettor has made on one market once money resolved: payouts
// received minus the stakes that produced them. A cashed-out ticket
// counts through its cash-out price; its later payout belongs to the
// house that bought it, not the seller. count is how many of the
// bettor's bets on the market have resolved at all.
export function realizedFor(bets: any[]): { net: number; count: number } {
	let net = 0, count = 0;
	for (const b of bets) {
		if (b.cashed_out_from) {
			net += Number(b.cash_out_cents ?? 0) - Number(b.amount_cents);
			count++;
		} else if (b.status === "won" || b.status === "lost") {
			net += Number(b.payout_cents) - Number(b.amount_cents);
			count++;
		} else if (b.status === "refunded") count++;
	}
	return { net, count };
}

async function ladderPositions(leagueId: string): Promise<{ order: string[]; pos: Map<string, number> }> {
	const roster = await rosterRows(leagueId);
	const results = await finishedResults(leagueId, "singles");
	const order = replayLadder(roster.map((r) => r.id), results.filter((r) => roster.some((p) => p.id === r.winnerKey)).map((r) => ({ winnerKey: r.winnerKey, loserKey: r.winnerKey === r.aKey ? r.bKey : r.aKey })));
	return { order, pos: new Map(order.map((id, i) => [id, i])) };
}

// The score/bet strip for the top of a league's pages: live games with
// the current score, what's on next, and the biggest open pool.
export async function stripData(leagueId: string, rosterById: Map<string, any>) {
	const live = (await sql`select * from league_matches where league_id = ${leagueId}::bigint and status = 'live' order by id limit 5`) as any[];
	const upcoming = (await sql`select * from league_matches where league_id = ${leagueId}::bigint and status = 'scheduled' order by scheduled_at nulls last, id limit 3`) as any[];
	const [big] = (await sql`select b.match_id::text as match_id, sum(b.amount_cents)::bigint as total from league_bets b
		join league_matches m on m.id = b.match_id
		where m.league_id = ${leagueId}::bigint and m.status = 'scheduled' and b.status = 'open'
		group by b.match_id order by total desc limit 1`) as any[];
	let biggestPool: any = null;
	if (big) {
		const [m] = await sql`select * from league_matches where id = ${big.match_id}::bigint`;
		if (m) {
			const u = await collectUsers([m]);
			const shaped = await shapeMatch(m, u, rosterById);
			biggestPool = { matchId: String(m.id), total: Number(big.total), aLabel: shaped.a.label, bLabel: shaped.b.label };
		}
	}
	const users = await collectUsers([...live, ...upcoming]);
	return {
		live: await Promise.all(live.map((m) => shapeMatch(m, users, rosterById))),
		upcoming: await Promise.all(upcoming.map((m) => shapeMatch(m, users, rosterById))),
		biggestPool,
	};
}

// The biggest-bets list — bettor identities and stakes, so it only
// exists when the league's show_biggest_bets toggle is on (the caller
// checks); members always see their own bets elsewhere regardless.
export async function biggestBetsFor(leagueId: string, rosterById: Map<string, any>) {
	const rows = (await sql`select b.id::text as id, b.side, b.prop_key, b.custom_bet_id::text as custom_bet_id, b.amount_cents, b.status, b.match_id::text as match_id,
			u.screen_name as bettor, c.question as custom_question, e.question as event_question, e.id::text as event_id, eo.label as event_outcome_label
		from league_bets b
		left join league_matches m on m.id = b.match_id
		left join league_events e on e.id = b.event_id
		left join league_event_outcomes eo on eo.event_id = b.event_id and eo.key = b.side
		join users u on u.id = b.bettor_id
		left join league_custom_bets c on c.id = b.custom_bet_id
		where coalesce(m.league_id, e.league_id) = ${leagueId}::bigint order by b.amount_cents desc limit 10`) as any[];
	const matches = rows.length ? (await sql`select * from league_matches where id = any(${sql.array([...new Set(rows.map((r) => r.match_id).filter(Boolean))], "INT8")})`) as any[] : [];
	const users = await collectUsers(matches);
	const byId = new Map(matches.map((m) => [String(m.id), m]));
	return rows.map((r) => {
		const m = byId.get(r.match_id);
		return {
			id: r.id, bettor: r.bettor, amount: Number(r.amount_cents), status: r.status, matchId: r.match_id,
			sideLabel: r.event_id ? (r.event_outcome_label ?? r.side) : m && !r.prop_key && !r.custom_bet_id ? labelForKey(r.side, users, rosterById) : r.side,
			market: r.event_id ? (r.event_question ?? "Custom event") : r.custom_bet_id ? (r.custom_question ?? "League market") : r.prop_key ? `Prop: ${r.prop_key}` : "Match winner",
			matchLabel: m ? `${labelForKey(sideKeyOf(m, "a"), users, rosterById)} vs ${labelForKey(sideKeyOf(m, "b"), users, rosterById)}` : "",
		};
	});
}

export async function dashboardData(viewer: Viewer, leagueId: string) {
	const access = await leagueAccess(viewer, leagueId);
	if (!access.canView) throw new LeagueError("This league is private — your account isn't on its list.");
	const meta = await leagueMeta(leagueId);
	const roster = await rosterRows(leagueId);
	const rosterById = rosterMap(roster);
	const singles = await finishedResults(leagueId, "singles");
	const doubles = await finishedResults(leagueId, "doubles");
	const standings = computeStandings(singles);
	const teamStandings = computeStandings(doubles);
	const { order: ladder, pos } = await ladderPositions(leagueId);
	const allMatches = (await sql`select * from league_matches where league_id = ${leagueId}::bigint order by id desc limit 200`) as any[];
	const users = await collectUsers(allMatches);
	const shape = async (m: any) => shapeMatch(m, users, rosterById);
	const sortStanding = (a: any, b: any) => b.won - a.won || (b.won / Math.max(1, b.played)) - (a.won / Math.max(1, a.played)) || (b.gamesWon - b.gamesLost) - (a.gamesWon - a.gamesLost);
	const standingRow = (key: string) => {
		const s = standings.get(key);
		const u = rosterById.get(key);
		return {
			key, screen_name: u?.screen_name ?? info(users, key).screen_name, name: u?.name ?? "", nickname: u?.nickname ?? "",
			avatar_url: u?.avatar_url ?? info(users, key).avatar_url, color: u?.color ?? playerColor(null, 0),
			played: s?.played ?? 0, won: s?.won ?? 0, lost: s?.lost ?? 0,
			gamesWon: s?.gamesWon ?? 0, gamesLost: s?.gamesLost ?? 0,
			pointsFor: s?.pointsFor ?? 0, pointsAgainst: s?.pointsAgainst ?? 0,
			winPct: s && s.played ? Math.round((s.won / s.played) * 100) : 0,
			streak: s?.streak ?? 0, form: (s?.form ?? []).slice(-5),
			ladderPos: pos.has(key) ? pos.get(key)! + 1 : null,
		};
	};
	const tournaments = (await sql`select * from league_tournaments where league_id = ${leagueId}::bigint order by id desc limit 20`) as any[];
	const prizes = (await sql`select p.*, u.screen_name as winner_name from league_prizes p
		left join users u on u.id = p.winner_user_id where p.league_id = ${leagueId}::bigint order by p.id desc limit 30`) as any[];
	// ballots past their auto-close time settle themselves on read
	await autoCloseDueBallots(leagueId, viewer);
	const memberIds = ((await sql`select user_id::text as id from league_members where league_id = ${leagueId}::bigint`) as { id: string }[]).map((r) => r.id);
	const windows = (await sql`select w.*, d.title as def_title from league_vote_windows w
		left join league_vote_defs d on d.id = w.def_id where w.league_id = ${leagueId}::bigint order by w.id desc limit 10`) as any[];
	const voteDefs = (await sql`select * from league_vote_defs where league_id = ${leagueId}::bigint order by builtin desc, id`) as any[];
	const myVotes = windows.length && access.member ? (await sql`select window_id::text as w, choice_side from league_votes where voter_id = ${viewer.id}::bigint
		and window_id = any(${sql.array(windows.map((w) => String(w.id)), "INT8")})`) as any[] : [];
	const voteCounts = windows.length ? (await sql`select window_id::text as wid, count(*)::int as n from league_votes
		where window_id = any(${sql.array(windows.map((w) => String(w.id)), "INT8")}) group by window_id`) as any[] : [];
	// counts and voter tags ship only for windows whose results this
	// viewer may see; a hidden ballot's tags are never in the payload
	const visibleBallots = new Set(windows.filter((w) => ballotResultsVisible({ status: w.status, showResults: w.show_results ?? "until_close", commissioner: access.commissioner })).map((w) => String(w.id)));
	const voteRows = visibleBallots.size ? (await sql`select v.window_id::text as wid, v.choice_side, v.voter_handle, u.screen_name as handle_now
		from league_votes v left join users u on u.id = v.voter_id
		where v.window_id = any(${sql.array([...visibleBallots], "INT8")}) order by v.created_at`) as any[] : [];
	const candUsers = await usersByIds([...memberIds, ...windows.flatMap((w) => (Array.isArray(w.candidates) ? w.candidates.map(String) : []))]);
	let memberList: any[] = [], operatorList: any[] = [];
	if (access.commissioner) {
		memberList = ((await sql`select u.id::text as user_id, u.screen_name, u.name from league_members lm join users u on u.id = lm.user_id where lm.league_id = ${leagueId}::bigint order by u.screen_name`) as any[])
			.map((r) => ({ id: String(r.user_id), screen_name: r.screen_name, name: r.name }));
		operatorList = ((await sql`select u.screen_name, u.name from league_operators lo join users u on u.id = lo.user_id where lo.league_id = ${leagueId}::bigint order by u.screen_name`) as any[])
			.map((r) => ({ screen_name: r.screen_name, name: r.name }));
	}
	return {
		league: meta,
		name: meta.name,
		sport: meta.sport,
		access: { commissioner: access.commissioner, member: access.member, via: access.via, isPlayer: access.isPlayer, isOperator: access.isOperator, canView: access.canView, canBet: access.member || (meta.isPublic && meta.outsiderBetting) },
		viewer: { id: viewer.id, screen_name: viewer.screen_name },
		balance: access.member ? await balanceOf(viewer.id) : null,
		strip: await stripData(leagueId, rosterById),
		live: await Promise.all(allMatches.filter((m) => m.status === "live").map(shape)),
		upcoming: await Promise.all(allMatches.filter((m) => m.status === "scheduled").sort((x, y) => String(x.scheduled_at ?? "9999").localeCompare(String(y.scheduled_at ?? "9999"))).slice(0, 20).map(shape)),
		recent: await Promise.all(allMatches.filter((m) => m.status === "finished").slice(0, 10).map(shape)),
		standings: roster.map((r) => standingRow(r.id)).sort(sortStanding),
		ladder: ladder.map((id) => standingRow(id)),
		teams: [...teamStandings.values()].map((s) => ({
			key: s.key, players: s.key.split("+").map((id) => ({ id, screen_name: rosterById.get(id)?.screen_name ?? info(users, id).screen_name, nickname: rosterById.get(id)?.nickname ?? "", avatar_url: rosterById.get(id)?.avatar_url ?? "", color: rosterById.get(id)?.color ?? playerColor(null, 0) })),
			played: s.played, won: s.won, lost: s.lost, gamesWon: s.gamesWon, gamesLost: s.gamesLost, streak: s.streak, form: s.form.slice(-5),
		})).sort(sortStanding),
		players: roster.map((r) => ({ ...standingRow(r.id), style: r.style, handicap: Number(r.handicap), color: r.color, joinedAt: r.created_at })),
		tournaments: tournaments.map((t) => ({ id: String(t.id), name: t.name, description: t.description ?? "", status: t.status, champion: t.champion_side, entrants: t.entrants ?? [], createdAt: t.created_at })),
		prizes: prizes.map((p) => ({ id: String(p.id), name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), winnerSide: p.winner_side, winnerName: p.winner_name, tournamentId: p.tournament_id ? String(p.tournament_id) : null, matchId: p.match_id ? String(p.match_id) : null, awardedAt: p.awarded_at, createdAt: p.created_at })),
		voteDefs: voteDefs.map((d) => ({ id: String(d.id), key: d.key, title: d.title, builtin: !!d.builtin })),
		votes: windows.map((w) => {
			const wid = String(w.id);
			const mine = myVotes.find((v) => v.w === wid);
			const visible = visibleBallots.has(wid);
			const totalVotes = voteCounts.find((c) => c.wid === wid)?.n ?? 0;
			const candIds: string[] = Array.isArray(w.candidates) ? w.candidates.map(String) : memberIds;
			const bySide = new Map<string, { votes: number; voters: string[] }>();
			if (visible) for (const r of voteRows) {
				if (r.wid !== wid) continue;
				const e = bySide.get(r.choice_side) ?? { votes: 0, voters: [] };
				e.votes++;
				e.voters.push(r.voter_handle ?? r.handle_now ?? "gone");
				bySide.set(r.choice_side, e);
			}
			const tally = visible ? tallyBallot(candIds.map((cid) => ({ side: cid, votes: bySide.get(cid)?.votes ?? 0 }))) : null;
			const winners: string[] = w.status === "closed" ? (Array.isArray(w.winners) ? w.winners.map(String) : (tally?.winners ?? [])) : [];
			return {
				id: wid, award: w.award, title: w.def_title ?? w.award, defId: w.def_id ? String(w.def_id) : null, status: w.status, tournamentId: w.tournament_id ? String(w.tournament_id) : null,
				showResults: w.show_results ?? "until_close", closesAt: w.closes_at ?? null, closedAt: w.closed_at ?? null,
				totalVotes, myChoice: mine?.choice_side ?? null, resultsVisible: visible, winners,
				candidates: candIds.map((cid) => {
					const u = candUsers.get(cid), r = rosterById.get(cid);
					const t = tally?.rows.find((x) => x.side === cid);
					return {
						id: cid, screen_name: u?.screen_name ?? r?.screen_name ?? cid, name: u?.name ?? r?.name ?? "", nickname: r?.nickname ?? "", avatar_url: u?.avatar_url ?? r?.avatar_url ?? "",
						votes: visible ? (t?.votes ?? 0) : null, pct: visible ? (t?.pct ?? 0) : null,
						voters: visible ? (bySide.get(cid)?.voters ?? []) : null,
						isWinner: winners.includes(cid),
					};
				}),
				results: visible ? (tally?.rows ?? []).filter((t) => t.votes > 0).sort((a, b) => b.votes - a.votes)
					.map((t) => ({ side: t.side, votes: t.votes, pct: t.pct, screen_name: candUsers.get(t.side)?.screen_name ?? rosterById.get(t.side)?.screen_name ?? t.side })) : null,
			};
		}),
		members: memberList,
		operators: operatorList,
		biggestBets: meta.showBiggestBets ? await biggestBetsFor(leagueId, rosterById) : null,
	};
}

export async function matchData(viewer: Viewer, matchId: string) {
	const m = await getMatch(matchId);
	const leagueId = String(m.league_id ?? DEFAULT_LEAGUE_ID);
	const access = await leagueAccess(viewer, leagueId);
	if (!access.canView) throw new LeagueError("This league is private — your account isn't on its list.");
	const roster = await rosterRows(leagueId);
	const rosterById = rosterMap(roster);
	const users = await collectUsers([m]);
	const shaped = await shapeMatch(m, users, rosterById);
	const { pos } = await ladderPositions(leagueId);
	const pools = await poolsForMatch(m, pos, roster.length);
	const results = await finishedResults(leagueId, m.kind);
	const h2h = headToHead(results, shaped.a.key, shaped.b.key);
	const sideDetail = (key: string) => {
		const all = computeStandings(results);
		const s = all.get(key);
		return {
			standing: s ? { played: s.played, won: s.won, lost: s.lost, streak: s.streak, form: s.form.slice(-5) } : { played: 0, won: 0, lost: 0, streak: 0, form: [] },
			ladderPos: m.kind === "singles" && pos.has(key) ? pos.get(key)! + 1 : null,
			nemesis: nemesisOf(results, key),
		};
	};
	const myBets = (await sql`select * from league_bets where match_id = ${m.id}::bigint and bettor_id = ${viewer.id}::bigint order by id desc`) as any[];
	// the viewer's positions on this match's markets, for the Your
	// position panel: open positions per side with their cash-out
	// value, plus what they've already made on each market. Tickets
	// the league bought back are found through cashed_out_from — the
	// ticket itself belongs to the house now.
	const myAll = (await sql`select * from league_bets where match_id = ${m.id}::bigint
		and (bettor_id = ${viewer.id}::bigint or cashed_out_from = ${viewer.id}::bigint)`) as any[];
	const posOf = (key: string, pool: any, sidesCount: number) => {
		const rows = myAll.filter((b) => marketKeyOf(b) === key);
		return { positions: positionFor(rows, pool, 100 / Math.max(1, sidesCount)), realized: realizedFor(rows) };
	};
	const positions = {
		winner: posOf("winner", pools.winner, 2),
		props: Object.fromEntries(pools.props.map((p) => [p.key, posOf(`prop:${p.key}`, p.pool, p.options.length)])),
		customs: Object.fromEntries(pools.customs.map((c) => [c.id, posOf(`custom:${c.id}`, c.pool, 2)])),
	};
	const prizes = (await sql`select * from league_prizes where match_id = ${m.id}::bigint order by id`) as any[];
	// the conversation: the match post and its replies, newest last
	let thread: any[] = [];
	if (m.post_id) {
		const rows = (await sql`select p.id::text as id, p.text, p.created_at, u.screen_name from posts p join users u on u.id = p.user_id
			where p.id = ${m.post_id}::bigint or p.reply_to_id = ${m.post_id}::bigint order by p.id`) as any[];
		thread = rows;
	}
	return {
		match: shaped, pools,
		league: await leagueMeta(leagueId),
		access,
		aDetail: sideDetail(shaped.a.key), bDetail: sideDetail(shaped.b.key),
		h2h: { aWins: h2h.k1Wins, bWins: h2h.k2Wins, meetings: h2h.meetings.length, last: h2h.meetings.length ? h2h.meetings[h2h.meetings.length - 1] : null },
		myBets: myBets.map((b) => ({ id: String(b.id), side: b.side, propKey: b.prop_key, customBetId: b.custom_bet_id ? String(b.custom_bet_id) : null, amount: Number(b.amount_cents), status: b.status, payout: Number(b.payout_cents) })),
		positions,
		prizes: prizes.map((p) => ({ id: String(p.id), name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), winnerSide: p.winner_side, awardedAt: p.awarded_at })),
		thread,
		canScore: await canScore(viewer, m),
	};
}

async function canScore(viewer: Viewer, m: any): Promise<boolean> {
	const a = await leagueAccess(viewer, String(m.league_id ?? DEFAULT_LEAGUE_ID));
	if (a.commissioner) return true;
	if (String(m.created_by) === viewer.id) return true;
	return sidePlayersOf(m, "a").includes(viewer.id) || sidePlayersOf(m, "b").includes(viewer.id);
}

export async function playerData(viewer: Viewer, leagueId: string, handle: string) {
	const access = await leagueAccess(viewer, leagueId);
	if (!access.canView) throw new LeagueError("This league is private — your account isn't on its list.");
	const target = await localAccount(handle);
	const roster = await rosterRows(leagueId);
	const rosterById = rosterMap(roster);
	const r = rosterById.get(target.id);
	if (!r) throw new LeagueError(`@${target.screen_name} isn't a player in this league.`);
	const singles = await finishedResults(leagueId, "singles");
	const doubles = await finishedResults(leagueId, "doubles");
	const stats = playerStats(singles, target.id);
	const { pos } = await ladderPositions(leagueId);
	const nem = nemesisOf(singles, target.id);
	const users = await usersByIds([target.id, ...(nem ? [nem.key] : []), ...stats.recent.map((x) => x.opponentKey)]);
	// the doubles line: this player's team standings summed across partners
	const teamStandings = computeStandings(doubles);
	const dAgg = { played: 0, won: 0, lost: 0, gamesWon: 0, gamesLost: 0, pointsFor: 0, pointsAgainst: 0 };
	for (const [key, s] of teamStandings) {
		if (!teamMembers(key).includes(target.id)) continue;
		dAgg.played += s.played; dAgg.won += s.won; dAgg.lost += s.lost;
		dAgg.gamesWon += s.gamesWon; dAgg.gamesLost += s.gamesLost;
		dAgg.pointsFor += s.pointsFor; dAgg.pointsAgainst += s.pointsAgainst;
	}
	// tournament history: entries, titles, finals, best finish
	const trows = (await sql`select * from league_tournaments where league_id = ${leagueId}::bigint order by id desc limit 50`) as any[];
	const history: { name: string; status: string; finish: string | null }[] = [];
	let titles = 0, finals = 0;
	for (const t of trows) {
		const entrants = (t.entrants ?? []) as Entrant[];
		const mine = entrants.find((e) => e.key === target.id || (e.key.includes("+") && teamMembers(e.key).includes(target.id)));
		if (!mine) continue;
		let finish: string | null = null;
		if (t.champion_side) {
			if (t.champion_side === mine.key) { finish = "Won"; titles++; finals++; }
			else {
				const tm = (await sql`select t_round from league_matches where tournament_id = ${t.id}::bigint and status = 'finished'
					and (player_a = ${target.id}::bigint or player_b = ${target.id}::bigint
						or team_a @> ${JSON.stringify([target.id])}::jsonb or team_b @> ${JSON.stringify([target.id])}::jsonb)`) as any[];
				const rounds = bracketPlan(entrants.map((e) => e.key)).rounds;
				const maxRound = tm.reduce((mx, x) => Math.max(mx, Number(x.t_round ?? 1)), 0);
				if (maxRound >= rounds) { finish = "Final"; finals++; }
				else if (rounds - maxRound === 1) finish = "Semifinal";
				else if (rounds - maxRound === 2) finish = "Quarterfinal";
				else if (maxRound > 0) finish = `Round ${maxRound}`;
			}
		}
		history.push({ name: t.name, status: t.status, finish });
	}
	const awards = (await sql`select a.*, d.glyph, d.image_mime, d.name as def_name, u.screen_name as giver from league_awards a
		left join league_award_defs d on d.id = a.def_id left join users u on u.id = a.awarded_by
		where a.league_id = ${leagueId}::bigint and a.user_id = ${target.id}::bigint
		order by a.id desc limit 50`) as any[];
	const teamAwards = (await sql`select a.*, d.glyph, d.image_mime, u.screen_name as giver from league_awards a
		left join league_award_defs d on d.id = a.def_id left join users u on u.id = a.awarded_by
		where a.league_id = ${leagueId}::bigint and a.team_key is not null order by a.id desc limit 100`) as any[];
	const trophyRow = (a: any) => ({ label: a.label, glyph: a.glyph ?? "", image: a.def_id && a.image_mime ? awardImagePath(String(a.def_id)) : null, note: a.note, giver: a.giver, at: a.created_at, team: a.team_key });
	const trophy = [
		...awards.map(trophyRow),
		...teamAwards.filter((a) => a.team_key.split("+").includes(target.id) && !awards.some((x) => String(x.id) === String(a.id))).map(trophyRow),
	].sort((x, y) => String(y.at).localeCompare(String(x.at)));
	const prizesWon = (await sql`select * from league_prizes where league_id = ${leagueId}::bigint and (winner_user_id = ${target.id}::bigint
		or (winner_side is not null and winner_side like ${`%${target.id}%`})) order by id desc limit 30`) as any[];
	// a player's betting record is theirs (and the league's) to see —
	// never part of the public stat view
	const seeBetting = viewer.id === target.id || access.member;
	const bets = seeBetting ? (await sql`select * from league_bets b join league_matches m on m.id = b.match_id
		where m.league_id = ${leagueId}::bigint and b.bettor_id = ${target.id}::bigint order by b.id desc limit 200`) as any[] : [];
	const partners = doublesPartners(doubles, target.id);
	const partnerUsers = await usersByIds([...partners.keys()]);
	const upcoming = (await sql`select * from league_matches where league_id = ${leagueId}::bigint and status in ('scheduled', 'live')
		and (player_a = ${target.id}::bigint or player_b = ${target.id}::bigint
			or team_a @> ${JSON.stringify([target.id])}::jsonb or team_b @> ${JSON.stringify([target.id])}::jsonb)
		order by scheduled_at nulls last, id limit 10`) as any[];
	const matchUsers = await collectUsers(upcoming);
	return {
		league: await leagueMeta(leagueId),
		access: { member: access.member, commissioner: access.commissioner, canView: access.canView },
		player: { id: target.id, screen_name: target.screen_name, name: info(users, target.id).name, avatar_url: info(users, target.id).avatar_url, nickname: r.nickname, style: r.style, handicap: Number(r.handicap), color: r.color },
		standing: { played: stats.played, won: stats.won, lost: stats.lost, gamesWon: stats.gamesWon, gamesLost: stats.gamesLost, winPct: stats.played ? Math.round((stats.won / stats.played) * 100) : 0, streak: stats.streak, form: stats.form },
		stats: { pointsFor: stats.pointsFor, pointsAgainst: stats.pointsAgainst, avgPointsPerGame: stats.avgPointsPerGame, pointDiff: stats.pointDiff, longestWinStreak: stats.longestWinStreak },
		recentLog: stats.recent.map((x) => ({ opponent: info(users, x.opponentKey).screen_name, games: x.games, won: x.won })),
		ladderPos: pos.has(target.id) ? pos.get(target.id)! + 1 : null,
		nemesis: nem ? { screen_name: info(users, nem.key).screen_name, wins: nem.wins } : null,
		doubles: [...partners.entries()].map(([pid, rec]) => ({ partner: info(partnerUsers, pid).screen_name, ...rec })),
		doublesLine: { ...dAgg, winPct: dAgg.played ? Math.round((dAgg.won / dAgg.played) * 100) : 0 },
		tournaments: { entries: history.length, titles, finals, history: history.slice(0, 10) },
		trophyCase: trophy,
		prizesWon: prizesWon.map((p) => ({ name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), at: p.awarded_at })),
		betting: seeBetting ? bettingStats(bets) : null,
		upcoming: await Promise.all(upcoming.map((m) => shapeMatch(m, matchUsers, rosterById))),
		isMe: viewer.id === target.id,
	};
}

export function bettingStats(bets: any[]) {
	let wagered = 0, returned = 0, biggestWin = 0, worstLoss = 0, won = 0, lost = 0;
	for (const b of bets) {
		const amt = Number(b.amount_cents), pay = Number(b.payout_cents);
		if (b.status === "open") continue;
		wagered += amt; returned += pay;
		if (b.status === "won") { won++; biggestWin = Math.max(biggestWin, pay - amt); }
		if (b.status === "lost") { lost++; worstLoss = Math.max(worstLoss, amt); }
	}
	return { wagered, net: returned - wagered, biggestWin, worstLoss, won, lost };
}

export async function bettingData(viewer: Viewer, leagueId: string) {
	const access = await leagueAccess(viewer, leagueId);
	if (!access.canView) throw new LeagueError("This league is private — your account isn't on its list.");
	const meta = await leagueMeta(leagueId);
	const roster = await rosterRows(leagueId);
	const rosterById = rosterMap(roster);
	const { pos } = await ladderPositions(leagueId);
	const open = (await sql`select * from league_matches where league_id = ${leagueId}::bigint and status = 'scheduled' order by scheduled_at nulls last, id limit 50`) as any[];
	const users = await collectUsers(open);
	const myMatchBets = open.length ? (await sql`select * from league_bets where match_id = any(${sql.array(open.map((m) => String(m.id)), "INT8")})
		and (bettor_id = ${viewer.id}::bigint or cashed_out_from = ${viewer.id}::bigint)`) as any[] : [];
	const matches = [];
	for (const m of open) {
		const pools = await poolsForMatch(m, pos, roster.length);
		const mine = myMatchBets.filter((b) => String(b.match_id) === String(m.id));
		const posOf = (key: string, pool: any, sidesCount: number) => {
			const rows = mine.filter((b) => marketKeyOf(b) === key);
			return { positions: positionFor(rows, pool, 100 / Math.max(1, sidesCount)), realized: realizedFor(rows) };
		};
		matches.push({
			match: await shapeMatch(m, users, rosterById), pools,
			positions: {
				winner: posOf("winner", pools.winner, 2),
				props: Object.fromEntries(pools.props.map((p) => [p.key, posOf(`prop:${p.key}`, p.pool, p.options.length)])),
				customs: Object.fromEntries(pools.customs.map((c) => [c.id, posOf(`custom:${c.id}`, c.pool, 2)])),
			},
		});
	}
	const mine = (await sql`select b.*, m.player_a, m.player_b, m.team_a, m.team_b, m.kind, m.status as match_status, e.question as event_question
		from league_bets b
		left join league_matches m on m.id = b.match_id
		left join league_events e on e.id = b.event_id
		where coalesce(m.league_id, e.league_id) = ${leagueId}::bigint and b.bettor_id = ${viewer.id}::bigint order by b.id desc limit 100`) as any[];
	// the bettor leaderboard names names, so it's members-only data even
	// in a public league (aggregate pools are the public view)
	const settled = access.member ? (await sql`select b.bettor_id::text as id, sum(b.amount_cents)::bigint as wagered, sum(b.payout_cents)::bigint as paid,
			max(case when b.status = 'won' then b.payout_cents - b.amount_cents else 0 end)::bigint as best
		from league_bets b
		left join league_matches m on m.id = b.match_id
		left join league_events e on e.id = b.event_id
		where coalesce(m.league_id, e.league_id) = ${leagueId}::bigint and b.status in ('won', 'lost', 'refunded') group by b.bettor_id`) as any[] : [];
	// custom events ride the same markets list, marked as events; one
	// still in setup is the league's business until it opens, so only
	// commissioners see it here (they manage it in the controls tab)
	const eventRows = (await sql`select * from league_events where league_id = ${leagueId}::bigint order by id desc limit 30`) as any[];
	const events = [];
	for (const e of eventRows) {
		if (e.status === "setup" && !access.commissioner) continue;
		// a voided event stays on the market lists for an hour after
		// the void, then drops off them (the controls tab keeps it —
		// the league still manages and can delete it from there).
		// Events voided before voided_at existed fall back to the
		// settlement timestamp the void used to write.
		if (e.status === "void") {
			const at = e.voided_at ?? e.settled_at;
			if (at && Date.now() - new Date(at).getTime() >= 3600_000) continue;
		}
		events.push(await shapeEvent(viewer, e));
	}
	const bettorUsers = await usersByIds(settled.map((r) => r.id));
	return {
		league: meta,
		name: meta.name,
		sport: meta.sport,
		access: { commissioner: access.commissioner, member: access.member, isPlayer: access.isPlayer, canView: access.canView, canBet: access.member || (meta.isPublic && meta.outsiderBetting) },
		viewer: { id: viewer.id, screen_name: viewer.screen_name },
		balance: await balanceOf(viewer.id),
		strip: await stripData(leagueId, rosterById),
		matches,
		events,
		myBets: mine.map((b) => ({ id: String(b.id), matchId: b.match_id ? String(b.match_id) : null, eventId: b.event_id ? String(b.event_id) : null, eventQuestion: b.event_question ?? null, side: b.side, propKey: b.prop_key, customBetId: b.custom_bet_id ? String(b.custom_bet_id) : null, amount: Number(b.amount_cents), status: b.status, payout: Number(b.payout_cents), matchStatus: b.match_status })),
		myStats: bettingStats(mine),
		leaderboard: settled.map((r) => ({ screen_name: info(bettorUsers, r.id).screen_name, wagered: Number(r.wagered), net: Number(r.paid) - Number(r.wagered), biggestWin: Number(r.best) })).sort((a, b) => b.net - a.net).slice(0, 20),
		biggestBets: meta.showBiggestBets ? await biggestBetsFor(leagueId, rosterById) : null,
	};
}

// The leagues a viewer can reach from the Betting tab: public ones
// (aggregate view; betting itself may still be members-only) plus their
// own private ones.
export async function bettingLeagues(viewer: Viewer) {
	const leagues = (await sql`select * from leagues order by id`) as any[];
	const out = [];
	for (const l of leagues) {
		const access = await leagueAccess(viewer, String(l.id));
		if (!access.canView) continue;
		out.push({
			id: String(l.id), name: l.name, sport: sportInfo(l.sport), isPublic: !!l.public,
			member: access.member, commissioner: access.commissioner,
			canBet: access.member || (!!l.public && !!l.outsider_betting),
		});
	}
	return { leagues: out };
}

// The league controls view (commissioners only — the caller checks):
// every market on every current match, what the league has closed or
// voided, the money in each pool, and who bet what.
export async function controlsData(viewer: Viewer, leagueId: string) {
	const roster = await rosterRows(leagueId);
	const rosterById = rosterMap(roster);
	const { pos } = await ladderPositions(leagueId);
	const matches = (await sql`select * from league_matches where league_id = ${leagueId}::bigint and status in ('scheduled', 'live', 'finished')
		order by case status when 'live' then 0 when 'scheduled' then 1 else 2 end, id desc limit 40`) as any[];
	const users = await collectUsers(matches);
	const out = [];
	let openWagered = 0;
	for (const m of matches) {
		const pools = await poolsForMatch(m, pos, roster.length);
		const closures = ((await sql`select market_key from league_market_closures where match_id = ${m.id}::bigint`) as any[]).map((r) => r.market_key as string);
		const bets = (await sql`select b.*, u.screen_name as bettor from league_bets b join users u on u.id = b.bettor_id
			where b.match_id = ${m.id}::bigint order by b.amount_cents desc limit 100`) as any[];
		openWagered += bets.filter((b) => b.status === "open").reduce((s, b) => s + Number(b.amount_cents), 0);
		const seeds = (await sql`select s.*, u.screen_name as by from league_market_seeds s join users u on u.id = s.seeded_by
			where s.match_id = ${m.id}::bigint order by s.id desc limit 20`) as any[];
		out.push({
			match: await shapeMatch(m, users, rosterById),
			pools,
			bettingClosed: !!m.betting_closed,
			closures,
			seeds: seeds.map((s) => ({ id: String(s.id), marketKey: s.market_key as string, amount: Number(s.amount_cents), by: s.by, status: s.status, at: s.created_at })),
			bets: bets.map((b) => ({ id: String(b.id), bettor: b.bettor, marketKey: marketKeyOf(b), side: b.side, amount: Number(b.amount_cents), status: b.status, payout: Number(b.payout_cents) })),
		});
	}
	// custom events: the league's free-standing questions, with their
	// outcomes, pools and (commissioners only, like the match rows
	// above) who bet what
	const eventRows = (await sql`select * from league_events where league_id = ${leagueId}::bigint order by id desc limit 30`) as any[];
	const eventsOut = [];
	for (const e of eventRows) {
		const outcomes = await eventOutcomes(sql, String(e.id));
		const bets = (await sql`select b.*, u.screen_name as bettor from league_bets b join users u on u.id = b.bettor_id
			where b.event_id = ${e.id}::bigint order by b.amount_cents desc limit 100`) as any[];
		openWagered += bets.filter((b) => b.status === "open").reduce((s, b) => s + Number(b.amount_cents), 0);
		const seeds = (await sql`select s.*, u.screen_name as by from league_market_seeds s join users u on u.id = s.seeded_by
			where s.event_id = ${e.id}::bigint order by s.id desc limit 20`) as any[];
		eventsOut.push(ensurePool({
			id: String(e.id), question: e.question, status: e.status, winner: e.winner_outcome,
			createdBy: e.creator_id ? String(e.creator_id) : null,
			canDelete: String(e.creator_id) === viewer.id || isRootViewer(viewer) || viewer.role === "admin",
			outcomes, pool: poolSummary(bets, outcomes.map((o) => o.key), await seedTotalForEvent(String(e.id))),
			seeds: seeds.map((s) => ({ id: String(s.id), marketKey: s.market_key as string, amount: Number(s.amount_cents), by: s.by, status: s.status, at: s.created_at })),
			bets: bets.map((b) => ({ id: String(b.id), bettor: b.bettor, side: b.side, amount: Number(b.amount_cents), status: b.status, payout: Number(b.payout_cents) })),
		}));
	}
	return { league: await leagueMeta(leagueId), openWagered, matches: out, events: eventsOut };
}

export async function tournamentData(viewer: Viewer, tournamentId: string) {
	if (!idOk(tournamentId)) throw new LeagueError("Choose a tournament.");
	const [t] = await sql`select * from league_tournaments where id = ${tournamentId}::bigint`;
	if (!t) throw new LeagueError("No such tournament.");
	const leagueId = String(t.league_id ?? DEFAULT_LEAGUE_ID);
	const access = await leagueAccess(viewer, leagueId);
	if (!access.canView) throw new LeagueError("This league is private — your account isn't on its list.");
	const matches = (await sql`select * from league_matches where tournament_id = ${t.id}::bigint order by t_round, t_slot`) as any[];
	const roster = rosterMap(await rosterRows(leagueId));
	const entrants = (t.entrants ?? []) as Entrant[];
	const entrantUsers = await usersByIds(entrants.flatMap((e) => e.players));
	const users = await collectUsers(matches);
	const prizes = (await sql`select * from league_prizes where tournament_id = ${t.id}::bigint order by id`) as any[];
	return {
		tournament: {
			id: String(t.id), leagueId, name: t.name, description: t.description ?? "", status: t.status, champion: t.champion_side,
			championLabel: t.champion_side ? labelForKey(t.champion_side, entrantUsers, roster) : null,
			entrants: entrants.map((e) => ({
				key: e.key, seed: e.seed, label: labelForKey(e.key, entrantUsers, roster),
				players: e.players.map((id) => { const u = info(entrantUsers, id), r = roster.get(id); return { id, screen_name: u.screen_name, avatar_url: u.avatar_url ?? "", color: playerColor(r?.color, r?._idx ?? 0) }; }),
			})),
			createdAt: t.created_at,
		},
		league: await leagueMeta(leagueId),
		access,
		matches: await Promise.all(matches.map((m) => shapeMatch(m, users, roster))),
		prizes: prizes.map((p) => ({ id: String(p.id), name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), winnerSide: p.winner_side, awardedAt: p.awarded_at })),
	};
}

// --------------------------------------------------------- mutations

async function ensurePlayerTx(tx: Tx, leagueId: string, userId: string, actorId: string) {
	await tx`insert into league_members (league_id, user_id, added_by) values (${leagueId}::bigint, ${userId}::bigint, ${actorId}::bigint) on conflict do nothing`;
	await tx`insert into league_players (league_id, user_id) values (${leagueId}::bigint, ${userId}::bigint) on conflict do nothing`;
}

async function resolveSideIds(input: any, kind: "singles" | "doubles", which: "a" | "b"): Promise<string[]> {
	const raw = kind === "doubles" ? input[which === "a" ? "aTeam" : "bTeam"] : [input[which]];
	if (!Array.isArray(raw) || raw.length !== (kind === "doubles" ? 2 : 1)) throw new LeagueError("Give the players by @handle.");
	const ids: string[] = [];
	for (const h of raw) ids.push((await localAccount(h)).id);
	return ids;
}

export async function placeBet(viewer: Viewer, input: any) {
	const amount = Number(input.amountCents);
	if (!Number.isSafeInteger(amount) || amount <= 0) throw new LeagueError("The bet is a whole number of cents over $0.");
	return sql.begin(async (tx) => {
		const [m] = await tx`select * from league_matches where id = ${String(input.matchId)}::bigint for update`;
		if (!m) throw new LeagueError("No such match.");
		// wagering is membership — unless the match's league is public
		// AND has opened outsider betting. A private league never takes
		// an outsider's bet, whatever its toggle says.
		const access = await leagueAccess(viewer, String(m.league_id ?? DEFAULT_LEAGUE_ID));
		if (!access.member && !(access.isPublic && access.outsiderBetting))
			throw new LeagueError(access.isPublic ? "Betting on this league is members-only." : "This league is private — your account isn't on its list.");
		if (m.status !== "scheduled") throw new LeagueError("Betting closes when the match goes live.");
		let side: string, propKey: string | null = null, customBetId: string | null = null, line: number | null = null, customQuestion = "";
		if (input.customBetId) {
			const [c] = await tx`select * from league_custom_bets where id = ${String(input.customBetId)}::bigint and match_id = ${m.id}::bigint`;
			if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
			if (input.option !== "a" && input.option !== "b") throw new LeagueError("Pick a side.");
			side = input.option; customBetId = String(c.id); customQuestion = c.question;
		} else if (input.propKey) {
			const def = propDef(String(input.propKey));
			if (!def || !def.options.includes(String(input.option))) throw new LeagueError("Pick one of the prop's outcomes.");
			side = String(input.option); propKey = def.key;
			line = def.line ? def.line(Number(m.best_of)) : null;
		} else {
			side = String(input.side ?? "");
			if (side !== sideKeyOf(m, "a") && side !== sideKeyOf(m, "b")) throw new LeagueError("Pick one of the two sides.");
		}
		// a market the league closed by hand (or betting closed on the
		// whole match) takes no bets, members included; a prop the
		// league deleted — or never created on this match — takes none
		// either, whatever the request claims
		const key = marketKeyOf({ prop_key: propKey, custom_bet_id: customBetId });
		const closures = new Set(((await tx`select market_key from league_market_closures where match_id = ${m.id}::bigint`) as any[]).map((r) => r.market_key as string));
		if (propKey) {
			if (m.props_enabled === false) throw new LeagueError("That market isn't offered on this match.");
			const removals = new Set(((await tx`select market_key from league_market_removals where match_id = ${m.id}::bigint`) as any[]).map((r) => r.market_key as string));
			if (removals.has(key)) throw new LeagueError("That market has been deleted by the league.");
		}
		if (!bettingOpenFor({ status: m.status, matchClosed: !!m.betting_closed, closures }, key))
			throw new LeagueError("Betting on that market is closed.");
		// the entry: the implied percentage this side shows as the bet
		// lands, recorded on the bet — the cash-out price is measured
		// against it later. An empty pool has no percentage yet, so the
		// entry is the displayed opening line (winner market) or an
		// even split across the market's sides.
		const marketBets = (await tx`select side, amount_cents, status from league_bets where match_id = ${m.id}::bigint
			and ${propKey ? tx`prop_key = ${propKey}` : customBetId ? tx`custom_bet_id = ${customBetId}::bigint` : tx`prop_key is null and custom_bet_id is null`}`) as any[];
		const sides = customBetId ? ["a", "b"] : propKey ? propDef(propKey)!.options : [sideKeyOf(m, "a"), sideKeyOf(m, "b")];
		let entryPct = poolSummary(marketBets, sides).per.find((p) => p.side === side)?.pct ?? null;
		if (entryPct == null) {
			if (!propKey && !customBetId) {
				const { pos } = await ladderPositions(String(m.league_id ?? DEFAULT_LEAGUE_ID));
				const rosterCount = (await rosterRows(String(m.league_id ?? DEFAULT_LEAGUE_ID))).length;
				const ol = openingLine(m, pos, rosterCount);
				entryPct = side === sideKeyOf(m, "a") ? ol.a : ol.b;
			} else entryPct = 100 / sides.length;
		}
		const note = customBetId ? `Bet — ${customQuestion || "league market"}` : propKey ? `Bet — ${propDef(propKey)!.label(Number(m.best_of))}` : "Bet — match winner";
		const id = newId();
		await escrowIn(tx, viewer.id, amount, note, `bet:${id}`);
		await tx`insert into league_bets (id, match_id, bettor_id, side, prop_key, custom_bet_id, line, amount_cents, entry_pct)
			values (${id}::bigint, ${m.id}::bigint, ${viewer.id}::bigint, ${side}, ${propKey}, ${customBetId}::bigint, ${line}, ${amount}, ${entryPct})`;
		// the balance is read on the transaction itself: balanceOf goes
		// through the shared pool, whose wallet upsert waits on this
		// transaction's own wallet lock and deadlocks against it
		const [w] = await tx`select balance_cents from money_wallets where user_id = ${viewer.id}::bigint`;
		return { id, balance: Number(w.balance_cents) };
	});
}

// ------------------------------------------------------------ the API

async function dispatch(req: Request, viewer: Viewer | null, action: string, actions: Record<string, (b: any) => Promise<unknown>>): Promise<Response> {
	if (req.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 });
	if (!viewer) return Response.json({ error: "Sign in first." }, { status: 403 });
	if (req.headers.get("x-csrf-token") !== viewer.csrf) return Response.json({ error: "Missing csrf token." }, { status: 403 });
	const run = actions[action];
	if (!run) return Response.json({ error: "Unknown action." }, { status: 404 });
	const body = await req.json().catch(() => ({}));
	try {
		const out = await run(body ?? {});
		return Response.json(out ?? {});
	} catch (e) {
		if (e instanceof LeagueError || e instanceof MoneyError) return Response.json({ error: e.message }, { status: 400 });
		throw e;
	}
}

const comm = (viewer: Viewer | null, leagueId: string) => needCommissioner(viewer, leagueId);
const member = (viewer: Viewer | null, leagueId: string) => needMember(viewer, leagueId);
const lidOf = (b: any) => String(b?.leagueId ?? DEFAULT_LEAGUE_ID);
const lidOfMatch = (m: any) => String(m.league_id ?? DEFAULT_LEAGUE_ID);

// -------------------------------------------------- shared market writes
// Custom markets are created/settled/voided from the match page, the
// Sports commissioner panel and the Betting controls tab alike — one
// implementation, commissioner-checked against the match's league.

async function customBetCreateFn(viewer: Viewer, b: any) {
	const m = await getMatch(String(b.matchId));
	await comm(viewer, lidOfMatch(m));
	if (m.status === "finished" || m.status === "cancelled") throw new LeagueError("That match is decided — markets close with it.");
	const question = String(b.question ?? "").trim().slice(0, 140);
	const labelA = String(b.labelA ?? "").trim().slice(0, 40), labelB = String(b.labelB ?? "").trim().slice(0, 40);
	if (!question || !labelA || !labelB) throw new LeagueError("Give the market a question and two labelled sides.");
	const auto = customBetAuto(b.autoKey ? String(b.autoKey) : null);
	const params: Record<string, number> = {};
	if (auto?.needs === "margin") params.margin = Number(b.margin);
	if (auto?.needs === "line") params.line = Number(b.line);
	if (auto && auto.settle({ games: [[11, 0]], bestOf: 5, winnerSide: "a" }, params) === null && (params.margin !== undefined || params.line !== undefined))
		throw new LeagueError("That auto-settle rule needs its number.");
	const id = newId();
	await sql`insert into league_custom_bets (id, match_id, creator_id, question, label_a, label_b, auto_key, auto_params)
		values (${id}::bigint, ${m.id}::bigint, ${viewer.id}::bigint, ${question}, ${labelA}, ${labelB}, ${auto?.key ?? null}, ${JSON.stringify(params)}::text::jsonb)`;
	await audit(viewer, "league_custom_bet_create", id, { matchId: String(m.id) });
	return { id };
}

async function voidCustomBetTx(tx: Tx, c: any) {
	const bets = (await tx`select * from league_bets where custom_bet_id = ${c.id}::bigint and status = 'open' for update`) as any[];
	await applyOutcomes(tx, bets, refundOutcomes(bets.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) }))));
	await returnSeedsTx(tx, await activeSeedsTx(tx, { matchId: String(c.match_id), marketKey: `custom:${c.id}` }), c.question);
	await tx`update league_custom_bets set status = 'void', settled_at = now() where id = ${c.id}::bigint`;
}

async function customBetSettleFn(viewer: Viewer, b: any) {
	if (b.option !== "a" && b.option !== "b") throw new LeagueError("Pick the winning side.");
	const [c0] = await sql`select match_id from league_custom_bets where id = ${String(b.id)}::bigint`;
	if (!c0) throw new LeagueError("No such market.");
	const m0 = await getMatch(String(c0.match_id));
	await comm(viewer, lidOfMatch(m0));
	await sql.begin(async (tx) => {
		const [c] = await tx`select * from league_custom_bets where id = ${String(b.id)}::bigint for update`;
		if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
		const [m] = await tx`select status from league_matches where id = ${c.match_id}::bigint`;
		if (m?.status !== "finished") throw new LeagueError("The match hasn't finished yet.");
		const bets = (await tx`select * from league_bets where custom_bet_id = ${c.id}::bigint and status = 'open' for update`) as any[];
		const seeds = await activeSeedsTx(tx, { matchId: String(c.match_id), marketKey: `custom:${c.id}` });
		const outcomes = poolPayouts(bets.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) })), b.option, seedSum(seeds));
		await applyOutcomes(tx, bets, outcomes, `Payout — ${c.question}`);
		await resolveSeedsTx(tx, seeds, [...outcomes.values()].some((o) => o.status === "won"), c.question);
		await tx`update league_custom_bets set status = 'settled', winner_option = ${b.option}, settled_at = now() where id = ${c.id}::bigint`;
	});
	await audit(viewer, "league_custom_bet_settle", String(b.id), { option: b.option });
	return { ok: true };
}

async function customBetVoidFn(viewer: Viewer, b: any) {
	const [c0] = await sql`select match_id from league_custom_bets where id = ${String(b.id)}::bigint`;
	if (!c0) throw new LeagueError("No such market.");
	const m0 = await getMatch(String(c0.match_id));
	await comm(viewer, lidOfMatch(m0));
	await sql.begin(async (tx) => {
		const [c] = await tx`select * from league_custom_bets where id = ${String(b.id)}::bigint for update`;
		if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
		await voidCustomBetTx(tx, c);
	});
	await audit(viewer, "league_custom_bet_void", String(b.id), {});
	return { ok: true };
}

// ------------------------------------------------------- custom events
// A custom event is a free-standing question the league takes bets on —
// no match, no standings. It reuses the match markets' money machinery
// whole: bets escrow through league_bets (event_id set, side = the
// outcome key), pools summarise through poolSummary, settlement pays
// through poolPayouts and voiding through refundOutcomes. The lifecycle
// is the creator's: setup (outcomes loaded in, no betting) → open →
// closed → settled or void. Outcomes can be added in setup, open or
// closed — never after settlement; a late outcome's pool starts empty.

async function getEvent(eventId: string) {
	if (!idOk(eventId)) throw new LeagueError("Choose an event.");
	const [e] = await sql`select * from league_events where id = ${eventId}::bigint`;
	if (!e) throw new LeagueError("No such event.");
	return e;
}

const eventOutcomes = async (tx: Tx, eventId: string) =>
	(await tx`select key, label from league_event_outcomes where event_id = ${eventId}::bigint order by position, key`) as { key: string; label: string }[];

// Record the pool's implied percentages (the market chart's history):
// when betting opens, on every bet, and when an outcome is added.
async function snapshotEventTx(tx: Tx, eventId: string) {
	const outcomes = await eventOutcomes(tx, eventId);
	const bets = (await tx`select side, amount_cents, status from league_bets where event_id = ${eventId}::bigint`) as any[];
	const pool = poolSummary(bets, outcomes.map((o) => o.key), await seedTotalForEvent(eventId, tx));
	const pcts: Record<string, number | null> = {};
	for (const p of pool.per) pcts[p.side] = p.pct;
	await tx`insert into league_event_snapshots (id, event_id, total_cents, pcts)
		values (${newId()}::bigint, ${eventId}::bigint, ${pool.total}, ${JSON.stringify(pcts)}::text::jsonb)`;
}

const cleanOutcomeLabel = (raw: unknown): string => {
	const label = String(raw ?? "").trim().slice(0, 60);
	if (!label) throw new LeagueError("Name the outcome.");
	return label;
};

async function addOutcomeTx(tx: Tx, eventId: string, taken: { key: string }[], label: string) {
	const key = outcomeKey(label, new Set(taken.map((o) => o.key)));
	const [{ n }] = await tx`select coalesce(max(position), -1) + 1 as n from league_event_outcomes where event_id = ${eventId}::bigint`;
	await tx`insert into league_event_outcomes (event_id, key, label, position) values (${eventId}::bigint, ${key}, ${label}, ${n})`;
	return key;
}

async function eventCreateFn(viewer: Viewer, b: any) {
	const lid = lidOf(b);
	await comm(viewer, lid);
	const question = String(b.question ?? "").trim().slice(0, 140);
	if (!question) throw new LeagueError("Give the event a question.");
	const labels = (Array.isArray(b.outcomes) ? b.outcomes : []).map(cleanOutcomeLabel);
	if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length) throw new LeagueError("Two outcomes can't share a name.");
	const id = newId();
	await sql.begin(async (tx) => {
		await tx`insert into league_events (id, league_id, creator_id, question) values (${id}::bigint, ${lid}::bigint, ${viewer.id}::bigint, ${question})`;
		const taken: { key: string }[] = [];
		for (const label of labels) taken.push({ key: await addOutcomeTx(tx, id, taken, label) });
	});
	await audit(viewer, "league_event_create", id, { leagueId: lid, question });
	return { id };
}

async function eventAddOutcomeFn(viewer: Viewer, b: any) {
	const e0 = await getEvent(String(b.eventId));
	await comm(viewer, String(e0.league_id ?? DEFAULT_LEAGUE_ID));
	const label = cleanOutcomeLabel(b.label);
	await sql.begin(async (tx) => {
		const [e] = await tx`select * from league_events where id = ${e0.id}::bigint for update`;
		if (!e) throw new LeagueError("No such event.");
		if (e.status === "settled" || e.status === "void") throw new LeagueError("That event is finished — its outcomes are fixed now.");
		const taken = await eventOutcomes(tx, String(e.id));
		if (taken.some((o) => o.label.toLowerCase() === label.toLowerCase())) throw new LeagueError("That outcome is already on the event.");
		await addOutcomeTx(tx, String(e.id), taken, label);
		if (e.status === "open" || e.status === "closed") await snapshotEventTx(tx, String(e.id));
	});
	await audit(viewer, "league_event_outcome_add", String(e0.id), { label });
	return { ok: true };
}

async function eventOpenFn(viewer: Viewer, b: any) {
	const e0 = await getEvent(String(b.eventId));
	await comm(viewer, String(e0.league_id ?? DEFAULT_LEAGUE_ID));
	await sql.begin(async (tx) => {
		const [e] = await tx`select * from league_events where id = ${e0.id}::bigint for update`;
		if (!e) throw new LeagueError("No such event.");
		if (e.status === "closed") {
			await tx`update league_events set status = 'open' where id = ${e.id}::bigint`;
			return;
		}
		if (e.status !== "setup") throw new LeagueError("That event can't be opened now.");
		const outcomes = await eventOutcomes(tx, String(e.id));
		if (outcomes.length < 2) throw new LeagueError("Give the event at least two outcomes before opening betting.");
		await tx`update league_events set status = 'open', opened_at = now() where id = ${e.id}::bigint`;
		await snapshotEventTx(tx, String(e.id));
	});
	await audit(viewer, "league_event_open", String(e0.id), {});
	return { ok: true };
}

async function eventCloseFn(viewer: Viewer, b: any) {
	const e0 = await getEvent(String(b.eventId));
	await comm(viewer, String(e0.league_id ?? DEFAULT_LEAGUE_ID));
	const [e] = await sql`select status from league_events where id = ${e0.id}::bigint`;
	if (!e || e.status !== "open") throw new LeagueError("That event isn't open.");
	await sql`update league_events set status = 'closed' where id = ${e0.id}::bigint`;
	await audit(viewer, "league_event_close", String(e0.id), {});
	return { ok: true };
}

async function eventSettleFn(viewer: Viewer, b: any) {
	const e0 = await getEvent(String(b.eventId));
	await comm(viewer, String(e0.league_id ?? DEFAULT_LEAGUE_ID));
	const outcome = String(b.outcome ?? "");
	await sql.begin(async (tx) => {
		const [e] = await tx`select * from league_events where id = ${e0.id}::bigint for update`;
		if (!e) throw new LeagueError("No such event.");
		if (e.status !== "open" && e.status !== "closed") throw new LeagueError("That event isn't taking a result.");
		const outcomes = await eventOutcomes(tx, String(e.id));
		if (!outcomes.some((o) => o.key === outcome)) throw new LeagueError("Pick one of the event's outcomes.");
		const bets = (await tx`select * from league_bets where event_id = ${e.id}::bigint and status = 'open' for update`) as any[];
		const seeds = await activeSeedsTx(tx, { eventId: String(e.id), marketKey: "event" });
		const settled = poolPayouts(bets.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) })), outcome, seedSum(seeds));
		await applyOutcomes(tx, bets, settled, `Payout — ${e.question}`);
		await resolveSeedsTx(tx, seeds, [...settled.values()].some((o) => o.status === "won"), e.question);
		await tx`update league_events set status = 'settled', winner_outcome = ${outcome}, settled_at = now() where id = ${e.id}::bigint`;
	});
	await audit(viewer, "league_event_settle", String(e0.id), { outcome });
	return { ok: true };
}

async function eventVoidFn(viewer: Viewer, b: any) {
	const e0 = await getEvent(String(b.eventId));
	await comm(viewer, String(e0.league_id ?? DEFAULT_LEAGUE_ID));
	await sql.begin(async (tx) => {
		const [e] = await tx`select * from league_events where id = ${e0.id}::bigint for update`;
		if (!e) throw new LeagueError("No such event.");
		if (e.status === "settled" || e.status === "void") throw new LeagueError("That event is already finished.");
		const bets = (await tx`select * from league_bets where event_id = ${e.id}::bigint and status = 'open' for update`) as any[];
		await applyOutcomes(tx, bets, refundOutcomes(bets.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) }))));
		await returnSeedsTx(tx, await activeSeedsTx(tx, { eventId: String(e.id), marketKey: "event" }), e.question);
		await tx`update league_events set status = 'void', settled_at = now(), voided_at = now() where id = ${e.id}::bigint`;
	});
	await audit(viewer, "league_event_void", String(e0.id), {});
	return { ok: true };
}

// Deleting an event outright — the creator's right, or an admin's;
// a league operator who didn't create it can't (cole, Dec 14). The
// money rules run in the same transaction: an event still holding
// stakes refunds every one in full and returns its seeds first (the
// void path), so escrowed money is never destroyed with the row; a
// settled or void event's money is already resolved. The row goes
// with everything on it (bets, outcomes, snapshots, seeds cascade).
async function eventDeleteFn(viewer: Viewer, b: any) {
	const e0 = await getEvent(String(b.eventId));
	const isAdmin = isRootViewer(viewer) || viewer.role === "admin";
	if (String(e0.creator_id) !== viewer.id && !isAdmin)
		throw new LeagueError("Only the event's creator or an admin can delete it.");
	await sql.begin(async (tx) => {
		const [e] = await tx`select * from league_events where id = ${e0.id}::bigint for update`;
		if (!e) throw new LeagueError("No such event.");
		if (e.status === "open" || e.status === "closed") {
			const bets = (await tx`select * from league_bets where event_id = ${e.id}::bigint and status = 'open' for update`) as any[];
			await applyOutcomes(tx, bets, refundOutcomes(bets.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) }))));
			await returnSeedsTx(tx, await activeSeedsTx(tx, { eventId: String(e.id), marketKey: "event" }), e.question);
		}
		await tx`delete from league_events where id = ${e.id}::bigint`;
	});
	await audit(viewer, "league_event_delete", String(e0.id), { leagueId: String(e0.league_id ?? DEFAULT_LEAGUE_ID), status: e0.status });
	return { ok: true };
}

// One event as the market view shows it: outcomes with their pools,
// the implied-percentage history chart (server-rendered SVG), and the
// viewer's own bets on it. Aggregate only — no bettor identities.
async function shapeEvent(viewer: Viewer, e: any) {
	const outcomes = await eventOutcomes(sql, String(e.id));
	const bets = (await sql`select side, amount_cents, status from league_bets where event_id = ${e.id}::bigint`) as any[];
	const pool = poolSummary(bets, outcomes.map((o) => o.key), await seedTotalForEvent(String(e.id)));
	const snaps = (await sql`select pcts, created_at from league_event_snapshots where event_id = ${e.id}::bigint order by id`) as any[];
	const mine = (await sql`select id::text as id, side, amount_cents, status, payout_cents from league_bets
		where event_id = ${e.id}::bigint and bettor_id = ${viewer.id}::bigint order by id desc`) as any[];
	const myAll = (await sql`select * from league_bets where event_id = ${e.id}::bigint
		and (bettor_id = ${viewer.id}::bigint or cashed_out_from = ${viewer.id}::bigint)`) as any[];
	const series = snaps.map((s) => ({ at: s.created_at, pcts: s.pcts ?? {} }));
	// chart ranges for the market view's tabs: all of it, plus the last
	// day / last hour of the recorded history when those are a real
	// subset with a line in them (a range with no data gets no tab)
	const chartFor = (rows: typeof series) => eventChartSvg(rows, outcomes);
	const lastAt = series.length ? new Date(series[series.length - 1]!.at).getTime() : 0;
	const windowed = (ms: number) => {
		const rows = series.filter((s) => new Date(s.at).getTime() >= lastAt - ms);
		const hasLine = rows.some((s) => outcomes.some((o) => s.pcts[o.key] != null));
		return rows.length && rows.length < series.length && hasLine ? chartFor(rows) : null;
	};
	return ensurePool({
		id: String(e.id), question: e.question, status: e.status, winner: e.winner_outcome,
		createdBy: e.creator_id ? String(e.creator_id) : null,
		// deletion is the creator's or an admin's — never a league
		// operator who didn't create the event (cole, Dec 14)
		canDelete: String(e.creator_id) === viewer.id || isRootViewer(viewer) || viewer.role === "admin",
		outcomes: outcomes.map((o) => ({ key: o.key, label: o.label })),
		pool,
		charts: { all: chartFor(series), d1: windowed(24 * 3600_000), h1: windowed(3600_000), spark: eventChartSvg(series, outcomes, { spark: true }) },
		myBets: mine.map((x) => ({ id: x.id, side: x.side, amount: Number(x.amount_cents), status: x.status, payout: Number(x.payout_cents) })),
		position: { positions: positionFor(myAll, pool, 100 / Math.max(1, outcomes.length)), realized: realizedFor(myAll) },
	});
}

// Placing a bet on a custom event: the same wagering rule and escrow
// as a match bet (placeBet) — membership, or a public league that has
// opened outsider betting; the stake leaves the wallet into the pool.
export async function placeEventBet(viewer: Viewer, input: any) {
	const amount = Number(input.amountCents);
	if (!Number.isSafeInteger(amount) || amount <= 0) throw new LeagueError("The bet is a whole number of cents over $0.");
	return sql.begin(async (tx) => {
		const [e] = await tx`select * from league_events where id = ${String(input.eventId)}::bigint for update`;
		if (!e) throw new LeagueError("No such event.");
		const access = await leagueAccess(viewer, String(e.league_id ?? DEFAULT_LEAGUE_ID));
		if (!access.member && !(access.isPublic && access.outsiderBetting))
			throw new LeagueError(access.isPublic ? "Betting on this league is members-only." : "This league is private — your account isn't on its list.");
		if (e.status === "setup") throw new LeagueError("Betting isn't open on that event yet.");
		if (e.status !== "open") throw new LeagueError("Betting on that event is closed.");
		const outcomes = await eventOutcomes(tx, String(e.id));
		const side = String(input.outcome ?? "");
		if (!outcomes.some((o) => o.key === side)) throw new LeagueError("Pick one of the event's outcomes.");
		// the entry: this outcome's implied percentage as the bet
		// lands (an even split while the pool is empty), recorded on
		// the bet for the cash-out price
		const prior = (await tx`select side, amount_cents, status from league_bets where event_id = ${e.id}::bigint`) as any[];
		const entryPct = poolSummary(prior, outcomes.map((o) => o.key)).per.find((p) => p.side === side)?.pct ?? 100 / outcomes.length;
		const id = newId();
		await escrowIn(tx, viewer.id, amount, `Bet — ${e.question}`, `bet:${id}`);
		await tx`insert into league_bets (id, event_id, bettor_id, side, amount_cents, entry_pct)
			values (${id}::bigint, ${e.id}::bigint, ${viewer.id}::bigint, ${side}, ${amount}, ${entryPct})`;
		await snapshotEventTx(tx, String(e.id));
		// the balance is read on the transaction itself: balanceOf goes
		// through the shared pool, whose wallet upsert waits on this
		// transaction's own wallet lock and deadlocks against it
		const [w] = await tx`select balance_cents from money_wallets where user_id = ${viewer.id}::bigint`;
		return { id, balance: Number(w.balance_cents) };
	});
}

// ------------------------------------------------------------ directory

// The Sports tab landing: every league the viewer may see — public
// leagues for everyone, private ones only for their own people — with
// headline stats. Grouping by sport happens in the page.
export async function directoryData(viewer: Viewer) {
	const leagues = (await sql`select * from leagues order by id`) as any[];
	const out = [];
	for (const l of leagues) {
		const access = await leagueAccess(viewer, String(l.id));
		if (!access.canView) continue;
		const lid = String(l.id);
		const rosterById = rosterMap(await rosterRows(lid));
		const [{ players }] = await sql`select count(*)::int as players from league_players where league_id = ${l.id}::bigint`;
		const [{ played }] = await sql`select count(*)::int as played from league_matches where league_id = ${l.id}::bigint and status = 'finished'`;
		const [{ live }] = await sql`select count(*)::int as live from league_matches where league_id = ${l.id}::bigint and status = 'live'`;
		const [lt] = await sql`select * from league_tournaments where league_id = ${l.id}::bigint and champion_side is not null order by finished_at desc nulls last, id desc limit 1`;
		let champion: string | null = null;
		if (lt?.champion_side) {
			const users = await usersByIds(teamMembers(lt.champion_side));
			champion = labelForKey(lt.champion_side, users, rosterById);
		}
		out.push({
			id: lid, name: l.name, bio: l.bio ?? "", sport: sportInfo(l.sport), isPublic: !!l.public,
			players, matchesPlayed: played, liveNow: live,
			latestTournament: lt ? { name: lt.name, champion } : null,
			access: { member: access.member, commissioner: access.commissioner, isPlayer: access.isPlayer, isOperator: access.isOperator },
		});
	}
	return { leagues: out, canCreate: isRootViewer(viewer) || viewer.role === "admin", viewer: { id: viewer.id, screen_name: viewer.screen_name } };
}

export async function sportsApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	return dispatch(req, viewer, action, {
		directory: async () => directoryData(viewer!),
		createLeague: async (b) => {
			needLeagueCreator(viewer);
			const name = String(b.name ?? "").trim().slice(0, 80);
			if (!name) throw new LeagueError("Give the league a name.");
			const sport = String(b.sport ?? "").trim().slice(0, 40);
			const id = newId();
			await sql.begin(async (tx) => {
				await tx`insert into leagues (id, name, sport, created_by) values (${id}::bigint, ${name}, ${sport || null}, ${viewer!.id}::bigint)`;
				for (const def of BUILTIN_VOTE_DEFS)
					await tx`insert into league_vote_defs (id, league_id, key, title, builtin) values (${newId()}::bigint, ${id}::bigint, ${def.key}, ${def.title}, true)`;
				await tx`insert into league_operators (league_id, user_id, added_by) values (${id}::bigint, ${viewer!.id}::bigint, ${viewer!.id}::bigint) on conflict do nothing`;
			});
			await audit(viewer!, "league_create", id, { name });
			return { id };
		},
		data: async (b) => dashboardData(viewer!, lidOf(b)),
		match: async (b) => matchData(viewer!, String(b.id)),
		player: async (b) => {
			let lid = lidOf(b);
			if (b.leagueId == null) {
				// the bare /sports/player/<handle> route: the player's
				// first league, if they have one
				const target = await localAccount(String(b.handle ?? ""));
				const [row] = await sql`select league_id::text as league_id from league_players where user_id = ${target.id}::bigint order by league_id limit 1`;
				if (row) lid = row.league_id;
			}
			return playerData(viewer!, lid, String(b.handle ?? ""));
		},
		tournament: async (b) => tournamentData(viewer!, String(b.id)),
		saveProfile: async (b) => {
			const lid = lidOf(b);
			await member(viewer, lid);
			const nickname = String(b.nickname ?? "").trim().slice(0, 30);
			const style = String(b.style ?? "").trim().slice(0, 140);
			let color: string | null | undefined;
			if (b.color !== undefined) {
				if (b.color === "" || b.color === null) color = null;
				else if (isHexColor(b.color)) color = b.color.toLowerCase();
				else throw new LeagueError("A color is a hex value like #1d9bf0.");
			}
			const [r] = color === undefined
				? await sql`update league_players set nickname = ${nickname}, style = ${style} where league_id = ${lid}::bigint and user_id = ${viewer!.id}::bigint returning user_id`
				: await sql`update league_players set nickname = ${nickname}, style = ${style}, color = ${color} where league_id = ${lid}::bigint and user_id = ${viewer!.id}::bigint returning user_id`;
			if (!r) throw new LeagueError("Only league players have a profile to edit.");
			return { ok: true };
		},
		// ---- scoring: the commissioner, the match's creator, or a player in it
		report: async (b) => {
			const m = await getMatch(String(b.id));
			await member(viewer, lidOfMatch(m));
			if (!(await canScore(viewer!, m))) throw new LeagueError("Only the league, or a player in this match, can report it.");
			if (m.status === "finished" || m.status === "cancelled") throw new LeagueError("That match is already decided.");
			const games = (Array.isArray(b.games) ? b.games : []).map((g: any) => [Number(g?.[0]), Number(g?.[1])] as GameScore);
			await sql.begin(async (tx) => {
				const [fresh] = await tx`select * from league_matches where id = ${m.id}::bigint for update`;
				await finishMatchTx(tx, fresh, games, viewer!);
			});
			return { ok: true };
		},
		scoreStart: async (b) => {
			const m = await getMatch(String(b.id));
			await member(viewer, lidOfMatch(m));
			if (!(await canScore(viewer!, m))) throw new LeagueError("Only the league, or a player in this match, can keep score.");
			if (m.status !== "scheduled") throw new LeagueError("That match isn't waiting to start.");
			await sql`update league_matches set status = 'live', live_a = ${Number(m.handicap_a)}, live_b = ${Number(m.handicap_b)} where id = ${m.id}::bigint`;
			return { ok: true };
		},
		scorePoint: async (b) => {
			const m = await getMatch(String(b.id));
			await member(viewer, lidOfMatch(m));
			if (!(await canScore(viewer!, m))) throw new LeagueError("Only the league, or a player in this match, can keep score.");
			if (m.status !== "live") throw new LeagueError("That match isn't live.");
			const delta = Number(b.delta) === -1 ? -1 : 1;
			const col = b.side === "b" ? "live_b" : "live_a";
			const floor = Number(b.side === "b" ? m.handicap_b : m.handicap_a);
			const cur = Number(b.side === "b" ? m.live_b : m.live_a);
			const next = Math.min(99, Math.max(floor, cur + delta));
			await sql`update league_matches set ${sql(col)} = ${next} where id = ${m.id}::bigint`;
			return { live: { a: b.side === "a" ? next : Number(m.live_a), b: b.side === "b" ? next : Number(m.live_b) } };
		},
		scoreGame: async (b) => {
			const m = await getMatch(String(b.id));
			await member(viewer, lidOfMatch(m));
			if (!(await canScore(viewer!, m))) throw new LeagueError("Only the league, or a player in this match, can keep score.");
			if (m.status !== "live") throw new LeagueError("That match isn't live.");
			const cur: GameScore = [Number(m.live_a), Number(m.live_b)];
			if (!gameWinner(cur, Number(m.points_to_win))) throw new LeagueError(`This game isn't finished yet (first to ${m.points_to_win}, win by two).`);
			const games = [...((m.games ?? []) as GameScore[]), cur];
			if (matchWinnerSide(games, Number(m.best_of))) {
				await sql.begin(async (tx) => {
					const [fresh] = await tx`select * from league_matches where id = ${m.id}::bigint for update`;
					await finishMatchTx(tx, fresh, games, viewer!);
				});
				return { finished: true };
			}
			const start = startScore(Number(m.handicap_a), Number(m.handicap_b));
			await sql`update league_matches set games = ${JSON.stringify(games)}::text::jsonb, live_a = ${start[0]}, live_b = ${start[1]} where id = ${m.id}::bigint`;
			return { finished: false, games };
		},
		vote: async (b) => {
			const [w] = await sql`select * from league_vote_windows where id = ${String(b.windowId)}::bigint`;
			if (!w) throw new LeagueError("That vote isn't open.");
			const lid = String(w.league_id ?? DEFAULT_LEAGUE_ID);
			await member(viewer, lid);
			// a ballot past its auto-close time settles before the vote
			// is judged, so a late vote lands on a closed ballot
			if (w.status === "open" && w.closes_at && new Date(w.closes_at).getTime() <= Date.now()) {
				await autoCloseDueBallots(lid, viewer!);
				throw new LeagueError("That vote has closed.");
			}
			const choice = String(b.choice ?? "");
			const candidates: string[] | null = Array.isArray(w.candidates) ? w.candidates.map(String) : null;
			let choiceIsMember = false;
			if (!candidates && idOk(choice)) {
				const [p] = await sql`select user_id from league_members where league_id = ${lid}::bigint and user_id = ${choice}::bigint`;
				choiceIsMember = !!p;
			}
			const [mine] = await sql`select voter_id from league_votes where window_id = ${w.id}::bigint and voter_id = ${viewer!.id}::bigint`;
			const problem = ballotVoteProblem({
				status: w.status, closesAt: w.closes_at ? new Date(w.closes_at).toISOString() : null, now: Date.now(),
				member: true, candidates, choiceIsMember, choice, voterId: viewer!.id, alreadyVoted: !!mine,
			});
			if (problem) throw new LeagueError(problem);
			// no on-conflict update: one member, one vote, and the row
			// carries the voter's handle so results can tag the vote
			await sql`insert into league_votes (window_id, voter_id, choice_side, voter_handle)
				values (${w.id}::bigint, ${viewer!.id}::bigint, ${choice}, ${viewer!.screen_name})`;
			return { ok: true };
		},
		// ---- league-only settings and management (the commissioner)
		rename: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const name = String(b.name ?? "").trim().slice(0, 80);
			if (!name) throw new LeagueError("Give the league a name.");
			await sql`update leagues set name = ${name} where id = ${lid}::bigint`;
			return { ok: true };
		},
		setBio: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			// the league bio is deliberately uncapped (cole, Dec 13):
			// whatever the league writes is stored whole
			await sql`update leagues set bio = ${String(b.bio ?? "")} where id = ${lid}::bigint`;
			return { ok: true };
		},
		setSport: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const sport = String(b.sport ?? "").trim().slice(0, 40);
			if (!sport) throw new LeagueError("Name the sport.");
			const before = await leagueMeta(lid);
			const next = sportInfo(sport);
			// a league still carrying its sport-derived default title
			// follows the sport; a league renamed by hand keeps its name
			if (before.name === defaultLeagueName(before.sport.name))
				await sql`update leagues set sport = ${next.name}, name = ${defaultLeagueName(next.name)} where id = ${lid}::bigint`;
			else
				await sql`update leagues set sport = ${next.name} where id = ${lid}::bigint`;
			await audit(viewer!, "league_sport_set", lid, { sport: next.name });
			return { ok: true, sport: next };
		},
		setVisibility: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			await sql`update leagues set public = ${!!b.public} where id = ${lid}::bigint`;
			await audit(viewer!, "league_visibility_set", lid, { public: !!b.public });
			return { ok: true };
		},
		setToggles: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			if (b.outsiderBetting !== undefined) await sql`update leagues set outsider_betting = ${!!b.outsiderBetting} where id = ${lid}::bigint`;
			if (b.showBiggestBets !== undefined) await sql`update leagues set show_biggest_bets = ${!!b.showBiggestBets} where id = ${lid}::bigint`;
			if (b.autoProps !== undefined) await sql`update leagues set auto_props = ${!!b.autoProps} where id = ${lid}::bigint`;
			await audit(viewer!, "league_toggles_set", lid, { outsiderBetting: b.outsiderBetting, showBiggestBets: b.showBiggestBets, autoProps: b.autoProps });
			return { ok: true };
		},
		operatorAdd: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			await sql`insert into league_operators (league_id, user_id, added_by) values (${lid}::bigint, ${u.id}::bigint, ${viewer!.id}::bigint) on conflict do nothing`;
			await audit(viewer!, "league_operator_add", u.id, { leagueId: lid, handle: u.screen_name });
			return { ok: true };
		},
		operatorRemove: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			await sql`delete from league_operators where league_id = ${lid}::bigint and user_id = ${u.id}::bigint`;
			await audit(viewer!, "league_operator_remove", u.id, { leagueId: lid, handle: u.screen_name });
			return { ok: true };
		},
		memberAdd: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			await sql`insert into league_members (league_id, user_id, added_by) values (${lid}::bigint, ${u.id}::bigint, ${viewer!.id}::bigint) on conflict do nothing`;
			await audit(viewer!, "league_member_add", u.id, { leagueId: lid, handle: u.screen_name });
			return { ok: true };
		},
		memberRemove: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			await sql.begin(async (tx) => {
				await tx`delete from league_players where league_id = ${lid}::bigint and user_id = ${u.id}::bigint`;
				await tx`delete from league_members where league_id = ${lid}::bigint and user_id = ${u.id}::bigint`;
			});
			await audit(viewer!, "league_member_remove", u.id, { leagueId: lid, handle: u.screen_name });
			return { ok: true };
		},
		playerAdd: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			await sql.begin(async (tx) => ensurePlayerTx(tx, lid, u.id, viewer!.id));
			await audit(viewer!, "league_player_add", u.id, { leagueId: lid, handle: u.screen_name });
			return { ok: true };
		},
		playerRemove: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			await sql`delete from league_players where league_id = ${lid}::bigint and user_id = ${u.id}::bigint`;
			return { ok: true };
		},
		setHandicap: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			const h = Number(b.handicap);
			if (!Number.isInteger(h) || h < 0 || h > 10) throw new LeagueError("A handicap is 0 to 10 points.");
			await sql.begin(async (tx) => {
				await ensurePlayerTx(tx, lid, u.id, viewer!.id);
				await tx`update league_players set handicap = ${h} where league_id = ${lid}::bigint and user_id = ${u.id}::bigint`;
			});
			return { ok: true };
		},
		setColor: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const u = await localAccount(b.handle);
			if (b.color !== "" && b.color !== null && !isHexColor(b.color)) throw new LeagueError("A color is a hex value like #1d9bf0.");
			await sql.begin(async (tx) => {
				await ensurePlayerTx(tx, lid, u.id, viewer!.id);
				await tx`update league_players set color = ${b.color ? String(b.color).toLowerCase() : null} where league_id = ${lid}::bigint and user_id = ${u.id}::bigint`;
			});
			return { ok: true };
		},
		createMatch: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const meta = await leagueMeta(lid);
			const kind = b.kind === "doubles" ? "doubles" : "singles";
			const aIds = await resolveSideIds(b, kind, "a");
			const bIds = await resolveSideIds(b, kind, "b");
			if (aIds.some((id) => bIds.includes(id))) throw new LeagueError("A player can't be on both sides.");
			// a custom opening line, when one was typed in: two whole
			// percentages summing to 100, or it isn't a line
			let line: { a: number; b: number } | null = null;
			if (b.lineA != null || b.lineB != null) {
				line = cleanLine(b.lineA, b.lineB);
				if (!line) throw new LeagueError("The opening line is two whole percentages that add up to 100.");
			}
			const out = await sql.begin(async (tx) => {
				for (const id of [...aIds, ...bIds]) await ensurePlayerTx(tx, lid, id, viewer!.id);
				return createMatchTx(tx, viewer!, {
					leagueId: lid, kind, aIds, bIds,
					scheduledAt: b.scheduledAt ? String(b.scheduledAt) : null,
					bestOf: Number(b.bestOf) || meta.sport.bestOf, pointsToWin: Number(b.pointsToWin) || meta.sport.pointsToWin,
					handicapA: b.handicapA == null ? undefined : Number(b.handicapA),
					handicapB: b.handicapB == null ? undefined : Number(b.handicapB),
					lineA: line?.a ?? null, lineB: line?.b ?? null,
				});
			});
			await audit(viewer!, "league_match_create", String(out.id), { leagueId: lid, kind });
			return { id: String(out.id) };
		},
		cancelMatch: async (b) => {
			const m = await getMatch(String(b.id));
			await comm(viewer, lidOfMatch(m));
			if (m.tournament_id) throw new LeagueError("Tournament matches can't be cancelled — the bracket needs them.");
			if (m.status !== "scheduled" && m.status !== "live") throw new LeagueError("That match is already decided.");
			await sql.begin(async (tx) => {
				await refundMatchBetsTx(tx, String(m.id));
				await tx`update league_matches set status = 'cancelled' where id = ${m.id}::bigint`;
			});
			await audit(viewer!, "league_match_cancel", String(m.id), {});
			return { ok: true };
		},
		correctResult: async (b) => {
			const m = await getMatch(String(b.id));
			await comm(viewer, lidOfMatch(m));
			if (m.status !== "finished") throw new LeagueError("Only a finished match can be corrected.");
			const games = (Array.isArray(b.games) ? b.games : []).map((g: any) => [Number(g?.[0]), Number(g?.[1])] as GameScore);
			const problem = validateGames(games, Number(m.best_of), Number(m.points_to_win));
			if (problem) throw new LeagueError(problem);
			await sql.begin(async (tx) => {
				const [fresh] = await tx`select * from league_matches where id = ${m.id}::bigint for update`;
				if (fresh.tournament_id) {
					const [t] = await tx`select * from league_tournaments where id = ${fresh.tournament_id}::bigint`;
					if (!t || t.status !== "open") throw new LeagueError("That tournament is already decided — its results stand.");
					const next = nextSlot(Number(fresh.t_round), Number(fresh.t_slot));
					const [nx] = await tx`select * from league_matches where tournament_id = ${t.id}::bigint and t_round = ${next.round} and t_slot = ${next.slot}`;
					if (nx) {
						if (nx.status !== "scheduled") throw new LeagueError("The next round has already started — this result can't be corrected now.");
						await refundMatchBetsTx(tx, String(nx.id));
						await tx`delete from league_matches where id = ${nx.id}::bigint`;
					}
				}
				await unwindSettlementTx(tx, String(fresh.id));
				const side = matchWinnerSide(games, Number(fresh.best_of))!;
				await tx`update league_matches set games = ${JSON.stringify(games)}::text::jsonb, winner_side = ${side} where id = ${fresh.id}::bigint`;
				if (fresh.tournament_id) await advanceTournamentTx(tx, { ...fresh, games, winner_side: side }, viewer!);
			});
			await audit(viewer!, "league_result_correct", String(m.id), { games });
			return { ok: true };
		},
		createTournament: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const meta = await leagueMeta(lid);
			const out = await createTournament(viewer!, lid, { ...b, bestOf: Number(b.bestOf) || meta.sport.bestOf, pointsToWin: Number(b.pointsToWin) || meta.sport.pointsToWin });
			await audit(viewer!, "league_tournament_create", out.id, { leagueId: lid, name: b.name });
			return out;
		},
		tournamentEdit: async (b) => {
			const [t] = await sql`select * from league_tournaments where id = ${String(b.id)}::bigint`;
			if (!t) throw new LeagueError("No such tournament.");
			await comm(viewer, String(t.league_id ?? DEFAULT_LEAGUE_ID));
			if (b.name !== undefined) {
				const name = String(b.name ?? "").trim().slice(0, 120);
				if (!name) throw new LeagueError("Give the tournament a name.");
				await sql`update league_tournaments set name = ${name} where id = ${t.id}::bigint`;
			}
			if (b.description !== undefined)
				await sql`update league_tournaments set description = ${String(b.description ?? "").slice(0, 2000)} where id = ${t.id}::bigint`;
			return { ok: true };
		},
		closeTournament: async (b) => {
			const [t] = await sql`select * from league_tournaments where id = ${String(b.id)}::bigint`;
			if (!t) throw new LeagueError("No such tournament.");
			await comm(viewer, String(t.league_id ?? DEFAULT_LEAGUE_ID));
			if (t.status !== "open" && t.status !== "finished") throw new LeagueError("No open tournament by that id.");
			await sql`update league_tournaments set status = 'closed' where id = ${t.id}::bigint`;
			return { ok: true };
		},
		awardDefCreate: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const name = String(b.name ?? "").trim().slice(0, 60);
			if (!name) throw new LeagueError("Give the award a name.");
			const id = newId();
			await sql`insert into league_award_defs (id, league_id, creator_id, name, description, glyph)
				values (${id}::bigint, ${lid}::bigint, ${viewer!.id}::bigint, ${name}, ${String(b.description ?? "").slice(0, 300)}, ${String(b.glyph ?? "").slice(0, 8)})`;
			return { id };
		},
		awardDefs: async (b) => {
			const lid = lidOf(b);
			await needViewer(viewer, lid);
			const defs = (await sql`select d.id, d.name, d.description, d.glyph, d.image_mime, u.screen_name as creator from league_award_defs d join users u on u.id = d.creator_id where d.league_id = ${lid}::bigint order by d.id`) as any[];
			return { defs: defs.map((d) => ({ id: String(d.id), name: d.name, description: d.description, glyph: d.glyph, image: d.image_mime ? awardImagePath(String(d.id)) : null, creator: d.creator })) };
		},
		awardGive: async (b) => {
			let lid = lidOf(b);
			let def: any = null;
			if (b.defId) {
				const [d] = await sql`select * from league_award_defs where id = ${String(b.defId)}::bigint`;
				if (!d) throw new LeagueError("No such award.");
				def = d; lid = String(d.league_id ?? DEFAULT_LEAGUE_ID);
			}
			const access = await comm(viewer, lid);
			const side = String(b.side ?? "");
			if (!side) throw new LeagueError("Choose who gets it.");
			let label = String(b.label ?? "").trim().slice(0, 60), defId: string | null = null;
			if (def) {
				defId = String(def.id); label = def.name;
				if (!canGiveAward({ commissioner: access.commissioner, actorId: viewer!.id, defCreatorId: String(def.creator_id) }))
					throw new LeagueError("Only the league can give awards.");
			}
			if (!label) throw new LeagueError("Name the award.");
			await sql.begin(async (tx) => giveAwardTx(tx, viewer!, { leagueId: lid, sideKey: side, label, note: String(b.note ?? "").slice(0, 200), defId }));
			await audit(viewer!, "league_award_give", side, { leagueId: lid, label });
			return { ok: true };
		},
		prizeCreate: async (b) => {
			const name = String(b.name ?? "").trim().slice(0, 120);
			if (!name) throw new LeagueError("Give the prize a name.");
			const tournamentId = b.tournamentId ? String(b.tournamentId) : null;
			const matchId = b.matchId ? String(b.matchId) : null;
			if (!tournamentId && !matchId) throw new LeagueError("Attach the prize to a tournament or a match.");
			let lid = lidOf(b);
			if (tournamentId) { const [t] = await sql`select league_id from league_tournaments where id = ${tournamentId}::bigint`; if (t) lid = String(t.league_id ?? DEFAULT_LEAGUE_ID); }
			if (matchId) { const m = await getMatch(matchId); lid = lidOfMatch(m); }
			await comm(viewer, lid);
			const amount = b.amountCents == null || b.amountCents === "" ? null : Number(b.amountCents);
			if (amount != null && (!Number.isSafeInteger(amount) || amount <= 0)) throw new LeagueError("An Equicoin prize is a whole number of cents over $0.");
			const id = newId();
			await sql`insert into league_prizes (id, league_id, tournament_id, match_id, name, description, amount_cents, created_by)
				values (${id}::bigint, ${lid}::bigint, ${tournamentId}::bigint, ${matchId}::bigint, ${name}, ${String(b.description ?? "").slice(0, 500)}, ${amount}, ${viewer!.id}::bigint)`;
			await audit(viewer!, "league_prize_create", id, { leagueId: lid, name });
			return { id };
		},
		prizeAward: async (b) => {
			const [p0] = await sql`select league_id from league_prizes where id = ${String(b.id)}::bigint`;
			if (!p0) throw new LeagueError("No such prize.");
			await comm(viewer, String(p0.league_id ?? DEFAULT_LEAGUE_ID));
			await sql.begin(async (tx) => {
				const [p] = await tx`select * from league_prizes where id = ${String(b.id)}::bigint for update`;
				if (!p) throw new LeagueError("No such prize.");
				if (p.awarded_at) throw new LeagueError("That prize already has a winner.");
				let side = b.winnerSide ? String(b.winnerSide) : null;
				if (!side && p.match_id) {
					const [m] = await tx`select * from league_matches where id = ${p.match_id}::bigint`;
					if (m?.winner_side) side = sideKeyOf(m, m.winner_side as Side);
				}
				if (!side && p.tournament_id) {
					const [t] = await tx`select champion_side from league_tournaments where id = ${p.tournament_id}::bigint`;
					side = t?.champion_side ?? null;
				}
				if (!side) throw new LeagueError("Say who won it.");
				const winners = side.includes("+") ? side.split("+") : [side];
				if (p.amount_cents != null) {
					const shares = splitEvenly(Number(p.amount_cents), winners.length);
					await debitWallet(tx, String(p.created_by), Number(p.amount_cents), "this prize");
					for (const [i, w] of winners.entries()) await creditWallet(tx, w, shares[i]!);
				}
				await tx`update league_prizes set winner_side = ${side}, winner_user_id = ${winners.length === 1 ? winners[0]! : null}::bigint, awarded_at = now() where id = ${p.id}::bigint`;
			});
			await audit(viewer!, "league_prize_award", String(b.id), {});
			return { ok: true };
		},
		customBetCreate: async (b) => customBetCreateFn(viewer!, b),
		customBetSettle: async (b) => customBetSettleFn(viewer!, b),
		customBetVoid: async (b) => customBetVoidFn(viewer!, b),
		voteDefCreate: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			const title = String(b.title ?? "").trim().slice(0, 60);
			if (!title) throw new LeagueError("Name the vote.");
			let key = slugVoteKey(title);
			for (let n = 2; ; n++) {
				const [clash] = await sql`select id from league_vote_defs where league_id = ${lid}::bigint and key = ${key}`;
				if (!clash) break;
				key = `${slugVoteKey(title).slice(0, 36)}_${n}`;
			}
			const id = newId();
			await sql`insert into league_vote_defs (id, league_id, key, title, creator_id) values (${id}::bigint, ${lid}::bigint, ${key}, ${title}, ${viewer!.id}::bigint)`;
			await audit(viewer!, "league_vote_def_create", id, { leagueId: lid, title });
			return { id, key };
		},
		voteOpen: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			let def: any = null;
			if (b.defId) {
				const [d] = await sql`select * from league_vote_defs where league_id = ${lid}::bigint and id = ${String(b.defId)}::bigint`;
				def = d;
			} else if (b.award) {
				const [d] = await sql`select * from league_vote_defs where league_id = ${lid}::bigint and key = ${String(b.award)}`;
				def = d;
			}
			if (!def) throw new LeagueError("No such vote type in this league.");
			// the ballot's settings, all the league's to set: who is on
			// it (no list = every member), whether results show live or
			// stay hidden until close, and an optional auto-close time
			let candidates: string[] | null = null;
			if (Array.isArray(b.candidates) && b.candidates.length) {
				candidates = [...new Set(b.candidates.map((c: unknown) => String(c)))];
				if (candidates.length < 2) throw new LeagueError("Pick at least two candidates.");
				if (candidates.some((c) => !idOk(c))) throw new LeagueError("Candidates must be league members.");
				const rows = (await sql`select user_id::text as id from league_members where league_id = ${lid}::bigint
					and user_id = any(${sql.array(candidates, "INT8")})`) as { id: string }[];
				if (rows.length !== candidates.length) throw new LeagueError("Candidates must be league members.");
			}
			const showResults = b.showResults === "live" ? "live" : "until_close";
			let closesAt: string | null = null;
			if (b.closesAt) {
				const t = new Date(String(b.closesAt));
				if (isNaN(t.getTime())) throw new LeagueError("That closing time doesn't parse.");
				if (t.getTime() <= Date.now()) throw new LeagueError("The closing time has to be in the future.");
				closesAt = t.toISOString();
			}
			const id = newId();
			await sql`insert into league_vote_windows (id, league_id, award, def_id, tournament_id, opened_by, candidates, show_results, closes_at)
				values (${id}::bigint, ${lid}::bigint, ${def.key}, ${def.id}::bigint, ${b.tournamentId ? String(b.tournamentId) : null}::bigint, ${viewer!.id}::bigint,
					${candidates ? JSON.stringify(candidates) : null}::text::jsonb, ${showResults}, ${closesAt}::timestamptz)`;
			await audit(viewer!, "league_vote_open", id, { leagueId: lid, def: def.key, candidates: candidates?.length ?? "all", showResults, closesAt });
			return { id };
		},
		voteClose: async (b) => {
			const [w0] = await sql`select league_id from league_vote_windows where id = ${String(b.id)}::bigint`;
			if (!w0) throw new LeagueError("That vote isn't open.");
			const lid = String(w0.league_id ?? DEFAULT_LEAGUE_ID);
			await comm(viewer, lid);
			let out: { winner: string | null; winners: string[] } = { winner: null, winners: [] };
			await sql.begin(async (tx) => {
				const [w] = await tx`select * from league_vote_windows where id = ${String(b.id)}::bigint for update`;
				if (!w || w.status !== "open") throw new LeagueError("That vote isn't open.");
				out = await finalizeVoteWindowTx(tx, w, viewer!);
			});
			await audit(viewer!, "league_vote_close", String(b.id), { winner: out.winner, winners: out.winners });
			return { ok: true, winner: out.winner, winners: out.winners };
		},
	});
}


// -------------------------------------------------------- cashing out
// The league buys the ticket: a position's cash-out price is paid by
// the house, and the ticket's ownership moves to the house account —
// settlement then pays the house if the side wins, and a void refunds
// the house, both through the untouched pool machinery. The house is
// the instance's money account (@money) when one is configured — the
// house for every other league money flow, endless purse included —
// and otherwise the league's first operator.
async function houseAccount(tx: Tx, leagueId: string): Promise<string> {
	const feed = await feedAccount();
	if (feed) return feed.id;
	const [op] = await tx`select user_id::text as id from league_operators where league_id = ${leagueId}::bigint order by created_at, user_id limit 1`;
	if (op) return op.id as string;
	throw new LeagueError("This league has no house account to buy the ticket.");
}

// Cash out one whole position (all of the bettor's open bets on one
// side of one market) in one transaction: the price is computed from
// the pool as it stands, the house pays it, and the bets change owner
// with their cash-out record written on them. The stakes stay in
// escrow — only the owner changes — so the escrow balance still
// equals the open stakes plus the active seeds afterwards.
async function cashOutTx(tx: Tx, viewer: Viewer, args: {
	leagueId: string; label: string; side: string; pool: ReturnType<typeof poolSummary>; fallbackPct: number;
	bets: any[]; // the bettor's open bets on the market, locked
}): Promise<{ price: number }> {
	const mine = args.bets.filter((b) => String(b.side) === args.side);
	if (!mine.length) throw new LeagueError("You have no open position there.");
	const [position] = positionFor(mine, args.pool, args.fallbackPct);
	if (!position) throw new LeagueError("You have no open position there.");
	const price = position.cashOut;
	const house = await houseAccount(tx, args.leagueId);
	if (price > 0) {
		await debitWallet(tx, house, price, "this cash out");
		await creditWallet(tx, viewer.id, price);
		await tx`insert into money_transfers (id, sender_id, recipient_id, amount_cents, note, idem, federation_status)
			values (${newId()}::bigint, ${house}::bigint, ${viewer.id}::bigint, ${price}, ${`Cash out — ${args.label}`.slice(0, 140)}, ${`cashout:${mine.map((b) => String(b.id)).join(".")}`}, 'complete') on conflict do nothing`;
	}
	// the price is the position's; each ticket carries its pro-rata
	// share of it (floors, then the leftover cents to the earliest
	// tickets) so the per-bet records sum to the price exactly
	let left = price;
	for (const [i, b] of mine.entries()) {
		const share = i === mine.length - 1 ? left : Math.floor((price * Number(b.amount_cents)) / position.staked);
		left -= share;
		await tx`update league_bets set bettor_id = ${house}::bigint, cashed_out_from = ${viewer.id}::bigint,
			cash_out_cents = ${share}, cashed_out_at = now() where id = ${b.id}::bigint`;
	}
	return { price };
}

async function cashOutFn(viewer: Viewer, b: any) {
	const side = String(b.side ?? "");
	if (b.eventId) {
		const e0 = await getEvent(String(b.eventId));
		const lid = String(e0.league_id ?? DEFAULT_LEAGUE_ID);
		let out: { price: number } | null = null;
		await sql.begin(async (tx) => {
			const [e] = await tx`select * from league_events where id = ${e0.id}::bigint for update`;
			if (!e) throw new LeagueError("No such event.");
			if (e.status !== "open") throw new LeagueError("Cash out needs the market open — betting has closed on that one.");
			const outcomes = await eventOutcomes(tx, String(e.id));
			if (!outcomes.some((o) => o.key === side)) throw new LeagueError("Pick one of the event's outcomes.");
			const all = (await tx`select * from league_bets where event_id = ${e.id}::bigint for update`) as any[];
			const pool = poolSummary(all, outcomes.map((o) => o.key), await seedTotalForEvent(String(e.id), tx));
			out = await cashOutTx(tx, viewer, {
				leagueId: lid, label: e.question, side, pool, fallbackPct: 100 / Math.max(1, outcomes.length),
				bets: all.filter((x) => String(x.bettor_id) === viewer.id && x.status === "open"),
			});
		});
		await audit(viewer, "league_cash_out", String(e0.id), { event: true, side, price: out!.price });
		return { ok: true, price: out!.price };
	}
	const m0 = await getMatch(String(b.matchId));
	const lid = lidOfMatch(m0);
	const key = marketKeyCheck(b.marketKey ?? "winner");
	let out: { price: number } | null = null;
	await sql.begin(async (tx) => {
		const [m] = await tx`select * from league_matches where id = ${m0.id}::bigint for update`;
		const closures = new Set(((await tx`select market_key from league_market_closures where match_id = ${m.id}::bigint`) as any[]).map((r) => r.market_key as string));
		if (!bettingOpenFor({ status: m.status, matchClosed: !!m.betting_closed, closures }, key))
			throw new LeagueError("Cash out needs the market open — betting has closed on that one.");
		let label = "match winner", custom: any = null;
		if (key.startsWith("custom:")) {
			const [c] = await tx`select * from league_custom_bets where id = ${key.slice(7)}::bigint and match_id = ${m.id}::bigint`;
			if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
			custom = c; label = c.question;
			if (side !== "a" && side !== "b") throw new LeagueError("Pick a side.");
		} else if (key.startsWith("prop:")) {
			const def = propDef(key.slice(5));
			if (!def || !def.options.includes(side)) throw new LeagueError("Pick one of the prop's outcomes.");
			label = def.label(Number(m.best_of));
		} else if (side !== sideKeyOf(m, "a") && side !== sideKeyOf(m, "b")) throw new LeagueError("Pick one of the two sides.");
		const all = (await tx`select * from league_bets where match_id = ${m.id}::bigint for update`) as any[];
		const inMarket = (x: any) => marketKeyOf(x) === key;
		const seeds = await activeSeedsTx(tx, { matchId: String(m.id), marketKey: key });
		const sides = custom ? ["a", "b"] : key.startsWith("prop:") ? propDef(key.slice(5))!.options : [sideKeyOf(m, "a"), sideKeyOf(m, "b")];
		const pool = poolSummary(all.filter(inMarket), sides, seedSum(seeds));
		out = await cashOutTx(tx, viewer, {
			leagueId: lid, label, side, pool, fallbackPct: 100 / sides.length,
			bets: all.filter((x) => inMarket(x) && String(x.bettor_id) === viewer.id && x.status === "open"),
		});
	});
	await audit(viewer, "league_cash_out", String(m0.id), { marketKey: key, side, price: out!.price });
	return { ok: true, price: out!.price };
}

// ------------------------------------------------- history annotation
// What the money history shows for league transfers, derived from the
// bets' and seeds' live state at read time — never a label frozen at
// placement. A stake into escrow reads as a HOLD while its bet is
// open and takes the bet's final state afterwards; a cash-out entry
// carries the position's stake so the history can show the +/−.
export type BetTransferState = { kind: "bet" | "payout" | "refund" | "seed" | "seedback" | "cashout"; state: string; stake: number | null };
export async function betTransferStates(transferIds: string[]): Promise<Map<string, BetTransferState>> {
	const out = new Map<string, BetTransferState>();
	if (!transferIds.length) return out;
	const rows = (await sql`select id::text as id, idem from money_transfers where id = any(${sql.array(transferIds, "INT8")})`) as any[];
	const wanted = new Map<string, { transferId: string; kind: BetTransferState["kind"]; ref: string }>();
	for (const r of rows) {
		const m = /^(bet|payout|refund|seed|seedback|cashout):(.+)$/.exec(String(r.idem ?? ""));
		if (m) wanted.set(r.id as string, { transferId: r.id as string, kind: m[1] as BetTransferState["kind"], ref: m[2]! });
	}
	if (!wanted.size) return out;
	const betIds = [...new Set([...wanted.values()].filter((w) => w.kind === "bet" || w.kind === "payout" || w.kind === "refund").map((w) => w.ref))];
	const cashBetIds = [...new Set([...wanted.values()].filter((w) => w.kind === "cashout").flatMap((w) => w.ref.split(".")))];
	const seedIds = [...new Set([...wanted.values()].filter((w) => w.kind === "seed" || w.kind === "seedback").map((w) => w.ref))];
	const bets = betIds.length ? (await sql`select id::text as id, status, cashed_out_from from league_bets where id = any(${sql.array(betIds, "INT8")})`) as any[] : [];
	const cashBets = cashBetIds.length ? (await sql`select id::text as id, amount_cents from league_bets where id = any(${sql.array(cashBetIds, "INT8")})`) as any[] : [];
	const seeds = seedIds.length ? (await sql`select id::text as id, status from league_market_seeds where id = any(${sql.array(seedIds, "INT8")})`) as any[] : [];
	const betById = new Map(bets.map((x) => [x.id as string, x]));
	const cashById = new Map(cashBets.map((x) => [x.id as string, x]));
	const seedById = new Map(seeds.map((x) => [x.id as string, x]));
	for (const w of wanted.values()) {
		if (w.kind === "bet") {
			const bet = betById.get(w.ref);
			out.set(w.transferId, { kind: "bet", state: bet ? (bet.cashed_out_from ? "cashed" : String(bet.status)) : "open", stake: null });
		} else if (w.kind === "payout" || w.kind === "refund") {
			out.set(w.transferId, { kind: w.kind, state: w.kind, stake: null });
		} else if (w.kind === "cashout") {
			const stake = w.ref.split(".").reduce((s, id) => s + Number(cashById.get(id)?.amount_cents ?? 0), 0);
			out.set(w.transferId, { kind: "cashout", state: "cashed", stake });
		} else {
			const seed = seedById.get(w.ref);
			out.set(w.transferId, { kind: w.kind, state: seed ? String(seed.status) : "active", stake: null });
		}
	}
	return out;
}

export async function bettingApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	return dispatch(req, viewer, action, {
		leagues: async () => bettingLeagues(viewer!),
		data: async (b) => bettingData(viewer!, lidOf(b)),
		placeBet: async (b) => placeBet(viewer!, b),
		// ---- the league controls tab: commissioners of that league only
		controls: async (b) => {
			const lid = lidOf(b);
			await comm(viewer, lid);
			return controlsData(viewer!, lid);
		},
		customBetCreate: async (b) => customBetCreateFn(viewer!, b),
		customBetSettle: async (b) => customBetSettleFn(viewer!, b),
		customBetVoid: async (b) => customBetVoidFn(viewer!, b),
		// ---- custom events: free-standing questions, commissioner-run
		placeEventBet: async (b) => placeEventBet(viewer!, b),
		eventCreate: async (b) => eventCreateFn(viewer!, b),
		eventAddOutcome: async (b) => eventAddOutcomeFn(viewer!, b),
		eventOpen: async (b) => eventOpenFn(viewer!, b),
		eventClose: async (b) => eventCloseFn(viewer!, b),
		eventSettle: async (b) => eventSettleFn(viewer!, b),
		eventVoid: async (b) => eventVoidFn(viewer!, b),
		marketClose: async (b) => {
			const m = await getMatch(String(b.matchId));
			await comm(viewer, lidOfMatch(m));
			if (b.marketKey) {
				const key = marketKeyCheck(b.marketKey);
				await sql`insert into league_market_closures (match_id, market_key, closed_by) values (${m.id}::bigint, ${key}, ${viewer!.id}::bigint) on conflict do nothing`;
			} else {
				await sql`update league_matches set betting_closed = true where id = ${m.id}::bigint`;
			}
			await audit(viewer!, "league_market_close", String(m.id), { marketKey: b.marketKey ?? "all" });
			return { ok: true };
		},
		marketOpen: async (b) => {
			const m = await getMatch(String(b.matchId));
			await comm(viewer, lidOfMatch(m));
			if (b.marketKey) {
				const key = marketKeyCheck(b.marketKey);
				await sql`delete from league_market_closures where match_id = ${m.id}::bigint and market_key = ${key}`;
			} else {
				await sql`update league_matches set betting_closed = false where id = ${m.id}::bigint`;
			}
			await audit(viewer!, "league_market_open", String(m.id), { marketKey: b.marketKey ?? "all" });
			return { ok: true };
		},
		marketVoid: async (b) => {
			const m = await getMatch(String(b.matchId));
			await comm(viewer, lidOfMatch(m));
			const key = marketKeyCheck(b.marketKey);
			await sql.begin(async (tx) => {
				const [fresh] = await tx`select * from league_matches where id = ${m.id}::bigint for update`;
				if (key.startsWith("custom:")) {
					const [c] = await tx`select * from league_custom_bets where id = ${key.slice(7)}::bigint and match_id = ${fresh.id}::bigint for update`;
					if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
					await voidCustomBetTx(tx, c);
					return;
				}
				if (fresh.status === "finished") throw new LeagueError("That market has already settled.");
				const bets = (await tx`select * from league_bets where match_id = ${fresh.id}::bigint and status = 'open' for update`) as any[];
				const mine = bets.filter((x) => marketKeyOf(x) === key);
				await applyOutcomes(tx, mine, refundOutcomes(mine.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) }))));
				await returnSeedsTx(tx, await activeSeedsTx(tx, { matchId: String(fresh.id), marketKey: key }), key === "winner" ? "match winner" : key);
				await tx`insert into league_market_closures (match_id, market_key, closed_by) values (${fresh.id}::bigint, ${key}, ${viewer!.id}::bigint) on conflict do nothing`;
			});
			await audit(viewer!, "league_market_void", String(m.id), { marketKey: key });
			return { ok: true };
		},
		// deleting a prop market is not voiding it: the market is gone
		// from every list, not refunded-and-closed. Only props, only
		// while the market holds no bets at all — money in a market is
		// the league's to refund through Void, never to make vanish.
		marketDelete: async (b) => {
			const m = await getMatch(String(b.matchId));
			await comm(viewer, lidOfMatch(m));
			const key = marketKeyCheck(b.marketKey);
			if (key === "winner") throw new LeagueError("The winner market comes with the match — it can't be deleted.");
			if (!key.startsWith("prop:") || !propDef(key.slice(5))) throw new LeagueError("Only a prop market can be deleted.");
			await sql.begin(async (tx) => {
				const [fresh] = await tx`select * from league_matches where id = ${m.id}::bigint for update`;
				const [{ n }] = await tx`select count(*)::int as n from league_bets where match_id = ${fresh.id}::bigint and prop_key = ${key.slice(5)}`;
				if (n > 0) throw new LeagueError("That market already has bets on it — void it instead to refund them. Only a market with no bets can be deleted.");
				await tx`insert into league_market_removals (match_id, market_key, removed_by) values (${fresh.id}::bigint, ${key}, ${viewer!.id}::bigint) on conflict do nothing`;
				await tx`delete from league_market_closures where match_id = ${fresh.id}::bigint and market_key = ${key}`;
			});
			await audit(viewer!, "league_market_delete", String(m.id), { marketKey: key });
			return { ok: true };
		},
		// a commissioner-set opening line for a match's winner market:
		// two whole percentages summing to 100, set at creation or from
		// the controls while the match is still scheduled — and only
		// while no bets are in, since once money lands the pool is the
		// line. Clearing it hands the line back to the ladder.
		matchLine: async (b) => {
			const m = await getMatch(String(b.matchId));
			await comm(viewer, lidOfMatch(m));
			await sql.begin(async (tx) => {
				const [fresh] = await tx`select * from league_matches where id = ${m.id}::bigint for update`;
				if (fresh.status !== "scheduled") throw new LeagueError("The opening line can only be set before the match starts.");
				const [{ n }] = await tx`select count(*)::int as n from league_bets where match_id = ${fresh.id}::bigint
					and prop_key is null and custom_bet_id is null and status in ('open', 'won', 'lost')`;
				if (n > 0) throw new LeagueError("Bets are already in on the winner market — the pool sets the line now.");
				if (b.clear) {
					await tx`update league_matches set line_a = null, line_b = null where id = ${fresh.id}::bigint`;
					return;
				}
				const line = cleanLine(b.lineA, b.lineB);
				if (!line) throw new LeagueError("The opening line is two whole percentages that add up to 100.");
				await tx`update league_matches set line_a = ${line.a}, line_b = ${line.b} where id = ${fresh.id}::bigint`;
			});
			await audit(viewer!, "league_match_line", String(m.id), { lineA: b.clear ? null : Number(b.lineA), lineB: b.clear ? null : Number(b.lineB), cleared: !!b.clear });
			return { ok: true };
		},
		// league pot seeding: a commissioner puts a predetermined
		// amount of their own Equicoins into a market's pot, from the
		// account performing the action. The seed has no side: winners
		// split it with the pool, and it comes back if nobody backed
		// the winner or the market is voided. Only while the market
		// is open for betting.
		marketSeed: async (b) => {
			const amount = Number(b.amountCents);
			if (!Number.isSafeInteger(amount) || amount <= 0) throw new LeagueError("The seed is a whole number of cents over $0.");
			if (b.eventId) {
				const e0 = await getEvent(String(b.eventId));
				await comm(viewer, String(e0.league_id ?? DEFAULT_LEAGUE_ID));
				const seedId = newId();
				await sql.begin(async (tx) => {
					const [e] = await tx`select * from league_events where id = ${e0.id}::bigint for update`;
					if (!e || e.status !== "open") throw new LeagueError("Seeding needs the event open for betting.");
					await escrowIn(tx, viewer!.id, amount, `League seed — ${e.question}`, `seed:${seedId}`);
					await tx`insert into league_market_seeds (id, league_id, event_id, market_key, seeded_by, amount_cents)
						values (${seedId}::bigint, ${e.league_id}::bigint, ${e.id}::bigint, 'event', ${viewer!.id}::bigint, ${amount})`;
					await snapshotEventTx(tx, String(e.id));
				});
				await audit(viewer!, "league_market_seed", String(e0.id), { amountCents: amount, market: "event" });
				return { ok: true };
			}
			const m = await getMatch(String(b.matchId));
			await comm(viewer, lidOfMatch(m));
			const key = marketKeyCheck(b.marketKey ?? "winner");
			const seedId = newId();
			await sql.begin(async (tx) => {
				const [fresh] = await tx`select * from league_matches where id = ${m.id}::bigint for update`;
				let label = "match winner";
				if (key.startsWith("custom:")) {
					const [c] = await tx`select * from league_custom_bets where id = ${key.slice(7)}::bigint and match_id = ${fresh.id}::bigint`;
					if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
					label = c.question;
				} else if (key.startsWith("prop:")) {
					const def = propDef(key.slice(5));
					if (!def) throw new LeagueError("No such prop market.");
					if (fresh.props_enabled === false) throw new LeagueError("That market isn't offered on this match.");
					const [gone] = await tx`select 1 from league_market_removals where match_id = ${fresh.id}::bigint and market_key = ${key}`;
					if (gone) throw new LeagueError("That market has been deleted by the league.");
					label = def.label(Number(fresh.best_of));
				}
				const closures = new Set(((await tx`select market_key from league_market_closures where match_id = ${fresh.id}::bigint`) as any[]).map((r) => r.market_key as string));
				if (!bettingOpenFor({ status: fresh.status, matchClosed: !!fresh.betting_closed, closures }, key))
					throw new LeagueError("That market isn't open for betting.");
				await escrowIn(tx, viewer!.id, amount, `League seed — ${label}`, `seed:${seedId}`);
				await tx`insert into league_market_seeds (id, league_id, match_id, market_key, seeded_by, amount_cents)
					values (${seedId}::bigint, ${fresh.league_id}::bigint, ${fresh.id}::bigint, ${key}, ${viewer!.id}::bigint, ${amount})`;
			});
			await audit(viewer!, "league_market_seed", String(m.id), { amountCents: amount, marketKey: key });
			return { ok: true };
		},
		// cash out a whole position: the league buys the ticket at
		// its current value (see cashOutFn)
		cashOut: async (b) => cashOutFn(viewer!, b),
		// delete a custom event outright: its creator, or an admin
		eventDelete: async (b) => eventDeleteFn(viewer!, b),
	});
}

const marketKeyCheck = (k: unknown): string => {
	const key = String(k ?? "");
	if (key === "winner" || /^prop:[a-z0-9_]+$/.test(key) || /^custom:\d{1,19}$/.test(key)) return key;
	throw new LeagueError("Say which market: the winner pool, a prop, or a league market.");
};

// ------------------------------------------------------ award pictures

// The same sniff + cap as the instance branding uploads (branding.ts):
// PNG/JPEG/WebP magic bytes, raster only, 2 MB.
const IMAGE_TYPES: [string, number[]][] = [
	["image/png", [0x89, 0x50, 0x4e, 0x47]],
	["image/jpeg", [0xff, 0xd8, 0xff]],
	["image/webp", [0x52, 0x49, 0x46, 0x46]],
];
const sniffImage = (b: Uint8Array) => IMAGE_TYPES.find(([, magic]) => magic.every((m, i) => b[i] === m))?.[0];

// Raw-body upload for one award definition's picture (the JSON API
// can't carry a file). Commissioner of the definition's league only.
export async function leagueAwardUpload(req: Request, viewer: Viewer | null, defIdRaw: string): Promise<Response> {
	if (req.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 });
	if (!viewer) return Response.json({ error: "Sign in first." }, { status: 403 });
	if (req.headers.get("x-csrf-token") !== viewer.csrf) return Response.json({ error: "Missing csrf token." }, { status: 403 });
	try {
		if (!idOk(defIdRaw)) throw new LeagueError("No such award.");
		const [def] = await sql`select * from league_award_defs where id = ${defIdRaw}::bigint`;
		if (!def) throw new LeagueError("No such award.");
		await needCommissioner(viewer, String(def.league_id ?? DEFAULT_LEAGUE_ID));
		const data = new Uint8Array(await req.arrayBuffer());
		if (!data.length) throw new LeagueError("Pick an image first.");
		if (data.length > 2 * 1024 * 1024) throw new LeagueError("Images are up to 2 MB.");
		const type = sniffImage(data);
		if (!type) throw new LeagueError("Use a PNG, JPEG or WebP image.");
		await sql`update league_award_defs set image_mime = ${type}, image_data = ${Buffer.from(data)} where id = ${def.id}::bigint`;
		await audit(viewer, "league_award_image", String(def.id), {});
		return Response.json({ ok: true, image: awardImagePath(String(def.id)) });
	} catch (e) {
		if (e instanceof LeagueError || e instanceof MoneyError) return Response.json({ error: e.message }, { status: 400 });
		throw e;
	}
}

// The picture itself, served at /public/league-award/<defId> by an exact
// route in server.ts above the public-folder handler (the godmode-badge
// lesson: the folder handler rejects extensionless names). Definition
// ids are snowflakes; the image is the league's public trophy art.
export async function leagueAwardImage(defId: string): Promise<{ body: Uint8Array; type: string } | null> {
	if (!idOk(defId)) return null;
	const [def] = await sql`select image_mime, image_data from league_award_defs where id = ${defId}::bigint`;
	if (!def?.image_data) return null;
	return { body: def.image_data as Uint8Array, type: def.image_mime ?? "application/octet-stream" };
}

// -------------------------------------------------------------- pages

const escHtml = (s: string) => s.replace(/[&<>"'\\]/g, "");

export async function leaguePage(req: Request, viewer: Viewer | null, file: string, title: string): Promise<Response> {
	const name = escHtml(settings().instance_name);
	const shell = (inner: string) => new Response(
		`<!doctype html><meta charset="utf-8"><title>${title} · ${name}</title><body style="margin:0;background:#000;color:#e7e9ea;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh"><main style="width:min(420px,92vw)"><h1 style="font-size:24px">${title}</h1>${inner}</main>`,
		{ headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
	);
	if (!viewer) return shell(`<p>Sign in to see the leagues.</p><p><a style="color:#1d9bf0" href="/i/flow/login">Sign in</a></p>`);
	// The pages carry no league data themselves: the Sports directory is
	// public to the instance, and every API action re-checks the league
	// it touches — a private league's data never reaches a non-member,
	// and its pages answer with a data-free error.
	const html = (await Bun.file(new URL(`./${file}`, import.meta.url)).text()).replaceAll("{{instance}}", () => name);
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
