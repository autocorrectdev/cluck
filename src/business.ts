// Cluck Business: /account/business for organisation (gold) accounts and
// the managers they made, plus the public /jobs and /handles pages.
//
// The dashboard counts the same events src/analytics.ts counts for
// /i/account_analytics (post_views are impressions, profile_visits are
// profile visits), aggregated here over one account or over an
// organisation and all its affiliates. Nothing is estimated: a number
// this instance doesn't record (media views on their own, link clicks)
// is labelled unavailable rather than filled in.

import { accountPage, esc, formCsrfOk, withCsrf } from "./account-page";
import type { Viewer } from "./auth";
import { sql } from "./db";
import { newId } from "./ids";
import { isReserved, usernameProblem } from "./invites";
import { economy, formatCents, houseProceeds } from "./money";
import { blockedNameIn, normalizeName } from "./names";
import { managedOrg, type Org } from "./org-manage";
import { canUse, canUseAccount, superadminNameHere } from "./superadmins";
import { vaultedByOther } from "./godmode";
import { settings } from "./settings";
import { isOrganizationSql } from "./users";

const DAY = 86_400_000;
const isId = (v: string) => /^\d{1,19}$/.test(v);
const fmt = (n: number) => n.toLocaleString("en-US");
const when = (d: Date) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export const rangeOf = (url: URL) => {
	const days = [7, 28, 90].includes(Number(url.searchParams.get("days"))) ? Number(url.searchParams.get("days")) : 28;
	return { days, from: new Date(Date.now() - days * DAY), to: new Date() };
};

// every engagement event on the given accounts' posts and profiles, in the
// union shape analytics.ts uses, so the two pages can never drift apart
export const eventsSql = (ids: string[], from: Date, to: Date) => sql`
	select t.type, t.at, t.actor from (
		select 'Displayed' as type, v.created_at as at, v.user_id as actor from post_views v join posts p on p.id = v.post_id
			where p.user_id = any(${sql.array(ids, "INT8")}) and v.user_id <> p.user_id
		union all select 'Fav', l.created_at, l.user_id from likes l join posts p on p.id = l.post_id
			where p.user_id = any(${sql.array(ids, "INT8")}) and l.user_id <> p.user_id
		union all select 'Retweet', r.created_at, r.user_id from reposts r join posts p on p.id = r.post_id
			where p.user_id = any(${sql.array(ids, "INT8")}) and r.user_id <> p.user_id
		union all select 'Bookmark', b.created_at, b.user_id from bookmarks b join posts p on p.id = b.post_id
			where p.user_id = any(${sql.array(ids, "INT8")}) and b.user_id <> p.user_id
		union all select 'Reply', r.created_at, r.user_id from posts r join posts p on p.id = r.reply_to_id
			where p.user_id = any(${sql.array(ids, "INT8")}) and r.user_id <> p.user_id
		union all select 'QuoteTweet', q.created_at, q.user_id from posts q join posts p on p.id = q.quote_id
			where p.user_id = any(${sql.array(ids, "INT8")}) and q.user_id <> p.user_id
		union all select 'Follow', f.created_at, f.follower_id from follows f where f.followee_id = any(${sql.array(ids, "INT8")})
		union all select 'Unfollow', u.created_at, u.follower_id from unfollows u where u.followee_id = any(${sql.array(ids, "INT8")})
		union all select 'ProfilePic', v.created_at, v.visitor_id from profile_visits v where v.profile_id = any(${sql.array(ids, "INT8")})
	) t where t.at >= ${from} and t.at < ${to}`;

type Metrics = { impressions: number; engagements: number; likes: number; reposts: number; replies: number; quotes: number; bookmarks: number; profileVisits: number; follows: number; unfollows: number; posts: number; mentions: number };

export async function metrics(ids: string[], from: Date, to: Date): Promise<Metrics> {
	if (!ids.length) return { impressions: 0, engagements: 0, likes: 0, reposts: 0, replies: 0, quotes: 0, bookmarks: 0, profileVisits: 0, follows: 0, unfollows: 0, posts: 0, mentions: 0 };
	const rows = await sql`select t.type, count(*)::int as n from (${eventsSql(ids, from, to)}) t group by 1`;
	const by = new Map<string, number>((rows as any[]).map((r) => [r.type, r.n]));
	const [posts] = await sql`select count(*)::int as n from posts where user_id = any(${sql.array(ids, "INT8")}) and created_at >= ${from} and created_at < ${to}`;
	const [mentions] = await sql`select count(*)::int as n from post_mentions pm join posts p on p.id = pm.post_id
		where pm.user_id = any(${sql.array(ids, "INT8")}) and not (p.user_id = any(${sql.array(ids, "INT8")})) and p.created_at >= ${from} and p.created_at < ${to}`;
	const m: Metrics = {
		impressions: by.get("Displayed") ?? 0,
		likes: by.get("Fav") ?? 0,
		reposts: by.get("Retweet") ?? 0,
		bookmarks: by.get("Bookmark") ?? 0,
		replies: by.get("Reply") ?? 0,
		quotes: by.get("QuoteTweet") ?? 0,
		profileVisits: by.get("ProfilePic") ?? 0,
		follows: by.get("Follow") ?? 0,
		unfollows: by.get("Unfollow") ?? 0,
		posts: posts.n,
		mentions: mentions.n,
		engagements: 0,
	};
	m.engagements = m.likes + m.reposts + m.replies + m.quotes + m.bookmarks;
	return m;
}

