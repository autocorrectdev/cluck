// The league: a private, single league per instance,
// living on /sports (the Sports tab) and /betting (the Betting tab).
//
// Permission model (cole's correction, Dec 13): the LEAGUE — the
// commissioner: root @a, an instance admin, or an account with the
// league role (a role with no powers anywhere else) — creates everything: games,
// bet markets (winner pools, props, custom markets), awards and prizes.
// Members only view and wager. Access itself comes from the member
// allowlist plus affiliation (league-math.resolveAccess): an affiliated
// account of a member gets in too. Roster players are members with a
// player dashboard; listed non-roster accounts are spectators with the
// same view + wagering rights. Non-members see a plain denial, and every
// API action re-checks access, so no league data leaks off the pages.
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
	bracketPlan, canGiveAward, commissionerRole, computeStandings, customBetAuto, doublesPartners,
	gameWinner, headToHead, matchWinnerSide, nemesisOf, nextSlot, poolOdds, poolPayouts, PROPS, propDef, refundOutcomes,
	replayLadder, resolveAccess, seedOdds, splitEvenly, startScore, teamKey, validateGames, woodenSpoon,
	type Access, type GameScore, type ResultRow, type Side,
} from "./league-math";
import { accountFor, balanceOf, creditWallet, debitWallet, MoneyError } from "./money";
import { settings } from "./settings";
import { isRootViewer } from "./superadmins";

export class LeagueError extends Error {}

const idOk = (v: unknown): v is string => typeof v === "string" && /^\d{1,19}$/.test(v);

// ------------------------------------------------------------- access

export type LeagueAccess = Access & { member: boolean; isPlayer: boolean };

export async function leagueAccess(viewer: Viewer | null): Promise<LeagueAccess> {
	if (!viewer) return { allowed: false, commissioner: false, via: null, member: false, isPlayer: false };
	const members = (await sql`select user_id::text as id from league_members`) as { id: string }[];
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
	const access = resolveAccess({
		isRoot: isRootViewer(viewer),
		isAdmin: commissionerRole(viewer.role),
		viewerId: viewer.id,
		memberIds,
		managedBy,
		approverPairs,
	});
	const [player] = access.allowed ? await sql`select user_id from league_players where user_id = ${viewer.id}::bigint` : [undefined];
	return { ...access, member: access.allowed, isPlayer: !!player };
}

const needMember = async (viewer: Viewer | null): Promise<LeagueAccess> => {
	const a = await leagueAccess(viewer);
	if (!viewer || !a.allowed) throw new LeagueError("This league is private — your account isn't on its list.");
	return a;
};
const needCommissioner = async (viewer: Viewer | null): Promise<LeagueAccess> => {
	const a = await needMember(viewer);
	if (!a.commissioner) throw new LeagueError("Only the league can do that.");
	return a;
};

// -------------------------------------------------------------- users

type UserInfo = { id: string; screen_name: string; name: string };
export async function usersByIds(ids: string[]): Promise<Map<string, UserInfo>> {
	const out = new Map<string, UserInfo>();
	const unique = [...new Set(ids)];
	if (unique.length) {
		const rows = (await sql`select id::text as id, screen_name, name from users where id = any(${sql.array(unique, "INT8")})`) as UserInfo[];
		for (const r of rows) out.set(r.id, r);
	}
	return out;
}
const info = (users: Map<string, UserInfo>, id: string): UserInfo => users.get(id) ?? { id, screen_name: "gone", name: "Gone" };

async function localAccount(handle: unknown): Promise<UserInfo> {
	const u = await accountFor(String(handle ?? ""));
	if (!u || u.instance) throw new LeagueError(`There's no account here called ${String(handle ?? "")}.`);
	return { id: u.id, screen_name: u.screen_name, name: u.name };
}

// ------------------------------------------------------------- shapes

export const sideKeyOf = (m: any, side: Side): string =>
	m.kind === "doubles" ? teamKey((side === "a" ? m.team_a : m.team_b) as string[]) : String(side === "a" ? m.player_a : m.player_b);
export const sidePlayersOf = (m: any, side: Side): string[] =>
	m.kind === "doubles" ? ((side === "a" ? m.team_a : m.team_b) as string[]) : [String(side === "a" ? m.player_a : m.player_b)];

export async function leagueName(): Promise<string> {
	const [row] = await sql`select name from league_meta where id = 1`;
	return row?.name ?? "League 1";
}

export async function rosterRows() {
	return (await sql`select p.user_id::text as id, p.nickname, p.style, p.handicap, p.created_at, u.screen_name, u.name
		from league_players p join users u on u.id = p.user_id order by p.created_at, p.user_id`) as any[];
}

