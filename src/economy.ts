// The instance economy, read out of the money ledger (money.ts's wallets
// and transfers) plus the escrow rows of the flows that hold coins: ads
// budgets, handle auctions, handle requests and giveaways.
//
// Honesty rules, like the business dashboard's: only what is recorded is
// shown. Transfers carry no flow column, so a transfer's kind is derived
// from its note and parties (the flows write recognisable notes). Ad spend
// is charged per view inside ads.ts and never becomes a transfer, so it is
// reported all-time only — there is no per-day ad spend to chart. Wallet
// balances have no history, so there is no supply-over-time chart either;
// both gaps are noted in BUILD-REPORT.md rather than papered over.

import { sql } from "./db";
import { escrowAccountId, feedAccount } from "./money";

export async function moneyAccountId(): Promise<string | null> {
	return (await feedAccount())?.id ?? null;
}

const n = (v: unknown) => Number(v ?? 0);

// what kind of flow a transfer belongs to, from what the ledger records
const KIND_SQL = (moneyId: string | null) => sql`case
	when ${moneyId}::bigint is not null and t.sender_id = ${moneyId}::bigint then 'grant'
	when ${moneyId}::bigint is not null and t.recipient_id = ${moneyId}::bigint then 'house'
	when t.note like 'Giveaway:%' then 'giveaway'
	when t.note like 'Handle%' then 'handles'
	when t.request_id is not null then 'request'
	else 'transfer' end`;

export async function escrowTotals() {
	const [ads] = await sql`select coalesce(sum(budget_cents - spent_cents), 0)::bigint as v from ads where status in ('pending', 'running', 'paused')`;
	const [auctions] = await sql`select coalesce(sum(high_bid_cents), 0)::bigint as v from handle_auctions where status = 'open' and high_bid_cents is not null`;
	const [requests] = await sql`select coalesce(sum(offer_cents + fee_cents), 0)::bigint as v from handle_requests where status = 'pending'`;
	const [giveaways] = await sql`select coalesce(sum(total_cents - claimed_count * amount_cents), 0)::bigint as v from giveaways where status = 'open'`;
	const out = { ads: n(ads.v), auctions: n(auctions.v), requests: n(requests.v), giveaways: n(giveaways.v), total: 0 };
	out.total = out.ads + out.auctions + out.requests + out.giveaways;
	return out;
}

// coins that left circulation without reaching another account: handles
// sold for the house with nobody paid (and no money account to credit),
// recorded on the sale row with commission 0 and no seller
async function burned(moneyId: string | null, days: number | null) {
	const [sales] = await sql`select coalesce(sum(price_cents), 0)::bigint as v from handle_sales
		where seller_id is null and commission_cents = 0 ${days ? sql`and created_at > now() - make_interval(days => ${days})` : sql``}`;
	const [adsRow] = await sql`select coalesce(sum(spent_cents), 0)::bigint as v from ads`;
	return { sales: n(sales.v), adsAllTime: n(adsRow.v) };
}

