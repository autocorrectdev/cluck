// The Business Console's data (/business, src/business-console.html):
// the v1 dashboard's numbers (business.ts) as JSON, plus v2's org profile
// spotlight, paid branded hashflags and the monthly summary mail.
//
// A branded hashflag costs prices.hashflag_cents, escrowed from the
// organisation's wallet at submit. Staff decide in Admin > Branded
// hashtags: rejection refunds, approval captures and the hashflag runs for
// 30 days. One live hashflag per org; a swap is a new paid submission.

import { sql } from "./db";
import { newId } from "./ids";
import { affiliatesOf, contentRows, daily, eventsSql, metrics } from "./business";
import { creditWallet, debitWallet } from "./money";
import { sniffImage } from "./media";
import { managedOrg, type Org } from "./org-manage";
import { mailEnabled, sendMail } from "./mail";
import { settings } from "./settings";
import { canUseAccount } from "./superadmins";
import type { Viewer } from "./auth";

export class BizError extends Error {}

const DAY = 86_400_000;
const range = (daysRaw: unknown) => {
	const days = [7, 28, 90].includes(Number(daysRaw)) ? Number(daysRaw) : 28;
	return { days, from: new Date(Date.now() - days * DAY), to: new Date() };
};

export async function orgOverview(org: Org, daysRaw: unknown, rollup: boolean) {
	const { days, from, to } = range(daysRaw);
	const people = rollup ? await affiliatesOf(org.id) : [];
	const ids = rollup ? [org.id, ...people.map((p: any) => p.id)] : [org.id];
	const cur = await metrics(ids, from, to);
	const prev = await metrics(ids, new Date(from.getTime() - days * DAY), from);
	return {
		days, rollup, metrics: cur, previous: prev,
		impressionsDaily: await daily(ids, from, to, ["Displayed"]),
		engagementsDaily: await daily(ids, from, to, ["Fav", "Retweet", "Reply", "QuoteTweet", "Bookmark"]),
	};
}

export async function orgContent(org: Org, daysRaw: unknown, sortRaw: unknown, rollup: boolean) {
	const { days, from, to } = range(daysRaw);
	const people = rollup ? await affiliatesOf(org.id) : [];
	const ids = rollup ? [org.id, ...people.map((p: any) => p.id)] : [org.id];
	const sort = ["views", "likes", "reposts", "replies", "bookmarks", "recent"].includes(String(sortRaw)) ? String(sortRaw) : "views";
	const rows = await contentRows(ids, from, to, sort);
	const campaigns = await sql`select post_id::text from ads where user_id = any(${sql.array(ids, "INT8")}) and post_id is not null and status in ('pending', 'running', 'paused')`;
	const inCampaign = new Set(campaigns.map((r: any) => r.post_id));
	return { days, rows: rows.map((r: any) => ({ ...r, inCampaign: inCampaign.has(r.id) })) };
}

export async function orgAudience(org: Org, daysRaw: unknown) {
	const { days, from, to } = range(daysRaw);
	const ids = [org.id];
	const growth = await sql`select date_trunc('day', t.at) as day,
		count(*) filter (where t.type = 'Follow')::int as follows, count(*) filter (where t.type = 'Unfollow')::int as unfollows from (
			select 'Follow' as type, f.created_at as at from follows f where f.followee_id = ${org.id}::bigint
			union all select 'Unfollow', u.created_at from unfollows u where u.followee_id = ${org.id}::bigint
		) t where t.at >= ${from} and t.at < ${to} group by 1 order by 1`;
	let running = 0;
	const points = (growth as any[]).map((r) => { running += r.follows - r.unfollows; return { day: new Date(r.day).toISOString().slice(0, 10), n: running }; });
	const split = await sql`select coalesce(a.verified_type is not null, false) as verified, count(*)::int as n from (${eventsSql(ids, from, to)}) t
		join users a on a.id = t.actor where t.type in ('Fav', 'Retweet', 'Bookmark', 'Reply', 'QuoteTweet') group by 1`;
	const top = await sql`select a.id::text, a.screen_name, a.name, count(*)::int as n from (${eventsSql(ids, from, to)}) t
		join users a on a.id = t.actor where t.type in ('Fav', 'Retweet', 'Bookmark', 'Reply', 'QuoteTweet') and not (t.actor = any(${sql.array(ids, "INT8")}))
		group by 1, 2, 3 order by 4 desc limit 10`;
	return {
		days, growth: points,
		verified: (split as any[]).find((r) => r.verified)?.n ?? 0,
		unverified: (split as any[]).find((r) => !r.verified)?.n ?? 0,
		top: top as any[],
	};
}

