# Cluck Business v1 — build report

Branch `cluck-business-v1` on top of HEAD `520775b` ("merge upstream update").
Commits: `2b3f263` (schema, update check), `4624872` (features).
Nothing was pushed, deployed, or run against a live database.

## Scope changes during the build (cole, Dec 13)

1. The original brief's Feature 7 (admin paste-in "cluckpack" JSON updater) was
   first dropped in favour of .sh-only delivery, then reinstated in a different
   form: the admin page takes an **.sh file**, and the repo's existing
   compose `updater` service runs it in the host checkout. That final design is
   what is built. There is no cluckpack format and no files.tar.gz deliverable;
   the single deliverable is the self-contained install script (below).

## Files changed / added

| File | Change |
|---|---|
| `src/business.ts` (new, ~880 lines) | Business dashboard, jobs, radar, support (org side), handle marketplace + purchase flow, public `/jobs` and `/handles` pages |
| `src/business-admin.ts` (new) | Admin actions: support tickets (list/reply/close), handle marketplace (listings/requests/sales), Cluck updates (status/queue) |
| `src/cluck-updates.ts` (new) | App side of Cluck updates: validate + save an uploaded .sh to `data/cluck-updates/`, write `data/cluck-script-request.json`, read back status/log the updater writes |
| `docker/updater.sh` | Extended: also polls for the script request, runs the script in `/repo` with bash (sh fallback), logs to `data/cluck-updates/<id>.log`, writes `<id>.status.json`, rebuilds the app only on exit 0. Existing git-pull update-request flow untouched |
| `src/schema.sql` | New tables: `jobs`, `radar_searches`, `support_tickets`, `support_ticket_messages`, `handle_listings`, `handle_requests`, `handle_sales` (idempotent, appended) |
| `src/server.ts` | Routes: `/account/business`, `/jobs`, `/handles`; "business" added to the framed settings pages |
| `src/admin.ts` | Registers `businessActions`; read-action list extended |
| `src/admin.html` | New pages: Support tickets, Handle marketplace, Cluck updates (drag-and-drop .sh, typed-name + checkbox confirm, status/log with auto-refresh) |
| `src/staff-permissions.ts` | New permission groups `support_tickets` (support), `handle_marketplace` (admin), `cluck_updates` (admin; running a script additionally requires a superadmin session, checked in the action) |
| `src/tidy.ts` | "Business" entry in the account menu for orgs/managers/affiliates |
| `src/org-manage.ts` | `managedOrg` and `Org` exported (no behaviour change) so the dashboard uses the same org logic |
| `src/update-check.ts` | Update check OFF by default: `startUpdateChecks` returns unless `UPDATE_CHECK=on`; header comment updated |
| `src/admin-tools.ts` | `updateStatus` action no longer triggers a check unless `UPDATE_CHECK=on` |

## How each feature maps to the request

1. **Business Dashboard** (`/account/business`, account-page shell; visible to
   org accounts via `isOrganizationSql` and to managers via org-manage's
   `managedOrg`): overview cards for 7/28/90 days counted from the same event
   union `analytics.ts` uses (post_views = impressions, profile_visits,
   likes/reposts/bookmarks/replies/quotes, follows/unfollows, post_mentions);
   engagement rate = engagements ÷ impressions; inline SVG daily series for
   impressions, engagements, followers; Content tab with per-post counts,
   six sort orders, CSV export; Audience tab with follower-growth series,
   verified/unverified engager split (same split analytics.ts makes) and top
   engagers; rollup across org + affiliates with per-account table. Media
   views are shown as "Not tracked" — the schema records views per post, not
   per media item, so no number is invented. Jobs/Radar/Support/Handles are
   tabs in the dashboard; Affiliates links to the existing
   `/account/organisation` (not forked).
2. **Jobs**: org create/close/reopen/delete; public `/jobs` lists open jobs.
3. **Radar-lite**: max 10 saved keywords per org, 7-day match count + 20
   newest matching local posts (ILIKE over post text; `search.ts`'s
   `postCondition` is viewer/timeline-shaped, so a direct text query is used
   instead — noted here honestly).