export async function economySummary() {
	const moneyId = await moneyAccountId();
	const excl = moneyId ? sql`where user_id <> ${moneyId}::bigint` : sql``;
	const [circ] = await sql`select coalesce(sum(balance_cents), 0)::bigint as v, count(*)::int as wallets from money_wallets ${excl}`;
	const mint = async (days: number | null) =>
		moneyId ? n((await sql`select coalesce(sum(amount_cents), 0)::bigint as v, count(*)::int as c from money_transfers where sender_id = ${moneyId}::bigint and reversed_at is null ${days ? sql`and created_at > now() - make_interval(days => ${days})` : sql``}`)[0].v) : 0;
	const house = async (days: number | null) =>
		moneyId ? n((await sql`select coalesce(sum(amount_cents), 0)::bigint as v from money_transfers where recipient_id = ${moneyId}::bigint and reversed_at is null ${days ? sql`and created_at > now() - make_interval(days => ${days})` : sql``}`)[0].v) : 0;
	const vol = async (days: number) => {
		const [r] = await sql`select count(*)::int as c, coalesce(sum(amount_cents), 0)::bigint as v from money_transfers where reversed_at is null and created_at > now() - make_interval(days => ${days})`;
		return { count: n(r.c), sum: n(r.v) };
	};
	// the escrow account is not ranked either: its balance is every
	// live bet's stake in transit, not an account's wealth
	const escrowId = await escrowAccountId();
	const top = await sql`select u.screen_name, u.name, w.balance_cents::bigint as balance from money_wallets w join users u on u.id = w.user_id
		${moneyId || escrowId ? sql`where ${moneyId ? sql`w.user_id <> ${moneyId}::bigint` : sql`true`} ${escrowId ? sql`and w.user_id <> ${escrowId}::bigint` : sql``}` : sql``} order by w.balance_cents desc, u.id limit 15`;
	const earners = moneyId || true ? await sql`select u.screen_name, u.name, coalesce(sum(t.amount_cents), 0)::bigint as v from money_transfers t join users u on u.id = t.recipient_id
		where t.reversed_at is null and t.created_at > now() - interval '30 days' ${moneyId ? sql`and t.recipient_id <> ${moneyId}::bigint` : sql``} ${escrowId ? sql`and t.recipient_id <> ${escrowId}::bigint` : sql``}
		group by u.id order by v desc limit 10` : [];
	const largest = await sql`select t.id::text, t.amount_cents::bigint as amount, t.note, t.created_at, s.screen_name as sender, r.screen_name as recipient
		from money_transfers t join users s on s.id = t.sender_id join users r on r.id = t.recipient_id
		where t.reversed_at is null order by t.id desc limit 15`;
	const b = await burned(moneyId, null);
	const b30 = await burned(moneyId, 30);
	return {
		moneyId,
		circulation: n(circ.v),
		wallets: n(circ.wallets),
		mintedAll: await mint(null),
		minted30: await mint(30),
		houseAll: await house(null),
		house30: await house(30),
		burnedAll: b.sales,
		burned30: b30.sales,
		adsSpentAll: b.adsAllTime,
		volume: { h24: await vol(1), d7: await vol(7), d30: await vol(30) },
		escrow: await escrowTotals(),
		top: top.map((r: any) => ({ screen_name: r.screen_name, name: r.name, balance: n(r.balance) })),
		earners30: earners.map((r: any) => ({ screen_name: r.screen_name, name: r.name, sum: n(r.v) })),
		largest: largest.map((r: any) => ({ ...r, amount: n(r.amount) })),
	};
}

export async function economyDeep(days: number) {
	const moneyId = await moneyAccountId();
	const kind = KIND_SQL(moneyId);
	const daily = await sql`select to_char(day, 'YYYY-MM-DD') as day, coalesce(sum(v), 0)::bigint as volume, coalesce(sum(m), 0)::bigint as minted from (
			select (created_at at time zone 'utc')::date as day, amount_cents as v, case when ${moneyId}::bigint is not null and sender_id = ${moneyId}::bigint then amount_cents else 0 end as m
			from money_transfers where reversed_at is null and created_at > now() - make_interval(days => ${days})
		) t group by day order by day`;
	const [active] = await sql`select count(distinct sender_id)::int as spenders, count(distinct recipient_id)::int as earners from money_transfers
		where reversed_at is null and created_at > now() - make_interval(days => ${days})`;
	const flows = await sql`select ${kind} as kind, count(*)::int as c, coalesce(sum(t.amount_cents), 0)::bigint as v
		from money_transfers t where t.reversed_at is null and t.created_at > now() - make_interval(days => ${days}) group by 1 order by v desc`;
	const [hashflags] = await sql`select count(*)::int as c, coalesce(sum(price_cents), 0)::bigint as v from org_hashflags
		where status = 'approved' and decided_at > now() - make_interval(days => ${days})`;
	const topSpenders = await sql`select u.screen_name, u.name, coalesce(sum(t.amount_cents), 0)::bigint as v from money_transfers t join users u on u.id = t.sender_id
		where t.reversed_at is null and t.created_at > now() - make_interval(days => ${days}) ${moneyId ? sql`and t.sender_id <> ${moneyId}::bigint` : sql``}
		group by u.id order by v desc limit 15`;
	return {
		days,
		daily: daily.map((r: any) => ({ day: r.day, volume: n(r.volume), minted: n(r.minted) })),
		activeSpenders: n(active.spenders),
		activeEarners: n(active.earners),
		flows: [...flows.map((r: any) => ({ kind: r.kind, count: n(r.c), sum: n(r.v) })), ...(n(hashflags.v) ? [{ kind: "hashflags", count: n(hashflags.c), sum: n(hashflags.v) }] : [])],
		topSpenders: topSpenders.map((r: any) => ({ screen_name: r.screen_name, name: r.name, sum: n(r.v) })),
	};
}