export async function orgImpersonation(org: Org) {
	return sql`select u.id::text, u.screen_name, u.name, u.status from users u
		where u.id <> ${org.id}::bigint and u.instance is null
			and not exists (select 1 from affiliations a where a.org_id = ${org.id}::bigint and a.user_id = u.id)
			and (similarity(u.screen_name, ${org.screen_name}) > 0.3 or similarity(u.name, ${org.name}) > 0.35
				or lower(regexp_replace(u.screen_name, '[^a-z0-9]', '', 'gi')) = lower(regexp_replace(${org.screen_name}, '[^a-z0-9]', '', 'gi')))
		order by greatest(similarity(u.screen_name, ${org.screen_name}), similarity(u.name, ${org.name})) desc limit 20`;
}

// ------------------------------------------------------------- org profile

export async function orgProfile(orgId: string) {
	const [p] = await sql`select * from org_profiles where org_id = ${orgId}::bigint`;
	return p ?? { org_id: orgId, category: "", location: "", hours: "", contact_email: "", label: "", summary_opt_in: false, summary_last_sent_at: null };
}

export async function saveOrgProfile(orgId: string, b: any) {
	const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
	const email = text(b.contact_email, 254);
	if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BizError("The contact email doesn't look like an email address.");
	await sql`insert into org_profiles (org_id, category, location, hours, contact_email, label, summary_opt_in)
		values (${orgId}::bigint, ${text(b.category, 80)}, ${text(b.location, 120)}, ${text(b.hours, 120)}, ${email}, ${text(b.label, 80)}, ${b.summary_opt_in === true})
		on conflict (org_id) do update set category = excluded.category, location = excluded.location, hours = excluded.hours,
			contact_email = excluded.contact_email, label = excluded.label, summary_opt_in = excluded.summary_opt_in, updated_at = now()`;
	return orgProfile(orgId);
}

// ------------------------------------------------------------ org hashflags

const EXT: Record<string, string> = { "image/png": "png", "image/gif": "gif", "image/webp": "webp" };

export async function orgHashflagState(org: Org) {
	const mine = await sql`select o.id::text, o.hashtag, o.price_cents, o.status, o.created_at, o.decided_at, h.ends_at
		from org_hashflags o left join hashflags h on h.id = o.hashflag_id where o.org_id = ${org.id}::bigint order by o.id desc limit 20`;
	return { price: settings().prices.hashflag_cents, submissions: mine.map((r: any) => ({ ...r, price_cents: Number(r.price_cents) })) };
}

