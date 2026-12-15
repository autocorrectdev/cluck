// Prop-market deletion and the auto-props league toggle, exercised
// against the real league code on a disposable database (the unit
// suite has no database; this is the harness the Dec 14 events build
// used, kept beside it). Run by hand:
//   DATABASE_URL=postgres://postgres@localhost:55433/cluck_test_markets \
//     bun scripts/test-league-markets-db.ts
// The database name must contain "test" — the script refuses anything
// else, like the other database suites.
import assert from "node:assert/strict";
import { sql, migrate } from "../src/db";
import { newId } from "../src/ids";
import { bettingApi, bettingData, controlsData, createMatchTx, leagueMeta, matchData, placeBet, sportsApi } from "../src/league";

const database = new URL(process.env.DATABASE_URL ?? "");
assert(["localhost", "127.0.0.1"].includes(database.hostname) && /test/.test(database.pathname), "Use a disposable local test database.");

let checks = 0;
const ok = (name: string) => { checks++; console.log(`ok ${checks} - ${name}`); };

const viewer = (id: string, screen_name: string, role: string | null) => ({ id, screen_name, name: screen_name, role, csrf: `tok-${id}` }) as any;
const call = async (api: any, v: any, action: string, body: any) => {
	const res = await api(new Request(`http://test/${action}`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": v.csrf }, body: JSON.stringify(body) }), v, action);
	return { status: res.status, body: await res.json() };
};

await migrate();

const [adminId, p1Id, p2Id, memberId] = [newId(), newId(), newId(), newId()];
for (const [id, name] of [[adminId, "commish"], [p1Id, "playerone"], [p2Id, "playertwo"], [memberId, "spectator"]] as const)
	await sql`insert into users (id, screen_name, name, password_hash) values (${id}::bigint, ${name}, ${name}, '!')`;
const admin = viewer(adminId, "commish", "admin");
const member = viewer(memberId, "spectator", null);

const leagueId = newId();
await sql`insert into leagues (id, name) values (${leagueId}::bigint, 'Harness League')`;
for (const uid of [p1Id, p2Id, memberId]) {
	await sql`insert into league_members (league_id, user_id, added_by) values (${leagueId}::bigint, ${uid}::bigint, ${adminId}::bigint)`;
	await sql`insert into league_players (league_id, user_id) values (${leagueId}::bigint, ${uid}::bigint)`;
}
await sql`insert into money_wallets (user_id, balance_cents) values (${memberId}::bigint, 10000)`;

const makeMatch = () => sql.begin((tx) => createMatchTx(tx, admin, { leagueId, kind: "singles", aIds: [p1Id], bIds: [p2Id], bestOf: 5, pointsToWin: 11 } as any));
const propKeys = (pools: any) => pools.props.map((p: any) => p.key);

// ---- the auto-props default: a fresh match carries all three props
const m1: any = await makeMatch();
assert.equal(m1.props_enabled, true);
ok("a match created under the default setting is stamped props_enabled");
{
	const d: any = await matchData(admin, String(m1.id));
	assert.deepEqual(propKeys(d.pools), ["decider", "sweep", "total_games"]);
	assert.equal(d.pools.winner.per.length, 2);
	ok("the match payload seeds decider / sweep / total_games plus the winner pool");
}

// ---- deleting an untouched prop removes it everywhere
{
	const r = await call(bettingApi, admin, "marketDelete", { matchId: String(m1.id), marketKey: "prop:sweep" });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	ok("commissioner deletes an empty prop market");
	const d: any = await matchData(admin, String(m1.id));
	assert.deepEqual(propKeys(d.pools), ["decider", "total_games"]);
	const c: any = await controlsData(admin, leagueId);
	assert.deepEqual(propKeys(c.matches.find((x: any) => x.match.id === String(m1.id)).pools), ["decider", "total_games"]);
	const bd: any = await bettingData(admin, leagueId);
	assert.deepEqual(propKeys(bd.matches.find((x: any) => x.match.id === String(m1.id)).pools), ["decider", "total_games"]);
	ok("the deleted prop is gone from the match payload, the controls list and the betting data");
	await assert.rejects(placeBet(member, { matchId: String(m1.id), propKey: "sweep", option: "yes", amountCents: 100 }), /deleted/);
	ok("a bet on the deleted prop is refused by the server");
}

// ---- a prop holding a bet cannot be deleted; void is the way out
{
	await placeBet(member, { matchId: String(m1.id), propKey: "decider", option: "yes", amountCents: 500 });
	const r = await call(bettingApi, admin, "marketDelete", { matchId: String(m1.id), marketKey: "prop:decider" });
	assert.equal(r.status, 400);
	assert.match(r.body.error, /void it instead/);
	const d: any = await matchData(admin, String(m1.id));
	assert.ok(propKeys(d.pools).includes("decider"));
	const [b] = await sql`select status from league_bets where match_id = ${m1.id}::bigint and prop_key = 'decider'`;
	assert.equal(b.status, "open");
	ok("deleting a prop with a bet is refused, pointing at Void; market and bet intact");
}

// ---- the guards: non-commissioners, and the winner market
{
	const r = await call(bettingApi, member, "marketDelete", { matchId: String(m1.id), marketKey: "prop:total_games" });
	assert.equal(r.status, 400);
	assert.match(r.body.error, /Only the league/);
	const w = await call(bettingApi, admin, "marketDelete", { matchId: String(m1.id), marketKey: "winner" });
	assert.equal(w.status, 400);
	assert.match(w.body.error, /can't be deleted/);
	ok("a non-commissioner is denied, and the winner market is not deletable");
}

// ---- the toggle: off stops props on NEW matches only
{
	const r = await call(sportsApi, admin, "setToggles", { leagueId, autoProps: false });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal((await leagueMeta(leagueId)).autoProps, false);
	const m2: any = await makeMatch();
	assert.equal(m2.props_enabled, false);
	const d2: any = await matchData(admin, String(m2.id));
	assert.deepEqual(d2.pools.props, []);
	assert.equal(d2.pools.winner.per.length, 2);
	ok("with auto-props off, a new match has the winner market only");
	const d1: any = await matchData(admin, String(m1.id));
	assert.deepEqual(propKeys(d1.pools), ["decider", "total_games"]);
	ok("flipping the toggle left the existing match's markets exactly as they were");
	await assert.rejects(placeBet(member, { matchId: String(m2.id), propKey: "decider", option: "yes", amountCents: 100 }), /isn't offered/);
	ok("a prop bet on a no-props match is refused by the server");
	await call(sportsApi, admin, "setToggles", { leagueId, autoProps: true });
	const m3: any = await makeMatch();
	assert.equal(m3.props_enabled, true);
	const d3: any = await matchData(admin, String(m3.id));
	assert.equal(d3.pools.props.length, 3);
	ok("turning it back on restores props for matches created afterwards");
}

console.log(`\n${checks} checks passed`);
await sql.end();
process.exit(0);