export async function ledgerExplorer(opts: { q?: string; kind?: string; days?: number; page?: number }) {
	const moneyId = await moneyAccountId();
	const kind = KIND_SQL(moneyId);
	const days = opts.days && [7, 28, 90, 365].includes(opts.days) ? opts.days : 28;
	const page = Math.max(0, Math.trunc(opts.page ?? 0));
	const q = (opts.q ?? "").trim().replace(/^@/, "");
	const rows = await sql`select t.id::text, t.amount_cents::bigint as amount, t.note, t.created_at, t.reversed_at,
			s.screen_name as sender, r.screen_name as recipient, ${kind} as kind
		from money_transfers t join users s on s.id = t.sender_id join users r on r.id = t.recipient_id
		where t.created_at > now() - make_interval(days => ${days})
			${q ? sql`and (lower(s.screen_name) = lower(${q}) or lower(r.screen_name) = lower(${q}))` : sql``}
			${opts.kind ? sql`and ${kind} = ${opts.kind}` : sql``}
		order by t.id desc limit 50 offset ${page * 50}`;
	return rows.map((r: any) => ({ ...r, amount: n(r.amount) }));
}

export async function escrowPositions() {
	const ads = await sql`select a.id::text, a.name, a.text, (a.budget_cents - a.spent_cents)::bigint as held, a.created_at, a.status, u.screen_name as owner
		from ads a join users u on u.id = a.user_id where a.status in ('pending', 'running', 'paused') order by a.id desc limit 100`;
	const auctions = await sql`select a.id::text, a.handle, a.high_bid_cents::bigint as held, a.created_at, a.ends_at, u.screen_name as owner
		from handle_auctions a left join users u on u.id = a.high_bidder_id where a.status = 'open' and a.high_bid_cents is not null order by a.id desc limit 100`;
	const requests = await sql`select r.id::text, r.handle, (r.offer_cents + r.fee_cents)::bigint as held, r.created_at, r.expires_at, u.screen_name as owner
		from handle_requests r join users u on u.id = r.requester_id where r.status = 'pending' and r.offer_cents + r.fee_cents > 0 order by r.id desc limit 100`;
	const giveaways = await sql`select g.id::text, g.title as handle, (g.total_cents - g.claimed_count * g.amount_cents)::bigint as held, g.created_at, u.screen_name as owner
		from giveaways g join users u on u.id = g.poster_id where g.status = 'open' order by g.id desc limit 100`;
	const map = (rows: any[], kind: string) => rows.map((r) => ({ kind, id: r.id, label: r.name || r.handle || r.text?.slice(0, 60) || "", held: n(r.held), createdAt: r.created_at, endsAt: r.ends_at ?? r.expires_at ?? null, owner: r.owner, status: r.status ?? "open" }));
	return [...map(ads, "ad"), ...map(auctions, "auction"), ...map(requests, "request"), ...map(giveaways, "giveaway")];
}