export async function submitOrgHashflag(org: Org, b: any) {
	const hashtag = String(b.hashtag ?? "").trim().replace(/^#/, "");
	if (!/^[\p{L}\p{N}_]{1,100}$/u.test(hashtag)) throw new BizError("A hashtag is letters, digits and underscores.");
	const encoded = typeof b.emoji === "string" ? b.emoji : "";
	if (!encoded || encoded.length > Math.ceil((256 * 1024) / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new BizError("The emoji image is up to 256 KB.");
	const emoji = Buffer.from(encoded, "base64");
	const info = sniffImage(emoji);
	if (!info || !EXT[info.mime] || info.width > 512 || info.height > 512) throw new BizError("The emoji is a PNG, GIF or WebP up to 512×512.");
	const [busy] = await sql`select 1 from org_hashflags o left join hashflags h on h.id = o.hashflag_id
		where o.org_id = ${org.id}::bigint and (o.status = 'pending' or (o.status = 'approved' and h.ends_at > now()))`;
	if (busy) throw new BizError("You already have a hashflag waiting or live. One at a time — a swap is a new submission once it ends.");
	// a godmode organisation submits free; the row records 0, so the
	// reject refund (which reads the row) agrees
	const price = canUseAccount(org.id, org.screen_name, "free") ? 0 : settings().prices.hashflag_cents;
	const id = newId();
	await sql.begin(async (tx) => {
		await debitWallet(tx, org.id, price, "the hashflag");
		await tx`insert into org_hashflags (id, org_id, hashtag, emoji, emoji_mime, price_cents)
			values (${id}::bigint, ${org.id}::bigint, ${hashtag}, ${emoji}, ${info.mime}, ${price})`;
	});
	return { id, price };
}

// the staff side (business-admin.ts): the queue and the decision
export async function orgHashflagQueue() {
	const rows = await sql`select o.id::text, o.hashtag, o.price_cents, o.status, o.created_at, o.decided_at,
			encode(o.emoji, 'base64') as emoji_data, o.emoji_mime, u.screen_name as org_handle, u.name as org_name
		from org_hashflags o join users u on u.id = o.org_id order by o.status <> 'pending', o.id desc limit 50`;
	return rows.map((r: any) => ({ ...r, price_cents: Number(r.price_cents) }));
}

export async function decideOrgHashflag(id: string, approve: boolean, deciderId: string) {
	return sql.begin(async (tx) => {
		const [o] = await tx`select * from org_hashflags where id = ${id}::bigint for update`;
		if (!o) throw new BizError("No such submission.");
		if (o.status !== "pending") throw new BizError("That submission was already decided.");
		if (!approve) {
			await creditWallet(tx, String(o.org_id), Number(o.price_cents));
			await tx`update org_hashflags set status = 'rejected', decided_at = now(), decided_by = ${deciderId}::bigint where id = ${id}::bigint`;
			return "rejected";
		}
		const hid = newId();
		await tx`insert into hashflags (id, hashtag, starts_at, ends_at, emoji, emoji_mime)
			values (${hid}::bigint, ${o.hashtag}, now(), now() + interval '30 days', ${o.emoji}, ${o.emoji_mime})`;
		await tx`update org_hashflags set status = 'approved', hashflag_id = ${hid}::bigint, decided_at = now(), decided_by = ${deciderId}::bigint where id = ${id}::bigint`;
		return "approved";
	});
}

// ---------------------------------------------------------- summary email

export async function sendOrgSummary(org: Org, force = false): Promise<boolean> {
	const profile = await orgProfile(org.id);
	if (!force && !profile.summary_opt_in) return false;
	const [u] = await sql`select email from users where id = ${org.id}::bigint`;
	const to = profile.contact_email || u?.email;
	if (!to) return false;
	const toDate = new Date();
	const fromDate = new Date(Date.now() - 28 * DAY);
	const m = await metrics([org.id], fromDate, toDate);
	const prev = await metrics([org.id], new Date(fromDate.getTime() - 28 * DAY), fromDate);
	const top = (await contentRows([org.id], fromDate, toDate, "views")).slice(0, 3);
	const name = settings().instance_name;
	const line = (label: string, a: number, b: number) => `${label}: ${a.toLocaleString("en-US")} (was ${b.toLocaleString("en-US")} the month before)`;
	await sendMail(
		to,
		`Your month on ${name}: @${org.screen_name}`,
		[`Hi @${org.screen_name},`, "", `The last 28 days for ${org.name} on ${name}:`, "",
			line("Impressions", m.impressions, prev.impressions), line("Engagements", m.engagements, prev.engagements),
			line("Profile visits", m.profileVisits, prev.profileVisits), line("Net new followers", m.follows - m.unfollows, prev.follows - prev.unfollows),
			line("Posts made", m.posts, prev.posts), "",
			...(top.length ? ["Top posts:", ...top.map((p: any) => `- ${String(p.text ?? "").slice(0, 120)} (${Number(p.views).toLocaleString("en-US")} views)`), ""] : []),
			`Full dashboard: ${settings().instance_name} Business console (/business)`, "",
			"You get this because monthly summaries are on in the Business console's Profile tab."].join("\n"),
		{ kind: "business_summary", userId: org.id },
	);
	await sql`insert into org_profiles (org_id, summary_last_sent_at) values (${org.id}::bigint, now())
		on conflict (org_id) do update set summary_last_sent_at = now()`;
	return true;
}

let summaryRunning = false;
export async function businessSummaries(): Promise<number> {
	if (summaryRunning) return 0;
	summaryRunning = true;
	try {
		const due = await sql`select o.id::text, o.screen_name, o.name from org_profiles p join users o on o.id = p.org_id
			where p.summary_opt_in and (p.summary_last_sent_at is null or p.summary_last_sent_at < now() - interval '28 days') limit 20`;
		let sent = 0;
		for (const o of due as any[]) {
			const org: Org = { id: o.id, screen_name: o.screen_name, name: o.name, self: true, allow_affiliates: true };
			await sendOrgSummary(org).then((ok) => { if (ok) sent++; }, (e) => console.error("business summary:", e.message));
		}
		return sent;
	} finally {
		summaryRunning = false;
	}
}

export function startBusinessSummaries() {
	setInterval(() => {
		if (mailEnabled()) void businessSummaries().catch((e) => console.error("business summaries:", e));
	}, 5 * 60_000).unref();
}

export { managedOrg };
export type { Org };
