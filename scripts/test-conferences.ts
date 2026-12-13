import { expect, test } from "bun:test";
import { isReserved } from "../src/invites";
import { TIDY_SCRIPT, TOPNAV_SCRIPT, hideCss, isConferencesPath } from "../src/tidy";

// The Conferences trap: X's video-meeting screen has no backend here and no
// way back, so its paths bounce home. The match has to be exact or one
// segment deeper — a lookalike handle or a neighbouring page is not a trap.
test("conferences paths match, exactly and below", () => {
	expect(isConferencesPath("/i/conferences")).toBe(true);
	expect(isConferencesPath("/i/conferences/abc123")).toBe(true);
	expect(isConferencesPath("/conferences")).toBe(true);
	expect(isConferencesPath("/conferences/abc123")).toBe(true);
});

test("lookalikes and neighbours do not match", () => {
	expect(isConferencesPath("/conferencesx")).toBe(false);
	expect(isConferencesPath("/i/conferencesx")).toBe(false);
	expect(isConferencesPath("/conferences-foo")).toBe(false);
	expect(isConferencesPath("/i/conference")).toBe(false);
	expect(isConferencesPath("/i/calls")).toBe(false);
	expect(isConferencesPath("/home")).toBe(false);
	expect(isConferencesPath("/")).toBe(false);
});

test("the injected scripts carry the same bounce", () => {
	expect(TIDY_SCRIPT).toContain("/i/conferences");
	expect(TOPNAV_SCRIPT).toContain("/i/conferences");
	expect(TOPNAV_SCRIPT).toContain('location.assign("/home")');
});

test("the client's links to it are hidden, and the name is reserved", () => {
	expect(hideCss()).toContain('a[href="/i/conferences"]');
	expect(isReserved("conferences")).toBe(true);
	expect(isReserved("Conferences")).toBe(true);
});