4. **Impersonation watch**: pg_trgm `similarity()` on screen_name/name plus a
   punctuation-stripped equality check, affiliates and the org itself
   excluded, profile links plus `/admin#user/<id>` shortcut. Read-only.
5. **Priority support**: org opens tickets (priority stored as `gold`) from
   the dashboard; staff reply/close in Admin > Support tickets; org sees
   replies in its tab; an org reply reopens an answered ticket.
6. **Handle Marketplace**: `handle_listings` / `handle_requests` /
   `handle_sales`. Admin creates listings (reserved names, or a
   deactivated->90-days account's handle — creating that listing *is* the
   release approval; nothing is freed until a sale). Purchase runs in one
   `sql.begin` transaction: wallet debit/credit via `money_wallets`
   (starting balance via `economy()` like `money.ts`'s ensureWallet, plus a
   `money_transfers` row when there is a seller; coins for seller-less
   listings are burned, no transfer row), the deactivated account is first
   renamed to a `gone…` placeholder, the buyer is renamed with the same
   checks `changeUsername` makes (`usernameProblem`, `isReserved`,
   `blockedNameIn`, taken, superadmin) minus the daily-limit and held-handle
   refusals (the listing is the entitlement), `username_changes` is written,
   the buyer's old handle is listed back to them alone for 30 days, and the
   sale is recorded. Unpriced/unapproved listings take requests instead,
   which land in the admin queue; approving a request points a listing at
   the requester only.
7. **Cluck updates (.sh drop page)**: Admin > Cluck updates, admin role to
   view, **superadmin session required to submit** (checked in the action,
   not just the UI), admin CSRF via the panel's normal `x-csrf-token` flow,
   required confirm checkbox + typed filename match, 1 MB cap, light shape
   validation (must be `.sh` and start with a shebang or plain shell). The
   app saves the file to `data/cluck-updates/<timestamp>-<name>.sh` and
   writes `data/cluck-script-request.json`. `docker/updater.sh` polls both
   request files about every 60 s; for a script it removes the request,
   writes a `running` status, runs the script with cwd `/repo` (bash via
   apk, sh fallback), captures output to `<id>.log`, rebuilds the app only
   on exit 0, and writes the final status JSON (state, exit code,
   timestamps, short HEAD). The panel polls and shows state + log tail,
   and hints about the updater profile when nothing has ever run.
   Trust note is stated in code comments, the panel copy, and the README:
   a script here is shell on the host, superadmin-only by design.
8. **Upstream pings off**: see `src/update-check.ts` above. The git
   self-update flow itself is untouched.

## Deliverable

`~/workspace/your_files/cluck-business-v1/install-cluck-business-v1.sh`
(one self-contained bash script; all 13 new/changed files embedded as
base64) + `README.txt`. The script verifies it is in the checkout
(`src/server.ts` + `compose.yaml`), backs up every overwritten file into
`cluck-backup-<timestamp>/` (new files listed in `NEW-FILES.txt`), writes
the files, runs the bundle check the way `self-update.ts` does
(`bun build src/server.ts --target=bun`) — with bun directly when present,
else inside the `oven/bun:1.4.4` image the stack is built from — rolls
back from the backup if the check fails, and prints the final step:
`docker compose --profile updater up -d --build`. It is idempotent
(re-running re-backs-up and rewrites the same files). It also runs
unchanged under the updater later, since it only assumes cwd = checkout
root.

## Verification (what was actually run)

- `bun build src/server.ts --target=bun --outdir …` (the self-update.ts
  bundle check): **passes** with all changes in place (1072 modules).
- `bun run test:unit`: **382 pass, 6 skip, 2 fail** — and the identical
  result (382/6/2, same two network-dependent fetch tests timing out) on
  unmodified HEAD `520775b` in this sandbox, so no regression is
  attributable to this build. The branch run also printed "1 error" in
  its summary where the HEAD run's tail did not show one; pass/fail
  counts are identical.
- `sh -n docker/updater.sh` and `bash -n` on the install script: pass.
- The install script was run end-to-end in a throwaway worktree of
  `520775b`: all 13 files landed byte-identical to the branch, backups
  and `NEW-FILES.txt` were correct, and its built-in bundle check passed.
