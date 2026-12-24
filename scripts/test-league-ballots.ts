// Ballots (Dec 24): a vote window with league-set rules — a candidate
// list, a results-visibility setting, an optional auto-close time —
// and hard voting rules: one member, one vote, never for yourself.
// The enforcement is pure (league-math.ts) so it is tested here
// directly; the database wiring in league.ts and the schema/UI are
// pinned by source checks, the same split as the other league suites
// (no live Postgres in this sandbox).
import { describe, expect, test } from "bun:test";
import { ballotResultsVisible, ballotVoteProblem, tallyBallot, type BallotVoteCheck } from "../src/league-math";

const NOW = Date.parse("2026-12-25T18:00:00Z");
const ok: BallotVoteCheck = {
	status: "open", closesAt: null, now: NOW, member: true,
	candidates: ["11", "22", "33"], choiceIsMember: true,
	choice: "22", voterId: "11", alreadyVoted: false,
};

describe("ballot vote rules", () => {
	test("a clean vote passes", () => {
		expect(ballotVoteProblem(ok)).toBeNull();
		expect(ballotVoteProblem({ ...ok, candidates: null })).toBeNull();
	});
	test("you can't vote for yourself — by id, whichever list is in force", () => {
		expect(ballotVoteProblem({ ...ok, choice: "11" })).toMatch(/yourself/);
		expect(ballotVoteProblem({ ...ok, candidates: null, choice: "11" })).toMatch(/yourself/);
	});
	test("one vote each: a second vote is refused, not changed", () => {
		expect(ballotVoteProblem({ ...ok, alreadyVoted: true })).toMatch(/already voted/);
	});
	test("non-members can't vote", () => {
		expect(ballotVoteProblem({ ...ok, member: false })).toMatch(/Only league members/);
	});
	test("no voting on a closed ballot, or past its auto-close time", () => {
		expect(ballotVoteProblem({ ...ok, status: "closed" })).toMatch(/isn't open/);
		expect(ballotVoteProblem({ ...ok, closesAt: "2026-12-25T17:59:59Z" })).toMatch(/has closed/);
		expect(ballotVoteProblem({ ...ok, closesAt: "2026-12-25T18:00:01Z" })).toBeNull();
	});
	test("the choice has to be on the ballot", () => {
		expect(ballotVoteProblem({ ...ok, choice: "99" })).toMatch(/candidates on this ballot/);
		// no candidate list: the pool is the league's members
		expect(ballotVoteProblem({ ...ok, candidates: null, choice: "99", choiceIsMember: false })).toMatch(/candidates on this ballot/);
		expect(ballotVoteProblem({ ...ok, candidates: null, choice: "99", choiceIsMember: true })).toBeNull();
	});
});

describe("ballot results visibility", () => {
	test("hidden until close: members see nothing while it runs, everyone sees it closed", () => {
		expect(ballotResultsVisible({ status: "open", showResults: "until_close", commissioner: false })).toBe(false);
		expect(ballotResultsVisible({ status: "closed", showResults: "until_close", commissioner: false })).toBe(true);
	});
	test("live results show while it runs", () => {
		expect(ballotResultsVisible({ status: "open", showResults: "live", commissioner: false })).toBe(true);
	});
	test("the league always sees its own ballot", () => {
		expect(ballotResultsVisible({ status: "open", showResults: "until_close", commissioner: true })).toBe(true);
	});
});

describe("ballot tallies", () => {
	test("counts become percentages of the votes cast", () => {
		const t = tallyBallot([{ side: "a", votes: 3 }, { side: "b", votes: 1 }, { side: "c", votes: 0 }]);
		expect(t.total).toBe(4);
		expect(t.rows).toEqual([
			{ side: "a", votes: 3, pct: 75 },
			{ side: "b", votes: 1, pct: 25 },
			{ side: "c", votes: 0, pct: 0 },
		]);
		expect(t.winners).toEqual(["a"]);
	});
	test("a tie at the top names every tied candidate — no coin flip", () => {
		const t = tallyBallot([{ side: "a", votes: 2 }, { side: "b", votes: 2 }, { side: "c", votes: 1 }]);
		expect(t.winners).toEqual(["a", "b"]);
	});
	test("no votes, no winners, no divide by zero", () => {
		const t = tallyBallot([{ side: "a", votes: 0 }]);
		expect(t.total).toBe(0);
		expect(t.winners).toEqual([]);
		expect(t.rows[0]!.pct).toBe(0);
	});
});

describe("ballot wiring (source checks)", () => {
	const read = (name: string) => Bun.file(new URL(`../src/${name}`, import.meta.url)).text();

	test("the vote action enforces through the pure check and stores the voter's handle", async () => {
		const src = await read("league.ts");
		expect(src).toContain("ballotVoteProblem({");
		// the vote row carries the voter's @ alongside their id
		expect(src).toContain("insert into league_votes (window_id, voter_id, choice_side, voter_handle)");
		expect(src).toContain("${viewer!.screen_name})");
		// one vote means one vote: the old change-my-vote upsert is gone
		expect(src).not.toContain("do update set choice_side");
	});

	test("only the league opens and closes ballots, with its settings validated", async () => {
		const src = await read("league.ts");
		const open = src.slice(src.indexOf("voteOpen: async"), src.indexOf("voteClose: async"));
		expect(open).toContain("await comm(viewer, lid)");
		expect(open).toContain("Candidates must be league members.");
		expect(open).toContain("show_results");
		expect(open).toContain("closes_at");
		const close = src.slice(src.indexOf("voteClose: async"), src.indexOf("voteClose: async") + 900);
		expect(close).toContain("await comm(viewer, lid)");
		expect(close).toContain("finalizeVoteWindowTx");
	});

	test("results and voter tags ship only for visible ballots", async () => {
		const src = await read("league.ts");
		expect(src).toContain("ballotResultsVisible({");
		expect(src).toContain("visibleBallots");
		// the voter-tag query is scoped to the visible set, never all windows
		expect(src).toContain("sql.array([...visibleBallots], \"INT8\")");
	});

	test("the schema carries the ballot settings and the voter handle", async () => {
		const schema = await Bun.file(new URL("../src/schema.sql", import.meta.url)).text();
		expect(schema).toContain("league_vote_windows add column if not exists candidates jsonb");
		expect(schema).toContain("league_vote_windows add column if not exists show_results");
		expect(schema).toContain("league_vote_windows add column if not exists closes_at timestamptz");
		expect(schema).toContain("league_vote_windows add column if not exists winners jsonb");
		expect(schema).toContain("league_votes add column if not exists voter_handle text");
	});

	test("the page tags candidates and voters by @ and refuses the self-vote in the open", async () => {
		const html = await read("sports.html");
		expect(html).toContain("data-vote-cand");
		expect(html).toContain("can\\'t vote for yourself");
		expect(html).toContain("Vote for @");
		// the open-ballot form carries the league's settings
		expect(html).toContain('id="vb-open"');
		expect(html).toContain('id="vb-vis"');
		expect(html).toContain('id="vb-close"');
		expect(html).toContain('class="vb-cand"');
	});
});
