// Who wears a checkmark (model.ts isVerified): an account with a badge of its
// own, and an organisation's affiliate while affiliate_checkmarks is on.
import { afterEach, expect, test } from "bun:test";
import type { User } from "../src/auth";
import { isVerified, userResult, verifiedSince } from "../src/model";
import { settings } from "../src/settings";

const org = { screen_name: "acme", name: "Acme", avatar_url: null, since: "2026-01-02T00:00:00Z" };
const person = (extra: Partial<User> = {}) => ({ id: "1", screen_name: "jo", name: "Jo", verified_type: null, created_at: new Date("2024-01-01T00:00:00Z"), ...extra }) as User;

afterEach(() => {
	settings().features.affiliate_checkmarks = true;
});

test("affiliates get a checkmark by default", () => {
	const u = person({ org } as Partial<User>);
	expect(isVerified(u)).toBe(true);
	expect(verifiedSince(u)?.toISOString()).toBe("2026-01-02T00:00:00.000Z");
});

test("with affiliate checkmarks off, an affiliate has none", () => {
	settings().features.affiliate_checkmarks = false;
	const u = person({ org } as Partial<User>);
	expect(isVerified(u)).toBe(false);
	expect(verifiedSince(u)).toBe(null);
	expect(userResult(u).is_blue_verified).toBe(false);
});

test("with affiliate checkmarks off, an affiliate's own badge still shows", () => {
	settings().features.affiliate_checkmarks = false;
	const u = person({ org, verified_type: "blue", verified_at: "2025-05-05T00:00:00Z" } as Partial<User>);
	expect(isVerified(u)).toBe(true);
	expect(verifiedSince(u)?.toISOString()).toBe("2025-05-05T00:00:00.000Z");
	expect(JSON.stringify(userResult(u).verification_info)).not.toContain("affiliate of");
});

const builderBadge = { color: "#14b8a6", label: "This account is Premium because it’s an affiliate of @DFPP on Cluck!", granted_at: "2026-03-04T00:00:00Z" };

test("a builder badge alone makes an account verified", () => {
	const u = person({ builder_badge: builderBadge } as Partial<User>);
	expect(isVerified(u)).toBe(true);
	expect(userResult(u).is_blue_verified).toBe(true);
	expect(verifiedSince(u)?.toISOString()).toBe("2026-03-04T00:00:00.000Z");
});

test("a builder badge's sheet is its own text, handles linked", () => {
	const u = person({ builder_badge: builderBadge } as Partial<User>);
	const info = userResult(u).verification_info as any;
	expect(info.reason.description.text).toBe(builderBadge.label);
	const mention = info.reason.description.entities.find((e: any) => e.ref.url.endsWith("/DFPP"));
	expect(mention).toBeDefined();
	expect(builderBadge.label.slice(mention.from_index, mention.to_index)).toBe("@DFPP");
	expect(info.reason.verified_since_msec).toBe(String(new Date("2026-03-04T00:00:00Z").getTime()));
});

test("a builder badge takes precedence over an affiliate's sheet", () => {
	const u = person({ org, builder_badge: builderBadge } as Partial<User>);
	const info = userResult(u).verification_info as any;
	expect(info.reason.description.text).toBe(builderBadge.label);
	expect(verifiedSince(u)?.toISOString()).toBe("2026-03-04T00:00:00.000Z");
});

test("a builder badge's extras don't change its sheet or its verified state", () => {
	const u = person({ builder_badge: { ...builderBadge, extras: { bio: true, radar: true, upload: true, glow: true, coins: 500 } } } as Partial<User>);
	expect(isVerified(u)).toBe(true);
	const info = userResult(u).verification_info as any;
	expect(info.reason.description.text).toBe(builderBadge.label);
	expect(verifiedSince(u)?.toISOString()).toBe("2026-03-04T00:00:00.000Z");
});