- **Not tested**: anything needing live PostgreSQL (there is none here) —
  the dashboard/jobs/radar/ticket/handle SQL, the purchase transaction,
  and the schema migration are bundle-verified only, NOT runtime-tested.
  The admin panel pages were not driven in a browser. The updater's
  script-run path was not executed in Docker (no Docker here); it is
  syntax-checked and follows the existing updater's patterns. First live
  run should be watched: install by hand, rebuild, open the dashboard
  and Admin > Cluck updates, and send a harmless test script (e.g. one
  that only echoes) before trusting the pipeline.

## Known limits / decisions

- Handle purchase inserts its own wallet rows inside the transaction
  rather than calling `money.ts`'s `sendMoney` (which resolves a payee by
  handle and announces payments publicly — wrong shape for a sale).
- Radar uses ILIKE substring matching, not the full search query
  language.
- One script at a time: the panel refuses to queue a second while a
  request is waiting.
- The Cluck updates page can be *seen* by admins (status/log), but only
  a superadmin session can submit — matching cole's setup, where his
  staff roles are his own accounts.

---

# Cluck Business v2 — build report (appended Dec 13)

Branch `cluck-business-v1`, new commits on top of `649ff99` (v1 + admin
hotfix): `762c64f` (prices, @money, economy), `30ad11c` (consoles,
marketplace, giveaways), `85f0b76` (routing, /jobs fix, admin pages).
Nothing was pushed or deployed.

## Scope changes during the build (cole, Dec 13)

1. Feature 10 changed twice: giveaway jobs were first specified as a job
   type, then cole corrected it (10:40) — giveaways are standalone at
   `/giveaways`, jobs stay purely jobs. Built standalone.
2. @money (the instance money account = `feedAccount()` in money.ts) is
   unlimited (10:42), ∞ is a display rule everywhere (10:42), and its
   dashboard grew from a summary into a full money console (10:43, twice).
   Admin > Equicoins keeps the summary version only.
3. The admin panel's Handles page was upgraded to a full management
   surface as well (10:48), sharing actions with the /handles console.
4. One simplification inside the paid-request spec: the request fee is
   refunded on withdraw too (the spec allowed either); the console copy
   states the full-refund rule.

## Files changed / added

| File | Change |
|---|---|
| `src/schema.sql` | v2 block: handle_requests +offer/fee/target/expiry & wider status check; handle_sales +commission; new handle_auctions(+bids), org_hashflags, org_profiles, giveaways(+claims) — all idempotent |
| `src/settings.ts` | New `prices` group: hashflag_cents 2500, ads_cpm_cents 500, handle_request_fee_cents 0, handle_sale_commission_pct 0 |
| `src/money.ts` | `isMoneyAccount`/`unlimitedBalance` special case; sendMoney mints from @money (no check, no debit, ledger record kept); `debitWallet`/`creditWallet`/`houseProceeds` (credit feed account else burn) helpers |
| `src/ads.ts` | `priceFor()` base reads central `prices.ads_cpm_cents` |
| `src/economy.ts` (new) | Summary + deep economy stats, ledger explorer, escrow totals/positions — all from real ledger/tables |
| `src/marketplace.ts` (new) | Paid handle requests (admin queue + owner-swap), auctions (escrowed bids, anti-snipe, lazy settlement) |
| `src/giveaways.ts` (new) | Standalone giveaways: escrowed budget, first-come claims, public winners |
| `src/orgbiz.ts` (new) | Console data for orgs, org_profiles spotlight, org hashflags, monthly summary mailer |
| `src/consoles.ts` (new) | The four console APIs + page servers (business/handles/ads/money/giveaways), CSRF-gated like adminApi |
| `src/business-console.html`, `src/handles-console.html`, `src/ads-console.html`, `src/money-console.html`, `src/giveaways.html` (new) | The standalone pages, admin theme |
| `src/business.ts` | Exports for console reuse; `buyListing` takes commission via houseProceeds |
| `src/business-admin.ts` | handleListings read grows stats/auctions/reservations/richer requests; new handleLookup, editHandleListing, removeHandleListing (also releases reservations), createHandleAuction, cancelHandleAuction; paid decideHandleRequest routes to marketplace; orgHashflags/decideOrgHashflag |
| `src/money-admin.ts` | money read returns prices + economy_summary, top balances exclude @money; new savePrices (admin, audited) |
| `src/money-page.ts` | ∞ balance for @money; its Equicoins page redirects to /money-console |
| `src/org-manage.ts` | /account/organisation shows the profile spotlight card |
| `src/server.ts` | /account/business → 302 /business; routes for the four consoles + APIs + /giveaways, above the catch-all; startBusinessSummaries() |
| `src/tidy.ts` | /jobs un-hidden; TOPNAV_SCRIPT top-level navigation for instance pages; Business link → /business; Ads Manager + Giveaways menu entries |
| `src/shell.ts` | Emits TOPNAV_SCRIPT |
| `src/account-page.ts` | Framed-page links to instance top-level pages go via top.location |
| `src/admin.ts` | orgHashflags added to READS |
| `src/admin.html` | Handles page rebuilt as a management surface; Equicoins gains Economy summary + Prices box; Branded hashtags gains the org hashflag queue |