// one metric per day, oldest first, days with nothing in them filled with 0
export async function daily(ids: string[], from: Date, to: Date, types: string[]): Promise<{ day: string; n: number }[]> {
	const rows = await sql`select date_trunc('day', t.at) as day, count(*)::int as n from (${eventsSql(ids, from, to)}) t where t.type = any(${sql.array(types, "TEXT")}) group by 1 order by 1`;
	const by = new Map((rows as any[]).map((r) => [new Date(r.day).toISOString().slice(0, 10), r.n]));
	const out: { day: string; n: number }[] = [];
	for (let d = new Date(from); d < to; d = new Date(d.getTime() + DAY)) out.push({ day: d.toISOString().slice(0, 10), n: by.get(d.toISOString().slice(0, 10)) ?? 0 });
	return out;
}

export const chart = (points: { day: string; n: number }[], label: string) => {
	const max = Math.max(1, ...points.map((p) => p.n));
	const w = 560, h = 110, pad = 6;
	const step = points.length > 1 ? (w - pad * 2) / (points.length - 1) : 0;
	const coords = points.map((p, i) => `${(pad + i * step).toFixed(1)},${(h - pad - (p.n / max) * (h - pad * 2)).toFixed(1)}`).join(" ");
	return `<div class="box"><p class="dim">${esc(label)}</p><svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="${esc(label)}"><polyline points="${coords}" fill="none" stroke="var(--accent)" stroke-width="2"/></svg>
<p class="meta">${esc(points[0]?.day ?? "")} – ${esc(points[points.length - 1]?.day ?? "")} · peak ${fmt(max === 1 && !points.some((p) => p.n) ? 0 : max)} a day</p></div>`;
};

export const card = (label: string, value: string, sub = "") => `<div class="card"><span class="dim">${esc(label)}</span><b style="font-size:22px">${esc(value)}</b>${sub ? `<span class="meta">${esc(sub)}</span>` : ""}</div>`;

export async function affiliatesOf(orgId: string) {
	return (await sql`select u.id::text, u.screen_name, u.name, a.manager from affiliations a join users u on u.id = a.user_id where a.org_id = ${orgId}::bigint order by a.manager desc, a.created_at`) as any[];
}

// ---------------------------------------------------------------- dashboard

async function overviewTab(org: Org, url: URL) {
	const { days, from, to } = rangeOf(url);
	const rollup = url.searchParams.get("rollup") === "1";
	const people = rollup ? await affiliatesOf(org.id) : [];
	const ids = rollup ? [org.id, ...people.map((p) => p.id)] : [org.id];
	const m = await metrics(ids, from, to);
	const rate = m.impressions ? `${((m.engagements / m.impressions) * 100).toFixed(2)}%` : "—";
	let body = `<div class="row">${[7, 28, 90].map((d) => `<a href="?tab=overview&days=${d}${rollup ? "&rollup=1" : ""}">${d === days ? `<b>Last ${d} days</b>` : `Last ${d} days`}</a>`).join("")}
${people.length || rollup ? `<a href="?tab=overview&days=${days}${rollup ? "" : "&rollup=1"}">${rollup ? "Organisation only" : "Include affiliates (rollup)"}</a>` : ""}</div>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px">
${card("Impressions", fmt(m.impressions))}
${card("Engagements", fmt(m.engagements), `${fmt(m.likes)} likes · ${fmt(m.reposts)} reposts · ${fmt(m.replies)} replies · ${fmt(m.quotes)} quotes · ${fmt(m.bookmarks)} bookmarks`)}
${card("Engagement rate", rate, "engagements ÷ impressions")}
${card("Profile visits", fmt(m.profileVisits))}
${card("Net new followers", fmt(m.follows - m.unfollows), `+${fmt(m.follows)} / −${fmt(m.unfollows)}`)}
${card("Mentions", fmt(m.mentions))}
${card("Posts made", fmt(m.posts))}
${card("Media views", "Not tracked", "post views above include posts with media; views per video or photo aren't recorded separately")}
</div>
<h2>Over time</h2>
${chart(await daily(ids, from, to, ["Displayed"]), "Impressions per day")}
${chart(await daily(ids, from, to, ["Fav", "Retweet", "Reply", "QuoteTweet", "Bookmark"]), "Engagements per day")}
${chart(await daily(ids, from, to, ["Follow"]), "New followers per day")}`;
	if (rollup) {
		const rows = [];
		for (const id of ids) {
			const [u] = await sql`select screen_name, name from users where id = ${id}::bigint`;
			const one = await metrics([id], from, to);
			rows.push(`<tr><td><b>${esc(u.name)}</b> <a href="/${esc(u.screen_name)}">@${esc(u.screen_name)}</a></td><td>${fmt(one.impressions)}</td><td>${fmt(one.engagements)}</td><td>${fmt(one.follows - one.unfollows)}</td><td>${fmt(one.posts)}</td></tr>`);
		}
		body += `<h2>Per account</h2><div class="card" style="overflow-x:auto"><table style="width:100%;border-collapse:collapse"><tr><th align="left">Account</th><th align="left">Impressions</th><th align="left">Engagements</th><th align="left">Net followers</th><th align="left">Posts</th></tr>${rows.join("")}</table></div>`;
	}
	// impersonation watch: local lookalikes that aren't the org or its people
	const similar = await sql`select u.id::text, u.screen_name, u.name, u.status from users u
		where u.id <> ${org.id}::bigint and u.instance is null
			and not exists (select 1 from affiliations a where a.org_id = ${org.id}::bigint and a.user_id = u.id)
			and (similarity(u.screen_name, ${org.screen_name}) > 0.3 or similarity(u.name, ${org.name}) > 0.35
				or lower(regexp_replace(u.screen_name, '[^a-z0-9]', '', 'gi')) = lower(regexp_replace(${org.screen_name}, '[^a-z0-9]', '', 'gi')))
		order by greatest(similarity(u.screen_name, ${org.screen_name}), similarity(u.name, ${org.name})) desc limit 20`;
	if (similar.length)
		body += `<h2>Impersonation watch</h2><p class="dim">Local accounts with a handle or name close to this organisation's, affiliates excluded. Detection only — nothing here acts on them.</p>${(similar as any[])
			.map((u) => `<div class="card split"><span><b>${esc(u.name)}</b> <a href="/${esc(u.screen_name)}">@${esc(u.screen_name)}</a> <span class="meta">${esc(u.status)}</span></span><a href="/admin#user/${esc(u.id)}">Open in admin</a></div>`)
			.join("")}`;
	return body;
}

