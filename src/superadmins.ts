import { PUBLIC_ORIGIN } from "./config";
import { settings } from "./settings";

export type Superadmin = { readonly instance: string; readonly screen_name: string; readonly user_id: string | null; readonly instance_key: string | null };

// This instance's root superadmin is its owner account, @a here: the upstream
// network's superadmins were removed on the owner's word (this fork does not
// federate). The entry is computed from PUBLIC_ORIGIN so it names this
// server's host, whatever it is set to, and carries no user id or key: @a is
// whoever holds that name on this instance.
const HARDCODED: readonly Superadmin[] = [
	{ instance: new URL(PUBLIC_ORIGIN).host.toLowerCase(), screen_name: "a", user_id: null, instance_key: null },
];

const testing = process.env.FEDERATION_ALLOW_HTTP && process.env.XITTER_TEST_SUPERADMINS;

export const SUPERADMINS: readonly Superadmin[] = Object.freeze(
	(testing
		? String(testing)
				.split(",")
				.map((s) => {
					const [screen_name, instance] = s.trim().split("@");
					return { instance, screen_name, user_id: null, instance_key: null };
				})
		: HARDCODED
	).map((s) => Object.freeze({ ...s })),
);

const HERE = new URL(PUBLIC_ORIGIN).host.toLowerCase();

// The code-level entry for this instance: the root superadmin account. It is
// never stored in settings and can never be removed; membership management
// (invites and revokes, godmode.ts) belongs to it alone.
export const ROOT_SUPERADMIN: Superadmin | undefined = SUPERADMINS.find((s) => s.instance === HERE);
export const rootName = (): string | null => ROOT_SUPERADMIN?.screen_name ?? null;
export const isRootName = (screenName: string) => !!ROOT_SUPERADMIN && ROOT_SUPERADMIN.screen_name.toLowerCase() === screenName.toLowerCase();

// Accounts the root has granted superadmin to (settings; godmode.ts writes
// them). Names only: a grant follows the name, like the root entry does.
export const grantedNames = (): string[] => (settings().superadmins?.granted ?? []).map((n) => String(n).toLowerCase());

// every local superadmin name, root first, lowercased: the merged list the
// whole godmode feature set answers to
export const allSuperadminNames = (): string[] => [
	...new Set([...SUPERADMINS.filter((s) => s.instance === HERE).map((s) => s.screen_name.toLowerCase()), ...grantedNames()]),
];

export const isSuperadminHome = (instance: string) => SUPERADMINS.some((s) => s.instance === instance);

export const superadminOf = (instance: string, screenName: string, userId?: string) => {
	if (!screenName) return undefined;
	const code = SUPERADMINS.find((s) => s.instance === instance && s.screen_name.toLowerCase() === screenName.toLowerCase() && (userId === undefined || !s.user_id || s.user_id === userId));
	if (code) return code;
	// a granted account counts only here, on its home instance
	if (instance === HERE && grantedNames().includes(screenName.toLowerCase()))
		return { instance: HERE, screen_name: screenName, user_id: null, instance_key: null } as Superadmin;
	return undefined;
};

export const superadminNameHere = (screenName: string) => !!superadminOf(HERE, screenName);

export const pinnedHomeKey = (instance: string) => SUPERADMINS.find((s) => s.instance === instance && s.instance_key)?.instance_key ?? undefined;

// The one helper every godmode feature asks: is this viewer a local
// superadmin account (root or granted)? A superadmin visiting from their
// home instance is not one — their viewer carries an instance.
export const isLocalSuperadminViewer = (viewer: { screen_name: string; instance?: string | null } | null | undefined): boolean =>
	!!viewer && !viewer.instance && superadminNameHere(viewer.screen_name);

// the root account itself, as a viewer: exempt from godmode's own internal
// limits (the broadcast cooldown and the like) wherever they are imposed
export const isRootViewer = (viewer: { screen_name: string; instance?: string | null } | null | undefined): boolean =>
	!!viewer && !viewer.instance && isRootName(viewer.screen_name);