## Feature mapping

1. Business Console /business — consoles.ts `businessApi` + business-console.html; reuses business.ts metrics/daily/contentRows/affiliatesOf/eventsSql; ranges 7/28/90; "Media views: Not tracked" kept; gold-only page for non-orgs.
2. Handles Console /handles — `handlesApi` + handles-console.html; staff tab shares business-admin actions with the admin panel page.
3. Paid requests — marketplace.ts; escrow = offer+fee debited at submit onto the row; admin queue executes at offer (commission via houseProceeds); active-owner accept requires typing an available new handle, swap via the v1 swap discipline; decline/withdraw/expiry refund offer+fee in full (see scope note 4).
4. Auctions — marketplace.ts; bids escrowed, outbid refunded immediately, +5 min anti-snipe inside the last 5, lazy idempotent settlement on read/bid, winner-can't-take → refund + convert to listing, admin cancel refunds all.
5. Ads Manager /ads-manager — `adsApi` over ads.ts unchanged flows; engagements counted from the promoted post's counters; Performance CSV; Billing = balanceOf + payments(). Business Content marks in-campaign posts.
6. Org hashflags — orgbiz.ts; escrow at submit, sniffImage ≤512×512, staff queue in Admin > Branded hashtags, approval inserts the live 30-day hashflags row and captures, rejection refunds; one pending-or-live per org.
7. Summary email — orgbiz.startBusinessSummaries (mail-digest pattern: 5-min interval, re-entrancy guard, mailEnabled gate, 28-day cadence, opt-in only) + send-now action; profile spotlight in org_profiles, shown on /account/organisation.
8. Prices — settings group + savePrices in money-admin (Admin > Equicoins) and moneyApi pricesSave (Money Console): one store, two doors. Wired to hashflags (orgbiz), ads CPM (ads.priceFor), request fee (marketplace), sale commission (marketplace + business.buyListing). In-flight rows keep their recorded amounts.
9. /jobs fix — see below.
10. Giveaways — giveaways.ts + /giveaways page (standalone per scope note 1): org/staff create, budget escrowed, unique (giveaway, account) claims, instant credit with a ledger record, early close refunds unspent, winners listed publicly when ended, poster controls on the page itself; menu + Business Console links.

## The /jobs root cause

The route (`server.ts`, registered above the fallthrough) and the handler
(`jobsPage` in business.ts — no throwing query) were both fine. Every
in-app path to /jobs was broken instead:

1. `src/tidy.ts`'s ALWAYS hide list contained `a[href="/jobs"]` — meant for
   X's own Jobs links — hiding the client's Jobs entry on sight.
2. Account pages render inside the client's Settings frame; the FRAMED
   script in `src/account-page.ts` routes any non-`/account/` link through
   `parent.__xitterGo(...)` into the X client's SPA router, which has no
   `/jobs` screen and renders its own not-found page. The same applied to
   links clicked elsewhere in the client shell.

Fix: `/jobs` removed from the hide list; a capture-phase TOPNAV_SCRIPT
(tidy.ts, emitted by shell.ts next to FORGOT_SCRIPT) forces
`location.assign` for `/jobs`, `/handles`, `/giveaways`, `/business`,
`/ads-manager`, `/money-console`; the FRAMED script uses
`top.location.assign` for the same set.