const SORTS: Record<string, string> = { views: "views", likes: "likes", reposts: "reposts", replies: "replies", bookmarks: "bookmarks", recent: "id" };

export async function contentRows(ids: string[], from: Date, to: Date, sort: string) {
	return (await sql`select p.id::text, p.text, p.created_at,
		(select count(*)::int from post_views v where v.post_id = p.id and v.user_id <> p.user_id) as views,
		(select count(*)::int from likes l where l.post_id = p.id and l.user_id <> p.user_id) as likes,
		(select count(*)::int from reposts r where r.post_id = p.id and r.user_id <> p.user_id) as reposts,
		(select count(*)::int from posts r where r.reply_to_id = p.id and r.user_id <> p.user_id) as replies,
		(select count(*)::int from bookmarks b where b.post_id = p.id and b.user_id <> p.user_id) as bookmarks,
		u.screen_name as author
		from posts p join users u on u.id = p.user_id
		where p.user_id = any(${sql.array(ids, "INT8")}) and p.created_at >= ${from} and p.created_at < ${to}
		order by ${sql(SORTS[sort] ?? "views")} desc limit 500`) as any[];
}

async function contentTab(org: Org, url: URL, format: string | null) {
	const { days, from, to } = rangeOf(url);
	const rollup = url.searchParams.get("rollup") === "1";
	const people = rollup ? await affiliatesOf(org.id) : [];
	const ids = rollup ? [org.id, ...people.map((p) => p.id)] : [org.id];
	const sort = SORTS[url.searchParams.get("sort") ?? ""] ? (url.searchParams.get("sort") as string) : "views";
	const rows = await contentRows(ids, from, to, sort);
	if (format === "csv") {
		const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
		const csv = ["id,author,created_at,text,views,likes,reposts,replies,bookmarks", ...rows.map((r) => [r.id, r.author, new Date(r.created_at).toISOString(), cell(r.text).slice(1, -1), r.views, r.likes, r.reposts, r.replies, r.bookmarks].map(cell).join(","))].join("\n");
		return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="business-content-${days}d.csv"`, "cache-control": "no-store" } });
	}
	const head = ["recent", "views", "likes", "reposts", "replies", "bookmarks"].map((s) => `<a href="?tab=content&days=${days}&sort=${s}${rollup ? "&rollup=1" : ""}">${sort === s ? `<b>${s}</b>` : s}</a>`).join(" · ");
	return `<p class="dim">Sort: ${head} · <a href="?tab=content&days=${days}&sort=${sort}${rollup ? "&rollup=1" : ""}&format=csv">Download CSV</a>${people.length || rollup ? ` · <a href="?tab=content&days=${days}&sort=${sort}${rollup ? "" : "&rollup=1"}">${rollup ? "Organisation only" : "Include affiliates"}</a>` : ""}</p>
${rows.length ? rows.map((r) => `<div class="card"><span class="meta">@${esc(r.author)} · ${when(r.created_at)} · <a href="/${esc(r.author)}/status/${esc(r.id)}">open</a></span><p>${esc((r.text ?? "").slice(0, 280))}</p><span class="meta">${fmt(r.views)} views · ${fmt(r.likes)} likes · ${fmt(r.reposts)} reposts · ${fmt(r.replies)} replies · ${fmt(r.bookmarks)} bookmarks</span></div>`).join("") : '<p class="dim">No posts in this range.</p>'}`;
}

async function audienceTab(org: Org, url: URL) {
	const { days, from, to } = rangeOf(url);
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
	const ver = (split as any[]).find((r) => r.verified)?.n ?? 0, unv = (split as any[]).find((r) => !r.verified)?.n ?? 0;
	const top = await sql`select a.id::text, a.screen_name, a.name, count(*)::int as n from (${eventsSql(ids, from, to)}) t
		join users a on a.id = t.actor where t.type in ('Fav', 'Retweet', 'Bookmark', 'Reply', 'QuoteTweet') and not (t.actor = any(${sql.array(ids, "INT8")}))
		group by 1, 2, 3 order by 4 desc limit 10`;
	return `<h2>Follower growth</h2>
${points.length ? chart(points, `Net follower change, last ${days} days (running total)`) : '<p class="dim">No follows or unfollows in this range.</p>'}
<h2>Who engages</h2>
<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px">${card("From verified accounts", fmt(ver))}${card("From unverified accounts", fmt(unv))}</div>
<p class="dim">Age, gender and country aren't recorded for engagements here, so they aren't shown.</p>
<h2>Top engagers</h2>
${(top as any[]).length ? (top as any[]).map((u) => `<div class="card split"><span><b>${esc(u.name)}</b> <a href="/${esc(u.screen_name)}">@${esc(u.screen_name)}</a></span><span class="meta">${fmt(u.n)} engagements</span></div>`).join("") : '<p class="dim">No engagements in this range.</p>'}`;
}

// --------------------------------------------------------------------- jobs

const JOB_KINDS = ["Full-time", "Part-time", "Contract", "Internship", "Volunteer"];

async function jobsTab(org: Org) {
	const jobs = (await sql`select * from jobs where org_id = ${org.id}::bigint order by status, id desc`) as any[];
	return `<p class="dim">Jobs you post show on the public <a href="/jobs">/jobs</a> page.</p>
<form method="post"><input type="hidden" name="do" value="job_create">
<label>Title</label><input name="title" maxlength="120" required>
<label>Description</label><textarea name="description"></textarea>
<div class="row"><span style="flex:1"><label>Location</label><input name="location" placeholder="Remote, or a place"></span>
<span style="flex:1"><label>Type</label><select name="kind">${JOB_KINDS.map((k) => `<option>${k}</option>`).join("")}</select></span></div>
<label>Apply link (optional)</label><input name="apply_url" placeholder="https://">
<label>Or apply by messaging (handle, optional)</label><input name="apply_handle" placeholder="@handle">
<button>Post job</button></form>
<h2>Your jobs</h2>
${jobs.length ? jobs.map((j) => `<div class="card"><span class="split"><span><b>${esc(j.title)}</b> <span class="meta">${esc(j.kind)}${j.location ? ` · ${esc(j.location)}` : ""} · ${esc(j.status)}</span></span>
<span class="row"><form method="post" class="inline"><input type="hidden" name="do" value="job_toggle"><input type="hidden" name="job" value="${j.id}"><button class="small secondary">${j.status === "open" ? "Close" : "Reopen"}</button></form>
<form method="post" class="inline"><input type="hidden" name="do" value="job_delete"><input type="hidden" name="job" value="${j.id}"><button class="small danger">Delete</button></form></span></span>
${j.description ? `<p>${esc(j.description)}</p>` : ""}<span class="meta">Posted ${when(j.created_at)}${j.apply_url ? ` · <a href="${esc(j.apply_url)}">apply link</a>` : ""}${j.apply_handle ? ` · apply by messaging @${esc(j.apply_handle.replace(/^@/, ""))}` : ""}</span></div>`).join("") : '<p class="dim">No jobs yet.</p>'}`;
}

export async function jobsPage(req: Request, viewer: Viewer | null): Promise<Response> {
	const jobs = (await sql`select j.*, u.screen_name, u.name from jobs j join users u on u.id = j.org_id where j.status = 'open' order by j.id desc limit 100`) as any[];
	const body = `<h1>Jobs</h1><p class="dim">Open jobs from organisations on this instance.</p>
${jobs.length ? jobs.map((j) => `<div class="card"><span><b>${esc(j.title)}</b> <span class="meta">${esc(j.kind)}${j.location ? ` · ${esc(j.location)}` : ""}</span></span>
<span class="meta">at <b>${esc(j.name)}</b> <a href="/${esc(j.screen_name)}">@${esc(j.screen_name)}</a> · posted ${when(j.created_at)}</span>
${j.description ? `<p>${esc(j.description)}</p>` : ""}
${j.apply_url ? `<p><a href="${esc(j.apply_url)}">Apply</a></p>` : ""}${j.apply_handle ? `<p>Apply by messaging <a href="/${esc(j.apply_handle.replace(/^@/, ""))}">@${esc(j.apply_handle.replace(/^@/, ""))}</a></p>` : ""}</div>`).join("") : '<p class="dim">No open jobs right now.</p>'}`;
	return accountPage({ req, viewer, title: "Jobs", body });
}

// -------------------------------------------------------------------- radar

const likePattern = (kw: string) => `%${kw.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

async function radarTab(org: Org) {
	const saved = (await sql`select * from radar_searches where org_id = ${org.id}::bigint order by id`) as any[];
	let body = `<p class="dim">Saved keyword searches over posts on this instance. Up to 10.</p>
${saved.length < 10 ? `<form method="post" class="row"><input type="hidden" name="do" value="radar_add"><input name="keyword" maxlength="100" placeholder="A word or phrase" required><button>Save search</button></form>` : '<p class="dim">You have 10 saved searches. Remove one to add another.</p>'}`;
	for (const s of saved) {
		const [count] = await sql`select count(*)::int as n from posts where text ilike ${likePattern(s.keyword)} escape '\\' and created_at > now() - interval '7 days'`;
		const posts = (await sql`select p.id::text, p.text, p.created_at, u.screen_name from posts p join users u on u.id = p.user_id where p.text ilike ${likePattern(s.keyword)} escape '\\' order by p.id desc limit 20`) as any[];
		body += `<div class="card"><span class="split"><span><b>${esc(s.keyword)}</b> <span class="meta">${count.n} matching posts in the last 7 days</span></span>
<form method="post" class="inline"><input type="hidden" name="do" value="radar_delete"><input type="hidden" name="radar" value="${s.id}"><button class="small danger">Remove</button></form></span>
${posts.length ? posts.map((p) => `<p><a href="/${esc(p.screen_name)}/status/${esc(p.id)}">@${esc(p.screen_name)}</a> <span class="meta">${when(p.created_at)}</span><br>${esc((p.text ?? "").slice(0, 240))}</p>`).join("") : '<p class="dim">No matching posts yet.</p>'}</div>`;
	}
	return body;
}

// ------------------------------------------------------------------ support

async function supportTab(org: Org, url: URL, viewer: Viewer) {
	const ticketId = url.searchParams.get("ticket") ?? "";
	if (isId(ticketId)) {
		const [t] = await sql`select * from support_tickets where id = ${ticketId}::bigint and org_id = ${org.id}::bigint`;
		if (t) {
			const msgs = (await sql`select m.*, u.screen_name from support_ticket_messages m left join users u on u.id = m.author_id where m.ticket_id = ${t.id}::bigint order by m.id`) as any[];
			return `<p><a href="?tab=support">All tickets</a></p><h2>${esc(t.subject)}</h2><p class="meta">Priority: ${esc(t.priority)} · status: ${esc(t.status)} · opened ${when(t.created_at)}</p>
${msgs.map((m) => `<div class="card"><span class="meta">${m.staff ? "Support team" : `@${esc(m.screen_name ?? "")}`} · ${when(m.created_at)}</span><p>${esc(m.body)}</p></div>`).join("")}
${t.status !== "closed" ? `<form method="post"><input type="hidden" name="do" value="ticket_reply"><input type="hidden" name="ticket" value="${t.id}"><label>Reply</label><textarea name="body" maxlength="5000" required></textarea><button>Send reply</button></form>` : '<p class="dim">This ticket is closed.</p>'}`;
		}
	}
	const tickets = (await sql`select * from support_tickets where org_id = ${org.id}::bigint order by id desc limit 50`) as any[];
	return `<p class="dim">Priority support for gold organisations: the support team sees these first. Signed in as @${esc(viewer.screen_name)} for <b>${esc(org.name)}</b>.</p>
<form method="post"><input type="hidden" name="do" value="ticket_create">
<label>Subject</label><input name="subject" maxlength="200" required>
<label>What do you need?</label><textarea name="body" maxlength="5000" required></textarea>
<button>Open ticket</button></form>
<h2>Your tickets</h2>
${tickets.length ? tickets.map((t) => `<div class="card split"><span><a href="?tab=support&ticket=${t.id}"><b>${esc(t.subject)}</b></a> <span class="meta">${esc(t.status)} · ${when(t.updated_at)}</span></span><span class="meta">${esc(t.priority)} priority</span></div>`).join("") : '<p class="dim">No tickets yet.</p>'}`;
}

// ------------------------------------------------------------------ handles

async function handlesTab(org: Org, viewer: Viewer) {
	const sales = (await sql`select * from handle_sales where seller_id = ${org.id}::bigint order by id desc limit 20`) as any[];
	const mine = (await sql`select * from handle_listings where only_user_id = ${viewer.id}::bigint and status in ('listed', 'reserved') order by id desc`) as any[];
	return `<p class="dim">Buy and sell handles with Equicoins on the <a href="/handles">handle marketplace</a>. Listings an admin makes, handles freed from long-deactivated accounts, and requests all live there.</p>
${mine.length ? `<h2>Reserved for you</h2>${mine.map((l) => `<div class="card split"><span><b>@${esc(l.handle)}</b> <span class="meta">${esc(l.status)}${l.expires_at ? ` · until ${when(l.expires_at)}` : ""}</span></span><a href="/handles">Open the marketplace</a></div>`).join("")}` : ""}
${sales.length ? `<h2>Your sales</h2>${sales.map((s) => `<div class="card"><span><b>@${esc(s.handle)}</b> <span class="meta">sold ${when(s.created_at)} for ${esc(formatCents(Number(s.price_cents)))}</span></span></div>`).join("")}` : ""}`;
}

const TABS: [string, string][] = [["overview", "Overview"], ["content", "Content"], ["audience", "Audience"], ["jobs", "Jobs"], ["radar", "Radar"], ["support", "Support"], ["handles", "Handles"]];

export async function businessRoute(req: Request, viewer: Viewer, url: URL): Promise<Response> {
	const org = await managedOrg(viewer);
	const render = async (body: string, error = "", notice = "") => {
		if (!org) return accountPage({ req, viewer, title: "Business", body: `<h1>Business</h1><p class="dim">The business dashboard is for organisations (accounts with the gold or grey government badge) and the managers they add. See <a href="/account/organisation">Organisation</a> for your affiliations.</p>` });
		const tab = TABS.some(([t]) => t === url.searchParams.get("tab")) ? (url.searchParams.get("tab") as string) : "overview";
		const nav = `<div class="row">${TABS.map(([t, label]) => `<a href="?tab=${t}">${t === tab ? `<b>${label}</b>` : label}</a>`).join("")}<a href="/account/organisation">Affiliates</a></div>
<p class="dim">Business dashboard for <b>${esc(org.name)}</b> <a href="/${esc(org.screen_name)}">@${esc(org.screen_name)}</a>${org.self ? "" : " (you manage this organisation)"}</p>
${notice ? `<p>${esc(notice)}</p>` : ""}${error ? `<p class="error">${esc(error)}</p>` : ""}`;
		return accountPage({ req, viewer, title: "Business", body: withCsrf(nav + body, viewer) });
	};
	if (!org) return render("");
	if (req.method === "POST") {
		if (!(await formCsrfOk(req, viewer))) return render("", "That form is out of date. Try again.");
		const f = await req.formData().catch(() => undefined);
		const field = (k: string) => String(f?.get(k) ?? "").trim();
		const action = field("do");
		try {
			if (action === "job_create") {
				const title = field("title").slice(0, 120), applyUrl = field("apply_url");
				if (!title) throw new Error("Give the job a title.");
				if (applyUrl && !/^https?:\/\/\S+$/.test(applyUrl)) throw new Error("The apply link must be an http or https address.");
				await sql`insert into jobs (id, org_id, title, description, location, kind, apply_url, apply_handle)
					values (${newId()}::bigint, ${org.id}::bigint, ${title}, ${field("description").slice(0, 5000)}, ${field("location").slice(0, 120)}, ${JOB_KINDS.includes(field("kind")) ? field("kind") : "Full-time"}, ${applyUrl || null}, ${field("apply_handle").slice(0, 60) || null})`;
				url.searchParams.set("tab", "jobs");
				return render(await jobsTab(org), "", "Job posted. It's on /jobs now.");
			}
			if (action === "job_toggle" || action === "job_delete") {
				const job = field("job");
				if (!isId(job)) throw new Error("Choose a job.");
				if (action === "job_delete") await sql`delete from jobs where id = ${job}::bigint and org_id = ${org.id}::bigint`;
				else await sql`update jobs set status = case when status = 'open' then 'closed' else 'open' end, updated_at = now() where id = ${job}::bigint and org_id = ${org.id}::bigint`;
				url.searchParams.set("tab", "jobs");
				return render(await jobsTab(org), "", action === "job_delete" ? "Job deleted." : "Job updated.");
			}
			if (action === "radar_add") {
				const kw = field("keyword").slice(0, 100);
				if (!kw) throw new Error("Type a word or phrase.");
				const [{ n }] = await sql`select count(*)::int as n from radar_searches where org_id = ${org.id}::bigint`;
				if (n >= 10 && !canUseAccount(org.id, org.screen_name, "radar")) throw new Error("You have 10 saved searches already.");
				await sql`insert into radar_searches (id, org_id, keyword) values (${newId()}::bigint, ${org.id}::bigint, ${kw}) on conflict (org_id, keyword) do nothing`;
				url.searchParams.set("tab", "radar");
				return render(await radarTab(org), "", "Search saved.");
			}
			if (action === "radar_delete") {
				const id = field("radar");
				if (isId(id)) await sql`delete from radar_searches where id = ${id}::bigint and org_id = ${org.id}::bigint`;
				url.searchParams.set("tab", "radar");
				return render(await radarTab(org), "", "Search removed.");
			}
			if (action === "ticket_create") {
				const subject = field("subject").slice(0, 200), bodyText = field("body").slice(0, 5000);
				if (!subject || !bodyText) throw new Error("Give the ticket a subject and a message.");
				const id = newId();
				await sql.begin(async (tx) => {
					await tx`insert into support_tickets (id, org_id, opened_by, subject, priority) values (${id}::bigint, ${org.id}::bigint, ${viewer.id}::bigint, ${subject}, 'gold')`;
					await tx`insert into support_ticket_messages (id, ticket_id, author_id, staff, body) values (${newId()}::bigint, ${id}::bigint, ${viewer.id}::bigint, false, ${bodyText})`;
				});
				url.searchParams.set("tab", "support");
				return render(await supportTab(org, url, viewer), "", "Ticket opened. The support team has it.");
			}
			if (action === "ticket_reply") {
				const ticket = field("ticket"), bodyText = field("body").slice(0, 5000);
				if (!isId(ticket) || !bodyText) throw new Error("Write a reply first.");
				const [t] = await sql`select id from support_tickets where id = ${ticket}::bigint and org_id = ${org.id}::bigint and status <> 'closed'`;
				if (!t) throw new Error("That ticket is closed or gone.");
				await sql.begin(async (tx) => {
					await tx`insert into support_ticket_messages (id, ticket_id, author_id, staff, body) values (${newId()}::bigint, ${ticket}::bigint, ${viewer.id}::bigint, false, ${bodyText})`;
					await tx`update support_tickets set status = 'open', updated_at = now() where id = ${ticket}::bigint`;
				});
				url.searchParams.set("tab", "support");
				url.searchParams.set("ticket", ticket);
				return render(await supportTab(org, url, viewer), "", "Reply sent.");
			}
		} catch (e) {
			const tab = url.searchParams.get("tab") ?? "overview";
			const body = tab === "jobs" ? await jobsTab(org) : tab === "radar" ? await radarTab(org) : tab === "support" ? await supportTab(org, url, viewer) : await overviewTab(org, url);
			return render(body, e instanceof Error ? e.message : String(e));
		}
		return render(await overviewTab(org, url), "Unknown action.");
	}
	const tab = url.searchParams.get("tab") ?? "overview";
	if (tab === "content") {
		const out = await contentTab(org, url, url.searchParams.get("format"));
		if (out instanceof Response) return out;
		return render(out);
	}
	if (tab === "audience") return render(await audienceTab(org, url));
	if (tab === "jobs") return render(await jobsTab(org));
	if (tab === "radar") return render(await radarTab(org));
	if (tab === "support") return render(await supportTab(org, url, viewer));
	if (tab === "handles") return render(await handlesTab(org, viewer));
	return render(await overviewTab(org, url));
}

// ------------------------------------------------------- handle marketplace

// the rename a handle sale performs, with the checks changeUsername makes
// (names.ts and invites.ts), minus the daily rename limit and the held-
// handle refusal: the listing itself is the entitlement to the name. Runs
// inside the buyer's transaction.
export async function renameInTx(tx: typeof sql, user: { id: string; screen_name: string }, wanted: string): Promise<string | undefined> {
	if (wanted === user.screen_name) return undefined;
	const problem = usernameProblem(wanted);
	if (problem) return problem;
	// a superadmin account's own marketplace renames are allowed (its vault
	// swaps run through here); the name it takes still can't be reserved,
	// taken, or sitting in another godmode account's vault
	if (isReserved(wanted)) return "That username is reserved.";
	if (await vaultedByOther(wanted, user.id)) return "That username isn't available.";
	if (blockedNameIn(wanted)) return "That username isn't allowed here.";
	const [taken] = await tx`select 1 from users where lower(screen_name) = lower(${wanted}) and id <> ${user.id}::bigint`;
	if (taken) return "That username has been taken.";
	await tx`insert into username_changes (user_id, old_name, new_name) values (${user.id}::bigint, ${user.screen_name}, ${wanted})`;
	await tx`update users set screen_name = ${wanted} where id = ${user.id}::bigint`;
	return undefined;
}

export async function buyListing(viewer: Viewer, listingId: string): Promise<string> {
	if (!isId(listingId)) throw new Error("Choose a listing.");
	return sql.begin(async (tx) => {
		const [l] = await tx`select * from handle_listings where id = ${listingId}::bigint for update`;
		if (!l || l.status === "sold") throw new Error("That listing is gone.");
		if (l.expires_at && new Date(l.expires_at) < new Date()) throw new Error("That listing has expired.");
		if (l.only_user_id && String(l.only_user_id) !== viewer.id) throw new Error("That handle is reserved for another account.");
		const ownHold = l.only_user_id && String(l.only_user_id) === viewer.id && l.seller_id && String(l.seller_id) === viewer.id;
		if (!ownHold && (l.price_cents == null || !l.approved)) throw new Error("That handle isn't for sale yet. Request it instead, and an admin will look.");
		const price = ownHold || canUse(viewer, "free") ? 0 : Number(l.price_cents ?? 0);
		const sellerId = l.seller_id ? String(l.seller_id) : null;
		let commission = 0;
		if (price > 0) {
			await tx`insert into money_wallets (user_id, balance_cents) values (${viewer.id}::bigint, ${economy().starting_cents}) on conflict (user_id) do nothing`;
			if (sellerId && sellerId !== viewer.id) await tx`insert into money_wallets (user_id, balance_cents) values (${sellerId}::bigint, ${economy().starting_cents}) on conflict (user_id) do nothing`;
			const wallets = await tx`select user_id::text, balance_cents from money_wallets where user_id = any(${sql.array([viewer.id, ...(sellerId && sellerId !== viewer.id ? [sellerId] : [])], "INT8")}) order by user_id for update`;
			const mine = wallets.find((w: any) => w.user_id === viewer.id);
			if (!mine || Number(mine.balance_cents) < price) throw new Error(`You don't have ${formatCents(price)} in Equicoins.`);
			await tx`update money_wallets set balance_cents = balance_cents - ${price} where user_id = ${viewer.id}::bigint`;
			if (sellerId && sellerId !== viewer.id) {
				// the house's cut of the sale, at the price list's rate; the
				// rest is the seller's, and both halves land in the ledger
				commission = Math.floor((price * settings().prices.handle_sale_commission_pct) / 100);
				await tx`update money_wallets set balance_cents = balance_cents + ${price - commission} where user_id = ${sellerId}::bigint`;
				await tx`insert into money_transfers (id, sender_id, recipient_id, amount_cents, note, idem, federation_status)
					values (${newId()}::bigint, ${viewer.id}::bigint, ${sellerId}::bigint, ${price - commission}, ${`Handle purchase: @${l.handle}`}, ${`handle-${l.id}-${viewer.id}`}, 'complete')`;
				await houseProceeds(tx, viewer.id, commission, `Handle sale commission: @${l.handle}`, `handle-comm-${l.id}`);
			}
		}
		// a handle that still belongs to a deactivated account is freed first:
		// that account keeps its data under a placeholder name
		if (l.source_user_id) {
			const [src] = await tx`select id::text, screen_name from users where id = ${l.source_user_id}::bigint`;
			if (src && src.screen_name.toLowerCase() === String(l.handle).toLowerCase()) {
				let candidate = `gone${String(src.id).slice(-10)}`;
				while ((await tx`select 1 from users where lower(screen_name) = lower(${candidate})`).length) candidate = `${candidate}x`.slice(0, 15);
				await tx`insert into username_changes (user_id, old_name, new_name) values (${src.id}::bigint, ${src.screen_name}, ${candidate})`;
				await tx`update users set screen_name = ${candidate} where id = ${src.id}::bigint`;
			}
		}
		const old = viewer.screen_name;
		const problem = await renameInTx(tx, viewer, String(l.handle));
		if (problem) throw new Error(problem);
		// the handle just given up stays reserved for the buyer for 30 days
		if (old.toLowerCase() !== String(l.handle).toLowerCase())
			await tx`insert into handle_listings (id, handle, seller_id, only_user_id, status, expires_at)
				values (${newId()}::bigint, ${old}, ${viewer.id}::bigint, ${viewer.id}::bigint, 'reserved', now() + interval '30 days')`;
		await tx`update handle_listings set status = 'sold' where id = ${l.id}::bigint`;
		await tx`insert into handle_sales (id, listing_id, handle, buyer_id, seller_id, price_cents, old_handle, commission_cents)
			values (${newId()}::bigint, ${l.id}::bigint, ${String(l.handle)}, ${viewer.id}::bigint, ${sellerId}::bigint, ${price}, ${old}, ${commission})`;
		return `Your handle is now @${l.handle}. Your old handle, @${old}, is reserved for you for 30 days.`;
	});
}

export async function handlesPage(req: Request, viewer: Viewer | null): Promise<Response> {
	const render = async (error = "", notice = "") => {
		const listings = (await sql`select * from handle_listings
			where status in ('listed', 'reserved') and (expires_at is null or expires_at > now())
				and (only_user_id is null ${viewer ? sql`or only_user_id = ${viewer.id}::bigint` : sql``})
			order by id desc limit 100`) as any[];
		const body = `<h1>Handle marketplace</h1>
<p class="dim">Handles for sale in Equicoins, and handles you can ask an admin to release. Buying one renames your account to it; your old handle stays reserved for you for 30 days.</p>
${notice ? `<p>${esc(notice)}</p>` : ""}${error ? `<p class="error">${esc(error)}</p>` : ""}
${listings.length ? listings.map((l) => {
			const mine = viewer && l.only_user_id && String(l.only_user_id) === viewer.id;
			const canBuy = viewer && (mine ? String(l.seller_id ?? "") === viewer.id : l.price_cents != null && l.approved);
			return `<div class="card split"><span><b>@${esc(l.handle)}</b> <span class="meta">${l.price_cents != null ? esc(formatCents(Number(l.price_cents))) : "price on request"}${mine ? " · reserved for you" : ""}${l.source_user_id ? " · from a deactivated account" : ""}</span></span>
<span class="row">${viewer ? (canBuy ? `<form method="post" class="inline"><input type="hidden" name="do" value="buy"><input type="hidden" name="listing" value="${l.id}"><button class="small">${mine ? "Take it back" : "Buy"}</button></form>` : `<form method="post" class="inline"><input type="hidden" name="do" value="request"><input type="hidden" name="listing" value="${l.id}"><button class="small secondary">Request</button></form>`) : ""}</span></div>`;
		}).join("") : '<p class="dim">Nothing listed right now.</p>'}
${viewer ? `<h2>Request a handle</h2><p class="dim">Ask for a handle that isn't listed — an admin checks whether it can be released. Handles of active accounts are never released.</p>
<form method="post" class="row"><input type="hidden" name="do" value="request"><input name="handle" placeholder="@handle" maxlength="15" required><button>Request</button></form>` : '<p class="dim">Sign in to buy or request a handle.</p>'}`;
		return accountPage({ req, viewer, title: "Handle marketplace", body: viewer ? withCsrf(body, viewer) : body });
	};
	if (req.method !== "POST" || !viewer) return render();
	if (!(await formCsrfOk(req, viewer))) return render("That form is out of date. Try again.");
	const f = await req.formData().catch(() => undefined);
	const field = (k: string) => String(f?.get(k) ?? "").trim();
	try {
		if (field("do") === "buy") return render("", await buyListing(viewer, field("listing")));
		if (field("do") === "request") {
			const listingId = field("listing");
			if (isId(listingId)) {
				const [l] = await sql`select handle from handle_listings where id = ${listingId}::bigint and status in ('listed', 'reserved')`;
				if (!l) throw new Error("That listing is gone.");
				await sql`insert into handle_requests (id, listing_id, handle, requester_id, note) values (${newId()}::bigint, ${listingId}::bigint, ${l.handle}, ${viewer.id}::bigint, ${field("note").slice(0, 500)})`;
			} else {
				const handle = field("handle").replace(/^@/, "");
				const problem = usernameProblem(handle);
				if (problem) throw new Error(problem);
				const [taken] = await sql`select status, deactivated_at from users where lower(screen_name) = lower(${handle})`;
				if (taken && !(taken.status === "suspended" && taken.deactivated_at && new Date(taken.deactivated_at) < new Date(Date.now() - 90 * DAY)))
					throw new Error("That handle belongs to an active account, so it can't be released.");
				await sql`insert into handle_requests (id, handle, requester_id, note) values (${newId()}::bigint, ${handle}, ${viewer.id}::bigint, ${field("note").slice(0, 500)})`;
			}
			return render("", "Request sent. An admin will look at it.");
		}
	} catch (e) {
		return render(e instanceof Error ? e.message : String(e));
	}
	return render();
}
