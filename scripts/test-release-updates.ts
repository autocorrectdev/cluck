// Cluck release updates (release-updates.ts): version comparison, the
// dismissed/applied decisions kept in the state file, and a check against
// a stubbed GitHub. The state file and the updater request file are
// pointed at a scratch directory before the module is imported.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "cluck-release-test-"));
process.env.CLUCK_RELEASE_STATE_FILE = join(scratch, "state.json");
process.env.UPDATE_REQUEST_FILE = join(scratch, "update-request.json");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const { parseVersion, isNewer, releaseUpdateStatus, checkReleaseUpdate, dismissReleaseUpdate, applyReleaseUpdate } = await import("../src/release-updates");
const { VERSION } = await import("../src/version");

const realFetch = globalThis.fetch;
function stubGithub(release: unknown, status = 200) {
	globalThis.fetch = (async () => ({
		status,
		ok: status >= 200 && status < 300,
		headers: { get: (n: string) => (n.toLowerCase() === "etag" ? '"test-etag"' : null) },
		json: async () => release,
	})) as unknown as typeof fetch;
}
afterAll(() => { globalThis.fetch = realFetch; });

describe("parseVersion / isNewer", () => {
	test("parses tags with or without the v", () => {
		expect(parseVersion("v2.0.0")).toEqual([2, 0, 0]);
		expect(parseVersion("2.1")).toEqual([2, 1, 0]);
		expect(parseVersion("v1.0.1")).toEqual([1, 0, 1]);
		expect(parseVersion("chick")).toBeNull();
		expect(parseVersion("v2")).toBeNull();
	});
	test("compares numerically, not as text", () => {
		expect(isNewer("v2.0.0", "1.0.0")).toBe(true);
		expect(isNewer("v10.0.0", "2.0.0")).toBe(true);
		expect(isNewer("v2.0.1", "2.0.0")).toBe(true);
		expect(isNewer("v2.0.0", "2.0.0")).toBe(false);
		expect(isNewer("v1.9.9", "2.0.0")).toBe(false);
		expect(isNewer("garbage", "2.0.0")).toBe(false);
	});
	test("this build's own version parses", () => {
		expect(parseVersion(VERSION)).not.toBeNull();
	});
});

describe("the check, the dismissal and the send", () => {
	const tag = `v${Number(parseVersion(VERSION)![0]) + 1}.0.0`;
	test("a newer published release is offered", async () => {
		stubGithub({ tag_name: tag, name: "Next", published_at: "2026-12-23T00:00:00Z", html_url: "https://example.invalid/rel", body: "notes" });
		const s = await checkReleaseUpdate(true);
		expect(s.error).toBeNull();
		expect(s.latest?.tag).toBe(tag);
		expect(s.newer).toBe(true);
		expect(s.update_available).toBe(true);
	});
	test("not now records the dismissal and stops the offer", async () => {
		const s = dismissReleaseUpdate("boss");
		expect(s.dismissed?.tag).toBe(tag);
		expect(s.dismissed?.by).toBe("boss");
		expect(s.update_available).toBe(false);
		expect(s.newer).toBe(true);
		// and it survives a fresh read of the state file
		expect(releaseUpdateStatus().dismissed?.tag).toBe(tag);
	});
	test("sending hands the release to the updater request file and clears the dismissal", async () => {
		const s = await applyReleaseUpdate("boss");
		expect(s.applied?.tag).toBe(tag);
		expect(s.applied?.via).toBe("the updater service");
		expect(s.dismissed).toBeNull();
		expect(s.request_pending).toBe(true);
		const req = JSON.parse(readFileSync(join(scratch, "update-request.json"), "utf8"));
		expect(req.tag).toBe(tag);
		expect(req.repo).toBe(s.repo);
		expect(existsSync(join(scratch, "update-request.json"))).toBe(true);
	});
	test("an older release is no update at all", async () => {
		stubGithub({ tag_name: "v0.0.1", name: "Old", published_at: null, html_url: "https://example.invalid/old", body: "" });
		const s = await checkReleaseUpdate(true);
		expect(s.newer).toBe(false);
		expect(s.update_available).toBe(false);
		await expect(applyReleaseUpdate("boss")).rejects.toThrow("not newer");
	});
	test("a failed check keeps the last good answer and reports the error", async () => {
		globalThis.fetch = (async () => { throw new Error("network down"); }) as unknown as typeof fetch;
		const s = await checkReleaseUpdate(true);
		expect(s.error).toContain("network down");
		expect(s.latest?.tag).toBe("v0.0.1");
		globalThis.fetch = realFetch;
	});
});