## @money: infinite balance, ∞ display, and which flows draw on it

- One special case in money.ts: `isMoneyAccount(userId)` (the account
  configured as `settings().money.feed`, resolved by `feedAccount()`).
  `sendMoney` skips the funds check and the wallet debit for it but still
  writes the transfer record, so payouts stay traceable.
- **Flows that draw on the infinite balance:** only payments sent through
  `sendMoney` from the money account — in v2 that is the Money Console's
  Grants (when the actor is @money) and any direct payment @money makes.
  House proceeds go the other way: `houseProceeds` CREDITS @money (sale
  commissions, seller-less sale prices, captured hashflag/auction
  proceeds) when a feed account is configured, and burns otherwise. All
  escrow flows (ads, auctions, requests, giveaways, hashflags) are funded
  by their posters/bidders/orgs, never by @money.
- ∞ surfaces: money-page.ts hero balance and send screen, the Money
  Console header/overview. Admin rankings exclude @money (money-admin top
  balances; economy.ts top lists). The public API (`public-api.ts`) still
  returns the numeric balance for the X client — deliberate, per cole's
  refinement.

## Money console vs admin money actions

money-admin.ts inventory (what exists): totals, biggest balances, per-user
payments history, user lookup, balance adjust (delta, audited), shop
items/requests, settings (transfer toggle, fee, faucet). The Money Console
reuses these handlers where they exist (lookup/history via money.ts
`payments`, adjust via the same `adjust()`, prices via the new shared
`savePrices`) and extends the gate to `viewer is @money OR staff`; actions
taken as @money are recorded with @money as the actor. No freeze/hold
exists in the codebase — none was invented. Escrow force-refund (audited)
is implemented per flow; force-settle is not offered anywhere.

## Dropped metrics (honesty rule)

- Supply-over-time chart: wallets store only current balances; there are
  no balance snapshots, so historical circulation cannot be reconstructed.
- Per-day ad spend in Flows: ad charges are per-view debits recorded as
  campaign counters (`ad_views`/`ads.spent_cents`), never as dated ledger
  rows. Ad spend appears as an all-time burned total instead.
- "Burned" counts seller-less handle sales (their price had nowhere to
  go). Minted = transfers sent by @money; house-received = transfers to
  @money; both are exact ledger sums.

## Verification (what was actually run)

- `bun build src/server.ts` — passes (1078 modules).
- `bun run test:unit` — 382 pass / 6 skip / 2 fail, identical to the
  pre-v2 baseline (the 2 fails are pre-existing network timeouts in the
  URL-fetch tests).
- Inline `<script>` parse checks (`node --check` on extracted scripts):
  admin.html OK, business-console.html OK, handles-console.html OK,
  ads-console.html OK, money-console.html OK, giveaways.html OK. Three
  unescaped apostrophes and one truncated line were caught and fixed by
  this check during the build.
- Update script test-run in a throwaway worktree at `649ff99`: ran end
  to end (backup, write, bun build check, inline-script parse check via
  Bun.Transpiler), and all 25 payload files landed byte-identical to
  HEAD; NEW-FILES.txt listed exactly the 10 new files. The rollback
  block itself is the v1 pattern (generated per-file restore lines) and
  was not force-triggered.
- NOT done: no live Postgres/Docker runtime exists in this sandbox, so
  nothing was runtime-tested — no console was clicked through, no SQL
  ran. The first real run is cole's NAS. Schema changes are idempotent
  and additive; the money/escrow SQL follows the v1 patterns but should
  be watched on first use, especially auction settlement and the
  economy queries on a populated ledger.


# Superadmin fix — build report (appended Dec 13)

Cole's order: @a becomes the superadmin on his instance, and the three
upstream superadmins come off the list on his instance. One commit
(`26b4043`) on top of v2's `85f0b76`, two files changed. Deliverable:
`~/workspace/your_files/cluck-superadmin-fix/update-cluck-superadmin-fix.sh`
+ README.txt, same self-contained pattern as v1/v2.

## Files changed

