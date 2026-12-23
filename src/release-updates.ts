// Admin > Cluck updates: has a new Cluck release been published on GitHub,
// and if so, does the owner want it sent to this instance or not?
//
// This is the release counterpart to update-check.ts (which watches a
// branch). Here the unit is a published release of cole's own repository
// (CLUCK_RELEASE_REPO, default autocorrectdev/cluck): the check compares
// the newest release's tag with the version this instance runs (VERSION,
// from package.json) and the panel offers two answers — send it, or not
// now. "Not now" records the tag as dismissed, so the panel stops
// offering it until a newer release appears; the release stays visible
// and can still be sent from the dismissed state. Sending uses the
// instance's own update paths, in order: the panel self-update when it
// is on, this is a git checkout, and the repository is allowed there;
// otherwise the request file the compose updater service polls
// (docker/updater.sh), which pulls the checkout on the host and rebuilds
// — the same file update-check.ts's automatic updates write. If the
// updater service isn't running, the request simply waits, and the
// status says a request is pending.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoAllowed, selfUpdateEnabled, startSelfUpdate } from "./self-update";
import { VERSION } from "./version";

export const RELEASE_REPO = process.env.CLUCK_RELEASE_REPO || "autocorrectdev/cluck";
// resolved per call, not at import: the admin actions reach this module
// through several import paths, and tests point the files elsewhere
const stateFile = () => process.env.CLUCK_RELEASE_STATE_FILE ?? "data/cluck-release-update.json";
const requestFile = () => process.env.UPDATE_REQUEST_FILE ?? "data/update-request.json";
const root = join(import.meta.dir, "..");

export type ReleaseInfo = { tag: string; name: string; published_at: string | null; url: string; notes: string };
type Decision = { tag: string; by: string; at: string };
type Applied = Decision & { via: string };
type State = { dismissed: Decision | null; applied: Applied | null; last: { release: ReleaseInfo; checked_at: string } | null };

export type ReleaseUpdateStatus = {
	repo: string;
	current: string;
	latest: ReleaseInfo | null;
	// a release newer than this instance exists at all, and the panel is
	// still offering it (not dismissed)
	newer: boolean;
	update_available: boolean;
	dismissed: Decision | null;
	applied: Applied | null;
	request_pending: boolean;
	self_update: boolean;
	checked_at: string | null;
	error: string | null;
};

