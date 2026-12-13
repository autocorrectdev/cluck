// Post styles for godmode accounts (feature 11 grown up): every post a
// godmode account makes carries a style object — the author's account
// default at posting time, restylable afterwards in the portal. The style
// rides on the post's API serialization (model.ts) and the injected client
// script (tidy.ts's GODMODE_SCRIPT) renders it. Kept in its own module so
// posts.ts and godmode.ts share the one validation.

export type PostStyle = {
	frame: "none" | "gold" | "rainbow" | "neon" | "frosted";
	bg: "none" | "gold" | "dark" | "accent";
	text: "normal" | "shimmer" | "serif" | "mono";
	entrance: "none" | "fade" | "slide" | "rise";
	signature: string;
	accent: string;
};

export const DEFAULT_POST_STYLE: PostStyle = { frame: "gold", bg: "none", text: "normal", entrance: "fade", signature: "", accent: "#e2b719" };

const FRAMES = ["none", "gold", "rainbow", "neon", "frosted"];
const BGS = ["none", "gold", "dark", "accent"];
const TEXTS = ["normal", "shimmer", "serif", "mono"];
const ENTRANCES = ["none", "fade", "slide", "rise"];

// what an untrusted style object may become; the signature cap is the one
// limit godmode puts on granted accounts here (the root is exempt, and
// even the root's is capped at 500 so a post stays a post)
export function cleanPostStyle(raw: unknown, root: boolean): PostStyle {
	const b = (raw ?? {}) as Record<string, unknown>;
	const pick = (v: unknown, allowed: string[], fallback: string) => (typeof v === "string" && allowed.includes(v) ? v : fallback);
	const sigCap = root ? 500 : 80;
	return {
		frame: pick(b.frame, FRAMES, DEFAULT_POST_STYLE.frame) as PostStyle["frame"],
		bg: pick(b.bg, BGS, DEFAULT_POST_STYLE.bg) as PostStyle["bg"],
		text: pick(b.text, TEXTS, DEFAULT_POST_STYLE.text) as PostStyle["text"],
		entrance: pick(b.entrance, ENTRANCES, DEFAULT_POST_STYLE.entrance) as PostStyle["entrance"],
		signature: typeof b.signature === "string" ? b.signature.trim().slice(0, sigCap) : "",
		accent: typeof b.accent === "string" && /^#[0-9a-f]{6}$/i.test(b.accent) ? b.accent : DEFAULT_POST_STYLE.accent,
	};
}

// the account default a godmode author's new posts are born with
export const defaultStyleOf = (preferences: Record<string, any> | null | undefined, root: boolean): PostStyle =>
	cleanPostStyle(preferences?.post_style ?? DEFAULT_POST_STYLE, root);
