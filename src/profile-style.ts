// Profile styles for godmode accounts: one style object per account
// (users.profile_style), rendered on the client profile page by the
// injected script (tidy.ts's GODMODE_SCRIPT), which reads it from the
// public endpoint in godmode.ts. The badge arrangement is the one part
// the server itself applies (model.ts), because it decides what the API
// says the account wears. Same discipline as post-style.ts: anything
// untrusted is cleaned to safe defaults here.

export const AVATAR_SHAPES = [
	"circle", "squircle", "rounded", "rectangle", "pill", "arch", "teardrop", "triangle", "diamond",
	"parallelogram", "pentagon", "hexagon", "octagon", "shield", "star", "starburst", "heart", "flower", "crescent",
] as const;
export type AvatarShape = (typeof AVATAR_SHAPES)[number];
export const AVATAR_OVERLAYS = ["halo", "wings", "crown"] as const;

export type ProfileStyle = {
	bg_kind: "none" | "gradient" | "aurora" | "image";
	bg_from: string;
	bg_to: string;
	bg_image_data: string; // the uploaded background, base64, kept in the style object itself; the public endpoint serves it by URL instead of inlining it
	bg_image_mime: string;
	banner_anim_data: string; // an animated banner (GIF or short looping video), same storage pattern as the background
	banner_anim_mime: string;
	song_data: string; // a short profile song clip, same storage pattern; only ever played on a visitor's click
	song_mime: string;
	song_title: string;
	banner: "plain" | "shine" | "parallax" | "overlay";
	avatar_shape: AvatarShape;
	avatar_shape_alt1: "" | AvatarShape;
	avatar_shape_alt2: "" | AvatarShape;
	avatar_overlays: ("halo" | "wings" | "crown")[];
	crown_style: "classic" | "spiky" | "tiara";
	crown_jewel: "gem" | "star" | "heart" | "bolt" | "initial";
	crown_jewel_color: string;
	halo_color: string;
	wings_color: string;
	avatar_morph: boolean;
	avatar_spin: boolean;
	avatar_hover: boolean;
	ring_style: "none" | "solid" | "double" | "dashed" | "gradient";
	ring_color: string;
	name_font: "default" | "serif" | "mono" | "condensed";
	name_gradient: boolean;
	name_from: string;
	name_to: string;
	bio_links: boolean;
	marquee: string;
	showcase: string[];
	intro: "none" | "sweep" | "reveal";
	widget_kind: "none" | "text" | "age" | "views";
	widget_title: string;
	widget_body: string;
	badges_angel: boolean;
	badges_check: boolean;
	badges_order: "angel-first" | "check-first";
};

export const DEFAULT_PROFILE_STYLE: ProfileStyle = {
	bg_kind: "none",
	bg_from: "#1d9bf0",
	bg_to: "#7856ff",
	bg_image_data: "",
	bg_image_mime: "",
	banner_anim_data: "",
	banner_anim_mime: "",
	song_data: "",
	song_mime: "",
	song_title: "",
	banner: "plain",
	avatar_shape: "circle",
	avatar_shape_alt1: "",
	avatar_shape_alt2: "",
	avatar_overlays: [],
	crown_style: "classic",
	crown_jewel: "gem",
	crown_jewel_color: "#f4212e",
	halo_color: "#e2b719",
	wings_color: "#e2b719",
	avatar_morph: false,
	avatar_spin: false,
	avatar_hover: true,
	ring_style: "solid",
	ring_color: "#e2b719",
	name_font: "default",
	name_gradient: true,
	name_from: "#f6c453",
	name_to: "#fff3b0",
	bio_links: true,
	marquee: "",
	showcase: [],
	intro: "none",
	widget_kind: "none",
	widget_title: "",
	widget_body: "",
	badges_angel: true,
	badges_check: true,
	badges_order: "angel-first",
};

const BANNERS = ["plain", "shine", "parallax", "overlay"];
const SHAPES: string[] = [...AVATAR_SHAPES];
const RINGS = ["none", "solid", "double", "dashed", "gradient"];
const CROWNS = ["classic", "spiky", "tiara"];
const JEWELS = ["gem", "star", "heart", "bolt", "initial"];
const FONTS = ["default", "serif", "mono", "condensed"];
const INTROS = ["none", "sweep", "reveal"];
const WIDGETS = ["none", "text", "age", "views"];
const BG_KINDS = ["none", "gradient", "aurora", "image"];
const hex = (v: unknown, fallback: string) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback);

