// The league pots build (Dec 14) against a disposable database: the
// commissioner opening line, pot seeding, the unlimited-money flag,
// the escrow account and its invariant, bet holds in the money
// history, voided-event vanishing, creator/admin event deletion, and
// cash out. Run by hand:
//   DATABASE_URL=postgres://postgres@localhost:55433/cluck_pots_test \
//     bun scripts/test-league-pots-db.ts
// The database name must contain "test" — the script refuses anything
// else, like the other database suites.
import assert from "node:assert/strict";
import { sql, migrate } from "../src/db";
import { newId } from "../src/ids";
import { adminApi } from "../src/admin";
import { betTransferStates, bettingApi, bettingData, controlsData, matchData, placeBet, placeEventBet, sportsApi } from "../src/league";
import { escrowAccountId } from "../src/money";

const database = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(database.hostname) && /test/.test(database.pathname), "Use a disposable local test database.");

let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok ${checks} - ${name}`); };

const viewer = (id: string, screen_name: string, role: string | null) => ({ id, screen_name, name: screen_name, role, csrf: `tok-${id}` }) as any;
const call = async (api: any, v: any, action: string, body: any) => {
	const res = await api(new Request(`http://test/${action}`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": v.csrf }, body: JSON.stringify(body) }), v, action);
	return { status: res.status, body: await res.json() };
};
const acall = async (v: any, action: string, body: any) => {
	const res = await adminApi(new Request(`http://test/${action}`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": v.csrf }, body: JSON.stringify(body) }), action, v);
	return { status: res.status, body: await res.json() };
};

await migrate();

const [adminId, dfppId, op2Id, p1Id, p2Id, b1Id, b2Id] = [newId(), newId(), newId(), newId(), newId(), newId(), newId()];
for (const [id, name, role] of [[adminId, "commish", "admin"], [dfppId, "DFPP", "league"], [op2Id, "op2", "league"], [p1Id, "playerone", null], [p2Id, "playertwo", null], [b1Id, "bettor1", null], [b2Id, "bettor2", null]] as const)
	await sql`insert into users (id, screen_name, name, password_hash, role) values (${id}::bigint, ${name}, ${name}, '!', ${role})`;
const admin = viewer(adminId, "commish", "admin");
const dfpp = viewer(dfppId, "DFPP", "league");
const op2 = viewer(op2Id, "op2", "league");
const bettor1 = viewer(b1Id, "bettor1", null);
const bettor2 = viewer(b2Id, "bettor2", null);

const leagueId = newId();
await sql`insert into leagues (id, name) values (${leagueId}::bigint, 'Pots League')`;
for (const uid of [p1Id, p2Id, b1Id, b2Id, dfppId, op2Id])
	await sql`insert into league_members (league_id, user_id, added_by) values (${leagueId}::bigint, ${uid}::bigint, ${adminId}::bigint)`;
for (const uid of [p1Id, p2Id])
	await sql`insert into league_players (league_id, user_id) values (${leagueId}::bigint, ${uid}::bigint)`;
// DFPP is the league's first operator (so it is also the cash-out
// house: no @money feed account exists in this harness)
await sql`insert into league_operators (league_id, user_id, added_by) values (${leagueId}::bigint, ${dfppId}::bigint, ${adminId}::bigint), (${leagueId}::bigint, ${op2Id}::bigint, ${adminId}::bigint)`;
for (const [uid, cents] of [[b1Id, 10000], [b2Id, 10000], [dfppId, 5000], [adminId, 5000], [op2Id, 100]] as const)
	await sql`insert into money_wallets (user_id, balance_cents) values (${uid}::bigint, ${cents})`;

const bal = async (id: string) => Number((await sql`select balance_cents::bigint as b from money_wallets where user_id = ${id}::bigint`)[0]?.b ?? 0);
const escrowBal = async () => { const id = await escrowAccountId(); return id ? bal(id) : 0; };
const liveHolds = async () => Number((await sql`select (select coalesce(sum(amount_cents), 0) from league_bets where status = 'open') + (select coalesce(sum(amount_cents), 0) from league_market_seeds where status = 'active') as n`)[0].n);
const reconciled = async (name: string) => { assert.equal(await escrowBal(), await liveHolds()); ok(name); };
const statesFor = async (uid: string) => {
	const rows = await sql`select id::text from money_transfers where sender_id = ${uid}::bigint or recipient_id = ${uid}::bigint`;
	return [...(await betTransferStates(rows.map((r: any) => r.id))).values()];
};
const betState = async (betId: string) => {
	const [t] = await sql`select id::text from money_transfers where idem = ${"bet:" + betId}`;
	return t ? (await betTransferStates([t.id])).get(t.id)?.state : undefined;
};
const makeMatch = async (extra: any = {}) => {
	const r = await call(sportsApi, admin, "createMatch", { leagueId, a: "playerone", b: "playertwo", ...extra });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	return { id: r.body.id };
};
const makeEvent = async (by: any, question: string) => {
	const r = await call(bettingApi, by, "eventCreate", { leagueId, question, outcomes: ["Yes", "No"] });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	const opened = await call(bettingApi, by, "eventOpen", { eventId: r.body.id });
	assert.equal(opened.status, 200, JSON.stringify(opened.body));
	return { id: r.body.id };
};

// ---- the DFPP unlimited-money grant: applied once by the schema
// step, never re-applied over an admin's later toggle
{
	await sql`delete from schema_steps where name = 'dfpp_unlimited_money'`;
	await migrate();
	assert.equal((await sql`select unlimited_money from users where id = ${dfppId}::bigint`)[0].unlimited_money, true);
	ok("the schema step flags @DFPP unlimited on first run");
	await sql`update users set unlimited_money = false where id = ${dfppId}::bigint`;
	await migrate();
	assert.equal((await sql`select unlimited_money from users where id = ${dfppId}::bigint`)[0].unlimited_money, false);
	ok("re-running migrations does not re-apply the grant over a toggle-off");
	const r = await acall(admin, "setUnlimitedMoney", { id: dfppId, enabled: true });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal((await sql`select unlimited_money from users where id = ${dfppId}::bigint`)[0].unlimited_money, true);
	const [log] = await sql`select count(*)::int as n from audit_log where action = 'set_unlimited_money' and target = ${dfppId}`;
	assert.equal(log.n, 1);
	ok("the admin console toggles the flag, and the change is audited");
}

// ---- 1. the opening-line override
{
	const m = await makeMatch({ lineA: 60, lineB: 40 });
	const d: any = await matchData(admin, String(m.id));
	assert.deepEqual(d.pools.winner.per.map((p: any) => p.pct), [60, 40]);
	assert.deepEqual(d.pools.winner.per.map((p: any) => p.odds), [100 / 60, 2.5]);
	assert.equal(d.pools.winner.seeded, true);
	ok("a match created with a line shows that line, with odds from the same split");
	const bad = await call(sportsApi, admin, "createMatch", { leagueId, a: "playerone", b: "playertwo", lineA: 60, lineB: 30 });
	assert.equal(bad.status, 400);
	ok("a line that doesn't sum to 100 is refused at creation");
	const set = await call(bettingApi, dfpp, "matchLine", { matchId: String(m.id), lineA: 70, lineB: 30 });
	assert.equal(set.status, 200, JSON.stringify(set.body));
	assert.deepEqual(((await matchData(admin, String(m.id))) as any).pools.winner.per.map((p: any) => p.pct), [70, 30]);
	ok("a commissioner can change the line from League controls while the match is scheduled");
	const cleared = await call(bettingApi, dfpp, "matchLine", { matchId: String(m.id), clear: true });
	assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
	assert.deepEqual(((await matchData(admin, String(m.id))) as any).pools.winner.per.map((p: any) => p.pct), [67, 33]);
	ok("clearing the line falls back to the ladder split (67/33 for a fresh two-player ladder)");
	await placeBet(bettor1, { matchId: String(m.id), side: p1Id, amountCents: 100 });
	const late = await call(bettingApi, dfpp, "matchLine", { matchId: String(m.id), lineA: 50, lineB: 50 });
	assert.equal(late.status, 400);
	assert.match(late.body.error, /Bets are already in/);
	ok("once a bet lands, the line is locked — the pool takes over");
	await reconciled("escrow holds exactly the one open stake");
}

// ---- 2. seeding a match winner market, settled with the seed in the split
{
	const m = await makeMatch();
	const seeded = await call(bettingApi, dfpp, "marketSeed", { matchId: String(m.id), marketKey: "winner", amountCents: 20000 });
	assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
	assert.equal(await bal(dfppId), 5000);
	ok("an unlimited account seeds $200 from a $50 balance and is never debited");
	await reconciled("escrow holds the active seed");
	const b1Before = await bal(b1Id), b2Before = await bal(b2Id);
	await placeBet(bettor1, { matchId: String(m.id), side: p1Id, amountCents: 300 });
	await placeBet(bettor2, { matchId: String(m.id), side: p2Id, amountCents: 100 });
	assert.equal(await bal(b1Id), b1Before - 300);
	const d: any = await matchData(admin, String(m.id));
	assert.equal(d.pools.winner.total, 20400);
	assert.equal(d.pools.winner.houseCents, 20000);
	ok("the displayed pool total includes the seed; stakes left each wallet exactly once");
	const open = (await statesFor(b1Id)).find((s) => s.kind === "bet");
	assert.equal(open?.state, "open");
	ok("the stake shows in the money history as a live HOLD");
	await reconciled("escrow holds seed + both stakes");
	const rep = await call(sportsApi, admin, "report", { id: String(m.id), games: [[11, 5], [11, 5], [11, 5]] });
	assert.equal(rep.status, 200, JSON.stringify(rep.body));
	assert.equal(await bal(b1Id), b1Before - 300 + 20400);
	assert.equal(await bal(b2Id), b2Before - 100);
	const [seed] = await sql`select status from league_market_seeds where match_id = ${m.id}::bigint`;
	assert.equal(seed.status, "paid");
	const states = await statesFor(b1Id);
	const [wonBet] = await sql`select id::text from league_bets where match_id = ${m.id}::bigint and bettor_id = ${b1Id}::bigint`;
	const [lostBet] = await sql`select id::text from league_bets where match_id = ${m.id}::bigint and bettor_id = ${b2Id}::bigint`;
	assert.equal(await betState(wonBet.id), "won");
	assert.ok(states.some((s) => s.kind === "payout"));
	assert.equal(await betState(lostBet.id), "lost");
	ok("settlement pays the winner stakes + seed pro-rata; history resolves hold → won / lost with a payout entry");
	await reconciled("escrow is empty again after settlement");
}

// ---- 3. a seed with no winning backers returns; a void returns seed + stakes
{
	const ev = await makeEvent(dfpp, "Will it rain tomorrow?");
	const b1Before = await bal(b1Id), dfppBefore = await bal(dfppId);
	await call(bettingApi, dfpp, "marketSeed", { eventId: ev.id, amountCents: 4000 });
	await placeEventBet(bettor1, { eventId: ev.id, outcome: "yes", amountCents: 1000 });
	const settled = await call(bettingApi, dfpp, "eventSettle", { eventId: ev.id, outcome: "no" });
	assert.equal(settled.status, 200, JSON.stringify(settled.body));
	assert.equal(await bal(b1Id), b1Before);
	assert.equal(await bal(dfppId), dfppBefore + 4000);
	const [seed] = await sql`select status from league_market_seeds where event_id = ${ev.id}::bigint`;
	assert.equal(seed.status, "returned");
	ok("nobody backed the winner: stakes refund and the seed returns to the seeder");
	await reconciled("escrow reconciles after the no-backer settlement");

	const ev2 = await makeEvent(admin, "Will the gym be free?");
	const adminBefore = await bal(adminId), b2Before = await bal(b2Id);
	await call(bettingApi, admin, "marketSeed", { eventId: ev2.id, amountCents: 2000 });
	assert.equal(await bal(adminId), adminBefore - 2000);
	await placeEventBet(bettor2, { eventId: ev2.id, outcome: "yes", amountCents: 500 });
	await call(bettingApi, admin, "eventVoid", { eventId: ev2.id });
	assert.equal(await bal(adminId), adminBefore);
	assert.equal(await bal(b2Id), b2Before);
	ok("a normal account's seed is debited at seeding and returned in full on void, stakes alongside");
	await reconciled("escrow reconciles after the void");

	const m = await makeMatch();
	const aBefore = await bal(adminId), bbBefore = await bal(b1Id);
	await call(bettingApi, admin, "marketSeed", { matchId: String(m.id), marketKey: "prop:decider", amountCents: 1500 });
	await placeBet(bettor1, { matchId: String(m.id), propKey: "decider", option: "yes", amountCents: 500 });
	await call(bettingApi, admin, "marketVoid", { matchId: String(m.id), marketKey: "prop:decider" });
	assert.equal(await bal(adminId), aBefore);
	assert.equal(await bal(b1Id), bbBefore);
	ok("voiding a prop market returns its seed and its stakes");
	const closed = await call(bettingApi, admin, "marketClose", { matchId: String(m.id), marketKey: "winner" });
	assert.equal(closed.status, 200, JSON.stringify(closed.body));
	const lateSeed = await call(bettingApi, admin, "marketSeed", { matchId: String(m.id), marketKey: "winner", amountCents: 500 });
	assert.equal(lateSeed.status, 400);
	ok("seeding a closed market is refused");
}

// ---- 4. insufficient balance refuses; the flag decides
{
	const m = await makeMatch();
	const escBefore = await escrowBal();
	const poor = await call(bettingApi, op2, "marketSeed", { matchId: String(m.id), marketKey: "prop:sweep", amountCents: 500 });
	assert.equal(poor.status, 400);
	assert.equal(await bal(op2Id), 100);
	assert.equal(await escrowBal(), escBefore);
	const [n] = await sql`select count(*)::int as n from league_market_seeds where match_id = ${m.id}::bigint`;
	assert.equal(n.n, 0);
	ok("an unflagged account seeding beyond its balance is refused and nothing moves");
	await acall(admin, "setUnlimitedMoney", { id: op2Id, enabled: true });
	const rich = await call(bettingApi, op2, "marketSeed", { matchId: String(m.id), marketKey: "prop:sweep", amountCents: 500 });
	assert.equal(rich.status, 200, JSON.stringify(rich.body));
	assert.equal(await bal(op2Id), 100);
	ok("the same account, flagged, seeds beyond its balance and keeps it");
	await acall(admin, "setUnlimitedMoney", { id: op2Id, enabled: false });
	const poorAgain = await call(bettingApi, op2, "marketSeed", { matchId: String(m.id), marketKey: "prop:sweep", amountCents: 500 });
	assert.equal(poorAgain.status, 400);
	ok("unflagging restores the refusal — the toggle persists and takes effect");
	await reconciled("escrow reconciles with the flagged seed live");
	// tidy the live seed away so later absolute checks stay simple
	await call(bettingApi, admin, "marketVoid", { matchId: String(m.id), marketKey: "prop:sweep" });
	await reconciled("escrow reconciles after the tidy-up void");
}

// ---- 5. voided events linger an hour in the payloads, then vanish
{
	const ev = await makeEvent(dfpp, "One-hour wonder?");
	await placeEventBet(bettor1, { eventId: ev.id, outcome: "yes", amountCents: 100 });
	await call(bettingApi, dfpp, "eventVoid", { eventId: ev.id });
	const seen = async (v: any) => ((await bettingData(v, leagueId)) as any).events.some((e: any) => e.id === ev.id);
	assert.equal(await seen(bettor1), true);
	await sql`update league_events set voided_at = now() - interval '59 minutes' where id = ${ev.id}::bigint`;
	assert.equal(await seen(bettor1), true);
	await sql`update league_events set voided_at = now() - interval '61 minutes' where id = ${ev.id}::bigint`;
	assert.equal(await seen(bettor1), false);
	const c: any = await controlsData(admin, leagueId);
	assert.ok(c.events.some((e: any) => e.id === ev.id));
	ok("a voided event shows at void+59min, is gone from betting at +61min, and stays in League controls");
}

// ---- 6. creator-or-admin event deletion
{
	const own = await makeEvent(dfpp, "Delete me (setup counts too)?");
	const del = await call(bettingApi, dfpp, "eventDelete", { eventId: own.id });
	assert.equal(del.status, 200, JSON.stringify(del.body));
	assert.equal((await sql`select count(*)::int as n from league_events where id = ${own.id}::bigint`)[0].n, 0);
	ok("the creator deletes their own event");

	const other = await makeEvent(dfpp, "Not yours to delete?");
	const refused = await call(bettingApi, op2, "eventDelete", { eventId: other.id });
	assert.equal(refused.status, 400);
	assert.match(refused.body.error, /creator or an admin/);
	const byAdmin = await call(bettingApi, admin, "eventDelete", { eventId: other.id });
	assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.body));
	ok("a fellow operator who didn't create the event is refused; an admin can delete it");

	const staked = await makeEvent(dfpp, "Delete with money on?");
	const aBefore = await bal(adminId), b1Before = await bal(b1Id);
	await call(bettingApi, admin, "marketSeed", { eventId: staked.id, amountCents: 300 });
	await placeEventBet(bettor1, { eventId: staked.id, outcome: "yes", amountCents: 700 });
	const gone = await call(bettingApi, dfpp, "eventDelete", { eventId: staked.id });
	assert.equal(gone.status, 200, JSON.stringify(gone.body));
	assert.equal(await bal(b1Id), b1Before);
	assert.equal(await bal(adminId), aBefore);
	assert.equal((await sql`select count(*)::int as n from league_events where id = ${staked.id}::bigint`)[0].n, 0);
	ok("deleting an open event refunds every stake and returns the seed before it goes");
	await reconciled("escrow reconciles after the staked deletion");

	const done = await makeEvent(dfpp, "Settled, then deleted?");
	await placeEventBet(bettor2, { eventId: done.id, outcome: "yes", amountCents: 200 });
	await placeEventBet(bettor1, { eventId: done.id, outcome: "no", amountCents: 200 });
	await call(bettingApi, dfpp, "eventSettle", { eventId: done.id, outcome: "yes" });
	const delDone = await call(bettingApi, dfpp, "eventDelete", { eventId: done.id });
	assert.equal(delDone.status, 200, JSON.stringify(delDone.body));
	ok("a settled event deletes cleanly — its money was already resolved");
}

