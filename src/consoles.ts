// The v2 consoles' JSON APIs: /business, /handles, /ads-manager,
// /money-console and /giveaways are standalone pages (their .html files,
// served like the admin panel's), and everything they do goes through
// these handlers. Same shape as adminApi: POST JSON, the x-csrf-token
// header must be the viewer's, errors come back as { error }.

import { audit } from "./admin";
import { AdError, adStats, cancelAd, createAd, currentPrice, estimateViews, extendAd, myAds, pauseAd, promotablePosts, renameAd, userAdDays } from "./ads";
import type { Viewer } from "./auth";
import { affiliatesOf, buyListing } from "./business";
import { sql } from "./db";
import { economyDeep, economySummary, escrowPositions, escrowTotals, ledgerExplorer } from "./economy";
import { canPostGiveaway, claimGiveaway, closeGiveaway, createGiveaway, giveawayLists, GiveawayError } from "./giveaways";
import { acceptRequest, cancelAuction, createAuction, createRequest, decideAdminRequest, declineRequest, expireRequests, MarketError, placeBid, settleAuctions, withdrawRequest } from "./marketplace";
import { betTransferStates } from "./league";
import { accountFor, adjust, balanceOf, creditWallet, hasUnlimitedMoney, isMoneyAccount, MoneyError, payments, sendMoney } from "./money";
import { moneyActions } from "./money-admin";
import { businessActions } from "./business-admin";
import { BizError, decideOrgHashflag, orgAudience, orgContent, orgHashflagState, orgImpersonation, orgOverview, orgProfile, saveOrgProfile, sendOrgSummary, submitOrgHashflag } from "./orgbiz";
import { managedOrg } from "./org-manage";
import { settings } from "./settings";
import { isStaffRole } from "./staff-permissions";
import { canUseAccount } from "./superadmins";

const KNOWN = [BizError, MarketError, MoneyError, GiveawayError, AdError];
const isKnown = (e: unknown) => KNOWN.some((k) => e instanceof k);

async function dispatch(req: Request, viewer: Viewer | null, action: string, actions: Record<string, (b: any) => Promise<unknown>>, opts: { public?: boolean } = {}): Promise<Response> {
	if (req.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 });
	if (!opts.public && !viewer) return Response.json({ error: "Sign in first." }, { status: 403 });
	if (viewer && req.headers.get("x-csrf-token") !== viewer.csrf) return Response.json({ error: "Missing csrf token." }, { status: 403 });
	const run = actions[action];
	if (!run) return Response.json({ error: "Unknown action." }, { status: 404 });
	const body = await req.json().catch(() => ({}));
	try {
		const out = await run(body ?? {});
		if (out instanceof Response) return out;
		return Response.json(out ?? {});
	} catch (e) {
		if (isKnown(e)) return Response.json({ error: (e as Error).message }, { status: 400 });
		throw e;
	}
}

const csvResponse = (name: string, rows: string[][]) => {
	const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
	return new Response(rows.map((r) => r.map(cell).join(",")).join("\n"), {
		headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
	});
};