export async function finishedResults(kind?: "singles" | "doubles"): Promise<ResultRow[]> {
	const rows = (await sql`select * from league_matches where status = 'finished' ${kind ? sql`and kind = ${kind}` : sql``}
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
		return { id, screen_name: u.screen_name, name: u.name, nickname: r?.nickname ?? "", handicap: Number(r?.handicap ?? 0) };
	});
	const label = players.map((p) => (p.nickname ? `${p.nickname} (@${p.screen_name})` : `@${p.screen_name}`)).join(" & ");
	return { key: sideKeyOf(m, side), players, label, handicap: Number(side === "a" ? m.handicap_a : m.handicap_b) };
}

export async function shapeMatch(m: any, users: Map<string, UserInfo>, roster: Map<string, any>) {
	const a = shapeSide(m, "a", users, roster), b = shapeSide(m, "b", users, roster);
	return {
		id: String(m.id), kind: m.kind, status: m.status,
		a, b,
		scheduledAt: m.scheduled_at, bestOf: Number(m.best_of), pointsToWin: Number(m.points_to_win),
		games: m.games ?? [], live: m.status === "live" ? { a: Number(m.live_a), b: Number(m.live_b) } : null,
		winner: m.winner_side ? (m.winner_side === "a" ? a.key : b.key) : null,
		tournamentId: m.tournament_id ? String(m.tournament_id) : null,
		round: m.t_round, slot: m.t_slot, seedA: m.seed_a, seedB: m.seed_b,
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
export function poolSummary(bets: any[], sides: string[]) {
	const totals = new Map<string, number>(sides.map((s) => [s, 0]));
	let total = 0;
	for (const b of bets) {
		if (b.status !== "open" && b.status !== "won" && b.status !== "lost") continue;
		totals.set(b.side, (totals.get(b.side) ?? 0) + Number(b.amount_cents));
		total += Number(b.amount_cents);
	}
	return { total, seeded: false, per: [...totals.entries()].map(([side, cents]) => ({ side, cents, odds: poolOdds(total, cents) })) };
}

// ----------------------------------------------------------- money in

type Tx = typeof sql;

async function applyOutcomes(tx: Tx, bets: any[], outcomes: Map<string, { payout: number; status: string }>) {
	for (const b of bets) {
		const o = outcomes.get(String(b.id));
		if (!o) continue;
		if (o.payout > 0) await creditWallet(tx, String(b.bettor_id), o.payout);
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
	for (const [key, rows] of byPool) {
		if (key === "winner") {
			await applyOutcomes(tx, rows, poolPayouts(poolBets(rows), winnerKey));
		} else if (key.startsWith("prop:")) {
			const def = propDef(key.slice(5));
			const win = def?.settle({ games, bestOf: Number(m.best_of), winnerSide: m.winner_side as Side }) ?? null;
			await applyOutcomes(tx, rows, win ? poolPayouts(poolBets(rows), win) : refundOutcomes(poolBets(rows)));
		}
	}
	const customs = (await tx`select * from league_custom_bets where match_id = ${m.id}::bigint and status = 'open'`) as any[];
	for (const c of customs) {
		const auto = customBetAuto(c.auto_key);
		if (!auto) continue;
		const win = auto.settle({ games, bestOf: Number(m.best_of), winnerSide: m.winner_side as Side }, c.auto_params ?? {});
		const rows = byPool.get(`custom:${c.id}`) ?? [];
		if (win) {
			await applyOutcomes(tx, rows, poolPayouts(poolBets(rows), win));
			await tx`update league_custom_bets set status = 'settled', winner_option = ${win}, settled_at = now() where id = ${c.id}::bigint`;
		} else {
			await applyOutcomes(tx, rows, refundOutcomes(poolBets(rows)));
			await tx`update league_custom_bets set status = 'void', settled_at = now() where id = ${c.id}::bigint`;
		}
	}
	await tx`update league_matches set settled = true where id = ${m.id}::bigint`;
}

// Every open bet on a match back to its bettor (cancel / void paths).
export async function refundMatchBetsTx(tx: Tx, matchId: string) {
	const bets = (await tx`select * from league_bets where match_id = ${matchId}::bigint and status = 'open' for update`) as any[];
	await applyOutcomes(tx, bets, refundOutcomes(bets.map((b) => ({ id: String(b.id), side: String(b.side), amount: Number(b.amount_cents) }))));
}

// Reverse a settlement for a result correction: winners give their payout
// back (the wallet floor is zero, so the clawback takes what's there —
// play money, documented), every bettor's stake is returned, and all bets
// on the match end refunded. Bets never re-settle after a correction.
export async function unwindSettlementTx(tx: Tx, matchId: string) {
	const bets = (await tx`select * from league_bets where match_id = ${matchId}::bigint and status in ('won', 'lost') for update`) as any[];
	for (const b of bets) {
		const payout = Number(b.payout_cents);
		if (b.status === "won" && payout > 0)
			await tx`update money_wallets set balance_cents = greatest(0, balance_cents - ${payout}) where user_id = ${b.bettor_id}::bigint`;
		await creditWallet(tx, String(b.bettor_id), Number(b.amount_cents));
		await tx`update league_bets set status = 'refunded', payout_cents = 0 where id = ${b.id}::bigint`;
	}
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

const matchTitle = (aLabel: string, bLabel: string, bestOf: number) => `🏓 ${aLabel} vs ${bLabel} — best of ${bestOf}`;

// ----------------------------------------------------------- matches

export type MatchSpec = {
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
};

export async function createMatchTx(tx: Tx, creator: Viewer, spec: MatchSpec): Promise<any> {
	const bestOf = [1, 3, 5, 7, 9].includes(Number(spec.bestOf)) ? Number(spec.bestOf) : 5;
	const pointsToWin = [11, 15, 21].includes(Number(spec.pointsToWin)) ? Number(spec.pointsToWin) : 11;
	const roster = rosterMap(await rosterRows());
	const users = await usersByIds([...spec.aIds, ...spec.bIds]);
	const id = newId();
	const start = startScore(spec.handicapA ?? defaultHandicap(spec.aIds, roster), spec.handicapB ?? defaultHandicap(spec.bIds, roster));
	const [m] = await tx`insert into league_matches (id, kind, player_a, player_b, team_a, team_b, handicap_a, handicap_b,
			scheduled_at, best_of, points_to_win, live_a, live_b, tournament_id, t_round, t_slot, seed_a, seed_b, created_by)
		values (${id}::bigint, ${spec.kind},
			${spec.kind === "singles" ? spec.aIds[0]! : null}::bigint, ${spec.kind === "singles" ? spec.bIds[0]! : null}::bigint,
			${spec.kind === "doubles" ? JSON.stringify(spec.aIds) : null}::text::jsonb, ${spec.kind === "doubles" ? JSON.stringify(spec.bIds) : null}::text::jsonb,
			${spec.handicapA ?? defaultHandicap(spec.aIds, roster)}, ${spec.handicapB ?? defaultHandicap(spec.bIds, roster)},
			${spec.scheduledAt ? new Date(spec.scheduledAt) : null}, ${bestOf}, ${pointsToWin}, ${start[0]}, ${start[1]},
			${spec.tournamentId ?? null}::bigint, ${spec.round ?? null}, ${spec.slot ?? null}, ${spec.seedA ?? null}, ${spec.seedB ?? null},
			${creator.id}::bigint)
		returning *`;
	const shaped = await shapeMatch(m, users, roster);
	const when = spec.scheduledAt ? ` · ${new Date(spec.scheduledAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "";
	const postId = await postAs(tx, creator.id, `${matchTitle(shaped.a.label, shaped.b.label, bestOf)}${when}\n\nFollow it live and place your bets: /sports/match/${id}`);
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
		const roster = rosterMap(await rosterRows());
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

export async function createTournament(creator: Viewer, input: { name?: unknown; kind?: unknown; entrants?: unknown; bestOf?: unknown; pointsToWin?: unknown }) {
	const name = String(input.name ?? "").trim().slice(0, 120);
	if (!name) throw new LeagueError("Give the tournament a name.");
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
		await tx`insert into league_tournaments (id, name, entrants, created_by) values (${id}::bigint, ${name}, ${JSON.stringify(entrants)}::text::jsonb, ${creator.id}::bigint)`;
		const plan = bracketPlan(entrants.map((e) => e.key));
		const byKey = new Map(entrants.map((e) => [e.key, e]));
		for (const slot of plan.firstRound) {
			if (slot.bye || !slot.aKey || !slot.bKey) continue;
			await createMatchTx(tx, creator, {
				kind, aIds: byKey.get(slot.aKey)!.players, bIds: byKey.get(slot.bKey)!.players,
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
			await giveAwardTx(tx, actor, { sideKey: side, label, tournamentId: String(t.id), note: String(t.name) });
		}
		return;
	}
	await maybeCreateNextTx(tx, String(m.tournament_id), Number(m.t_round), Number(m.t_slot), actor, Number(m.best_of), Number(m.points_to_win));
}

// An award instance into a trophy case: singles winners get a user row,
// teams a team_key row.
export async function giveAwardTx(tx: Tx, actor: Viewer, input: { sideKey: string; label: string; note?: string; defId?: string | null; tournamentId?: string | null }) {
	const isTeam = input.sideKey.includes("+");
	await tx`insert into league_awards (id, user_id, team_key, def_id, label, note, tournament_id, awarded_by)
		values (${newId()}::bigint, ${isTeam ? null : input.sideKey}::bigint, ${isTeam ? input.sideKey : null},
			${input.defId ?? null}::bigint, ${input.label}, ${input.note ?? ""}, ${input.tournamentId ?? null}::bigint, ${actor.id}::bigint)`;
}

// --------------------------------------------------------- read data

async function poolsForMatch(m: any, ladderPos: Map<string, number>, fieldSize: number) {
	const bets = (await sql`select * from league_bets where match_id = ${m.id}::bigint`) as any[];
	const aKey = sideKeyOf(m, "a"), bKey = sideKeyOf(m, "b");
	const winnerBets = bets.filter((b) => !b.prop_key && !b.custom_bet_id);
	const winner = poolSummary(winnerBets, [aKey, bKey]);
	// before any money is in, displayed odds are seeded from the ladder
	if (winner.total === 0 && m.status === "scheduled") {
		const seed = seedOdds(ladderPos.get(aKey) ?? fieldSize - 1, ladderPos.get(bKey) ?? fieldSize - 1, Math.max(2, fieldSize));
		winner.per = [{ side: aKey, cents: 0, odds: seed.a }, { side: bKey, cents: 0, odds: seed.b }];
		winner.seeded = true;
	}
	const props = PROPS.map((def) => ({
		key: def.key, label: def.label(Number(m.best_of)), options: def.options,
		line: def.line ? def.line(Number(m.best_of)) : null,
		pool: poolSummary(bets.filter((b) => b.prop_key === def.key), def.options),
	}));
	const customs = (await sql`select c.*, u.screen_name as creator from league_custom_bets c join users u on u.id = c.creator_id
		where c.match_id = ${m.id}::bigint order by c.id`) as any[];
	return {
		winner,
		props,
		customs: customs.map((c) => ({
			id: String(c.id), question: c.question, labelA: c.label_a, labelB: c.label_b, creator: c.creator,
			status: c.status, winnerOption: c.winner_option, autoKey: c.auto_key,
			pool: poolSummary(bets.filter((b) => String(b.custom_bet_id) === String(c.id)), ["a", "b"]),
		})),
	};
}

async function ladderPositions(): Promise<{ order: string[]; pos: Map<string, number> }> {
	const roster = await rosterRows();
	const results = await finishedResults("singles");
	const order = replayLadder(roster.map((r) => r.id), results.filter((r) => roster.some((p) => p.id === r.winnerKey)).map((r) => ({ winnerKey: r.winnerKey, loserKey: r.winnerKey === r.aKey ? r.bKey : r.aKey })));
	return { order, pos: new Map(order.map((id, i) => [id, i])) };
}

export async function dashboardData(viewer: Viewer) {
	const access = await leagueAccess(viewer);
	const roster = await rosterRows();
	const rosterById = rosterMap(roster);
	const singles = await finishedResults("singles");
	const doubles = await finishedResults("doubles");
	const standings = computeStandings(singles);
	const teamStandings = computeStandings(doubles);
	const { order: ladder, pos } = await ladderPositions();
	const allMatches = (await sql`select * from league_matches order by id desc limit 200`) as any[];
	const users = await collectUsers(allMatches);
	const shape = async (m: any) => shapeMatch(m, users, rosterById);
	const sortStanding = (a: any, b: any) => b.won - a.won || (b.won / Math.max(1, b.played)) - (a.won / Math.max(1, a.played)) || (b.gamesWon - b.gamesLost) - (a.gamesWon - a.gamesLost);
	const standingRow = (key: string) => {
		const s = standings.get(key);
		const u = rosterById.get(key);
		return {
			key, screen_name: u?.screen_name ?? info(users, key).screen_name, name: u?.name ?? "", nickname: u?.nickname ?? "",
			played: s?.played ?? 0, won: s?.won ?? 0, lost: s?.lost ?? 0,
			gamesWon: s?.gamesWon ?? 0, gamesLost: s?.gamesLost ?? 0,
			winPct: s && s.played ? Math.round((s.won / s.played) * 100) : 0,
			streak: s?.streak ?? 0, form: (s?.form ?? []).slice(-5),
			ladderPos: pos.has(key) ? pos.get(key)! + 1 : null,
		};
	};
	const tournaments = (await sql`select * from league_tournaments order by id desc limit 20`) as any[];
	const prizes = (await sql`select p.*, u.screen_name as winner_name from league_prizes p
		left join users u on u.id = p.winner_user_id order by p.id desc limit 30`) as any[];
	const windows = (await sql`select * from league_vote_windows order by id desc limit 10`) as any[];
	const myVotes = windows.length ? (await sql`select window_id::text as w, choice_side from league_votes where voter_id = ${viewer.id}::bigint
		and window_id = any(${sql.array(windows.map((w) => String(w.id)), "INT8")})`) as any[] : [];
	return {
		name: await leagueName(),
		access: { commissioner: access.commissioner, via: access.via, isPlayer: access.isPlayer },
		viewer: { id: viewer.id, screen_name: viewer.screen_name },
		balance: await balanceOf(viewer.id),
		live: await Promise.all(allMatches.filter((m) => m.status === "live").map(shape)),
		upcoming: await Promise.all(allMatches.filter((m) => m.status === "scheduled").sort((x, y) => String(x.scheduled_at ?? "9999").localeCompare(String(y.scheduled_at ?? "9999"))).slice(0, 20).map(shape)),
		recent: await Promise.all(allMatches.filter((m) => m.status === "finished").slice(0, 10).map(shape)),
		standings: roster.map((r) => standingRow(r.id)).sort(sortStanding),
		ladder: ladder.map((id) => standingRow(id)),
		teams: [...teamStandings.values()].map((s) => ({
			key: s.key, players: s.key.split("+").map((id) => ({ id, screen_name: rosterById.get(id)?.screen_name ?? info(users, id).screen_name, nickname: rosterById.get(id)?.nickname ?? "" })),
			played: s.played, won: s.won, lost: s.lost, gamesWon: s.gamesWon, gamesLost: s.gamesLost, streak: s.streak, form: s.form.slice(-5),
		})).sort(sortStanding),
		players: roster.map((r) => ({ ...standingRow(r.id), style: r.style, handicap: Number(r.handicap), joinedAt: r.created_at })),
		tournaments: tournaments.map((t) => ({ id: String(t.id), name: t.name, status: t.status, champion: t.champion_side, entrants: t.entrants ?? [], createdAt: t.created_at })),
		prizes: prizes.map((p) => ({ id: String(p.id), name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), winnerSide: p.winner_side, winnerName: p.winner_name, tournamentId: p.tournament_id ? String(p.tournament_id) : null, matchId: p.match_id ? String(p.match_id) : null, awardedAt: p.awarded_at, createdAt: p.created_at })),
		votes: await Promise.all(windows.map(async (w) => {
			const mine = myVotes.find((v) => v.w === String(w.id));
			const [{ n }] = await sql`select count(*)::int as n from league_votes where window_id = ${w.id}::bigint`;
			let results: any = null;
			if (w.status === "closed") {
				const rows = (await sql`select choice_side, count(*)::int as n from league_votes where window_id = ${w.id}::bigint group by choice_side order by n desc`) as any[];
				results = rows.map((r) => ({ side: r.choice_side, votes: r.n, screen_name: rosterById.get(r.choice_side)?.screen_name ?? r.choice_side }));
			}
			return { id: String(w.id), award: w.award, status: w.status, tournamentId: w.tournament_id ? String(w.tournament_id) : null, totalVotes: n, myChoice: mine?.choice_side ?? null, results };
		})),
	};
}

export async function matchData(viewer: Viewer, matchId: string) {
	const m = await getMatch(matchId);
	const roster = await rosterRows();
	const rosterById = rosterMap(roster);
	const users = await collectUsers([m]);
	const shaped = await shapeMatch(m, users, rosterById);
	const { pos } = await ladderPositions();
	const pools = await poolsForMatch(m, pos, roster.length);
	const results = await finishedResults(m.kind);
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
		access: await leagueAccess(viewer),
		aDetail: sideDetail(shaped.a.key), bDetail: sideDetail(shaped.b.key),
		h2h: { aWins: h2h.k1Wins, bWins: h2h.k2Wins, meetings: h2h.meetings.length, last: h2h.meetings.length ? h2h.meetings[h2h.meetings.length - 1] : null },
		myBets: myBets.map((b) => ({ id: String(b.id), side: b.side, propKey: b.prop_key, customBetId: b.custom_bet_id ? String(b.custom_bet_id) : null, amount: Number(b.amount_cents), status: b.status, payout: Number(b.payout_cents) })),
		prizes: prizes.map((p) => ({ id: String(p.id), name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), winnerSide: p.winner_side, awardedAt: p.awarded_at })),
		thread,
		canScore: await canScore(viewer, m),
	};
}

async function canScore(viewer: Viewer, m: any): Promise<boolean> {
	const a = await leagueAccess(viewer);
	if (a.commissioner) return true;
	if (String(m.created_by) === viewer.id) return true;
	return sidePlayersOf(m, "a").includes(viewer.id) || sidePlayersOf(m, "b").includes(viewer.id);
}

export async function playerData(viewer: Viewer, handle: string) {
	const target = await localAccount(handle);
	const roster = await rosterRows();
	const rosterById = rosterMap(roster);
	const r = rosterById.get(target.id);
	if (!r) throw new LeagueError(`@${target.screen_name} isn't a league player.`);
	const singles = await finishedResults("singles");
	const doubles = await finishedResults("doubles");
	const standings = computeStandings(singles);
	const s = standings.get(target.id);
	const { pos } = await ladderPositions();
	const nem = nemesisOf(singles, target.id);
	const users = await usersByIds([target.id, ...(nem ? [nem.key] : [])]);
	const awards = (await sql`select a.*, d.glyph, d.name as def_name, u.screen_name as giver from league_awards a
		left join league_award_defs d on d.id = a.def_id left join users u on u.id = a.awarded_by
		where a.user_id = ${target.id}::bigint or a.team_key in (select team_key from league_awards where user_id = ${target.id}::bigint)
		order by a.id desc limit 50`) as any[];
	// team awards: any award whose team contains this player
	const teamAwards = (await sql`select a.*, d.glyph, u.screen_name as giver from league_awards a
		left join league_award_defs d on d.id = a.def_id left join users u on u.id = a.awarded_by
		where a.team_key is not null order by a.id desc limit 100`) as any[];
	const trophy = [
		...awards.map((a) => ({ label: a.label, glyph: a.glyph ?? "", note: a.note, giver: a.giver, at: a.created_at, team: a.team_key })),
		...teamAwards.filter((a) => a.team_key.split("+").includes(target.id) && !awards.some((x) => String(x.id) === String(a.id)))
			.map((a) => ({ label: a.label, glyph: a.glyph ?? "", note: a.note, giver: a.giver, at: a.created_at, team: a.team_key })),
	].sort((x, y) => String(y.at).localeCompare(String(x.at)));
	const prizesWon = (await sql`select * from league_prizes where winner_user_id = ${target.id}::bigint
		or (winner_side is not null and winner_side like ${`%${target.id}%`}) order by id desc limit 30`) as any[];
	const bets = (await sql`select * from league_bets where bettor_id = ${target.id}::bigint order by id desc limit 200`) as any[];
	const betStats = bettingStats(bets);
	const partners = doublesPartners(doubles, target.id);
	const partnerUsers = await usersByIds([...partners.keys()]);
	const upcoming = (await sql`select * from league_matches where status in ('scheduled', 'live')
		and (player_a = ${target.id}::bigint or player_b = ${target.id}::bigint
			or team_a @> ${JSON.stringify([target.id])}::jsonb or team_b @> ${JSON.stringify([target.id])}::jsonb)
		order by scheduled_at nulls last, id limit 10`) as any[];
	const matchUsers = await collectUsers(upcoming);
	return {
		player: { id: target.id, screen_name: target.screen_name, name: target.name, nickname: r.nickname, style: r.style, handicap: Number(r.handicap) },
		standing: s ? { played: s.played, won: s.won, lost: s.lost, gamesWon: s.gamesWon, gamesLost: s.gamesLost, winPct: s.played ? Math.round((s.won / s.played) * 100) : 0, streak: s.streak, form: s.form.slice(-5) } : { played: 0, won: 0, lost: 0, gamesWon: 0, gamesLost: 0, winPct: 0, streak: 0, form: [] },
		ladderPos: pos.has(target.id) ? pos.get(target.id)! + 1 : null,
		nemesis: nem ? { screen_name: info(users, nem.key).screen_name, wins: nem.wins } : null,
		doubles: [...partners.entries()].map(([pid, rec]) => ({ partner: info(partnerUsers, pid).screen_name, ...rec })),
		trophyCase: trophy,
		prizesWon: prizesWon.map((p) => ({ name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), at: p.awarded_at })),
		betting: betStats,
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

export async function bettingData(viewer: Viewer) {
	const roster = await rosterRows();
	const rosterById = rosterMap(roster);
	const { pos } = await ladderPositions();
	const open = (await sql`select * from league_matches where status = 'scheduled' order by scheduled_at nulls last, id limit 50`) as any[];
	const users = await collectUsers(open);
	const matches = [];
	for (const m of open) matches.push({ match: await shapeMatch(m, users, rosterById), pools: await poolsForMatch(m, pos, roster.length) });
	const mine = (await sql`select b.*, m.player_a, m.player_b, m.team_a, m.team_b, m.kind, m.status as match_status from league_bets b
		join league_matches m on m.id = b.match_id where b.bettor_id = ${viewer.id}::bigint order by b.id desc limit 100`) as any[];
	const settled = (await sql`select bettor_id::text as id, sum(amount_cents)::bigint as wagered, sum(payout_cents)::bigint as paid,
			max(case when status = 'won' then payout_cents - amount_cents else 0 end)::bigint as best
		from league_bets where status in ('won', 'lost', 'refunded') group by bettor_id`) as any[];
	const bettorUsers = await usersByIds(settled.map((r) => r.id));
	return {
		name: await leagueName(),
		access: await leagueAccess(viewer),
		viewer: { id: viewer.id, screen_name: viewer.screen_name },
		balance: await balanceOf(viewer.id),
		matches,
		myBets: mine.map((b) => ({ id: String(b.id), matchId: String(b.match_id), side: b.side, propKey: b.prop_key, customBetId: b.custom_bet_id ? String(b.custom_bet_id) : null, amount: Number(b.amount_cents), status: b.status, payout: Number(b.payout_cents), matchStatus: b.match_status })),
		myStats: bettingStats(mine),
		leaderboard: settled.map((r) => ({ screen_name: info(bettorUsers, r.id).screen_name, wagered: Number(r.wagered), net: Number(r.paid) - Number(r.wagered), biggestWin: Number(r.best) })).sort((a, b) => b.net - a.net).slice(0, 20),
	};
}

export async function tournamentData(viewer: Viewer, tournamentId: string) {
	if (!idOk(tournamentId)) throw new LeagueError("Choose a tournament.");
	const [t] = await sql`select * from league_tournaments where id = ${tournamentId}::bigint`;
	if (!t) throw new LeagueError("No such tournament.");
	const matches = (await sql`select * from league_matches where tournament_id = ${t.id}::bigint order by t_round, t_slot`) as any[];
	const roster = rosterMap(await rosterRows());
	const users = await collectUsers(matches);
	const prizes = (await sql`select * from league_prizes where tournament_id = ${t.id}::bigint order by id`) as any[];
	return {
		tournament: { id: String(t.id), name: t.name, status: t.status, champion: t.champion_side, entrants: t.entrants ?? [], createdAt: t.created_at },
		access: await leagueAccess(viewer),
		matches: await Promise.all(matches.map((m) => shapeMatch(m, users, roster))),
		prizes: prizes.map((p) => ({ id: String(p.id), name: p.name, description: p.description, amount: p.amount_cents == null ? null : Number(p.amount_cents), winnerSide: p.winner_side, awardedAt: p.awarded_at })),
	};
}

// --------------------------------------------------------- mutations

async function ensurePlayerTx(tx: Tx, userId: string, actorId: string) {
	await tx`insert into league_members (user_id, added_by) values (${userId}::bigint, ${actorId}::bigint) on conflict do nothing`;
	await tx`insert into league_players (user_id) values (${userId}::bigint) on conflict do nothing`;
}

async function resolveSideIds(input: any, kind: "singles" | "doubles", which: "a" | "b"): Promise<string[]> {
	const raw = kind === "doubles" ? input[which === "a" ? "aTeam" : "bTeam"] : [input[which]];
	if (!Array.isArray(raw) || raw.length !== (kind === "doubles" ? 2 : 1)) throw new LeagueError("Give the players by @handle.");
	const ids: string[] = [];
	for (const h of raw) ids.push((await localAccount(h)).id);
	return ids;
}

export async function placeBet(viewer: Viewer, input: any) {
	await needMember(viewer);
	const amount = Number(input.amountCents);
	if (!Number.isSafeInteger(amount) || amount <= 0) throw new LeagueError("The bet is a whole number of cents over $0.");
	return sql.begin(async (tx) => {
		const [m] = await tx`select * from league_matches where id = ${String(input.matchId)}::bigint for update`;
		if (!m) throw new LeagueError("No such match.");
		if (m.status !== "scheduled") throw new LeagueError("Betting closes when the match goes live.");
		let side: string, propKey: string | null = null, customBetId: string | null = null, line: number | null = null;
		if (input.customBetId) {
			const [c] = await tx`select * from league_custom_bets where id = ${String(input.customBetId)}::bigint and match_id = ${m.id}::bigint`;
			if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
			if (input.option !== "a" && input.option !== "b") throw new LeagueError("Pick a side.");
			side = input.option; customBetId = String(c.id);
		} else if (input.propKey) {
			const def = propDef(String(input.propKey));
			if (!def || !def.options.includes(String(input.option))) throw new LeagueError("Pick one of the prop's outcomes.");
			side = String(input.option); propKey = def.key;
			line = def.line ? def.line(Number(m.best_of)) : null;
		} else {
			side = String(input.side ?? "");
			if (side !== sideKeyOf(m, "a") && side !== sideKeyOf(m, "b")) throw new LeagueError("Pick one of the two sides.");
		}
		await debitWallet(tx, viewer.id, amount, "this bet");
		const id = newId();
		await tx`insert into league_bets (id, match_id, bettor_id, side, prop_key, custom_bet_id, line, amount_cents)
			values (${id}::bigint, ${m.id}::bigint, ${viewer.id}::bigint, ${side}, ${propKey}, ${customBetId}::bigint, ${line}, ${amount})`;
		return { id, balance: await balanceOf(viewer.id) };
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

const comm = (viewer: Viewer | null) => needCommissioner(viewer);
const member = (viewer: Viewer | null) => needMember(viewer);

export async function sportsApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	return dispatch(req, viewer, action, {
		data: async () => { await member(viewer); return dashboardData(viewer!); },
		match: async (b) => { await member(viewer); return matchData(viewer!, String(b.id)); },
		player: async (b) => { await member(viewer); return playerData(viewer!, String(b.handle ?? "")); },
		tournament: async (b) => { await member(viewer); return tournamentData(viewer!, String(b.id)); },
		saveProfile: async (b) => {
			await member(viewer);
			const nickname = String(b.nickname ?? "").trim().slice(0, 30);
			const style = String(b.style ?? "").trim().slice(0, 140);
			const [r] = await sql`update league_players set nickname = ${nickname}, style = ${style} where user_id = ${viewer!.id}::bigint returning user_id`;
			if (!r) throw new LeagueError("Only league players have a profile to edit.");
			return { ok: true };
		},
		// ---- scoring: the commissioner, the match's creator, or a player in it
		report: async (b) => {
			await member(viewer);
			const m = await getMatch(String(b.id));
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
			await member(viewer);
			const m = await getMatch(String(b.id));
			if (!(await canScore(viewer!, m))) throw new LeagueError("Only the league, or a player in this match, can keep score.");
			if (m.status !== "scheduled") throw new LeagueError("That match isn't waiting to start.");
			await sql`update league_matches set status = 'live', live_a = ${Number(m.handicap_a)}, live_b = ${Number(m.handicap_b)} where id = ${m.id}::bigint`;
			return { ok: true };
		},
		scorePoint: async (b) => {
			await member(viewer);
			const m = await getMatch(String(b.id));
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
			await member(viewer);
			const m = await getMatch(String(b.id));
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
			await member(viewer);
			const [w] = await sql`select * from league_vote_windows where id = ${String(b.windowId)}::bigint and status = 'open'`;
			if (!w) throw new LeagueError("That vote isn't open.");
			const choice = String(b.choice ?? "");
			const [p] = await sql`select user_id from league_players where user_id = ${choice}::bigint`;
			if (!p) throw new LeagueError("Vote for a league player.");
			await sql`insert into league_votes (window_id, voter_id, choice_side) values (${w.id}::bigint, ${viewer!.id}::bigint, ${choice})
				on conflict (window_id, voter_id) do update set choice_side = excluded.choice_side`;
			return { ok: true };
		},
		// ---- league-only creation and management (the commissioner)
		rename: async (b) => {
			await comm(viewer);
			const name = String(b.name ?? "").trim().slice(0, 80);
			if (!name) throw new LeagueError("Give the league a name.");
			await sql`insert into league_meta (id, name) values (1, ${name}) on conflict (id) do update set name = excluded.name, updated_at = now()`;
			return { ok: true };
		},
		memberAdd: async (b) => {
			await comm(viewer);
			const u = await localAccount(b.handle);
			await sql`insert into league_members (user_id, added_by) values (${u.id}::bigint, ${viewer!.id}::bigint) on conflict do nothing`;
			await audit(viewer!, "league_member_add", u.id, { handle: u.screen_name });
			return { ok: true };
		},
		memberRemove: async (b) => {
			await comm(viewer);
			const u = await localAccount(b.handle);
			await sql.begin(async (tx) => {
				await tx`delete from league_players where user_id = ${u.id}::bigint`;
				await tx`delete from league_members where user_id = ${u.id}::bigint`;
			});
			await audit(viewer!, "league_member_remove", u.id, { handle: u.screen_name });
			return { ok: true };
		},
		playerAdd: async (b) => {
			await comm(viewer);
			const u = await localAccount(b.handle);
			await sql.begin(async (tx) => ensurePlayerTx(tx, u.id, viewer!.id));
			await audit(viewer!, "league_player_add", u.id, { handle: u.screen_name });
			return { ok: true };
		},
		playerRemove: async (b) => {
			await comm(viewer);
			const u = await localAccount(b.handle);
			await sql`delete from league_players where user_id = ${u.id}::bigint`;
			return { ok: true };
		},
		setHandicap: async (b) => {
			await comm(viewer);
			const u = await localAccount(b.handle);
			const h = Number(b.handicap);
			if (!Number.isInteger(h) || h < 0 || h > 10) throw new LeagueError("A handicap is 0 to 10 points.");
			await sql.begin(async (tx) => {
				await ensurePlayerTx(tx, u.id, viewer!.id);
				await tx`update league_players set handicap = ${h} where user_id = ${u.id}::bigint`;
			});
			return { ok: true };
		},
		createMatch: async (b) => {
			await comm(viewer);
			const kind = b.kind === "doubles" ? "doubles" : "singles";
			const aIds = await resolveSideIds(b, kind, "a");
			const bIds = await resolveSideIds(b, kind, "b");
			if (aIds.some((id) => bIds.includes(id))) throw new LeagueError("A player can't be on both sides.");
			const out = await sql.begin(async (tx) => {
				for (const id of [...aIds, ...bIds]) await ensurePlayerTx(tx, id, viewer!.id);
				return createMatchTx(tx, viewer!, {
					kind, aIds, bIds,
					scheduledAt: b.scheduledAt ? String(b.scheduledAt) : null,
					bestOf: Number(b.bestOf) || 5, pointsToWin: Number(b.pointsToWin) || 11,
					handicapA: b.handicapA == null ? undefined : Number(b.handicapA),
					handicapB: b.handicapB == null ? undefined : Number(b.handicapB),
				});
			});
			await audit(viewer!, "league_match_create", String(out.id), { kind });
			return { id: String(out.id) };
		},
		cancelMatch: async (b) => {
			await comm(viewer);
			const m = await getMatch(String(b.id));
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
			await comm(viewer);
			const m = await getMatch(String(b.id));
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
			await comm(viewer);
			const out = await createTournament(viewer!, b);
			await audit(viewer!, "league_tournament_create", out.id, { name: b.name });
			return out;
		},
		closeTournament: async (b) => {
			await comm(viewer);
			const [t] = await sql`select id from league_tournaments where id = ${String(b.id)}::bigint and status in ('open', 'finished')`;
			if (!t) throw new LeagueError("No open tournament by that id.");
			await sql`update league_tournaments set status = 'closed' where id = ${t.id}::bigint`;
			return { ok: true };
		},
		awardDefCreate: async (b) => {
			await comm(viewer);
			const name = String(b.name ?? "").trim().slice(0, 60);
			if (!name) throw new LeagueError("Give the award a name.");
			const id = newId();
			await sql`insert into league_award_defs (id, creator_id, name, description, glyph)
				values (${id}::bigint, ${viewer!.id}::bigint, ${name}, ${String(b.description ?? "").slice(0, 300)}, ${String(b.glyph ?? "").slice(0, 8)})`;
			return { id };
		},
		awardGive: async (b) => {
			const access = await comm(viewer);
			const side = String(b.side ?? "");
			if (!side) throw new LeagueError("Choose who gets it.");
			let label = String(b.label ?? "").trim().slice(0, 60), defId: string | null = null, glyphDef: any = null;
			if (b.defId) {
				const [def] = await sql`select * from league_award_defs where id = ${String(b.defId)}::bigint`;
				if (!def) throw new LeagueError("No such award.");
				glyphDef = def; defId = String(def.id); label = def.name;
				if (!canGiveAward({ commissioner: access.commissioner, actorId: viewer!.id, defCreatorId: String(def.creator_id) }))
					throw new LeagueError("Only the league can give awards.");
			}
			if (!label) throw new LeagueError("Name the award.");
			await sql.begin(async (tx) => giveAwardTx(tx, viewer!, { sideKey: side, label, note: String(b.note ?? "").slice(0, 200), defId }));
			void glyphDef;
			await audit(viewer!, "league_award_give", side, { label });
			return { ok: true };
		},
		awardDefs: async () => {
			await member(viewer);
			const defs = (await sql`select d.*, u.screen_name as creator from league_award_defs d join users u on u.id = d.creator_id order by d.id`) as any[];
			return { defs: defs.map((d) => ({ id: String(d.id), name: d.name, description: d.description, glyph: d.glyph, creator: d.creator })) };
		},
		prizeCreate: async (b) => {
			await comm(viewer);
			const name = String(b.name ?? "").trim().slice(0, 120);
			if (!name) throw new LeagueError("Give the prize a name.");
			const tournamentId = b.tournamentId ? String(b.tournamentId) : null;
			const matchId = b.matchId ? String(b.matchId) : null;
			if (!tournamentId && !matchId) throw new LeagueError("Attach the prize to a tournament or a match.");
			const amount = b.amountCents == null || b.amountCents === "" ? null : Number(b.amountCents);
			if (amount != null && (!Number.isSafeInteger(amount) || amount <= 0)) throw new LeagueError("An Equicoin prize is a whole number of cents over $0.");
			const id = newId();
			await sql`insert into league_prizes (id, tournament_id, match_id, name, description, amount_cents, created_by)
				values (${id}::bigint, ${tournamentId}::bigint, ${matchId}::bigint, ${name}, ${String(b.description ?? "").slice(0, 500)}, ${amount}, ${viewer!.id}::bigint)`;
			await audit(viewer!, "league_prize_create", id, { name });
			return { id };
		},
		prizeAward: async (b) => {
			await comm(viewer);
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
		customBetCreate: async (b) => {
			await comm(viewer);
			const m = await getMatch(String(b.matchId));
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
				values (${id}::bigint, ${m.id}::bigint, ${viewer!.id}::bigint, ${question}, ${labelA}, ${labelB}, ${auto?.key ?? null}, ${JSON.stringify(params)}::text::jsonb)`;
			return { id };
		},
		customBetSettle: async (b) => {
			await comm(viewer);
			if (b.option !== "a" && b.option !== "b") throw new LeagueError("Pick the winning side.");
			await sql.begin(async (tx) => {
				const [c] = await tx`select * from league_custom_bets where id = ${String(b.id)}::bigint for update`;
				if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
				const [m] = await tx`select status from league_matches where id = ${c.match_id}::bigint`;
				if (m?.status !== "finished") throw new LeagueError("The match hasn't finished yet.");
				const bets = (await tx`select * from league_bets where custom_bet_id = ${c.id}::bigint and status = 'open' for update`) as any[];
				await applyOutcomes(tx, bets, poolPayouts(bets.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) })), b.option));
				await tx`update league_custom_bets set status = 'settled', winner_option = ${b.option}, settled_at = now() where id = ${c.id}::bigint`;
			});
			await audit(viewer!, "league_custom_bet_settle", String(b.id), { option: b.option });
			return { ok: true };
		},
		customBetVoid: async (b) => {
			await comm(viewer);
			await sql.begin(async (tx) => {
				const [c] = await tx`select * from league_custom_bets where id = ${String(b.id)}::bigint for update`;
				if (!c || c.status !== "open") throw new LeagueError("That market isn't open.");
				const bets = (await tx`select * from league_bets where custom_bet_id = ${c.id}::bigint and status = 'open' for update`) as any[];
				await applyOutcomes(tx, bets, refundOutcomes(bets.map((x) => ({ id: String(x.id), side: String(x.side), amount: Number(x.amount_cents) }))));
				await tx`update league_custom_bets set status = 'void', settled_at = now() where id = ${c.id}::bigint`;
			});
			await audit(viewer!, "league_custom_bet_void", String(b.id), {});
			return { ok: true };
		},
		voteOpen: async (b) => {
			await comm(viewer);
			if (b.award !== "mvp" && b.award !== "trash_talk") throw new LeagueError("Awards to vote on: mvp, trash_talk.");
			const id = newId();
			await sql`insert into league_vote_windows (id, award, tournament_id, opened_by)
				values (${id}::bigint, ${b.award}, ${b.tournamentId ? String(b.tournamentId) : null}::bigint, ${viewer!.id}::bigint)`;
			return { id };
		},
		voteClose: async (b) => {
			await comm(viewer);
			let winner: string | null = null;
			await sql.begin(async (tx) => {
				const [w] = await tx`select * from league_vote_windows where id = ${String(b.id)}::bigint for update`;
				if (!w || w.status !== "open") throw new LeagueError("That vote isn't open.");
				const rows = (await tx`select choice_side, count(*)::int as n, min(created_at) as first from league_votes
					where window_id = ${w.id}::bigint group by choice_side`) as any[];
				rows.sort((x, y) => y.n - x.n || String(x.first).localeCompare(String(y.first)) || String(x.choice_side).localeCompare(String(y.choice_side)));
				winner = rows[0]?.choice_side ?? null;
				await tx`update league_vote_windows set status = 'closed', closed_at = now() where id = ${w.id}::bigint`;
				if (winner) await giveAwardTx(tx, viewer!, { sideKey: winner, label: w.award === "mvp" ? "MVP" : "Best Trash Talk", tournamentId: w.tournament_id ? String(w.tournament_id) : null, note: "Voted by the league" });
			});
			await audit(viewer!, "league_vote_close", String(b.id), { winner });
			return { ok: true, winner };
		},
	});
}

export async function bettingApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	return dispatch(req, viewer, action, {
		data: async () => { await member(viewer); return bettingData(viewer!); },
		placeBet: async (b) => placeBet(viewer!, b),
	});
}

// -------------------------------------------------------------- pages

const escHtml = (s: string) => s.replace(/[&<>"'\\]/g, "");

export async function leaguePage(req: Request, viewer: Viewer | null, file: string, title: string): Promise<Response> {
	const name = escHtml(settings().instance_name);
	const shell = (inner: string) => new Response(
		`<!doctype html><meta charset="utf-8"><title>${title} · ${name}</title><body style="margin:0;background:#000;color:#e7e9ea;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh"><main style="width:min(420px,92vw)"><h1 style="font-size:24px">${title}</h1>${inner}</main>`,
		{ headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
	);
	if (!viewer) return shell(`<p>Sign in to see the league.</p><p><a style="color:#1d9bf0" href="/i/flow/login">Sign in</a></p>`);
	const access = await leagueAccess(viewer);
	if (!access.allowed) return shell(`<p>🏓 This league is private. If you're family, ask the commissioner to add your account to the league list.</p>`);
	const html = (await Bun.file(new URL(`./${file}`, import.meta.url)).text()).replaceAll("{{instance}}", () => name);
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
