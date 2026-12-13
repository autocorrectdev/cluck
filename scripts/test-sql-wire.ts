// Regression tests for two v2 defects that only exist on the wire, where
// neither the transpiler nor the type checker can see them:
//
//   1. blocks.ts's stealthFor (and admin.ts's user-directory godClause) put a
//      bare array parameter after IN — "not in $6 ::text[]" — which
//      PostgreSQL rejects with 42601. The fragment rides in outOfView(), so
//      the For You feed, Following, suggested accounts, search and the list
//      surfaces all failed on every request.
//   2. godmode.ts called vaultOf/vaultedByOther through a re-export, which
//      creates no local binding: the portal's overview/vault/managed-account
//      actions threw ReferenceError and returned 500.
//
// The real work runs in scripts/wire-probe.ts, a child process: this suite
// shares one process across files, and db.ts pins DATABASE_URL the first
// time any file loads it, so the probe gets a process of its own where a
// fake PostgreSQL server can be the database. It drives the real code
// paths and reports every query's exact text and bind count; the tests
// below assert on that capture.

import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

type Capture = { query: string; binds: number };
type PathResult = { queries: Capture[]; status?: number; error?: string };

const maxParam = (query: string) => {
	let max = 0;
	for (const m of query.matchAll(/\$(\d+)/g)) max = Math.max(max, Number(m[1]));
	return max;
};

let results: Record<string, PathResult> = {};

beforeAll(async () => {
	const probe = Bun.spawn([process.execPath, join(import.meta.dir, "wire-probe.ts")], { stdout: "pipe", stderr: "pipe" });
	const timer = setTimeout(() => probe.kill(), 60_000);
	const [out, err] = await Promise.all([new Response(probe.stdout).text(), new Response(probe.stderr).text()]);
	await probe.exited;
	clearTimeout(timer);
	const line = out.split("\n").find((l) => l.startsWith("WIRE-RESULT "));
	if (!line) throw new Error(`wire probe produced no result (exit ${probe.exitCode}): ${err.slice(-2000)}`);
	results = JSON.parse(line.slice("WIRE-RESULT ".length));
}, 90_000);

const path = (name: string): PathResult => {
	const r = results[name];
	expect(r, `probe path ${name}`).toBeDefined();
	expect(r.error, `${name} threw`).toBeUndefined();
	return r;
};

// every query a path issued: no bare parameter after IN (the 42601 defect),
// and the values bound match the placeholders the text declares
const check = (r: PathResult) => {
	expect(r.queries.length).toBeGreaterThan(0);
	for (const c of r.queries) {
		expect(c.query).not.toMatch(/\bin\s+\$\d+/i);
		expect(c.binds).toBe(maxParam(c.query));
	}
};

describe("SQL the server actually sends", () => {
	test("outOfView (stealth fragment) builds legal SQL", () => {
		const r = path("outOfView");
		check(r);
		expect(r.queries.some((c) => c.query.includes("<> all("))).toBe(true);
	});

	test("rankedFeed (For You) builds legal SQL", () => {
		check(path("rankedFeed"));
	});

	test("suggestedUsers builds legal SQL", () => {
		check(path("suggestedUsers"));
	});

	test("admin users directory builds legal SQL for non-root staff", () => {
		const r = path("adminUsers");
		expect(r.status).toBe(200);
		check(r);
		expect(r.queries.some((c) => c.query.includes("<> all("))).toBe(true);
	});

	test("godmode overview answers instead of throwing", () => {
		const r = path("godmodeOverview");
		expect(r.status).toBe(200);
		check(r);
	});
});