export async function consolePage(req: Request, viewer: Viewer | null, file: string, title: string): Promise<Response> {
	const name = settings().instance_name.replace(/[&<>"'\\]/g, "");
	if (!viewer)
		return new Response(
			`<!doctype html><meta charset="utf-8"><title>${title} · ${name}</title><body style="margin:0;background:#000;color:#e7e9ea;font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh"><main style="width:min(420px,92vw)"><h1 style="font-size:24px">${title}</h1><p>Sign in to use this console.</p><p><a style="color:#1d9bf0" href="/i/flow/login">Sign in</a></p></main>`,
			{ headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
		);
	const html = (await Bun.file(new URL(`./${file}`, import.meta.url)).text()).replaceAll("{{instance}}", () => name);
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

// the giveaways page is public: signed-out visitors see the giveaways and
// the winners; the API gates the actions that need an account
export async function giveawaysPage(req: Request): Promise<Response> {
	const name = settings().instance_name.replace(/[&<>"'\\]/g, "");
	const html = (await Bun.file(new URL("./giveaways.html", import.meta.url)).text()).replaceAll("{{instance}}", () => name);
	return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

// ------------------------------------------------------------- business

export async function businessApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	const org = viewer ? await managedOrg(viewer) : undefined;
	const need = () => {
		if (!org) throw new BizError("The business console is for organisations (gold accounts) and their managers.");
		return org;
	};
	return dispatch(req, viewer, action, {
		me: async () => ({ org: org ?? null, viewer: viewer ? { id: viewer.id, screen_name: viewer.screen_name, role: viewer.role ?? null } : null, prices: settings().prices }),
		overview: async (b) => orgOverview(need(), b.days, b.rollup === true),
		content: async (b) => orgContent(need(), b.days, b.sort, b.rollup === true),
		audience: async (b) => orgAudience(need(), b.days),
		affiliates: async (b) => {
			const o = need();
			const people = await affiliatesOf(o.id);
			const days = [7, 28, 90].includes(Number(b.days)) ? Number(b.days) : 28;
			const { metrics } = await import("./business");
			const out = [];
			for (const p of people) {
				const m = await metrics([p.id], new Date(Date.now() - days * 86_400_000), new Date());
				out.push({ ...p, impressions: m.impressions, engagements: m.engagements, posts: m.posts });
			}
			return { affiliates: out };
		},
		jobs: async () => ({ jobs: await sql`select * from jobs where org_id = ${need().id}::bigint order by status, id desc` }),
		jobCreate: async (b) => {
			const o = need();
			const title = String(b.title ?? "").trim().slice(0, 120);
			if (!title) throw new BizError("Give the job a title.");
			const applyUrl = String(b.apply_url ?? "").trim();
			if (applyUrl && !/^https?:\/\/\S+$/.test(applyUrl)) throw new BizError("The apply link must be an http or https address.");
			const kinds = ["Full-time", "Part-time", "Contract", "Internship", "Volunteer"];
			const { newId } = await import("./ids");
			await sql`insert into jobs (id, org_id, title, description, location, kind, apply_url, apply_handle)
				values (${newId()}::bigint, ${o.id}::bigint, ${title}, ${String(b.description ?? "").slice(0, 5000)}, ${String(b.location ?? "").slice(0, 120)},
					${kinds.includes(String(b.kind)) ? String(b.kind) : "Full-time"}, ${applyUrl || null}, ${String(b.apply_handle ?? "").slice(0, 60) || null})`;
			return { ok: true };
		},
		jobToggle: async (b) => {
			await sql`update jobs set status = case when status = 'open' then 'closed' else 'open' end, updated_at = now() where id = ${String(b.id)}::bigint and org_id = ${need().id}::bigint`;
			return { ok: true };
		},
		jobDelete: async (b) => {
			await sql`delete from jobs where id = ${String(b.id)}::bigint and org_id = ${need().id}::bigint`;
			return { ok: true };
		},
		radar: async () => {
			const o = need();
			const saved = (await sql`select * from radar_searches where org_id = ${o.id}::bigint order by id`) as any[];
			const out = [];
			for (const s of saved) {
				const pat = `%${String(s.keyword).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
				const [count] = await sql`select count(*)::int as n from posts where text ilike ${pat} escape '\\' and created_at > now() - interval '7 days'`;
				const posts = await sql`select p.id::text, p.text, p.created_at, u.screen_name from posts p join users u on u.id = p.user_id where p.text ilike ${pat} escape '\\' order by p.id desc limit 20`;
				out.push({ id: String(s.id), keyword: s.keyword, weekCount: count.n, posts });
			}
			return { searches: out };
		},
		radarAdd: async (b) => {
			const o = need();
			const kw = String(b.keyword ?? "").trim().slice(0, 100);
			if (!kw) throw new BizError("Type a word or phrase.");
			const [{ n }] = await sql`select count(*)::int as n from radar_searches where org_id = ${o.id}::bigint`;
			if (n >= 10 && !canUseAccount(o.id, o.screen_name, "radar")) throw new BizError("You have 10 saved searches already.");
			const { newId } = await import("./ids");
			await sql`insert into radar_searches (id, org_id, keyword) values (${newId()}::bigint, ${o.id}::bigint, ${kw}) on conflict (org_id, keyword) do nothing`;
			return { ok: true };
		},
		radarDelete: async (b) => {
			await sql`delete from radar_searches where id = ${String(b.id)}::bigint and org_id = ${need().id}::bigint`;
			return { ok: true };
		},
		support: async (b) => {
			const o = need();
			if (b.ticket) {
				const [t] = await sql`select * from support_tickets where id = ${String(b.ticket)}::bigint and org_id = ${o.id}::bigint`;
				if (!t) throw new BizError("No such ticket.");
				const messages = await sql`select m.*, u.screen_name from support_ticket_messages m left join users u on u.id = m.author_id where m.ticket_id = ${t.id}::bigint order by m.id`;
				return { ticket: t, messages };
			}
			return { tickets: await sql`select * from support_tickets where org_id = ${o.id}::bigint order by id desc limit 50` };
		},
		ticketCreate: async (b) => {
			const o = need();
			const subject = String(b.subject ?? "").trim().slice(0, 200), bodyText = String(b.body ?? "").trim().slice(0, 5000);
			if (!subject || !bodyText) throw new BizError("Give the ticket a subject and a message.");
			const { newId } = await import("./ids");
			const id = newId();
			await sql.begin(async (tx) => {
				await tx`insert into support_tickets (id, org_id, opened_by, subject, priority) values (${id}::bigint, ${o.id}::bigint, ${viewer!.id}::bigint, ${subject}, 'gold')`;
				await tx`insert into support_ticket_messages (id, ticket_id, author_id, staff, body) values (${newId()}::bigint, ${id}::bigint, ${viewer!.id}::bigint, false, ${bodyText})`;
			});
			return { id };
		},
		ticketReply: async (b) => {
			const o = need();
			const bodyText = String(b.body ?? "").trim().slice(0, 5000);
			if (!bodyText) throw new BizError("Write a reply first.");
			const [t] = await sql`select id from support_tickets where id = ${String(b.ticket)}::bigint and org_id = ${o.id}::bigint and status <> 'closed'`;
			if (!t) throw new BizError("That ticket is closed or gone.");
			const { newId } = await import("./ids");
			await sql.begin(async (tx) => {
				await tx`insert into support_ticket_messages (id, ticket_id, author_id, staff, body) values (${newId()}::bigint, ${t.id}::bigint, ${viewer!.id}::bigint, false, ${bodyText})`;
				await tx`update support_tickets set status = 'open', updated_at = now() where id = ${t.id}::bigint`;
			});
			return { ok: true };
		},
		impersonation: async () => ({ accounts: await orgImpersonation(need()) }),
		profile: async () => ({ profile: await orgProfile(need().id) }),
		profileSave: async (b) => ({ profile: await saveOrgProfile(need().id, b) }),
		hashflag: async () => orgHashflagState(need()),
		hashflagSubmit: async (b) => submitOrgHashflag(need(), b),
		summaryNow: async () => {
			const o = need();
			if (!(await sendOrgSummary(o, true))) throw new BizError("No email address for the organisation — set a contact email in the Profile tab.");
			return { ok: true };
		},
	});
}

// -------------------------------------------------------------- handles

export async function handlesApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	const staff = isStaffRole(viewer?.role);
	return dispatch(req, viewer, action, {
		me: async () => ({ viewer: { id: viewer!.id, screen_name: viewer!.screen_name, staff }, prices: settings().prices, balance: await balanceOf(viewer!.id) }),
		browse: async () => {
			await settleAuctions();
			await expireRequests();
			const listings = await sql`select * from handle_listings
				where status in ('listed', 'reserved') and (expires_at is null or expires_at > now())
					and (only_user_id is null or only_user_id = ${viewer!.id}::bigint) order by id desc limit 100`;
			return { listings: listings.map((l: any) => ({ ...l, id: String(l.id), price_cents: l.price_cents == null ? null : Number(l.price_cents), mine: !!l.only_user_id })) };
		},
		buy: async (b) => ({ notice: await buyListing(viewer!, String(b.listing)) }),
		request: async (b) => createRequest(viewer!, b),
		requests: async () => {
			await expireRequests();
			const made = await sql`select r.*, u.screen_name as target_name from handle_requests r left join users u on u.id = r.target_user_id
				where r.requester_id = ${viewer!.id}::bigint order by r.id desc limit 50`;
			const offers = await sql`select r.*, u.screen_name as requester_name from handle_requests r join users u on u.id = r.requester_id
				where r.target_user_id = ${viewer!.id}::bigint order by r.status <> 'pending', r.id desc limit 50`;
			const queue = staff ? await sql`select r.*, u.screen_name as requester_name from handle_requests r join users u on u.id = r.requester_id
				where r.target_user_id is null or exists (select 1 from users t where t.id = r.target_user_id and t.deactivated_at is not null)
				order by r.status <> 'pending', r.id desc limit 50` : [];
			const norm = (rows: any[]) => rows.map((r) => ({ ...r, id: String(r.id), offer_cents: Number(r.offer_cents), fee_cents: Number(r.fee_cents) }));
			return { made: norm(made as any[]), offers: norm(offers as any[]), queue: norm(queue as any[]) };
		},
		accept: async (b) => ({ notice: await acceptRequest(viewer!, String(b.id), b.newHandle) }),
		decline: async (b) => declineRequest(viewer!, String(b.id)),
		withdraw: async (b) => withdrawRequest(viewer!, String(b.id)),
		auctions: async () => {
			await settleAuctions();
			const rows = await sql`select a.*, u.screen_name as high_bidder from handle_auctions a left join users u on u.id = a.high_bidder_id order by a.status <> 'open', a.ends_at limit 100`;
			return { auctions: (rows as any[]).map((a) => ({ ...a, id: String(a.id), start_cents: Number(a.start_cents), high_bid_cents: a.high_bid_cents == null ? null : Number(a.high_bid_cents), mine: !!a.high_bidder_id && String(a.high_bidder_id) === viewer!.id })) };
		},
		bid: async (b) => placeBid(viewer!, String(b.auction), b.amountCents),
		myHandles: async () => {
			const sales = await sql`select * from handle_sales where seller_id = ${viewer!.id}::bigint or buyer_id = ${viewer!.id}::bigint order by id desc limit 30`;
			const reserved = await sql`select * from handle_listings where only_user_id = ${viewer!.id}::bigint and status in ('listed', 'reserved') order by id desc`;
			return { sales: (sales as any[]).map((s) => ({ ...s, id: String(s.id), price_cents: Number(s.price_cents) })), reserved };
		},
		adminData: async () => {
			if (!staff) throw new MarketError("Staff only.");
			return businessActions.handleListings.run(viewer!, {});
		},
		adminCreateListing: async (b) => {
			if (!staff) throw new MarketError("Staff only.");
			return businessActions.createHandleListing.run(viewer!, b);
		},
		adminDecideRequest: async (b) => {
			if (!staff) throw new MarketError("Staff only.");
			const [r] = await sql`select offer_cents from handle_requests where id = ${String(b.id)}::bigint`;
			if (!r) throw new MarketError("No such request.");
			if (Number(r.offer_cents) > 0) {
				const out = await decideAdminRequest(viewer!.id, String(b.id), b.decision === "approve");
				await audit(viewer!, "handle_request_decide", String(b.id), { decision: out, paid: true });
				return { result: out };
			}
			return businessActions.decideHandleRequest.run(viewer!, b);
		},
		adminCreateAuction: async (b) => {
			if (!staff) throw new MarketError("Staff only.");
			const out = await createAuction(viewer!.id, b.handle, b.startCents, b.hours);
			await audit(viewer!, "handle_auction_create", out.id, { handle: b.handle });
			return out;
		},
		adminCancelAuction: async (b) => {
			if (!staff) throw new MarketError("Staff only.");
			const out = await cancelAuction(viewer!.id, String(b.id));
			await audit(viewer!, "handle_auction_cancel", String(b.id));
			return { result: out };
		},
	});
}

// ------------------------------------------------------------------ ads

export async function adsApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	return dispatch(req, viewer, action, {
		me: async () => ({ viewer: { id: viewer!.id, screen_name: viewer!.screen_name }, balance: await balanceOf(viewer!.id), cpm: await currentPrice(), listCpm: settings().prices.ads_cpm_cents }),
		campaigns: async () => {
			const ads = await myAds(viewer!.id);
			const stats = await adStats(ads.map((a) => a.id));
			const posts = ads.filter((a) => a.postId).map((a) => a.postId!);
			const engagement = posts.length ? await sql`select p.id::text, (select count(*)::int from likes l where l.post_id = p.id) as likes,
				(select count(*)::int from reposts r where r.post_id = p.id) as reposts,
				(select count(*)::int from posts r where r.reply_to_id = p.id) as replies from posts p where p.id = any(${sql.array(posts, "INT8")})` : [];
			const eng = new Map((engagement as any[]).map((r) => [r.id, Number(r.likes) + Number(r.reposts) + Number(r.replies)]));
			return {
				campaigns: ads.map((a) => ({
					id: a.id, name: a.name, text: a.text, status: a.status, budget: a.budgetCents, spent: a.spentCents, refunded: a.refundedCents,
					views: a.views, reach: stats.get(a.id)?.reach ?? 0, engagements: a.postId ? (eng.get(a.postId) ?? 0) : 0,
					postId: a.postId, createdAt: a.createdAt, endsAt: a.endsAt, rejectReason: a.rejectReason,
					estimate: estimateViews(Math.max(0, a.budgetCents - a.spentCents), settings().prices.ads_cpm_cents),
				})),
			};
		},
		promotable: async () => ({ posts: await promotablePosts(viewer!.id) }),
		create: async (b) => {
			const ad = await createAd(viewer!.id, b);
			return { id: ad.id, status: ad.status };
		},
		pause: async (b) => {
			const ad = await pauseAd(viewer!.id, String(b.id), b.pause === true);
			return { status: ad.status };
		},
		end: async (b) => {
			const ad = await cancelAd(viewer!.id, String(b.id));
			return { status: ad.status, refunded: ad.refundedCents };
		},
		extend: async (b) => {
			const ad = await extendAd(viewer!.id, String(b.id), b);
			return { status: ad.status, budget: ad.budgetCents };
		},
		rename: async (b) => {
			const ad = await renameAd(viewer!.id, String(b.id), b.name);
			return { name: ad.name };
		},
		performance: async (b) => {
			const days = [7, 28, 90].includes(Number(b.days)) ? Number(b.days) : 28;
			const { byDay, reach } = await userAdDays(viewer!.id, days);
			const out: { day: string; views: number }[] = [];
			for (let i = days - 1; i >= 0; i--) {
				const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
				out.push({ day: d, views: byDay.get(d) ?? 0 });
			}
			return { days: out, reach };
		},
		performanceCsv: async (b) => {
			const days = [7, 28, 90].includes(Number(b.days)) ? Number(b.days) : 28;
			const { byDay } = await userAdDays(viewer!.id, days);
			const rows: string[][] = [["day", "views"]];
			for (let i = days - 1; i >= 0; i--) {
				const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
				rows.push([d, String(byDay.get(d) ?? 0)]);
			}
			return csvResponse("ads-performance.csv", rows);
		},
		billing: async () => {
			const rows = await sql`select id::text from money_transfers where sender_id = ${viewer!.id}::bigint or recipient_id = ${viewer!.id}::bigint order by id desc limit 50`;
			const found = await payments(rows.map((r: any) => r.id));
			const betStates = await betTransferStates(rows.map((r: any) => r.id));
			return {
				balance: await balanceOf(viewer!.id),
				history: rows.map((r: any) => found.get(r.id)).filter(Boolean).map((t: any) => ({
					id: t.id, amount: t.amount, note: t.note, at: t.at, sent: t.sender.id === viewer!.id,
					other: (t.sender.id === viewer!.id ? t.recipient : t.sender).screen_name,
					bet: betStates.get(t.id) ?? null,
				})),
			};
		},
	});
}

// -------------------------------------------------------- money console

export async function moneyApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	const isMoney = viewer ? await isMoneyAccount(viewer.id) : false;
	const staff = isStaffRole(viewer?.role);
	if (viewer && !isMoney && !staff) return Response.json({ error: "The money console is for the @money account and staff." }, { status: 403 });
	return dispatch(req, viewer, action, {
		me: async () => ({ isMoney, staff, screen_name: viewer!.screen_name, prices: settings().prices }),
		overview: async (b) => ({ summary: await economySummary(), deep: await economyDeep([7, 28, 90, 365].includes(Number(b.days)) ? Number(b.days) : 28) }),
		accounts: async (b) => {
			const handle = String(b.q ?? "").trim();
			if (!handle) return { user: null };
			const u = await accountFor(handle);
			if (!u) throw new MoneyError("There's no account here with that username.");
			const rows = await sql`select id::text from money_transfers where sender_id = ${u.id}::bigint or recipient_id = ${u.id}::bigint order by id desc limit 50`;
			const found = await payments(rows.map((r: any) => r.id));
			const betStates = await betTransferStates(rows.map((r: any) => r.id));
			return {
				user: { id: u.id, screen_name: u.screen_name, name: u.name, unlimited: await hasUnlimitedMoney(u.id), balance: await balanceOf(u.id) },
				history: rows.map((r: any) => found.get(r.id)).filter(Boolean).map((t: any) => ({
					id: t.id, amount: t.amount, note: t.note, at: t.at, sent: t.sender.id === u.id,
					other: (t.sender.id === u.id ? t.recipient : t.sender).screen_name,
					bet: betStates.get(t.id) ?? null,
				})),
			};
		},
		grant: async (b) => {
			const amount = Number(b.amountCents);
			if (!Number.isSafeInteger(amount) || amount <= 0) throw new MoneyError("Enter an amount over $0.");
			const handle = String(b.handle ?? "");
			const note = String(b.note ?? "").slice(0, 140);
			if (isMoney) {
				const idem = typeof b.idem === "string" && /^[\w-]{8,64}$/.test(b.idem) ? b.idem : `grant-${Date.now()}-${viewer!.id}`;
				const sent = await sendMoney(viewer!.id, handle, amount, note, idem);
				await audit(viewer!, "money_grant", sent.id, { to: sent.to, cents: amount, note });
				return sent;
			}
			if (viewer!.role !== "admin") throw new MoneyError("Only an admin or the money account can grant coins.");
			const out = await adjust(viewer!, handle, amount);
			return { to: out.to, balance: out.balance };
		},
		adjustBalance: async (b) => {
			if (viewer!.role !== "admin" && !isMoney) throw new MoneyError("Admins only.");
			if (isMoney && viewer!.role !== "admin") throw new MoneyError("The money account grants coins from the Grants tab; balance edits are an admin's.");
			const amount = Number(b.amountCents);
			if (!Number.isSafeInteger(amount) || amount === 0) throw new MoneyError("Enter an amount (negative takes coins away).");
			return adjust(viewer!, String(b.handle ?? ""), amount);
		},
		ledger: async (b) => ({ rows: await ledgerExplorer(b), page: Math.max(0, Math.trunc(Number(b.page ?? 0))) }),
		ledgerCsv: async (b) => {
			const all: any[] = [];
			for (let page = 0; page < 10; page++) {
				const rows = await ledgerExplorer({ ...b, page });
				all.push(...rows);
				if (rows.length < 50) break;
			}
			return csvResponse("ledger.csv", [["id", "when", "from", "to", "amount_cents", "kind", "note"], ...all.map((r) => [r.id, new Date(r.created_at).toISOString(), `@${r.sender}`, `@${r.recipient}`, String(r.amount), r.kind, r.note])]);
		},
		flows: async (b) => economyDeep([7, 28, 90, 365].includes(Number(b.days)) ? Number(b.days) : 28),
		escrows: async () => ({ totals: await escrowTotals(), positions: await escrowPositions() }),
		escrowRefund: async (b) => {
			const kind = String(b.kind), id = String(b.id);
			if (!/^\d{1,19}$/.test(id)) throw new MoneyError("Choose an escrow.");
			if (kind === "ad") {
				const [ad] = await sql`select user_id::text, (budget_cents - spent_cents)::bigint as back from ads where id = ${id}::bigint and status in ('pending', 'running', 'paused')`;
				if (!ad) throw new MoneyError("That campaign isn't holding coins.");
				await sql.begin(async (tx) => {
					await creditWallet(tx, ad.user_id, Number(ad.back));
					await tx`update ads set status = 'cancelled', refunded_cents = ${Number(ad.back)}, ends_at = least(coalesce(ends_at, now()), now()) where id = ${id}::bigint`;
				});
			} else if (kind === "auction") await cancelAuction(viewer!.id, id);
			else if (kind === "request") {
				await sql.begin(async (tx) => {
					const [r] = await tx`select * from handle_requests where id = ${id}::bigint and status = 'pending' for update`;
					if (!r) throw new MoneyError("That request isn't holding coins.");
					await creditWallet(tx, String(r.requester_id), Number(r.offer_cents) + Number(r.fee_cents));
					await tx`update handle_requests set status = 'expired', decided_at = now(), decided_by = ${viewer!.id}::bigint where id = ${id}::bigint`;
				});
			} else if (kind === "giveaway") await closeGiveaway(viewer!, id, true);
			else throw new MoneyError("Unknown escrow kind.");
			await audit(viewer!, "money_escrow_refund", id, { kind });
			return { ok: true };
		},
		prices: async () => ({ prices: settings().prices }),
		pricesSave: async (b) => {
			if (viewer!.role !== "admin" && !isMoney) throw new MoneyError("Admins only.");
			return moneyActions.savePrices.run(viewer!, b);
		},
	});
}

// ------------------------------------------------------------- giveaways

export async function giveawaysApi(req: Request, viewer: Viewer | null, action: string): Promise<Response> {
	return dispatch(req, viewer, action, {
		list: async () => ({ giveaways: await giveawayLists(viewer), canPost: viewer ? await canPostGiveaway(viewer) : false, viewer: viewer ? { screen_name: viewer.screen_name, staff: isStaffRole(viewer.role) } : null }),
		create: async (b) => {
			if (!viewer) throw new GiveawayError("Sign in first.");
			return createGiveaway(viewer, b);
		},
		claim: async (b) => {
			if (!viewer) throw new GiveawayError("Sign in first.");
			return claimGiveaway(viewer, String(b.id));
		},
		close: async (b) => {
			if (!viewer) throw new GiveawayError("Sign in first.");
			return closeGiveaway(viewer, String(b.id), isStaffRole(viewer.role));
		},
	}, { public: action === "list" });
}

export { decideOrgHashflag };