// ---- 7. cash out: the league buys the ticket
{
	const m = await makeMatch({ lineA: 25, lineB: 75 });
	await placeBet(bettor1, { matchId: String(m.id), side: p1Id, amountCents: 1000 });
	const [first] = await sql`select entry_pct from league_bets where match_id = ${m.id}::bigint and bettor_id = ${b1Id}::bigint`;
	assert.equal(Number(first.entry_pct), 25);
	await placeBet(bettor2, { matchId: String(m.id), side: p2Id, amountCents: 1000 });
	await placeBet(bettor1, { matchId: String(m.id), side: p1Id, amountCents: 1000 });
	const [second] = await sql`select entry_pct from league_bets where match_id = ${m.id}::bigint and bettor_id = ${b1Id}::bigint order by id desc limit 1`;
	assert.equal(Number(second.entry_pct), 50);
	ok("each bet snapshots the market's implied % for its side at placement");
	const d: any = await matchData(bettor1, String(m.id));
	const pos = d.positions.winner.positions.find((p: any) => p.side === p1Id);
	assert.equal(pos.staked, 2000);
	assert.equal(pos.entryPct, 37.5);
	assert.equal(pos.cashOut, 3000);
	assert.equal(pos.pnl, 1000);
	ok("your position: blended entry 37.5%, current 67%, cash-out capped at the 3000¢ win payout, +1000¢");
	const b1Before = await bal(b1Id);
	const out = await call(bettingApi, bettor1, "cashOut", { matchId: String(m.id), marketKey: "winner", side: p1Id });
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.equal(out.body.price, 3000);
	assert.equal(await bal(b1Id), b1Before + 3000);
	const owned = await sql`select bettor_id::text as owner, cashed_out_from::text as from, coalesce(sum(cash_out_cents), 0)::bigint as paid from league_bets where match_id = ${m.id}::bigint and cashed_out_from = ${b1Id}::bigint group by 1, 2`;
	assert.equal(owned.length, 1);
	assert.equal(owned[0].owner, dfppId);
	assert.equal(Number(owned[0].paid), 3000);
	const co = (await statesFor(b1Id)).find((s) => s.kind === "cashout");
	assert.equal(co?.stake, 2000);
	ok("cash out credits the bettor once, moves the tickets to the house (the league's first operator), and history shows it against the stake");
	await reconciled("escrow still holds every stake — only ownership moved");
	const dfppBefore = await bal(dfppId);
	await call(sportsApi, admin, "report", { id: String(m.id), games: [[11, 5], [11, 5], [11, 5]] });
	assert.equal(await bal(dfppId), dfppBefore + 3000);
	ok("when the cashed side wins, settlement pays the house, not the bettor who sold");
	await reconciled("escrow reconciles after the cashed ticket settles");

	const late = await makeMatch();
	await placeBet(bettor1, { matchId: String(late.id), side: p1Id, amountCents: 100 });
	await call(bettingApi, admin, "marketClose", { matchId: String(late.id), marketKey: "winner" });
	const refused = await call(bettingApi, bettor1, "cashOut", { matchId: String(late.id), marketKey: "winner", side: p1Id });
	assert.equal(refused.status, 400);
	ok("cash out is refused once betting has closed");

	const gone = await makeMatch();
	await placeBet(bettor2, { matchId: String(gone.id), side: p1Id, amountCents: 800 });
	const sold = await call(bettingApi, bettor2, "cashOut", { matchId: String(gone.id), marketKey: "winner", side: p1Id });
	assert.equal(sold.status, 200, JSON.stringify(sold.body));
	const b2Before = await bal(b2Id), dfppBefore2 = await bal(dfppId);
	await call(sportsApi, admin, "cancelMatch", { id: String(gone.id) });
	assert.equal(await bal(b2Id), b2Before);
	assert.equal(await bal(dfppId), dfppBefore2 + 800);
	ok("a void after cash out refunds the ticket's CURRENT owner — the house");
	await reconciled("escrow reconciles after the voided cashed ticket");

	const ev = await makeEvent(dfpp, "Cash me out?");
	await placeEventBet(bettor2, { eventId: ev.id, outcome: "yes", amountCents: 500 });
	await placeEventBet(bettor1, { eventId: ev.id, outcome: "yes", amountCents: 1500 });
	await placeEventBet(bettor1, { eventId: ev.id, outcome: "no", amountCents: 1000 });
	const b2b = await bal(b2Id);
	const evOut = await call(bettingApi, bettor2, "cashOut", { eventId: ev.id, side: "yes" });
	assert.equal(evOut.status, 200, JSON.stringify(evOut.body));
	assert.equal(evOut.body.price, 670);
	assert.equal(await bal(b2Id), b2b + 670);
	ok("event cash out: entered 50%, now 67% — 500¢ pays 670¢ (below the 750¢ cap)");
	await reconciled("escrow reconciles at the end of the cash-out suite");
}

console.log(`\n${checks} checks passed.`);
process.exit(0);