// ------------------------------------------------- godmode permissions
// Every godmode power has a key here. The root sets each key's scope in
// settings (superadmins.scopes): "members" (every godmode account),
// "root" (the root account only) or "off" (no member at all). On top of
// that, the root can override a single member per key (superadmins
// .overrides, by user id): "allow" or "deny". Resolution in canUse():
// the root always can → a member override wins → the global scope. The
// toggles can never lock the root out of anything. The angel badge's look
// is deliberately NOT a power here: it is the root's emblem control.
export const GODMODE_POWERS = {
	free: "Free purchases (ads, hashflags, handles, auctions cost 0)",
	rate_limits: "No rate limits or daily caps",
	stealth: "Stealth mode (hide from everyone, or from specific accounts)",
	post_style: "Post styling (frames, text treatments, signatures)",
	profile_style: "Profile styling (backgrounds, banner, name, widget)",
	avatar_own: "Avatar cosmetics (shapes, overlays, crown, rings)",
	broadcast: "Broadcasts to every account",
	spotlight: "The instance Spotlight",
	smite: "Smite (hard-erase an account)",
	timeout: "Timeout and shadowban",
	watchlist: "The watchlist",
	emoji: "Personal emoji",
	backdate: "Backdating and re-dating posts",
	vault: "The handle vault",
	xray: "Profile X-ray (visitors and post stats)",
	ghost: "Ghost reading",
	aura: "Aura boost",
	golden_replies: "Golden replies",
	search_priority: "Search priority",
	featured_posts: "Featured posts",
	featured_replies: "Featured replies",
	dm_override: "DM override (message anyone)",
	pulse: "Instance Pulse",
	forensics: "Follower forensics",
	api_tokens: "API tokens in the portal",
	scheduling: "Scheduling without caps, with recurring posts",
	mentions: "Mention and quote alerts, always individual",
	follow_all: "Follow / unfollow everyone",
	bulk_cleanup: "Bulk cleanup of own posts",
	trash: "Self trash (restorable deletes)",
	sessions: "Session control and login alerts",
	lookalike: "The lookalike shield",
	radar: "Radar without the keyword cap",
	sign_in_as: "Sign in as other accounts",
	managed: "Managed accounts",
	membership: "Invite and remove godmode members",
	mood: "Instance mood (banner and accent)",
	backup: "Instance backup download",
	maintenance: "Maintenance mode",
	author_any: "Author-level control of any post",
	avatar_gift: "Gift avatar styles to any account",
	verification_builder: "Verification Builder (gift custom checkmarks)",
	joined: "Custom joined date",
	checkmark: "The godmode checkmark",
	bless_reaction: "Bless reactions on posts",
	banner_anim: "Animated profile banner",
	profile_song: "Profile song",
	gold_bubbles: "Gold chat bubbles",
	engagement_xray: "Engagement X-ray: who liked and bookmarked a post",
	owner_strip: "The owner strip on the home timeline",
	peek: "Peek mode: browse as a regular user",
} as const;

// The perks system (godmode.ts): the root can hand individual godmode
// things to a specific account WITHOUT making it a godmode member —
// @cluck is the intended first holder. Only cosmetic/personal powers are
// grantable; anything that acts on other accounts or the instance is not.
export const PERK_KEYS = ["avatar_own", "post_style", "profile_style", "joined", "checkmark", "emoji", "vault", "backdate", "trash", "ghost", "banner_anim", "profile_song"] as const;
export const perksOf = (userId: string): string[] => (settings().user_perks?.[userId] ?? []).filter((k: string) => (PERK_KEYS as readonly string[]).includes(k));
export const hasPerk = (userId: string, key: string): boolean => (PERK_KEYS as readonly string[]).includes(key) && perksOf(userId).includes(key);

// The Verification Builder's power extras: a gifted badge can carry the
// radar and rate_limits powers for its holder (its other extras — the
// long bio, the coin gift, the glow — are read off the badge row itself,
// not through this gate). godmode.ts mirrors them into the
// builder_powers settings group on every grant, edit and revoke;
// builder_badges stays the source of truth. Kept apart from user_perks:
// revoking a badge takes back exactly what the badge gave, never a perk
// the root handed out itself.
export const BUILDER_POWER_KEYS = ["radar", "rate_limits"] as const;
export const builderPowersOf = (userId: string): string[] => (settings().builder_powers?.[userId] ?? []).filter((k: string) => (BUILDER_POWER_KEYS as readonly string[]).includes(k));
export const hasBuilderPower = (userId: string, key: string): boolean => (BUILDER_POWER_KEYS as readonly string[]).includes(key) && builderPowersOf(userId).includes(key);
export type GodmodePower = keyof typeof GODMODE_POWERS;
export const GODMODE_POWER_KEYS = Object.keys(GODMODE_POWERS) as GodmodePower[];

// the powers that ship root-only, per the owner's orders across the build
const ROOT_DEFAULT_POWERS: ReadonlySet<string> = new Set(["sign_in_as", "managed", "membership", "mood", "backup", "maintenance", "author_any", "avatar_gift", "verification_builder", "owner_strip", "peek"]);

export type PowerScope = "members" | "root" | "off";
export const powerScope = (key: GodmodePower): PowerScope => {
	const set = (settings().superadmins as { scopes?: Record<string, string> })?.scopes?.[key];
	if (set === "members" || set === "root" || set === "off") return set;
	return ROOT_DEFAULT_POWERS.has(key) ? "root" : "members";
};

type ScopedViewer = { id?: string; screen_name: string; instance?: string | null } | null | undefined;

// THE gate every godmode power routes through
export const canUse = (viewer: ScopedViewer, key: GodmodePower): boolean => {
	// a held perk passes its own gate even for a non-member; so does a
	// Verification Builder badge's power extra
	if (!isLocalSuperadminViewer(viewer)) return !!viewer?.id && (hasPerk(String(viewer.id), key) || hasBuilderPower(String(viewer.id), key));
	if (isRootViewer(viewer)) return true;
	const overrides = (settings().superadmins as { overrides?: Record<string, Record<string, string>> })?.overrides;
	const mine = viewer?.id ? overrides?.[String(viewer.id)]?.[key] : undefined;
	if (mine === "allow") return true;
	if (mine === "deny") return false;
	return powerScope(key) === "members";
};

// the same answer for an account id + name (server paths that hold a user
// row rather than a viewer)
export const canUseAccount = (userId: string, screenName: string, key: GodmodePower): boolean =>
	canUse({ id: userId, screen_name: screenName }, key);