// text caps follow the godmode rule: a cap for granted accounts, the root
// exempt (kept under an absolute ceiling so a profile stays a profile)
export function cleanProfileStyle(raw: unknown, root: boolean): ProfileStyle {
	const b = (raw ?? {}) as Record<string, any>;
	const d = DEFAULT_PROFILE_STYLE;
	const pick = (v: unknown, allowed: string[], fallback: string) => (typeof v === "string" && allowed.includes(v) ? v : fallback);
	const textCap = root ? 500 : 120;
	return {
		bg_kind: pick(b.bg_kind, BG_KINDS, d.bg_kind) as ProfileStyle["bg_kind"],
		bg_from: hex(b.bg_from, d.bg_from),
		bg_to: hex(b.bg_to, d.bg_to),
		bg_image_data: typeof b.bg_image_data === "string" ? b.bg_image_data : "",
		banner_anim_data: typeof b.banner_anim_data === "string" ? b.banner_anim_data : "",
		banner_anim_mime: ["image/gif", "video/mp4", "video/webm"].includes(String(b.banner_anim_mime)) ? String(b.banner_anim_mime) : "",
		song_data: typeof b.song_data === "string" ? b.song_data : "",
		song_mime: ["audio/mpeg", "audio/ogg", "audio/wav", "audio/mp4"].includes(String(b.song_mime)) ? String(b.song_mime) : "",
		song_title: typeof b.song_title === "string" ? b.song_title.trim().slice(0, 80) : "",
		bg_image_mime: typeof b.bg_image_mime === "string" ? b.bg_image_mime : "",
		banner: pick(b.banner, BANNERS, d.banner) as ProfileStyle["banner"],
		avatar_shape: pick(b.avatar_shape, SHAPES, d.avatar_shape) as ProfileStyle["avatar_shape"],
		avatar_shape_alt1: b.avatar_shape_alt1 === "" ? "" : (pick(b.avatar_shape_alt1, SHAPES, "") as ProfileStyle["avatar_shape_alt1"]),
		avatar_shape_alt2: b.avatar_shape_alt2 === "" ? "" : (pick(b.avatar_shape_alt2, SHAPES, "") as ProfileStyle["avatar_shape_alt2"]),
		avatar_overlays: Array.isArray(b.avatar_overlays) ? [...new Set(b.avatar_overlays.map((x: unknown) => String(x)).filter((x: string) => (AVATAR_OVERLAYS as readonly string[]).includes(x)))] as ProfileStyle["avatar_overlays"] : [],
		crown_style: pick(b.crown_style, CROWNS, d.crown_style) as ProfileStyle["crown_style"],
		crown_jewel: pick(b.crown_jewel, JEWELS, d.crown_jewel) as ProfileStyle["crown_jewel"],
		crown_jewel_color: hex(b.crown_jewel_color, d.crown_jewel_color),
		halo_color: hex(b.halo_color, d.halo_color),
		wings_color: hex(b.wings_color, d.wings_color),
		avatar_morph: b.avatar_morph === true,
		avatar_spin: b.avatar_spin === true,
		avatar_hover: b.avatar_hover !== false,
		ring_style: pick(b.ring_style, RINGS, d.ring_style) as ProfileStyle["ring_style"],
		ring_color: hex(b.ring_color, d.ring_color),
		name_font: pick(b.name_font, FONTS, d.name_font) as ProfileStyle["name_font"],
		name_gradient: b.name_gradient !== false,
		name_from: hex(b.name_from, d.name_from),
		name_to: hex(b.name_to, d.name_to),
		bio_links: b.bio_links !== false,
		marquee: typeof b.marquee === "string" ? b.marquee.trim().slice(0, textCap) : "",
		showcase: Array.isArray(b.showcase) ? [...new Set(b.showcase.map((x: unknown) => String(x)).filter((x: string) => /^\d{1,19}$/.test(x)))].slice(0, 4) : [],
		intro: pick(b.intro, INTROS, d.intro) as ProfileStyle["intro"],
		widget_kind: pick(b.widget_kind, WIDGETS, d.widget_kind) as ProfileStyle["widget_kind"],
		widget_title: typeof b.widget_title === "string" ? b.widget_title.trim().slice(0, 60) : "",
		widget_body: typeof b.widget_body === "string" ? b.widget_body.trim().slice(0, root ? 1000 : 300) : "",
		badges_angel: b.badges_angel !== false,
		badges_check: b.badges_check !== false,
		badges_order: b.badges_order === "check-first" ? "check-first" : "angel-first",
	};
}