- `src/superadmins.ts` — the HARDCODED list is now a single entry:
  `screen_name: "a"`, `instance` computed as
  `new URL(PUBLIC_ORIGIN).host.toLowerCase()` (the same expression
  federation.ts uses for INSTANCE_ID, and the one this file already
  used for HERE), `user_id: null` (matches any id — @a's id is not
  known off-server and must not be required), `instance_key: null`.
  meow@xitter.opuadm.com, pozo@xitter.space and tiago@xitter.space
  are gone. The XITTER_TEST_SUPERADMINS override path is untouched
  and still wins when set (verified below).
- `src/auth.ts` — `loadViewer` marks a local viewer as superadmin
  from the list (see next section). One import added
  (`superadminNameHere` from `./superadmins`, which imports only
  `./config`, so no cycle).

## How the actor flag wiring works

Trace of the bug: the admin actor is the auth `Viewer`, passed
straight into `adminApi` and handed to every action as `a`. Its
`superadmin` field came from exactly one place — `loadViewer`'s
`s.superadmin` select, the sessions-table flag that is only ever
set for a federation visit (`acceptTicket` inserts those sessions).
A local sign-in never sets it, so @a's actor had
`superadmin: false` forever, and the three surfaces that read it
all refused or misreported him:

- `submitCluckScript` gate (`src/business-admin.ts`): "Only a
  superadmin can run a script on the server."
- admin `me` action (`src/admin.ts`): reported `superadmin: false`.
- `cluckUpdateStatus` (`src/business-admin.ts`): same false flag to
  the Cluck updates page.

`src/superadmin.ts`'s `isSuperadminViewer` already knew how to
recognise a local superadmin from the list (it is what `guard()` in
admin.ts uses to protect superadmin accounts) — the viewer flag
just never got the same treatment.

The fix, in `loadViewer`, after the row loads:

```ts
if (row && !row.instance) row.superadmin = row.superadmin || superadminNameHere(row.screen_name);
```