// "v2.0.0" / "2.0.0" -> [2, 0, 0]; anything unparseable is null, and a
// release whose tag doesn't parse never counts as an update
export function parseVersion(tag: string): number[] | null {
	const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(tag.trim());
	if (!m) return null;
	return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function isNewer(latestTag: string, current: string): boolean {
	const a = parseVersion(latestTag);
	const b = parseVersion(current);
	if (!a || !b) return false;
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return false;
}

function loadState(): State {
	try {
		const s = JSON.parse(readFileSync(stateFile(), "utf8")) as Partial<State>;
		return { dismissed: s.dismissed ?? null, applied: s.applied ?? null, last: s.last ?? null };
	} catch {
		return { dismissed: null, applied: null, last: null };
	}
}

function saveState(s: State) {
	mkdirSync(dirname(stateFile()), { recursive: true });
	writeFileSync(stateFile(), JSON.stringify(s, null, "\t"));
}

// GitHub allows 60 requests an hour per address without a token; ETag
// answers of "not modified" don't count, so answers are kept (the same
// arrangement as update-check.ts)
const answers = new Map<string, { etag: string; body: unknown }>();

async function github(path: string): Promise<any> {
	const url = `https://api.github.com/repos/${RELEASE_REPO}${path}`;
	const kept = answers.get(url);
	const token = process.env.UPDATE_GITHUB_TOKEN;
	const r = await fetch(url, {
		headers: {
			accept: "application/vnd.github+json",
			"user-agent": "cluck-release-check",
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(kept ? { "if-none-match": kept.etag } : {}),
		},
		signal: AbortSignal.timeout(20_000),
	});
	if (r.status === 304 && kept) return kept.body;
	if (r.status === 404) return undefined;
	if ((r.status === 403 || r.status === 429) && r.headers.get("x-ratelimit-remaining") === "0") {
		const reset = new Date(Number(r.headers.get("x-ratelimit-reset")) * 1000);
		throw new Error(`GitHub's hourly limit for this server's address is used up until ${reset.toISOString().slice(11, 16)} UTC${token ? "" : "; UPDATE_GITHUB_TOKEN raises it"}`);
	}
	if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
	const body = await r.json();
	const etag = r.headers.get("etag");
	if (etag) answers.set(url, { etag, body });
	return body;
}

function toStatus(state: State, error: string | null): ReleaseUpdateStatus {
	const latest = state.last?.release ?? null;
	const newer = !!latest && isNewer(latest.tag, VERSION);
	const dismissed = latest && state.dismissed?.tag === latest.tag ? state.dismissed : null;
	const applied = latest && state.applied?.tag === latest.tag ? state.applied : null;
	return {
		repo: RELEASE_REPO,
		current: VERSION,
		latest,
		newer,
		update_available: newer && !dismissed && !applied,
		dismissed,
		applied,
		request_pending: existsSync(requestFile()),
		self_update: selfUpdateEnabled() && existsSync(join(root, ".git")) && repoAllowed(RELEASE_REPO),
		checked_at: state.last?.checked_at ?? null,
		error,
	};
}

export function releaseUpdateStatus(): ReleaseUpdateStatus {
	return toStatus(loadState(), null);
}

// asks GitHub for the newest published release and remembers it. Panel
// polls don't force: a check younger than a minute is reused, so the
// hourly allowance isn't spent re-asking.
export async function checkReleaseUpdate(force = false): Promise<ReleaseUpdateStatus> {
	const state = loadState();
	if (!force && state.last && Date.now() - Date.parse(state.last.checked_at) < 60_000) return toStatus(state, null);
	try {
		const rel = await github("/releases/latest");
		if (!rel?.tag_name) throw new Error(`No release is published in ${RELEASE_REPO} yet`);
		const release: ReleaseInfo = {
			tag: String(rel.tag_name),
			name: String(rel.name ?? rel.tag_name),
			published_at: rel.published_at ?? null,
			url: String(rel.html_url ?? `https://github.com/${RELEASE_REPO}/releases`),
			notes: String(rel.body ?? "").trim().slice(0, 500),
		};
		state.last = { release, checked_at: new Date().toISOString() };
		saveState(state);
		return toStatus(state, null);
	} catch (e) {
		return toStatus(state, e instanceof Error ? e.message : String(e));
	}
}

// "not now": this release stops being offered. A newer one will be.
export function dismissReleaseUpdate(by: string): ReleaseUpdateStatus {
	const state = loadState();
	if (!state.last) throw new Error("Check for an update first.");
	state.dismissed = { tag: state.last.release.tag, by, at: new Date().toISOString() };
	saveState(state);
	return toStatus(state, null);
}

// "send it": hand the newest release to the instance's update path (see
// the note at the top for which, and what happens when neither can run
// right away). Sending clears any dismissal of the same release.
export async function applyReleaseUpdate(by: string): Promise<ReleaseUpdateStatus> {
	let status = await checkReleaseUpdate(false);
	if (!status.latest) throw new Error(status.error ?? "Check for an update first.");
	if (!status.newer) throw new Error(`This instance already runs ${status.current}; ${status.latest.tag} is not newer.`);
	const tag = status.latest.tag;
	let via: string;
	if (status.self_update) {
		startSelfUpdate(by, RELEASE_REPO, "main");
		via = "the panel self-update";
	} else {
		mkdirSync(dirname(requestFile()), { recursive: true });
		writeFileSync(requestFile(), JSON.stringify({ tag, repo: RELEASE_REPO, branch: "main", by, at: new Date().toISOString() }));
		via = "the updater service";
	}
	const state = loadState();
	state.applied = { tag, by, at: new Date().toISOString(), via };
	if (state.dismissed?.tag === tag) state.dismissed = null;
	saveState(state);
	status = toStatus(state, null);
	return status;
}