Local rows only: remote rows can only load at all when their
session already carries the flag (the query's WHERE clause), so
visits behave exactly as before. `superadminNameHere` is
`superadminOf(HERE, name)` with HERE === INSTANCE_ID, and the new
entry's null user_id makes the match id-independent — the same
semantics as `isSuperadminViewer`'s local branch. Since the viewer
is built per request, @a picks the flag up on his next page load;
no new sign-in is strictly required. `multiViewer`
(`src/accounts.ts`) still hard-strips `superadmin: false` when
acting as another account, deliberately — switching accounts does
not confer it, only @a's own session carries it. All three surfaces
above now read true for @a, and so do the other flag consumers:
`staffGate` no longer permission-restricts him
(`src/staff-access.ts`), his non-read admin actions get the extra
`superadmin_<action>` audit row (`src/admin.ts`), and he can
approve marketplace deliveries of any kind
(`src/money-admin.ts`).

## Side effects found (accepted, not engineered around)

From `superadminNameHere("a")` now being true on his instance:

- `src/account-settings.ts`: @a can no longer change his own
  username ("A superadmin's username can't change."). Noted in the
  README.
- `src/business.ts`: the handle-marketplace rename guard refuses
  to sell or transfer the @a handle. Noted in the README.
- `src/admin.ts` (staff create-account) and `src/invites.ts`
  (`isReserved`): "a" is a reserved handle for new accounts. It is
  taken anyway; no visible change.

From his own instance now being a "superadmin home"
(`isSuperadminHome(INSTANCE_ID)` === true):

- `src/admin.ts`: accepting a new federation key for his own
  instance now requires a superadmin actor — @a qualifies, other
  staff no longer do.
- `src/superadmin.ts`: his instance can't be emergency-defederated
  by broadcast; the superadmin home page (`/federation/superadmin`)
  and the superadmin token API now open to @a locally
  (`localSuperadmin` = list match + role admin), but with
  federation off and no other instances listed, the forms have
  nothing to target. The emergencies feed would serve his own
  issued emergencies instead of 404ing — unreachable with
  federation off.

From the upstream entries being gone (the point of the change —
his instance has federation off, so all of this is belt-and-braces
rather than a behaviour change today):

- `acceptTicket` (`src/superadmin.ts`): `activeHome(issuer)` is
  false for every remote issuer, so no remote superadmin can ever
  be issued a visit session here.
- `pollEmergencies`: the poll set is now just his own instance,
  which it skips — the instance no longer picks up upstream
  emergency defederations.
- `src/federation.ts`: `pinnedHomeKey` for xitter.space /
  xitter.opuadm.com returns undefined (their keys would fall back
  to well-known discovery), and the superadmin-home bypasses in
  `signedFetch` / `verifyIncoming` no longer apply to them.
- `src/impersonate.ts`: remote-superadmin impersonation visits can
  no longer be authorised (`superadminOf` finds nobody).
- The admin panel's federation section now lists the superadmins
  as `a@<his own host>` and reports `superadmin: true` for @a
  (`src/admin.ts`).

## Verification (what was actually run)

- `bun build src/server.ts --target=bun` — passes.
- `bun run test:unit` — 382 pass / 6 skip / 2 fail, and the same
  run on the unmodified tree (git stash) gives identical numbers;
  the 2 fails are the pre-existing network tests in
  `scripts/test-oauth-metadata.ts`. No new failures.
- The list logic was exercised directly with
  `PUBLIC_ORIGIN=https://cluck.example.com`: SUPERADMINS is the
  single `{instance: "cluck.example.com", screen_name: "a",
  user_id: null, instance_key: null}` entry; `superadminOf` matches
  @a with any id and any case; the three upstream entries match
  nothing; `isSuperadminHome` is true for his host and false for
  xitter.space. A second run with
  `FEDERATION_ALLOW_HTTP=1 XITTER_TEST_SUPERADMINS=boss@other.example`
  confirmed the env override still replaces the list.
- No HTML files were touched, so there is no new inline-script
  surface; the update script still runs the standard parse check
  over the existing console/admin pages, and it passed during the
  test run.
- Update script test-run in a throwaway worktree at `85f0b76`
  (node_modules symlinked in so the real check path ran): backup,
  write, bun build check and parse check all passed, and both
  payload files landed byte-identical to HEAD (`26b4043`); the
  backups inside the run's backup folder are byte-identical to the
  `85f0b76` versions. The rollback block is the v1/v2 per-file
  restore pattern and was not force-triggered.
- NOT done: no live Postgres/Docker runtime in this sandbox, so @a
  has not been signed in against a running server here. The first
  real run is cole's NAS; the check to watch is Admin > Cluck
  updates accepting a dropped script while signed in as @a.

## Addendum (Dec 13, later): live rollback on a v1 install, and the fix

- Cole ran the first version of the update script on his NAS,
  which is still on v1+hotfix (tree `649ff99`) — v2 was not
  installed yet. The script backed up and wrote both payload
  files fine, then its check phase failed with
  `ENOENT: no such file or directory, open 'src/ads-console.html'`
  and it rolled everything back. His site was unharmed, still on
  the old code.
- Root cause: the parse check embedded in the script opened a
  fixed list of six HTML pages unconditionally. Only
  `src/admin.html` exists on a v1 tree; `src/ads-console.html`
  and the other console pages are v2-only files, so the read
  threw and the (working-as-designed) rollback fired. The payload
  was never the problem: `src/auth.ts` and `src/superadmins.ts`
  are byte-identical between `649ff99` and `85f0b76`, so the fix
  is valid on both bases.
- The fix (script only — commit `26b4043` unchanged): the parse
  check now skips any listed page that doesn't exist in the
  target tree (`Bun.file(f).exists()` guard) and reports how many
  pages were present and checked. A page that exists but doesn't
  parse still fails the check. The bundle check is unchanged and
  still mandatory; the entry marker check (src/server.ts +
  compose.yaml) already accepted both bases.
- Re-verification, all in throwaway worktrees with real
  `bun install` so the script's local-bun check path ran:
  - At `649ff99` (v1): script completes, exit 0 — "1 of 6 pages
    present and checked"; both payload files byte-identical to
    `26b4043`, backups byte-identical to `649ff99`.
  - At `85f0b76` (v2): script completes, exit 0 — "6 of 6 pages
    present and checked"; payload and backups byte-identical as
    above.
  - Negative test at `649ff99` with a deliberately broken inline
    script in `src/admin.html`: parse check reports the error,
    script exits 1, rollback restores both payload files (empty
    diff against the base afterwards).
- README.txt updated to match: the fix works on v1+hotfix or v2,
  in either install order.

# Updates-cap raise — build report (appended Dec 13)

Cole hit the cap live: with the superadmin fix in, Admin > Cluck
updates accepted him but dropping update-cluck-business-v2.sh
(1,342,913 bytes) 500'd — queueScript threw "The file is over
1 MB." His order: raise the cap, folded into the v2 code.

## Cap inventory (previous builder, verified)

- Exactly one cap: `MAX_SCRIPT_BYTES` in `src/cluck-updates.ts`.
  The rejection copy templates from the constant
  (`` `The file is over ${MAX_SCRIPT_BYTES / 1024 / 1024} MB.` ``),
  so the message follows the number automatically.
- No client-side size check in admin.html's Cluck updates renderer
  (it displays the file size in KB only, states no limit).
- No cap in docker/updater.sh.
- server.ts's 2 MB MAX_API_BODY does not gate the panel:
  /admin/api/* is dispatched to adminApi earlier in route() than
  the serveApi branch. Bun's own body limit is 16 MB, above a
  10 MB script's JSON body.

## Files changed

- `src/cluck-updates.ts` (commit `1a2a904` on cluck-business-v1,
  on top of `26b4043`): `MAX_SCRIPT_BYTES` 1024 * 1024 →
  10 * 1024 * 1024. One line.
- `~/workspace/your_files/cluck-business-v2/update-cluck-business-v2.sh`
  regenerated: payload is now git diff `649ff99..HEAD` — 28 files
  (v2's 25 + superadmin fix's auth.ts/superadmins.ts + the cap
  raise in cluck-updates.ts). Including the superadmin fix is
  intentional and safe: cole's live tree is v1+hotfix+superadmin-fix,
  and those two payload files are identical to what he already runs.
  Script properties kept: marker check, timestamped backup +
  NEW-FILES.txt, bundle check, inline-script parse check (now with
  the exists() guard from the superadmin-fix addendum, so missing
  pages are skipped), auto-rollback, rebuild command printed.
  New size: 1,372,986 bytes — over the old cap, under the new one.
- README.txt in the same package updated: 10 MB cap, package now
  includes the superadmin fix, install by hand this time (the live
  page still enforces 1 MB until this lands), drag-and-drop works
  for future packages after.

## Verification (what was actually run)

- All 28 embedded payloads extracted from the regenerated script
  and compared against `git show HEAD:<path>`: byte-identical, 0
  mismatches. `bash -n` clean.
- Cap logic, via a bun script importing the real module
  (`scriptProblem` / `MAX_SCRIPT_BYTES` from src/cluck-updates.ts):
  MAX_SCRIPT_BYTES = 10485760; a script just over 1 MB passes
  (null); 9 MB passes; just over 10 MB is rejected with exactly
  "The file is over 10 MB."
- `bun build src/server.ts --target=bun` passes.
- `bun run test:unit` = 382 pass / 6 skip / 2 fail — identical to
  baseline (the 2 fails are the pre-existing network-timeout fetch
  tests in test-oauth-metadata.ts).
- Inline-script parse checks (Bun.Transpiler, same method as the
  update script) on all six touched HTML pages: admin.html,
  ads-console.html, business-console.html, giveaways.html,
  handles-console.html, money-console.html — all parse.
- Update script test-runs in throwaway worktrees (real
  `bun install --frozen-lockfile` first, so the script's local-bun
  check path ran; worktrees removed afterwards):
  - At `649ff99` (v1+hotfix): exit 0, checks passed, rebuild
    command printed; all 28 payload files byte-identical to HEAD.
  - At `26b4043` (cole's current live state): exit 0, checks
    passed; all 28 payload files byte-identical to HEAD.
  - Note: the first 26b4043 attempt rolled back because that
    worktree's `bun install` had silently left a corrupt
    node_modules (an empty @anthropic-ai/sdk entry), so the
    script's bundle check failed and the rollback worked exactly
    as designed. After a clean reinstall the run passed. This was
    a test-environment artifact, not a package defect — on the NAS
    the check runs inside Docker with a fresh install.
- Not runtime-tested against a live server/Postgres — first real
  run is the NAS, as with v1/v2. Nothing deployed, nothing pushed.
