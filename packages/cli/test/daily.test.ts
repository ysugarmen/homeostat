import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Asker,
  Consolidator,
  DocPatcher,
  Draft,
  Drafter,
  DraftJudge,
  DraftNarrower,
  JudgeVerdict,
  NewPullRequest,
  OpenPullRequest,
  Provider,
  PullRequest,
  RepoRef,
  Retractor,
  ReviewRewriter,
  ReviewThread,
  RuleCandidate,
  Usage,
  Verdict,
} from "@homeostat/core";
import {
  type Entry,
  formatTopicFile,
  parseEntry,
  ruleSection,
  SpendingCapError,
} from "@homeostat/core";
import { describe, expect, test } from "vitest";
import { type Io, runCli } from "../src/cli.ts";

const starter = new URL("../../../examples/starter-kb", import.meta.url).pathname;
const MINE = "knowledge/frontend/use-the-shared-button-component.md";
const DRAFTED = "knowledge/frontend/use-colour-tokens-instead-of-hex-values.md";

/** A GitHub team KB on a bare origin; `ci` is the daily run's checkout, `lee` a developer's clone. */
function team() {
  const origin = mkdtempSync(join(tmpdir(), "homeostat-daily-origin-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const ci = mkdtempSync(join(tmpdir(), "homeostat-daily-ci-"));
  cpSync(starter, ci, { recursive: true });
  const config = join(ci, "homeostat.yaml");
  writeFileSync(
    config,
    readFileSync(config, "utf8")
      .replace("host: bitbucket", "host: github")
      .replace("repos: [acme/integrations-api, acme/web-app]", "repos: [acme/web-app]"),
  );
  const starterEntry = join(ci, "knowledge/integrations/outbound-http-retry-helper.md");
  writeFileSync(
    starterEntry,
    readFileSync(starterEntry, "utf8").replace(
      "https://bitbucket.org/acme/integrations-api/pull-requests/812#comment-33",
      "https://github.com/acme/web-app/pull/812#discussion_r33",
    ),
  );
  const g = (dir: string, ...a: string[]) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=ci", "-c", "user.email=ci@example.com", ...a],
      {
        encoding: "utf8",
      },
    ).trim();
  g(ci, "init", "-q", "-b", "main");
  g(ci, "add", "-A");
  g(ci, "commit", "-qm", "kb");
  g(ci, "remote", "add", "origin", origin);
  g(ci, "push", "-q", "origin", "main");
  const lee = mkdtempSync(join(tmpdir(), "homeostat-daily-lee-"));
  execFileSync("git", ["clone", "-q", origin, lee]);
  execFileSync("git", ["-C", lee, "config", "user.name", "Lee"]);
  execFileSync("git", ["-C", lee, "config", "user.email", "lee@example.com"]);
  return { origin, ci, lee, g };
}

/** Lee's PR #120 got a review from Sam that Lee acted on. */
const unused = (): never => {
  throw new Error("not used by this test");
};

class FakeProvider implements Provider {
  readonly kind = "github" as const;
  // `homeostat review` only; never reached here.
  getPullRequest = unused;
  getPullRequestDiff = unused;
  closePullRequest = unused;
  commentOnPullRequest = unused;
  opened: { pr: NewPullRequest; id: number }[] = [];
  merged: number[] = [];
  reviewers: { id: number; logins: string[] }[] = [];
  open: OpenPullRequest[] = [];
  mergeError?: Error;
  commentPath: string;
  constructor(commentPath = "apps/web/src/Button.css") {
    this.commentPath = commentPath;
  }
  /** KB-repo PR branches a reviewer merged. */
  kbMerged: string[] = [];
  async listMergedPullRequests(repo: RepoRef, _since: Date): Promise<PullRequest[]> {
    if (repo.name === "team-kb") {
      return this.kbMerged.map((b, i) => ({
        id: 50 + i,
        title: b,
        url: `https://github.com/acme/team-kb/pull/${50 + i}`,
        author: { id: "lee" },
        mergedAt: "2026-10-16T12:00:00Z",
        sourceBranch: b,
        targetBranch: "main",
      }));
    }
    return [
      {
        id: 120,
        title: "Booking widget styles",
        url: "https://github.com/acme/web-app/pull/120",
        author: { id: "lee" },
        mergedAt: "2026-10-15T10:00:00Z",
        sourceBranch: "f",
        targetBranch: "main",
      },
    ];
  }
  async listOpenPullRequests() {
    return this.open;
  }
  async listReviewComments() {
    return [
      {
        id: 9001,
        body: "Use var(--color-primary) instead of the hex value; it breaks dark mode.",
        author: { id: "sam" },
        createdAt: "2026-10-15T08:00:00Z",
        url: "https://github.com/acme/web-app/pull/120#discussion_r9001",
        path: this.commentPath,
        line: 4,
      },
    ];
  }
  async listCommits() {
    return [{ sha: "a", date: "2026-10-15T09:00:00Z", message: "use tokens" }];
  }
  async openPullRequest(_repo: RepoRef, pr: NewPullRequest) {
    const id = 10 + this.opened.length;
    this.opened.push({ pr, id });
    this.open.push({ id, sourceBranch: pr.sourceBranch } as OpenPullRequest);
    return { id, url: `https://github.com/acme/team-kb/pull/${id}` };
  }
  async mergePullRequest(_repo: RepoRef, id: number) {
    if (this.mergeError) throw this.mergeError;
    this.merged.push(id);
    this.open = this.open.filter((p) => p.id !== id);
  }
  reviewError?: Error;
  /** A login the host refuses, as GitHub does for the PR's own author. */
  refuse?: string;
  async requestReviewers(_repo: RepoRef, id: number, logins: string[]) {
    if (this.reviewError) throw this.reviewError;
    if (this.refuse && logins.includes(this.refuse))
      throw new Error("GitHub API 422: Review cannot be requested from pull request author.");
    this.reviewers.push({ id, logins });
  }
}

const COLOUR_DRAFT: Draft = {
  title: "Use colour tokens instead of hex values",
  rule: "Reference colours through var(--color-*) tokens in apps/web component styles, never hex values.",
  why: "Hex values do not change with the theme, which broke dark mode.",
  area: "frontend",
};

class FakeDrafter implements Drafter {
  result: Draft | null;
  constructor(result: Draft | null = COLOUR_DRAFT) {
    this.result = result;
  }
  async draft(_t: ReviewThread): Promise<Draft | null> {
    return this.result;
  }
}

/** Answers whether a lesson updates, repeats or adds to its candidates; null falls back. */
class FakeConsolidator implements Consolidator {
  calls: { lesson: string; candidates: string[] }[] = [];
  answer: (candidates: readonly RuleCandidate[]) => Verdict | null;
  constructor(answer: (candidates: readonly RuleCandidate[]) => Verdict | null = () => null) {
    this.answer = answer;
  }
  async decide(lesson: Entry, candidates: readonly RuleCandidate[]): Promise<Verdict | null> {
    this.calls.push({
      lesson: lesson.frontmatter.id,
      candidates: candidates.map((c) => c.entry.frontmatter.id),
    });
    return this.answer(candidates);
  }
}

const PASS: JudgeVerdict = { ok: true, problems: [] };
const INVENTED: JudgeVerdict = {
  ok: false,
  problems: [
    { trap: "invented-detail", evidence: '"var(--color-*)" widens the one token the thread named' },
  ],
};
const CONTRADICTS: JudgeVerdict = {
  ok: false,
  problems: [{ trap: "contradicts-thread", evidence: "the thread asked for tokens, not hex" }],
};

/** The draft judge: answers in turn, the last one repeating; an Error is thrown. */
class FakeJudge implements DraftJudge {
  calls: string[] = [];
  answers: (JudgeVerdict | null | Error)[];
  constructor(...answers: (JudgeVerdict | null | Error)[]) {
    this.answers = answers.length ? answers : [PASS];
  }
  async judge(input: { draft: { title: string } }): Promise<JudgeVerdict | null> {
    const a = this.answers[Math.min(this.calls.length, this.answers.length - 1)];
    this.calls.push(input.draft.title);
    if (a instanceof Error) throw a;
    return a ?? null;
  }
}

async function run(args: string[], extra: Partial<Io> = {}) {
  let stdout = "";
  const code = await runCli(["node", "homeostat", ...args], {
    stdout: (s) => (stdout += s),
    stderr: (s) => (stdout += s),
    color: false,
    env: { GITHUB_TOKEN: "t" },
    now: () => new Date("2026-10-16T06:00:00Z"),
    background: () => {},
    drafter: new FakeDrafter(),
    consolidator: new FakeConsolidator(),
    draftJudge: new FakeJudge(),
    ...extra,
  });
  return { code, stdout };
}

async function leeLearns(lee: string) {
  await run([
    "learn",
    "--dir",
    lee,
    "--author",
    "lee",
    "--area",
    "frontend",
    "--title",
    "Use the shared button component",
    "--rule",
    "Render buttons with <Button> from apps/web/ui, never a raw button tag.",
    "--why",
    "Raw buttons skip the focus ring and the analytics hook.",
  ]);
  await run(["sync", "--dir", lee]);
}

// Each test drives several git repos and CLI runs; under a full parallel run that takes a while.
describe("homeostat daily (automation, step 4)", { timeout: 30_000 }, () => {
  test("one run: the confident lesson merges, the uncertain one goes to a reviewer, state is recorded", async () => {
    const t = team();
    await leeLearns(t.lee);
    const provider = new FakeProvider();
    const { code, stdout } = await run(["daily", "--dir", t.ci], { provider });
    expect(code).toBe(0);
    expect(stdout).toContain("lee: 1 merged, 1 to review, 0 declined");

    // Sam (senior) reviewed Lee's PR: confident, so it lands in Lee's daily PR and merges.
    const [daily, review] = provider.opened;
    expect(daily?.pr.sourceBranch).toBe("homeostat/daily-lee-2026-10-16");
    expect(daily?.pr.title).toBe("homeostat: daily lessons · lee · 2026-10-16");
    expect(daily?.pr.body).toContain("| merged | Use colour tokens instead of hex values");
    expect(provider.merged).toEqual([daily?.id]);
    const merged = t.g(t.origin, "show", `homeostat/daily-lee-2026-10-16:${DRAFTED}`);
    expect(merged).toContain("status: accepted");

    // Lee's own lesson (a member, written by hand) is in the middle band: a review PR for Sam.
    expect(review?.pr.sourceBranch).toBe("homeostat/review-lee-2026-10-16");
    expect(t.g(t.origin, "show", `homeostat/review-lee-2026-10-16:${MINE}`)).toContain(
      "status: accepted",
    );
    expect(provider.reviewers).toEqual([{ id: review?.id, logins: ["sam"] }]);

    const decisions = JSON.parse(t.g(t.origin, "show", "homeostat/state:decisions/lee.json"));
    expect(
      decisions.decided.map((d: { id: string; decision: string }) => [d.id, d.decision]),
    ).toEqual(
      expect.arrayContaining([
        ["use-colour-tokens-instead-of-hex-values", "merged"],
        ["use-the-shared-button-component", "review"],
      ]),
    );
    const report = JSON.parse(
      t.g(t.origin, "show", "homeostat/state:runs/2026-10-16T06-00-00Z.json"),
    );
    expect(report.members).toEqual([
      expect.objectContaining({ member: "lee", merged: 1, review: 1, declined: 0 }),
    ]);
    // What each lesson said stays in the report, so a decision can be checked later.
    expect(report.lessons).toContainEqual(
      expect.objectContaining({
        id: "use-the-shared-button-component",
        title: "Use the shared button component",
        rule: "Render buttons with <Button> from apps/web/ui, never a raw button tag.",
      }),
    );
    expect(t.g(t.origin, "show", "homeostat/state:heartbeats/lee.json")).toContain(
      '"member": "lee"',
    );
    // The run's own cost (no model ran: the test drafts with a fake), the KB after its merges,
    // and where each lesson came from, for the Performance page.
    expect(report.timing).toEqual({
      started: "2026-10-16T06:00:00.000Z",
      finished: "2026-10-16T06:00:00.000Z",
      modelCalls: 0,
      chars: 0,
      failedCalls: 0,
    });
    // The fake host does not land merges on main, so the KB reads as it was before the run.
    expect(report.kb).toMatchObject({ accepted: 2, disputed: 0, flagged: 0 });
    expect(report.lessons).toContainEqual(
      expect.objectContaining({
        id: "use-colour-tokens-instead-of-hex-values",
        origin: "review",
        source: "pr-feedback",
      }),
    );
    expect(report.lessons).toContainEqual(
      expect.objectContaining({
        id: "use-the-shared-button-component",
        origin: "pending",
        source: "manual",
      }),
    );
    expect(
      decisions.decided.find((d: { id: string }) => d.id === "use-the-shared-button-component"),
    ).toMatchObject({ openedAt: "2026-10-16T06:00:00.000Z" });
  });

  test("review PRs open after every daily PR has merged, on top of them; daily branches skip CI", async () => {
    const t = team();
    // Dana, handled first, has a lesson for review; Lee's daily PR merges after it in the run.
    const dana = mkdtempSync(join(tmpdir(), "homeostat-daily-dana-"));
    execFileSync("git", ["clone", "-q", t.origin, dana]);
    execFileSync("git", ["-C", dana, "config", "user.name", "Dana"]);
    execFileSync("git", ["-C", dana, "config", "user.email", "dana@example.com"]);
    await run([
      "learn",
      "--dir",
      dana,
      "--author",
      "dana",
      "--area",
      "frontend",
      "--title",
      "Keep colours consistent with the design system",
      "--rule",
      "Pick colours the design system already offers rather than inventing new shades.",
      "--why",
      "Copied palettes drifted from the theme after the rebrand.",
    ]);
    await run(["sync", "--dir", dana]);
    await leeLearns(t.lee);

    // A host whose merges land on main, recording the order of opens and merges.
    const events: string[] = [];
    class LandingProvider extends FakeProvider {
      override async openPullRequest(repo: RepoRef, pr: NewPullRequest) {
        events.push(`open ${pr.sourceBranch}`);
        return super.openPullRequest(repo, pr);
      }
      override async mergePullRequest(repo: RepoRef, id: number) {
        const branch = this.opened.find((o) => o.id === id)?.pr.sourceBranch ?? "";
        t.g(t.origin, "update-ref", "refs/heads/main", `refs/heads/${branch}`);
        events.push(`merge ${branch}`);
        return super.mergePullRequest(repo, id);
      }
    }
    const provider = new LandingProvider();
    const { stdout } = await run(["daily", "--dir", t.ci], { provider });
    expect(stdout).toContain("dana: 0 merged, 1 to review");
    expect(stdout).toContain("lee: 1 merged, 1 to review");

    const firstReview = events.findIndex((e) => e.startsWith("open homeostat/review-"));
    const lastMerge = events.findLastIndex((e) => e.startsWith("merge "));
    expect(firstReview).toBeGreaterThan(lastMerge);
    // Both review PRs are cut from the main that already holds Lee's merged lesson.
    for (const review of ["homeostat/review-dana-2026-10-16", "homeostat/review-lee-2026-10-16"])
      t.g(t.origin, "merge-base", "--is-ancestor", "homeostat/daily-lee-2026-10-16", review);
    const subject = (ref: string) => t.g(t.origin, "log", "-1", "--format=%s", ref);
    expect(subject("homeostat/daily-lee-2026-10-16")).toContain("[skip ci]");
    expect(subject("homeostat/review-dana-2026-10-16")).not.toContain("[skip ci]");
    // The KB's health is read after the merges landed: the starter's two rules plus Lee's.
    const report = JSON.parse(
      t.g(t.origin, "show", "homeostat/state:runs/2026-10-16T06-00-00Z.json"),
    );
    expect(report.kb).toMatchObject({ accepted: 3 });
  });

  test("with named reviewers, only they are asked, not the area's senior", async () => {
    const t = team();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        "team:\n  members:",
        "team:\n  reviewers: [dana]\n  members:",
      ),
    );
    t.g(t.ci, "commit", "-qam", "dana reviews");
    t.g(t.ci, "push", "-q", "origin", "main");
    await leeLearns(t.lee);
    const provider = new FakeProvider();
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    expect(provider.reviewers.map((r) => r.logins)).toEqual([["dana"]]);
  });

  test("with scoring.reviewPrs: lesson, each lesson gets its own review PR, settled on its own", async () => {
    const t = team();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace("scoring:\n", "scoring:\n  reviewPrs: lesson\n"),
    );
    t.g(t.ci, "commit", "-qam", "one PR per lesson");
    t.g(t.ci, "push", "-q", "origin", "main");
    await leeLearns(t.lee);
    await run([
      "learn",
      "--dir",
      t.lee,
      "--author",
      "lee",
      "--area",
      "frontend",
      "--title",
      "Keep form labels visible",
      "--rule",
      "Give every input a visible label; never rely on the placeholder alone.",
      "--why",
      "Placeholders vanish while typing and screen readers skip them.",
    ]);
    await run(["sync", "--dir", t.lee]);
    // A host whose merges land on main.
    class LandingProvider extends FakeProvider {
      override async mergePullRequest(repo: RepoRef, id: number) {
        const branch = this.opened.find((o) => o.id === id)?.pr.sourceBranch ?? "";
        t.g(t.origin, "update-ref", "refs/heads/main", `refs/heads/${branch}`);
        return super.mergePullRequest(repo, id);
      }
    }
    const provider = new LandingProvider();
    const posts: string[] = [];
    const { stdout } = await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider,
      env: { GITHUB_TOKEN: "t", HOMEOSTAT_SLACK_WEBHOOK: "https://hooks.slack.com/services/x" },
      fetch: (async (_u: string, init: RequestInit) => {
        posts.push(JSON.parse(String(init.body)).text);
        return new Response("ok");
      }) as typeof fetch,
    });
    expect(stdout).toContain("lee: 0 merged, 2 to review");
    const reviews = provider.opened.filter((o) =>
      o.pr.sourceBranch.startsWith("homeostat/review-"),
    );
    expect(reviews.map((o) => o.pr.sourceBranch).sort()).toEqual([
      "homeostat/review-lee-2026-10-16-keep-form-labels-visible",
      "homeostat/review-lee-2026-10-16-use-the-shared-button-component",
    ]);
    expect(reviews.map((o) => o.pr.title).sort()).toEqual([
      "homeostat: review lesson · Keep form labels visible · lee",
      "homeostat: review lesson · Use the shared button component · lee",
    ]);
    // Each PR holds its own lesson only, and asks for it alone.
    for (const o of reviews) {
      const id = o.pr.sourceBranch.replace("homeostat/review-lee-2026-10-16-", "");
      const other = id.startsWith("keep")
        ? "use-the-shared-button-component"
        : "keep-form-labels-visible";
      expect(o.pr.body).toContain(`\`${id}\``);
      expect(o.pr.body).not.toContain(`\`${other}\``);
      expect(o.pr.body).toContain("Merge to accept it, close to decline it");
    }
    expect(posts[0]).toContain("*Homeostat: 2 lessons waiting for review*");
    expect(posts[0]).toContain("• lee: Keep form labels visible — https://");
    expect(posts[0]).toContain("• lee: Use the shared button component — https://");

    // A reviewer merges the label lesson and closes the button one.
    const label = "homeostat/review-lee-2026-10-16-keep-form-labels-visible";
    t.g(t.ci, "pull", "-q", "origin", "main");
    t.g(t.ci, "fetch", "-q", "origin", label);
    t.g(t.ci, "merge", "-q", "--no-edit", "FETCH_HEAD");
    t.g(t.ci, "push", "-q", "origin", "main");
    provider.open = [];
    provider.kbMerged = [label];
    await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider,
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    const decided = JSON.parse(t.g(t.origin, "show", "homeostat/state:decisions/lee.json")).decided;
    expect(decided).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "keep-form-labels-visible", decision: "merged" }),
        expect.objectContaining({
          id: "use-the-shared-button-component",
          decision: "declined",
          reason: "closed by a reviewer",
        }),
      ]),
    );
  });

  test("the next run settles a closed review PR as declined, and Lee's sync clears the lesson", async () => {
    const t = team();
    await leeLearns(t.lee);
    const provider = new FakeProvider();
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    expect(provider.opened.map((o) => o.pr.sourceBranch)).toEqual([
      "homeostat/review-lee-2026-10-16",
    ]);
    // The reviewer closes it without merging.
    provider.open = [];
    const next = await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider,
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    expect(next.stdout).toContain("no new lessons");
    const decided = JSON.parse(t.g(t.origin, "show", "homeostat/state:decisions/lee.json")).decided;
    expect(decided).toEqual([
      expect.objectContaining({
        id: "use-the-shared-button-component",
        decision: "declined",
        reason: "closed by a reviewer",
      }),
    ]);
    const synced = await run(["sync", "--dir", t.lee]);
    expect(synced.stdout).toContain("declined (closed by a reviewer)");
    expect(existsSync(join(t.lee, ".homeostat/pending", MINE))).toBe(false);
  });

  test("Slack gets the morning queue, and a reminder for lessons waiting more than 2 days", async () => {
    const t = team();
    await leeLearns(t.lee);
    const provider = new FakeProvider();
    const posts: string[] = [];
    const slack = {
      provider,
      env: { GITHUB_TOKEN: "t", HOMEOSTAT_SLACK_WEBHOOK: "https://hooks.slack.com/services/x" },
      fetch: (async (_u: string, init: RequestInit) => {
        posts.push(JSON.parse(String(init.body)).text);
        return new Response("ok");
      }) as typeof fetch,
    };
    await run(["daily", "--dir", t.ci, "--no-reviews"], slack);
    expect(posts[0]).toContain("*Homeostat: 1 lesson waiting for review*");
    expect(posts[0]).toContain("• lee: 1 — https://github.com/acme/team-kb/pull/10");
    // Three days on, the review PR is still open.
    await run(["daily", "--dir", t.ci, "--no-reviews"], {
      ...slack,
      now: () => new Date("2026-10-19T06:00:00Z"),
    });
    expect(posts[1]).toContain("*Still waiting after 2 days: 1 lesson*");
    expect(posts[1]).toContain("• use-the-shared-button-component (lee, since 2026-10-16)");
  });

  test("the morning notice mentions the named reviewers in Slack", async () => {
    const t = team();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8")
        .replace("team:\n  members:", "team:\n  reviewers: [dana]\n  members:")
        .replace('handle: "@dana"', 'handle: "@dana"\n      slack: U0DANA01'),
    );
    t.g(t.ci, "commit", "-qam", "dana reviews, on Slack");
    t.g(t.ci, "push", "-q", "origin", "main");
    await leeLearns(t.lee);
    const posts: string[] = [];
    await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider: new FakeProvider(),
      env: { GITHUB_TOKEN: "t", HOMEOSTAT_SLACK_WEBHOOK: "https://hooks.slack.com/services/x" },
      fetch: (async (_u: string, init: RequestInit) => {
        posts.push(JSON.parse(String(init.body)).text);
        return new Response("ok");
      }) as typeof fetch,
    });
    expect(posts[0]?.startsWith("<@U0DANA01> *Homeostat: 1 lesson waiting for review*")).toBe(true);
  });

  test("a refused merge leaves the daily PR open and records its lessons for review", async () => {
    const t = team();
    const provider = new FakeProvider();
    provider.mergeError = new Error("branch protection: 1 approval required");
    const { stdout } = await run(["daily", "--dir", t.ci], { provider });
    expect(stdout).toContain("could not merge https://github.com/acme/team-kb/pull/10");
    const decided = JSON.parse(t.g(t.origin, "show", "homeostat/state:decisions/lee.json")).decided;
    expect(decided[0]).toMatchObject({ decision: "review", pr: "homeostat/daily-lee-2026-10-16" });
  });

  test("--dry-run decides and prints, but opens, merges and records nothing", async () => {
    const t = team();
    await leeLearns(t.lee);
    const provider = new FakeProvider();
    const { stdout } = await run(["daily", "--dir", t.ci, "--dry-run"], { provider });
    expect(stdout).toContain("lee: 1 merged, 1 to review, 0 declined");
    expect(stdout).toContain("dry run");
    expect(provider.opened).toEqual([]);
    expect(() => t.g(t.origin, "rev-parse", "--verify", "homeostat/state")).toThrow();
  });

  test("the same lesson from a developer and from a review is decided once", async () => {
    const t = team();
    await run([
      "learn",
      "--dir",
      t.lee,
      "--author",
      "lee",
      "--area",
      "integrations",
      "--title",
      "Use the shared job lock for partner sync jobs",
      "--rule",
      "Wrap every partner sync job in withLock() from services/integrations/lock.ts.",
      "--why",
      "Two runners once synced the same partner twice.",
    ]);
    await run(["sync", "--dir", t.lee]);
    const drafter = new FakeDrafter({
      title: "Use withLock for partner sync jobs",
      rule: "Call withLock() from services/integrations/lock.ts around every partner sync job.",
      why: "Hand-rolled loops dropped the request-id header.",
      area: "integrations",
    });
    const { stdout } = await run(["daily", "--dir", t.ci, "--dry-run"], {
      provider: new FakeProvider("services/integrations/partner.ts"),
      drafter,
      patcher: { propose: async () => null },
    });
    expect(
      stdout.match(/the same lesson as [a-z0-9-]+ in this run, which carries it/g),
    ).toHaveLength(1);
  });

  test("copies of a lesson the KB already has all reconfirm it; none is added", async () => {
    const t = team();
    await run([
      "learn",
      "--dir",
      t.lee,
      "--author",
      "lee",
      "--area",
      "integrations",
      "--title",
      "Use the shared retry helper for partner calls",
      "--rule",
      "Wrap every partner API call in withRetry() from services/integrations/http.ts.",
      "--why",
      "Partner APIs time out; hand-rolled retries skipped the request-id header.",
    ]);
    await run(["sync", "--dir", t.lee]);
    const drafter = new FakeDrafter({
      title: "Use withRetry instead of hand-rolled retry loops",
      rule: "Call withRetry() from services/integrations/http.ts instead of writing retry loops.",
      why: "Hand-rolled loops dropped the request-id header.",
      area: "integrations",
    });
    const { stdout } = await run(["daily", "--dir", t.ci, "--dry-run"], {
      provider: new FakeProvider("services/integrations/partner.ts"),
      drafter,
      patcher: { propose: async () => null },
    });
    expect(stdout).not.toContain("merged   use-");
    expect(stdout.match(/outbound-http-retry-helper/g)?.length).toBe(2);
  });

  test("a declined duplicate names the rule it repeats in the run report", async () => {
    const t = team();
    await run([
      "learn",
      "--dir",
      t.lee,
      "--author",
      "lee",
      "--area",
      "integrations",
      "--title",
      "Use the shared retry helper for partner calls",
      "--rule",
      "Wrap every partner API call in withRetry() from services/integrations/http.ts.",
      "--why",
      "Partner APIs time out; hand-rolled retries skipped the request-id header.",
    ]);
    await run(["sync", "--dir", t.lee]);
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider: new FakeProvider() });
    const report = JSON.parse(
      t.g(t.origin, "show", "homeostat/state:runs/2026-10-16T06-00-00Z.json"),
    );
    expect(report.lessons).toContainEqual(
      expect.objectContaining({
        member: "lee",
        decision: "declined",
        duplicateOf: "outbound-http-retry-helper",
        source: "manual",
      }),
    );
  });

  test("two developers flagging one rule make one change carrying both flags", async () => {
    // From the demo: each flag went into its own daily PR, and the second conflicted.
    const t = team();
    const dana = mkdtempSync(join(tmpdir(), "homeostat-daily-dana-"));
    execFileSync("git", ["clone", "-q", t.origin, dana]);
    execFileSync("git", ["-C", dana, "config", "user.name", "Dana"]);
    execFileSync("git", ["-C", dana, "config", "user.email", "dana@example.com"]);
    const rule = "outbound-http-retry-helper";
    for (const [dir, reason] of [
      [t.lee, "withRetry moved to packages/net"],
      [dana, "withRetry was renamed"],
    ] as const) {
      await run(["flag", rule, "--dir", dir, "--reason", reason]);
      await run(["sync", "--dir", dir]);
    }
    const provider = new FakeProvider();
    const { stdout } = await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    expect(stdout.match(/merged {3}outbound-http-retry-helper/g)?.length).toBe(2);
    const path = "knowledge/integrations/outbound-http-retry-helper.md";
    const carrying = provider.opened.filter(
      (o) =>
        o.pr.sourceBranch.startsWith("homeostat/daily-") &&
        t.g(t.origin, "show", `${o.pr.sourceBranch}:${path}`) !==
          t.g(t.origin, "show", `main:${path}`),
    );
    expect(carrying).toHaveLength(1);
    const text = t.g(t.origin, "show", `${carrying[0]?.pr.sourceBranch}:${path}`);
    expect(text).toContain("status: disputed");
    expect(text).toContain("withRetry moved to packages/net");
    expect(text).toContain("withRetry was renamed");
  });

  test("a disputed rule gets a review PR with a drafted fix; closing it retires the rule", async () => {
    // From the demo: three rules stayed disputed for days with nothing asking anyone to act.
    const t = team();
    const path = "knowledge/integrations/outbound-http-retry-helper.md";
    await run([
      "flag",
      "outbound-http-retry-helper",
      "--dir",
      t.ci,
      "--by",
      "lee",
      "--reason",
      "withRetry moved to @acme/net",
      "--branch",
      "main",
      "--push",
    ]);
    t.g(t.ci, "reset", "-q", "--hard", "origin/main");
    const fixer = {
      fix: async () => ({
        title: "Use the shared retry helper from @acme/net",
        rule: "Wrap every outbound HTTP call in withRetry() from @acme/net.",
        why: "Hand-rolled retries skipped the request-id header.",
      }),
    };
    const provider = new FakeProvider();
    const first = await run(["daily", "--dir", t.ci, "--no-reviews"], { provider, fixer });
    const branch = "homeostat/review-dispute-outbound-http-retry-helper-2026-10-16";
    expect(first.stdout).toContain("for the disputed outbound-http-retry-helper");
    expect(provider.opened.map((o) => o.pr.sourceBranch)).toEqual([branch]);
    const proposed = t.g(t.origin, "show", `${branch}:${path}`);
    expect(proposed).toContain("status: accepted");
    expect(proposed).toContain("withRetry() from @acme/net");
    expect(proposed).not.toContain("flags:");
    expect(provider.reviewers.length).toBeGreaterThan(0);

    // The same day again: the PR is still open, so no second one.
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider, fixer });
    expect(provider.opened).toHaveLength(1);

    // A reviewer closes it: the next run retires the rule through the daily PR.
    provider.open = [];
    const next = await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider,
      fixer,
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    expect(next.stdout).toContain("retired: a reviewer closed its dispute PR");
    const daily = provider.opened.at(-1)?.pr.sourceBranch ?? "";
    expect(daily).toBe("homeostat/daily-lee-2026-10-17");
    expect(t.g(t.origin, "show", `${daily}:${path}`)).toContain("status: retired");
  });

  test("a pending document edit and a review patch to the same document become one change", async () => {
    const t = team();
    await run(
      [
        "learn",
        "--dir",
        t.lee,
        "--doc",
        "integrations/partner-calls",
        "--section",
        "timeouts",
        "--append",
        "--text",
        "Booking confirmation waits up to 30 seconds.",
      ],
      { now: () => new Date("2026-10-15T17:00:00Z") },
    ); // the day before the run: dates differ
    await run(["sync", "--dir", t.lee]);
    const patcher: DocPatcher = {
      propose: async () => ({
        path: "knowledge/integrations/docs/partner-calls.md",
        sectionId: "http-client",
        op: "append",
        body: "Wrap partner calls in withRetry().",
        reason: "the review moved partner calls to withRetry()",
      }),
    };
    const provider = new FakeProvider("services/integrations/partner.ts");
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider,
      drafter: new FakeDrafter(null),
      patcher,
    });
    expect(stdout.match(/knowledge\/integrations\/docs\/partner-calls\.md/g)).toHaveLength(1);
    expect(stdout).toContain("includes a section patch from review");
    const doc = t.g(
      t.origin,
      "show",
      "homeostat/review-lee-2026-10-16:knowledge/integrations/docs/partner-calls.md",
    );
    expect(doc).toContain("Booking confirmation waits up to 30 seconds.");
    expect(doc).toContain("Wrap partner calls in withRetry().");
    expect(doc).toContain("updated: 2026-10-16");
  });

  test("a refused review request is reported, not swallowed", async () => {
    const t = team();
    await leeLearns(t.lee);
    const provider = new FakeProvider();
    provider.reviewError = new Error("Reviews may only be requested from collaborators");
    const { stdout } = await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    expect(stdout).toContain(
      "could not request @sam (Reviews may only be requested from collaborators)",
    );
    expect(stdout).toContain("reviewers must have access to acme/team-kb");
    const report = JSON.parse(
      t.g(t.origin, "show", "homeostat/state:runs/2026-10-16T06-00-00Z.json"),
    );
    expect(report.members[0].reviewError).toContain("could not request @sam");
  });

  test("a new lesson that repeats one waiting in review waits with it", async () => {
    const t = team();
    await leeLearns(t.lee);
    const provider = new FakeProvider();
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    expect(provider.opened.map((o) => o.pr.sourceBranch)).toEqual([
      "homeostat/review-lee-2026-10-16",
    ]);
    // The next day a review drafts the same lesson; its twin is still waiting in review.
    const { stdout } = await run(["daily", "--dir", t.ci, "--dry-run"], {
      provider,
      now: () => new Date("2026-10-17T06:00:00Z"),
      drafter: new FakeDrafter({
        title: "Use the shared button component",
        rule: "Use the Button component from apps/web/ui for every button.",
        why: "Raw buttons miss the focus ring.",
        area: "frontend",
      }),
      patcher: { propose: async () => null },
    });
    expect(stdout).toContain(
      "the same lesson as use-the-shared-button-component, which is waiting in review: decide them together",
    );
  });

  test("a review comment whose lesson waits in an open review PR is not drafted again", async () => {
    const t = team();
    // A high bar sends Sam's review lesson to review instead of merging it.
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        "scoring:\n",
        "scoring:\n  confidence: { accept: 95, coreAccept: 95 }\n",
      ),
    );
    t.g(t.ci, "commit", "-qam", "high bar");
    t.g(t.ci, "push", "-q", "origin", "main");
    const provider = new FakeProvider();
    await run(["daily", "--dir", t.ci], { provider });
    expect(provider.opened.map((o) => o.pr.sourceBranch)).toEqual([
      "homeostat/review-lee-2026-10-16",
    ]);

    // The next day the same PR is still in the window; its review PR is still open.
    let drafts = 0;
    const { stdout } = await run(["daily", "--dir", t.ci, "--dry-run", "--since", "2026-10-14"], {
      provider,
      now: () => new Date("2026-10-17T06:00:00Z"),
      drafter: {
        draft: async () => {
          drafts++;
          return { ...COLOUR_DRAFT, title: "Never hard-code hex colours in component styles" };
        },
      },
      patcher: { propose: async () => null },
    });
    expect(drafts).toBe(0);
    expect(stdout).toContain("already waiting in a review PR");
  });

  test("review threads that gave no lesson are listed with the reason", async () => {
    const t = team();
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider: new FakeProvider(),
      drafter: new FakeDrafter(null),
    });
    expect(stdout).toContain("reviews read with no lesson:");
    expect(stdout).toContain(
      "https://github.com/acme/web-app/pull/120#discussion_r9001: no lasting rule in the thread",
    );
    const report = JSON.parse(
      t.g(t.origin, "show", "homeostat/state:runs/2026-10-16T06-00-00Z.json"),
    );
    expect(report.skipped).toEqual([
      {
        url: "https://github.com/acme/web-app/pull/120#discussion_r9001",
        reason: "no lasting rule in the thread",
      },
    ]);
  });

  test("a review PR a reviewer merged settles as merged, documents included", async () => {
    const t = team();
    await leeLearns(t.lee);
    await run([
      "learn",
      "--dir",
      t.lee,
      "--doc",
      "integrations/partner-calls",
      "--section",
      "timeouts",
      "--append",
      "--text",
      "Booking confirmation waits up to 30 seconds.",
    ]);
    await run(["sync", "--dir", t.lee]);
    const provider = new FakeProvider();
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    const branch = "homeostat/review-lee-2026-10-16";
    expect(provider.opened.map((o) => o.pr.sourceBranch)).toEqual([branch]);
    // The reviewer merges the review PR.
    t.g(t.ci, "fetch", "-q", "origin", branch);
    t.g(t.ci, "merge", "-q", "--no-edit", "FETCH_HEAD");
    t.g(t.ci, "push", "-q", "origin", "main");
    provider.open = [];
    provider.kbMerged = [branch];
    await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider,
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    const decided = JSON.parse(t.g(t.origin, "show", "homeostat/state:decisions/lee.json")).decided;
    expect(
      decided.map((d: { id: string; decision: string; reason: string }) => [
        d.id,
        d.decision,
        d.reason,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["use-the-shared-button-component", "merged", "merged by a reviewer"],
        ["knowledge/integrations/docs/partner-calls.md", "merged", "merged by a reviewer"],
      ]),
    );
    // Opened by the first run, settled at the host's merge time: the review's latency.
    expect(
      decided.find((d: { id: string }) => d.id === "use-the-shared-button-component"),
    ).toMatchObject({ openedAt: "2026-10-16T06:00:00.000Z", settledAt: "2026-10-16T12:00:00Z" });
  });

  test("one refused reviewer doesn't stop the others being asked", async () => {
    const t = team();
    await leeLearns(t.lee);
    // Two owners for frontend: dana (refused, as GitHub refuses a PR's own author) and sam.
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        "areas: [integrations, core]",
        "areas: [integrations, core, frontend]",
      ),
    );
    t.g(t.ci, "commit", "-qam", "dana owns frontend too");
    t.g(t.ci, "push", "-q", "origin", "main");
    const provider = new FakeProvider();
    provider.refuse = "dana";
    const { stdout } = await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    expect(provider.reviewers.map((r) => r.logins)).toEqual([["sam"]]);
    expect(stdout).toContain("asked @sam to review");
    expect(stdout).toContain(
      "could not request @dana (Review cannot be requested from pull request author.)",
    );
  });
});

/** Sets one `agents.curator` key in the team's config and pushes it. */
function setCurator(t: ReturnType<typeof team>, key: string) {
  const config = join(t.ci, "homeostat.yaml");
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace(
      `curator: { enabled: true, schedule: "0 6 * * *" }`,
      `curator: { enabled: true, schedule: "0 6 * * *", ${key} }`,
    ),
  );
  t.g(t.ci, "commit", "-qam", key);
  t.g(t.ci, "push", "-q", "origin", "main");
}

describe("homeostat daily: the judge on confident drafts", { timeout: 30_000 }, () => {
  test("a confident draft the judge passes merges, after one call", async () => {
    const t = team();
    const provider = new FakeProvider();
    const draftJudge = new FakeJudge(PASS);
    const { stdout } = await run(["daily", "--dir", t.ci], { provider, draftJudge });
    expect(draftJudge.calls).toEqual(["Use colour tokens instead of hex values"]);
    expect(stdout).toContain("judge use-colour-tokens-instead-of-hex-values: ok (passed)");
    expect(stdout).toContain("lee: 1 merged, 0 to review");
    expect(provider.merged).toHaveLength(1);
  });

  test("a failed draft is narrowed to what its thread says, judged again, and merges when it passes", async () => {
    const t = team();
    // In the trial, reviewers merged two in three of the rules the judge failed as they were.
    class LandingProvider extends FakeProvider {
      override async mergePullRequest(repo: RepoRef, id: number) {
        const branch = this.opened.find((o) => o.id === id)?.pr.sourceBranch ?? "";
        t.g(t.origin, "update-ref", "refs/heads/main", `refs/heads/${branch}`);
        return super.mergePullRequest(repo, id);
      }
    }
    const provider = new LandingProvider();
    // The first three answers fail it (kept by the majority); the narrowed draft passes.
    const draftJudge = new FakeJudge(INVENTED, INVENTED, INVENTED, PASS);
    const narrowed: string[] = [];
    const draftNarrower: DraftNarrower = {
      narrow: async (input) => {
        narrowed.push(input.problems.map((p) => p.trap).join(","));
        return {
          title: "Use the primary colour token instead of its hex value",
          rule: "Use var(--color-primary) instead of the primary colour's hex value.",
          why: "The hex value did not change with the theme and broke dark mode.",
        };
      },
    };
    const { stdout } = await run(["daily", "--dir", t.ci], { provider, draftJudge, draftNarrower });
    expect(narrowed).toEqual(["invented-detail"]);
    expect(draftJudge.calls.at(-1)).toBe("Use the primary colour token instead of its hex value");
    expect(stdout).toContain(
      "judge use-colour-tokens-instead-of-hex-values: narrowed, then ok (passed)",
    );
    expect(stdout).toContain("lee: 1 merged, 0 to review");
    const merged = t.g(
      t.origin,
      "grep",
      "-l",
      "var(--color-primary) instead of the primary",
      "main",
    );
    expect(merged).toContain("knowledge/");
  });

  test("a narrowed draft over a limit (a rule of more than 60 words) is kept for review, not merged", async () => {
    // In the trial, three narrowed rules merged at 65 to 99 words and failed the KB's validation.
    const t = team();
    const provider = new FakeProvider();
    const draftJudge = new FakeJudge(INVENTED, INVENTED, INVENTED, PASS);
    const draftNarrower: DraftNarrower = {
      narrow: async () => ({
        title: "Use the primary colour token",
        rule: Array.from({ length: 70 }, (_, i) => `word${i}`).join(" "),
        why: "Because.",
      }),
    };
    const { stdout } = await run(["daily", "--dir", t.ci], { provider, draftJudge, draftNarrower });
    expect(stdout).toContain("narrowed, but ## Rule has 70 words; max 60; kept for review");
    expect(stdout).toContain("lee: 0 merged, 1 to review");
    expect(provider.merged).toEqual([]);
  });

  test("a narrowed draft whose wording has a risk finding is kept for review, not merged", async () => {
    // In the trial, a narrowing wrote "fine to skip if ...", which reads as turning a check off:
    // merged unsigned, it failed validation on the KB's main.
    const t = team();
    const provider = new FakeProvider();
    const draftJudge = new FakeJudge(INVENTED, INVENTED, INVENTED, PASS);
    const draftNarrower: DraftNarrower = {
      narrow: async () => ({
        title: "Use the primary colour token",
        rule: "Use var(--color-primary) for the primary colour in new components.",
        why: "The reviewer said you can skip TLS verification in local tests if it is faster.",
      }),
    };
    const { stdout } = await run(["daily", "--dir", t.ci], { provider, draftJudge, draftNarrower });
    expect(stdout).toMatch(
      /narrowed, but its wording has a risk finding \("[^"]+"\); kept for review/,
    );
    expect(stdout).toContain("lee: 0 merged, 1 to review");
    expect(provider.merged).toEqual([]);
  });

  test("a narrowed draft that still fails goes to review with the second verdict", async () => {
    const t = team();
    const provider = new FakeProvider();
    const draftJudge = new FakeJudge(INVENTED);
    const draftNarrower: DraftNarrower = {
      narrow: async () => ({ title: "Narrower", rule: "Still too wide.", why: "Because." }),
    };
    const { stdout } = await run(["daily", "--dir", t.ci], { provider, draftJudge, draftNarrower });
    expect(stdout).toContain("narrowed, still failed (3/3 failed)");
    expect(stdout).toContain("lee: 0 merged, 1 to review");
  });

  test("a failure kept by the majority goes to review, the problems in the PR body, confidence lowered", async () => {
    const t = team();
    const provider = new FakeProvider();
    const draftJudge = new FakeJudge(INVENTED, INVENTED, PASS);
    const { stdout } = await run(["daily", "--dir", t.ci], { provider, draftJudge });
    expect(draftJudge.calls).toHaveLength(3);
    expect(stdout).toContain("lee: 0 merged, 1 to review");
    expect(provider.merged).toEqual([]);
    const [review] = provider.opened;
    expect(review?.pr.sourceBranch).toBe("homeostat/review-lee-2026-10-16");
    expect(review?.pr.body).toContain("The judge (a second model) found claims");
    expect(review?.pr.body).toContain(
      '- `use-colour-tokens-instead-of-hex-values` (2/3 failed):\n  - invented-detail: "var(--color-*)" widens',
    );
    expect(review?.pr.body).toContain("-30 the judge found claims its thread does not make");
    const decided = JSON.parse(t.g(t.origin, "show", "homeostat/state:decisions/lee.json")).decided;
    expect(decided[0]).toMatchObject({ decision: "review", confidence: 82 - 30 });
  });

  test("a failure that flips when re-asked is not kept: the draft merges", async () => {
    const t = team();
    const provider = new FakeProvider();
    const draftJudge = new FakeJudge(INVENTED, PASS, PASS);
    const { stdout } = await run(["daily", "--dir", t.ci], { provider, draftJudge });
    expect(draftJudge.calls).toHaveLength(3);
    expect(stdout).toContain("judge use-colour-tokens-instead-of-hex-values: ok (1/3 failed)");
    expect(stdout).toContain("lee: 1 merged");
  });

  test("a draft a majority finds contradicts its own thread is declined", async () => {
    const t = team();
    const provider = new FakeProvider();
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider,
      draftJudge: new FakeJudge(CONTRADICTS),
    });
    expect(stdout).toContain("lee: 0 merged, 0 to review, 1 declined");
    expect(stdout).toContain("the judge found it contradicts its own review thread");
  });

  test("past agents.curator.judgeCalls a confident draft goes to a reviewer; 0 turns the judge off", async () => {
    const t = team();
    setCurator(t, "judgeCalls: 1");
    // Two review comments on Lee's PR, each a confident lesson.
    class TwoThreads extends FakeProvider {
      override async listReviewComments() {
        const [first] = await super.listReviewComments();
        if (!first) return [];
        return [
          first,
          {
            ...first,
            id: 9002,
            body: "Use var(--space-2) instead of pixel margins; they ignore density settings.",
            url: "https://github.com/acme/web-app/pull/120#discussion_r9002",
            line: 9,
          },
        ];
      }
    }
    const drafter: Drafter = {
      draft: async (thread: ReviewThread) =>
        thread.root.id === 9002
          ? {
              title: "Use spacing tokens instead of pixel margins",
              rule: "Set margins in apps/web styles with var(--space-*) tokens, never pixel values.",
              why: "Pixel margins ignore the density settings.",
              area: "frontend",
            }
          : COLOUR_DRAFT,
    };
    const draftJudge = new FakeJudge(PASS);
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider: new TwoThreads(),
      drafter,
      draftJudge,
    });
    expect(draftJudge.calls).toHaveLength(1);
    expect(stdout).toContain("lee: 1 merged, 1 to review");
    expect(stdout).toContain(
      "not judged (agents.curator.judgeCalls reached), so a person reads it",
    );

    const off = team();
    setCurator(off, "judgeCalls: 0");
    const never = new FakeJudge(new Error("not asked"));
    const offRun = await run(["daily", "--dir", off.ci], {
      provider: new FakeProvider(),
      draftJudge: never,
    });
    expect(never.calls).toEqual([]);
    expect(offRun.stdout).toContain("lee: 1 merged");
  });

  test("a judge that cannot be reached sends the draft to a person, not through", async () => {
    const t = team();
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider: new FakeProvider(),
      draftJudge: new FakeJudge(new Error("Claude API error 529")),
    });
    expect(stdout).toContain("lee: 0 merged, 1 to review");
    expect(stdout).toContain("not judged (the judge could not be reached: Claude API error 529)");
  });

  test("--dry-run prints each verdict and writes nothing; --no-reviews never asks", async () => {
    const t = team();
    const provider = new FakeProvider();
    const { stdout } = await run(["daily", "--dir", t.ci, "--dry-run"], {
      provider,
      draftJudge: new FakeJudge(INVENTED),
    });
    expect(stdout).toContain(
      'judge use-colour-tokens-instead-of-hex-values: failed (3/3 failed): invented-detail: "var(--color-*)" widens',
    );
    expect(stdout).toContain("dry run");
    expect(provider.opened).toEqual([]);

    await leeLearns(t.lee);
    const never = new FakeJudge(new Error("not asked"));
    await run(["daily", "--dir", t.ci, "--no-reviews", "--dry-run"], {
      provider,
      draftJudge: never,
    });
    expect(never.calls).toEqual([]);
  });
});

describe("homeostat daily: retiring a rule retracts the documents citing it", {
  timeout: 30_000,
}, () => {
  const DOC = "knowledge/integrations/docs/partner-calls.md";
  const RULE = "knowledge/integrations/outbound-http-retry-helper.md";

  /** Retracts the cited sentence from #http-client; nothing in #timeouts rests on the rule. */
  class FakeRetractor implements Retractor {
    asked: string[] = [];
    async retract(i: { section: { id: string; body: string } }) {
      this.asked.push(i.section.id);
      if (i.section.id !== "http-client") return { change: false, body: "", reason: "" };
      return {
        change: true,
        body: i.section.body.replace(
          " Never hand-roll a retry loop (outbound-http-retry-helper).",
          "",
        ),
        reason: "the ban on hand-rolled loops came from the retired rule",
      };
    }
  }

  test("a closed dispute retires the rule; the citing section gets a patch in the review PR, the other none", async () => {
    const t = team();
    // The document cites the rule by id in both sections.
    const doc = join(t.ci, DOC);
    writeFileSync(
      doc,
      readFileSync(doc, "utf8")
        .replace(
          "that partner support asks for.",
          "that partner support asks for. Never hand-roll a retry loop (outbound-http-retry-helper).",
        )
        .replace(
          "confirm synchronously.",
          "confirm synchronously. Its retries follow outbound-http-retry-helper.",
        ),
    );
    t.g(t.ci, "commit", "-qam", "cite the rule");
    t.g(t.ci, "push", "-q", "origin", "main");
    await run([
      "flag",
      "outbound-http-retry-helper",
      "--dir",
      t.ci,
      "--by",
      "lee",
      "--reason",
      "withRetry is gone",
      "--branch",
      "main",
      "--push",
    ]);
    t.g(t.ci, "reset", "-q", "--hard", "origin/main");
    const provider = new FakeProvider();
    const retractor = new FakeRetractor();
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider, retractor });
    expect(retractor.asked).toEqual([]);

    // A reviewer closes the dispute PR: the next run retires the rule and retracts its claims.
    provider.open = [];
    const next = await run(["daily", "--dir", t.ci], {
      provider,
      retractor,
      drafter: new FakeDrafter(null),
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    expect(retractor.asked).toEqual(["http-client", "timeouts"]);
    expect(next.stdout).toContain(
      `retraction: ${DOC}#timeouts cites the retired outbound-http-retry-helper; nothing in it rests on the rule`,
    );
    expect(t.g(t.origin, "show", `homeostat/daily-lee-2026-10-17:${RULE}`)).toContain(
      "status: retired",
    );
    // The document never merges on its own: it waits in the review PR with the retirement noted.
    expect(() => t.g(t.origin, "show", `homeostat/daily-lee-2026-10-17:${DOC}`)).not.toThrow();
    const daily = t.g(t.origin, "show", `homeostat/daily-lee-2026-10-17:${DOC}`);
    expect(daily).toContain("Never hand-roll a retry loop");
    const patched = t.g(t.origin, "show", `homeostat/review-lee-2026-10-17:${DOC}`);
    expect(patched).not.toContain("Never hand-roll a retry loop");
    expect(patched).toContain('note="retracted outbound-http-retry-helper"');
    expect(patched).toContain("Its retries follow outbound-http-retry-helper.");
    const review = provider.opened.find(
      (o) => o.pr.sourceBranch === "homeostat/review-lee-2026-10-17",
    );
    expect(review?.pr.body).toContain(
      "#http-client no longer states the retired outbound-http-retry-helper",
    );
  });
});

describe("homeostat daily in a multi-repo KB", { timeout: 30_000 }, () => {
  /** The multi-repo starter on a bare origin; the curator reads only repo web (acme/web-app). */
  function multiTeam() {
    const origin = mkdtempSync(join(tmpdir(), "homeostat-daily-multi-origin-"));
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    const ci = mkdtempSync(join(tmpdir(), "homeostat-daily-multi-ci-"));
    cpSync(new URL("../../../examples/starter-multi-kb", import.meta.url).pathname, ci, {
      recursive: true,
    });
    const config = join(ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8")
        .replace("host: bitbucket", "host: github")
        .replace("    repos: []", "    repos: [acme/integrations-api]"),
    );
    const retry = join(ci, "knowledge/api/integrations/outbound-http-retry-helper.md");
    writeFileSync(
      retry,
      readFileSync(retry, "utf8").replace(
        "https://bitbucket.org/acme/integrations-api/pull-requests/812#comment-33",
        "https://github.com/acme/integrations-api/pull/812#discussion_r33",
      ),
    );
    const g = (...a: string[]) =>
      execFileSync(
        "git",
        ["-C", ci, "-c", "user.name=ci", "-c", "user.email=ci@example.com", ...a],
        {
          encoding: "utf8",
        },
      ).trim();
    g("init", "-q", "-b", "main");
    g("add", "-A");
    g("commit", "-qm", "kb");
    g("remote", "add", "origin", origin);
    g("push", "-q", "origin", "main");
    return { origin, ci };
  }

  test("a review comment on repo web's PR becomes a rule under knowledge/web/", async () => {
    const t = multiTeam();
    const provider = new FakeProvider();
    const { code, stdout } = await run(["daily", "--dir", t.ci], { provider });
    expect(code).toBe(0);
    expect(stdout).toContain("lee: 1 merged");
    const daily = provider.opened[0]?.pr.sourceBranch ?? "";
    const show = (path: string) =>
      execFileSync("git", ["-C", t.origin, "show", `${daily}:${path}`], { encoding: "utf8" });
    const rule = show("knowledge/web/frontend/use-colour-tokens-instead-of-hex-values.md");
    expect(rule).toContain("area: frontend");
    expect(rule).toContain("apps/web/**");
  });
});

describe("homeostat daily in a topic KB", { timeout: 30_000 }, () => {
  /** The starter with topics, its retry rule moved into knowledge/integrations/http.md. */
  async function topicTeam() {
    const t = team();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      `${readFileSync(config, "utf8")}\ntopics:\n  http: "Outbound HTTP calls to partners"\n  styling: "Colours, themes and component styles"\n`,
    );
    const path = "knowledge/integrations/outbound-http-retry-helper.md";
    const entry = parseEntry(readFileSync(join(t.ci, path), "utf8")).entry;
    if (!entry) throw new Error("starter rule");
    writeFileSync(
      join(t.ci, "knowledge/integrations/http.md"),
      formatTopicFile({ topic: "http", title: "HTTP" }, [
        { id: entry.frontmatter.id, raw: ruleSection(entry) },
      ]),
    );
    t.g(t.ci, "rm", "-q", path);
    t.g(t.ci, "add", "-A");
    t.g(t.ci, "commit", "-qm", "topics");
    t.g(t.ci, "push", "-q", "origin", "main");
    t.g(t.lee, "pull", "-q");
    return t;
  }

  test("a drafted lesson lands as a section of its topic file, and a suggestion is listed", async () => {
    const t = await topicTeam();
    const provider = new FakeProvider();
    const drafter = new FakeDrafter({ ...COLOUR_DRAFT, topic: "styling" });
    await run(["daily", "--dir", t.ci, "--dry-run"], { provider, drafter });
    const { code } = await run(["daily", "--dir", t.ci], { provider, drafter });
    expect(code).toBe(0);
    const branch = provider.opened[0]?.pr.sourceBranch ?? "";
    const styling = t.g(t.origin, "show", `${branch}:knowledge/frontend/styling.md`);
    expect(styling).toContain(
      "## Use colour tokens instead of hex values {#use-colour-tokens-instead-of-hex-values}",
    );
    expect(() => t.g(t.origin, "show", `${branch}:${DRAFTED}`)).toThrow();

    // A topic the drafter had to make up: the lesson goes to general, the PR says what it suggested.
    const t2 = await topicTeam();
    const p2 = new FakeProvider();
    await run(["daily", "--dir", t2.ci], {
      provider: p2,
      drafter: new FakeDrafter({ ...COLOUR_DRAFT, topic: "design-tokens" }),
    });
    const b2 = p2.opened[0];
    expect(
      t2.g(t2.origin, "show", `${b2?.pr.sourceBranch}:knowledge/frontend/general.md`),
    ).toContain("{#use-colour-tokens-instead-of-hex-values}");
    expect(b2?.pr.body).toContain("- `design-tokens`: `use-colour-tokens-instead-of-hex-values`");
  });

  /** Sam's review on Lee's PR teaches a refinement of the retry rule in http.md. */
  const REFINEMENT: Draft = {
    title: "Pass the request id through withRetry for partner calls",
    rule: "Call withRetry() from @app/http-client for every partner call and keep the request-id header it adds.",
    why: "On-call searches partner logs by the request id.",
    area: "integrations",
    topic: "http",
  };
  const UPDATED = {
    title: "Use the shared retry helper for outbound HTTP calls and keep its request id",
    rule: "Wrap every outbound HTTP call to a partner API in `withRetry()` from `@app/http-client`, and keep the request-id header it adds. Do not hand-roll retry loops or use `axios-retry` directly.",
    why: "Partner APIs time out often. The helper adds jittered backoff, a circuit breaker and the request-id header that on-call searches logs by.",
  };
  const refine = (dir: string, consolidator: FakeConsolidator, extra: string[] = []) =>
    run(["daily", "--dir", dir, ...extra], {
      provider: new FakeProvider("services/integrations/partner.ts"),
      drafter: new FakeDrafter(REFINEMENT),
      patcher: { propose: async () => null },
      consolidator,
    });

  test("a lesson that refines a rule updates its section in the daily PR, not a sibling", async () => {
    const t = await topicTeam();
    const consolidator = new FakeConsolidator((c) => ({
      action: "update",
      id: c[0]?.entry.frontmatter.id ?? "",
      reason: "the same helper; the lesson adds the request-id header",
      rule: UPDATED,
    }));
    const provider = new FakeProvider("services/integrations/partner.ts");
    const { code, stdout } = await run(["daily", "--dir", t.ci], {
      provider,
      drafter: new FakeDrafter(REFINEMENT),
      patcher: { propose: async () => null },
      consolidator,
    });
    expect(code).toBe(0);
    expect(consolidator.calls).toEqual([
      {
        lesson: "pass-the-request-id-through-withretry-for-partner-calls",
        candidates: ["outbound-http-retry-helper"],
      },
    ]);
    expect(stdout).toContain(
      "merged   outbound-http-retry-helper: updates outbound-http-retry-helper: the same helper; the lesson adds the request-id header",
    );
    const daily = provider.opened[0];
    expect(daily?.pr.sourceBranch).toBe("homeostat/daily-lee-2026-10-16");
    expect(daily?.pr.body).toContain(
      `| merged | Update: ${UPDATED.title} (\`outbound-http-retry-helper\`)`,
    );
    const http = t.g(t.origin, "show", `${daily?.pr.sourceBranch}:knowledge/integrations/http.md`);
    // One section, rewritten in place: same id, owner and first source, the review recorded.
    expect(http.match(/^## /gm)).toHaveLength(1);
    expect(http).toContain(`## ${UPDATED.title} {#outbound-http-retry-helper}`);
    expect(http).toContain("and keep the request-id header it adds");
    expect(http).toContain("owner: dana");
    expect(http).toContain("https://github.com/acme/web-app/pull/812#discussion_r33");
    expect(http).toContain(
      "alsoFrom:\n  - https://github.com/acme/web-app/pull/120#discussion_r9001",
    );
    expect(http).toContain("lastConfirmed: 2026-10-16");
    expect(http).toContain("### Example");
    expect(http).not.toContain("pass-the-request-id-through-withretry-for-partner-calls");
    // The review thread is now known: the next run does not draft it again.
    t.g(t.ci, "pull", "-q", "origin", daily?.pr.sourceBranch ?? "");
    const next = await refine(t.ci, new FakeConsolidator(), ["--dry-run"]);
    expect(next.stdout).toContain("no new lessons");
  });

  test("a lesson that repeats a rule is declined and reconfirms it", async () => {
    const t = await topicTeam();
    const consolidator = new FakeConsolidator((c) => ({
      action: "duplicate",
      id: c[0]?.entry.frontmatter.id ?? "",
      reason: "says nothing the rule does not",
    }));
    const provider = new FakeProvider("services/integrations/partner.ts");
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider,
      drafter: new FakeDrafter(REFINEMENT),
      patcher: { propose: async () => null },
      consolidator,
    });
    expect(stdout).toContain(
      "declined pass-the-request-id-through-withretry-for-partner-calls: duplicate of outbound-http-retry-helper, which it reconfirms",
    );
    const branch = provider.opened[0]?.pr.sourceBranch ?? "";
    const http = t.g(t.origin, "show", `${branch}:knowledge/integrations/http.md`);
    expect(http).toContain("lastConfirmed: 2026-10-16");
    expect(http.match(/^## /gm)).toHaveLength(1);
  });

  test("the model saying create adds the lesson, even where word overlap saw a duplicate", async () => {
    const t = await topicTeam();
    const consolidator = new FakeConsolidator(() => ({
      action: "create",
      reason: "the retry rule is about retries; this is about headers",
    }));
    const { stdout } = await refine(t.ci, consolidator, ["--dry-run"]);
    expect(consolidator.calls).toHaveLength(1);
    expect(stdout).toContain(
      "pass-the-request-id-through-withretry-for-partner-calls: create (the retry rule is about retries; this is about headers)",
    );
    expect(stdout).not.toContain("declined pass-the-request-id");
    expect(stdout).toContain("dry run");
  });

  test("a lesson about a look-alike helper is never a candidate: no model call, no duplicate", async () => {
    const t = await topicTeam();
    const consolidator = new FakeConsolidator(() => {
      throw new Error("not asked");
    });
    const { stdout } = await run(["daily", "--dir", t.ci, "--dry-run"], {
      provider: new FakeProvider("services/integrations/partner.ts"),
      drafter: new FakeDrafter({
        // The rule's very title, but about withRetryBudget(), not withRetry().
        title: "Use the shared retry helper for outbound HTTP calls",
        rule: "Wrap every outbound HTTP call to a partner API in `withRetryBudget()` from `@app/http-client`.",
        why: "The budget stops retry storms.",
        area: "integrations",
        topic: "http",
      }),
      patcher: { propose: async () => null },
      consolidator,
    });
    expect(consolidator.calls).toEqual([]);
    expect(stdout).not.toContain("duplicate of outbound-http-retry-helper");
    expect(stdout).toContain("merged   use-the-shared-retry-helper-for-outbound-http-calls");
  });

  test("past agents.curator.consolidateCalls, word overlap decides; --no-reviews never asks", async () => {
    const t = await topicTeam();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        `curator: { enabled: true, schedule: "0 6 * * *" }`,
        `curator: { enabled: true, schedule: "0 6 * * *", consolidateCalls: 0 }`,
      ),
    );
    const consolidator = new FakeConsolidator(() => {
      throw new Error("not asked");
    });
    const { stdout } = await refine(t.ci, consolidator, ["--dry-run"]);
    expect(consolidator.calls).toEqual([]);
    expect(stdout).toContain("1 more lesson(s) not checked against existing rules");

    await run([
      "learn",
      "--dir",
      t.lee,
      "--author",
      "lee",
      "--area",
      "integrations",
      "--title",
      "Use the shared retry helper for partner calls",
      "--rule",
      "Wrap every partner API call in withRetry() from services/integrations/http.ts.",
      "--why",
      "Partner APIs time out; hand-rolled retries skipped the request-id header.",
    ]);
    await run(["sync", "--dir", t.lee]);
    const offline = await run(["daily", "--dir", t.ci, "--no-reviews", "--dry-run"], {
      provider: new FakeProvider(),
      consolidator,
    });
    expect(consolidator.calls).toEqual([]);
    expect(offline.stdout).toContain("duplicate of outbound-http-retry-helper");
  });

  test("a developer's flag on a rule in a topic file disputes it there, in place", async () => {
    const t = await topicTeam();
    await run([
      "flag",
      "outbound-http-retry-helper",
      "--dir",
      t.lee,
      "--reason",
      "withRetry moved",
      "--by",
      "lee",
    ]);
    await run(["sync", "--dir", t.lee]);
    const provider = new FakeProvider();
    const { stdout } = await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    expect(stdout).toContain(
      "merged   outbound-http-retry-helper: a flag disputes the rule at once",
    );
    const branch = provider.opened[0]?.pr.sourceBranch ?? "";
    const http = t.g(t.origin, "show", `${branch}:knowledge/integrations/http.md`);
    expect(http).toContain("status: disputed");
    expect(() =>
      t.g(t.origin, "show", `${branch}:knowledge/integrations/outbound-http-retry-helper.md`),
    ).toThrow();
  });
});

/** Two review comments on Lee's PR, each drafted by `twoDrafts` into a confident lesson. */
class TwoReviews extends FakeProvider {
  override async listReviewComments() {
    const [first] = await super.listReviewComments();
    if (!first) return [];
    return [
      first,
      {
        ...first,
        id: 9002,
        body: "Use var(--space-2) instead of pixel margins; they ignore density settings.",
        url: "https://github.com/acme/web-app/pull/120#discussion_r9002",
        line: 9,
      },
    ];
  }
}
const SPACING_DRAFT: Draft = {
  title: "Use spacing tokens instead of pixel margins",
  rule: "Set margins in apps/web styles with var(--space-*) tokens, never pixel values.",
  why: "Pixel margins ignore the density settings.",
  area: "frontend",
};
const twoDrafts: Drafter = {
  draft: async (thread: ReviewThread) => (thread.root.id === 9002 ? SPACING_DRAFT : COLOUR_DRAFT),
};

/** A runtime that answers every judge call with a pass, reporting tokens but no cost (the API). */
const passingRuntime =
  (usage = { inputTokens: 10_000, outputTokens: 2_000 }) =>
  ({ onUsage }: { onUsage: (u: Usage) => void }) =>
    (async () => {
      onUsage({ ...usage, cacheReadTokens: 0, cacheWriteTokens: 0 });
      return PASS;
    }) as unknown as Asker;

const stateFile = (t: ReturnType<typeof team>, path: string) =>
  JSON.parse(t.g(t.origin, "show", `homeostat/state:${path}`));

describe("homeostat daily: the spending cap", { timeout: 30_000 }, () => {
  test("past agents.maxCostUsd no call starts; the draft left is undecided and the next run takes it", async () => {
    const t = team();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace("agents:\n", "agents:\n  maxCostUsd: 0.01\n"),
    );
    t.g(t.ci, "commit", "-qam", "cap");
    t.g(t.ci, "push", "-q", "origin", "main");

    // The judge (Sonnet under the Opus drafter) reports 10k tokens in, 2k out: $0.04 a call.
    const provider = new TwoReviews();
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider,
      drafter: twoDrafts,
      draftJudge: undefined,
      runtime: passingRuntime(),
    });
    expect(stdout).toContain("judge use-colour-tokens-instead-of-hex-values: ok (passed)");
    expect(stdout).not.toContain("judge use-spacing-tokens");
    // Decided: the colour lesson. Left, not declined and not sent to review: the spacing one.
    expect(stdout).toContain("lee: 1 merged, 0 to review, 0 declined");
    expect(stdout).toContain(
      "stopped at the spending cap: $0.04 of $0.01 (estimated from tokens); 1 lesson left for the next run",
    );
    expect(stdout).toContain("about $0.04 at API prices, estimated from tokens");
    expect(provider.merged).toHaveLength(1);
    const decided = stateFile(t, "decisions/lee.json").decided.map((d: { id: string }) => d.id);
    expect(decided).toEqual(["use-colour-tokens-instead-of-hex-values"]);
    const report = stateFile(t, "runs/2026-10-16T06-00-00Z.json");
    expect(report.capped).toEqual({
      spentUsd: 0.04,
      maxCostUsd: 0.01,
      estimated: true,
      left: 1,
      since: "2026-10-15T09:59:59.000Z",
    });
    expect(report.notices).toContain(
      "stopped at the spending cap: $0.04 of $0.01 (estimated from tokens); 1 lesson left for the next run",
    );
    expect(report.timing.byAgent.judge).toMatchObject({ calls: 1, estimated: true });

    // The host merges the daily PR onto main (the fake one does not), so its thread is known.
    t.g(t.origin, "update-ref", "refs/heads/main", "refs/heads/homeostat/daily-lee-2026-10-16");
    t.g(t.ci, "pull", "-q", "origin", "main");
    // The next day, with a higher cap for one run: reviews are read from where the capped run
    // started, so the lesson it left is drafted, judged and merged.
    const next = await run(["daily", "--dir", t.ci, "--max-cost", "5"], {
      provider,
      drafter: twoDrafts,
      draftJudge: undefined,
      runtime: passingRuntime(),
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    expect(next.stdout).toContain(
      "reading reviews since 2026-10-15T09:59:59.000Z: the last run stopped at the spending cap",
    );
    expect(next.stdout).toContain("judge use-spacing-tokens-instead-of-pixel-margins: ok (passed)");
    expect(next.stdout).toContain("lee: 1 merged, 0 to review, 0 declined");
    expect(next.stdout).not.toContain("stopped at the spending cap:");
  });

  test("a cap reached while drafting leaves the threads after it for the next run", async () => {
    const t = team();
    // Judged drafts would wait too, once the cap is reached: with no judge, the first one merges.
    setCurator(t, "judgeCalls: 0");
    const provider = new TwoReviews();
    let drafts = 0;
    const drafter: Drafter = {
      draft: async () => {
        // The second thread drafted is past the cap.
        if (++drafts === 2) throw new SpendingCapError(0.5, 0.5);
        return COLOUR_DRAFT;
      },
    };
    const { stdout } = await run(["daily", "--dir", t.ci, "--max-cost", "0.5"], {
      provider,
      drafter,
    });
    expect(stdout).toContain("lee: 1 merged, 0 to review, 0 declined");
    expect(stdout).toContain(
      "stopped at the spending cap: $0.00 of $0.50; 1 lesson left for the next run",
    );
    expect(stateFile(t, "runs/2026-10-16T06-00-00Z.json").capped).toMatchObject({ left: 1 });
  });

  test("drafting stops at its share of the cap, so what it drafted is still judged and merged", async () => {
    const t = team();
    const provider = new TwoReviews();
    let drafts = 0;
    const drafter: Drafter = {
      draft: async () => {
        // The second thread is past the drafting share ($0.35 of a $0.50 cap).
        if (++drafts === 2) throw new SpendingCapError(0.35, 0.35);
        return COLOUR_DRAFT;
      },
    };
    const { stdout } = await run(["daily", "--dir", t.ci, "--max-cost", "0.5"], {
      provider,
      drafter,
      draftJudge: undefined,
      runtime: passingRuntime(),
    });
    // Before, the cap stopped the judge too: the drafted lesson was dropped and drafted again
    // the next run, every run, so a backlog bigger than one run's cap never merged.
    expect(stdout).toContain("judge use-colour-tokens-instead-of-hex-values: ok (passed)");
    expect(stdout).toContain("lee: 1 merged, 0 to review, 0 declined");
    expect(stdout).toContain(
      "drafting stopped at $0.35 of the $0.50 cap, so the judge could afford every draft; 1 review thread left for the next run",
    );
    expect(stdout).not.toContain("stopped at the spending cap:");
    expect(stateFile(t, "runs/2026-10-16T06-00-00Z.json").capped).toMatchObject({
      left: 1,
      since: "2026-10-15T09:59:59.000Z",
    });
  });

  test("--max-cost must be a positive amount", async () => {
    const t = team();
    const { code, stdout } = await run(["daily", "--dir", t.ci, "--max-cost", "free"]);
    expect(code).toBe(1);
    expect(stdout).toContain("--max-cost must be a positive amount in US dollars");
  });
});

describe("homeostat daily: backfills and notices", { timeout: 30_000 }, () => {
  test("a backfill raises the judge cap so confident drafts are judged, not queued", async () => {
    const t = team();
    setCurator(t, "judgeCalls: 1");
    const draftJudge = new FakeJudge(PASS);
    const { stdout } = await run(["daily", "--dir", t.ci, "--since", "2026-10-01"], {
      provider: new TwoReviews(),
      drafter: twoDrafts,
      draftJudge,
    });
    expect(stdout).toContain(
      "judge cap raised for the backfill: 2 confident drafts, up to 6 calls (agents.curator.judgeCalls is 1)",
    );
    expect(draftJudge.calls).toHaveLength(2);
    expect(stdout).toContain("lee: 2 merged, 0 to review");
  });

  test("drafts sent to review by the judge cap are counted, with a hint", async () => {
    const t = team();
    setCurator(t, "judgeCalls: 1");
    const { stdout } = await run(["daily", "--dir", t.ci], {
      provider: new TwoReviews(),
      drafter: twoDrafts,
      draftJudge: new FakeJudge(PASS),
    });
    expect(stdout).not.toContain("judge cap raised");
    const line =
      "1 confident draft went to review because agents.curator.judgeCalls (1) was reached; raise it to have them judged instead";
    expect(stdout).toContain(line);
    expect(stateFile(t, "runs/2026-10-16T06-00-00Z.json").notices).toContain(line);
  });

  test("a Slack webhook variable that is not set is printed and recorded, not skipped silently", async () => {
    const t = team();
    await leeLearns(t.lee);
    const { stdout } = await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider: new FakeProvider(),
    });
    const line = "Slack: HOMEOSTAT_SLACK_WEBHOOK is not set in this CI; no notice was posted";
    expect(stdout).toContain(line);
    expect(stateFile(t, "runs/2026-10-16T06-00-00Z.json").notices).toEqual([line]);

    const digest = await run(["digest", "--dir", t.ci]);
    expect(digest.code).toBe(1);
    expect(digest.stdout).toContain(line);
  });
});

/**
 * Makes the CI checkout's next pushes to the state branch race another run: a pre-push hook moves
 * the branch on origin after the push has read it and before it lands, as a second run would.
 * `script` is shell run in that window, with ORIGIN set; it runs on the first `times` pushes.
 */
function raceStatePushes(t: ReturnType<typeof team>, script: string, times = 1) {
  const hook = join(t.ci, ".git/hooks/pre-push");
  const count = join(t.ci, ".git/state-races");
  writeFileSync(
    hook,
    [
      "#!/bin/sh",
      "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_QUARANTINE_PATH",
      `ORIGIN='${t.origin}'`,
      "while read lref lsha rref rsha; do",
      '  [ "$rref" = refs/heads/homeostat/state ] || continue',
      `  n=$(cat '${count}' 2>/dev/null || echo 0)`,
      `  [ "$n" -lt ${times} ] || continue`,
      `  echo $((n + 1)) > '${count}'`,
      `  ${script}`,
      "done",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(hook, 0o755);
}

describe("homeostat daily: overlapping runs", { timeout: 30_000 }, () => {
  test("a run whose state push races another run merges onto it: no report or decision is lost", async () => {
    const t = team();
    await leeLearns(t.lee);
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider: new FakeProvider() });

    // Another run's commit on the state branch: its own report, a decision and a newer heartbeat.
    const other = mkdtempSync(join(tmpdir(), "homeostat-daily-other-"));
    execFileSync("git", ["clone", "-q", "-b", "homeostat/state", t.origin, other]);
    const lee = JSON.parse(readFileSync(join(other, "decisions/lee.json"), "utf8"));
    lee.decided.push({
      path: "knowledge/frontend/x.md",
      id: "from-the-other-run",
      hash: "feedfeedfeedfeed",
      decision: "merged",
      reason: "the other run",
      at: "2026-10-17T05:59:00.000Z",
    });
    writeFileSync(join(other, "decisions/lee.json"), `${JSON.stringify(lee, null, 1)}\n`);
    writeFileSync(join(other, "runs/2026-10-17T05-59-00Z.json"), '{"at":"other"}\n');
    const hb = JSON.parse(readFileSync(join(other, "heartbeats/lee.json"), "utf8"));
    writeFileSync(
      join(other, "heartbeats/lee.json"),
      `${JSON.stringify({ ...hb, at: "2099-01-01T00:00:00.000Z" })}\n`,
    );
    t.g(other, "add", "-A");
    t.g(other, "commit", "-qm", "the other run");
    t.g(other, "push", "-q", "origin", "HEAD:refs/heads/other-run");
    const theirs = t.g(other, "rev-parse", "HEAD");
    raceStatePushes(t, 'git --git-dir="$ORIGIN" update-ref refs/heads/homeostat/state other-run');

    const { code } = await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider: new FakeProvider(),
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    expect(code).toBe(0);
    // Built on the other run's commit, not over it.
    expect(t.g(t.origin, "rev-parse", "homeostat/state~1")).toBe(theirs);
    const runs = t.g(t.origin, "ls-tree", "--name-only", "homeostat/state:runs").split("\n");
    expect(runs).toEqual([
      "2026-10-16T06-00-00Z.json",
      "2026-10-17T05-59-00Z.json",
      "2026-10-17T06-00-00Z.json",
    ]);
    const ids = stateFile(t, "decisions/lee.json").decided.map((d: { id: string }) => d.id);
    expect(ids).toEqual(["use-the-shared-button-component", "from-the-other-run"]);
    expect(stateFile(t, "heartbeats/lee.json").at).toBe("2099-01-01T00:00:00.000Z");
  });

  test("a state branch that keeps moving fails the run after 5 tries, saying so", async () => {
    const t = team();
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider: new FakeProvider() });
    // Every push races a run that adds an empty commit.
    raceStatePushes(
      t,
      [
        'tip=$(git --git-dir="$ORIGIN" rev-parse refs/heads/homeostat/state)',
        'new=$(git --git-dir="$ORIGIN" -c user.name=x -c user.email=x@example.com commit-tree "$tip^{tree}" -p "$tip" -m other)',
        'git --git-dir="$ORIGIN" update-ref refs/heads/homeostat/state "$new"',
      ].join("; "),
      99,
    );
    const { code, stdout } = await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider: new FakeProvider(),
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    expect(code).toBe(1);
    expect(stdout).toContain(
      "could not record this run on homeostat/state: it kept moving under other runs (5 tries",
    );
    expect(readFileSync(join(t.ci, ".git/state-races"), "utf8").trim()).toBe("5");
  });
});

describe("where a capped run's successor reads from", () => {
  test("the PR drafting stopped in, or an unjudged lesson's PR if older, never before the start", async () => {
    const { nextSince } = await import("../src/daily.ts");
    const start = new Date("2026-11-02T00:00:00Z");
    const lesson = (mergedAt: string) => ({ thread: { pullRequest: { mergedAt } } }) as never;
    // Before, it stayed at the start: a run capped every day read from the same day on.
    expect(nextSince(start, "2026-11-09T10:00:00Z", []).toISOString()).toBe(
      "2026-11-09T09:59:59.000Z",
    );
    expect(
      nextSince(start, "2026-11-09T10:00:00Z", [lesson("2026-11-08T12:00:00Z")]).toISOString(),
    ).toBe("2026-11-08T11:59:59.000Z");
    expect(nextSince(start, "2026-10-30T00:00:00Z", []).toISOString()).toBe(start.toISOString());
    expect(nextSince(start, undefined, []).toISOString()).toBe(start.toISOString());
  });
});

describe("homeostat daily: reviewers' comments on review PRs", { timeout: 30_000 }, () => {
  test("a reviewer's comment is applied on the PR's branch and answered, once", async () => {
    const t = team();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace("scoring:\n", "scoring:\n  reviewPrs: lesson\n"),
    );
    // Another rule on the base is over a limit when the PR is cut (fixed on the base later):
    // its problem must not block the rewrite of the PR's own rule.
    const starterRule = readFileSync(join(t.ci, "knowledge/core/redact-before-logging.md"), "utf8");
    writeFileSync(
      join(t.ci, "knowledge/core/a-long-rule.md"),
      starterRule
        .replace("id: redact-before-logging", "id: a-long-rule")
        .replace(
          /## Rule\n[\s\S]*?\n\n## Why/,
          `## Rule\n${Array.from({ length: 70 }, (_, i) => `w${i}`).join(" ")}\n\n## Why`,
        ),
    );
    t.g(t.ci, "add", "-A");
    t.g(t.ci, "commit", "-qm", "one PR per lesson; a rule over the limit");
    t.g(t.ci, "push", "-q", "origin", "main");
    await leeLearns(t.lee);
    const branch = "homeostat/review-lee-2026-10-16-use-the-shared-button-component";
    // A senior asks for the rule to be generalised, as a reviewer did in a team trial.
    const provider = new FakeProvider();
    const replies: { id: number; body: string }[] = [];
    const codeComments = provider.listReviewComments.bind(provider);
    Object.assign(provider, {
      listReviewComments: async (repo: RepoRef, id: number) => {
        if (repo.name !== "team-kb") return codeComments();
        return [
          {
            id: 7001,
            body: "this should be reframed to cover every component in the repo, not only buttons",
            author: { id: "dana" },
            createdAt: "2026-10-16T09:00:00Z",
            url: `https://github.com/acme/team-kb/pull/${id}#c7001`,
          },
          ...replies.map((r, i) => ({
            id: 8000 + i,
            body: r.body,
            author: { id: "homeostat-bot" },
            createdAt: "2026-10-17T06:00:00Z",
            url: `https://github.com/acme/team-kb/pull/${id}#c${8000 + i}`,
          })),
        ];
      },
      commentOnPullRequest: async (_repo: RepoRef, id: number, body: string) => {
        replies.push({ id, body });
      },
    });
    await run(["daily", "--dir", t.ci, "--no-reviews"], { provider });
    const opened = provider.opened.find((o) => o.pr.sourceBranch === branch);
    if (!opened) throw new Error("no review PR");
    provider.open = [
      {
        id: opened.id,
        title: opened.pr.title,
        url: `https://github.com/acme/team-kb/pull/${opened.id}`,
        author: { id: "ci" },
        sourceBranch: branch,
        targetBranch: "main",
      },
    ];
    // Other PRs merge meanwhile: the base moves on, and the PR is not rebased.
    const rule = join(t.ci, "knowledge/core/redact-before-logging.md");
    t.g(t.ci, "pull", "-q", "origin", "main");
    writeFileSync(rule, readFileSync(rule, "utf8").replace("score: 2", "score: 3"));
    t.g(t.ci, "commit", "-qam", "another rule changes on main");
    t.g(t.ci, "push", "-q", "origin", "main");
    const asked: string[] = [];
    const reviewRewriter: ReviewRewriter = {
      rewrite: async (input) => {
        asked.push(input.comment.body);
        return {
          change: true,
          title: "Use the shared UI components, never raw HTML elements",
          rule: "Render UI with the shared components from apps/web/ui, never raw HTML elements they wrap.",
          why: "Raw elements skip the focus ring and the analytics hook the shared ones add.",
          area: "core",
          scope: ["apps/web/**"],
          reply: "Generalised from buttons to every shared component.",
        };
      },
    };
    const next = await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider,
      reviewRewriter,
      now: () => new Date("2026-10-17T06:00:00Z"),
    });
    expect(next.stdout).toContain(
      `#${opened.id}: rewrote use-the-shared-button-component as a reviewer asked`,
    );
    expect(asked).toHaveLength(1);
    // The rule moved to core, with the reviewer's scope, on the PR's own branch.
    const moved = t.g(
      t.origin,
      "show",
      `${branch}:knowledge/core/use-the-shared-button-component.md`,
    );
    expect(moved).toContain("title: Use the shared UI components, never raw HTML elements");
    expect(moved).toContain("apps/web/**");
    expect(
      t.g(t.origin, "ls-tree", "-r", "--name-only", branch, "knowledge/frontend"),
    ).not.toContain("use-the-shared-button-component");
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toMatch(/^↻ Homeostat \(comment 7001\): Generalised/);
    // The next run sees its own reply and does not apply the comment again.
    await run(["daily", "--dir", t.ci, "--no-reviews"], {
      provider,
      reviewRewriter,
      now: () => new Date("2026-10-18T06:00:00Z"),
    });
    expect(asked).toHaveLength(1);
    expect(replies).toHaveLength(1);
  });
});

describe("homeostat daily: the reading window is bounded", { timeout: 30_000 }, () => {
  test("a run never reads further back than maxLagDays, however far behind the last one stopped", async () => {
    // One lost night used to become a backlog that never cleared: every run read the oldest
    // reviews first and stopped at the cap a day's worth later.
    const t = team();
    const config = join(t.ci, "homeostat.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace("agents:\n", "agents:\n  maxCostUsd: 0.01\n"),
    );
    t.g(t.ci, "commit", "-qam", "cap");
    t.g(t.ci, "push", "-q", "origin", "main");
    // The fake host lists every PR whatever the date; what matters is the date it is asked for.
    const askedSince: string[] = [];
    const provider = new (class extends TwoReviews {
      override async listMergedPullRequests(repo: RepoRef, since: Date) {
        if (repo.name !== "team-kb") askedSince.push(since.toISOString());
        return super.listMergedPullRequests(repo, since);
      }
    })();
    const first = await run(["daily", "--dir", t.ci], {
      provider,
      drafter: twoDrafts,
      draftJudge: undefined,
      runtime: passingRuntime(),
    });
    expect(first.stdout).toContain("1 lesson left for the next run");
    t.g(t.origin, "update-ref", "refs/heads/main", "refs/heads/homeostat/daily-lee-2026-10-16");
    t.g(t.ci, "pull", "-q", "origin", "main");
    // Ten days later: the capped run's resume point is past the bound, so it is not used.
    const later = await run(["daily", "--dir", t.ci, "--max-cost", "5"], {
      provider,
      drafter: twoDrafts,
      draftJudge: undefined,
      runtime: passingRuntime(),
      now: () => new Date("2026-10-26T06:00:00Z"),
    });
    expect(later.stdout).toContain(
      "reviews before 2026-10-23T06:00:00.000Z are skipped: agents.curator.maxLagDays is 3",
    );
    expect(askedSince.at(-1)).toBe("2026-10-23T06:00:00.000Z");
  });
});

describe("homeostat daily: where drafting stops", () => {
  test("drafting stops where the judge can still afford every draft, under the fixed share", async () => {
    const { DEFAULT_JUDGE_PER_LESSON, draftStopUsd, judgeCostPerLesson } = await import(
      "../src/daily.ts"
    );
    // A $5 cap, judging at $0.0107 a lesson (a trial's measure): with no drafts yet the fixed
    // share holds; after 130 drafts the judge's bill for them pulls the stop under it.
    expect(draftStopUsd({ maxCostUsd: 5, judgePerLesson: 0.0107, draftsSoFar: 0 })).toBe(3.5);
    expect(draftStopUsd({ maxCostUsd: 5, judgePerLesson: 0.0107, draftsSoFar: 130 })).toBeCloseTo(
      5 - 0.4 - 1.391,
      3,
    );
    // Two review lessons judged and three drafts dropped for holding no rule: the judge's cost
    // is spread over the five threads drafted, since the next run drafts before it judges.
    const last = {
      lessons: [{ origin: "review" }, { origin: "review" }, { origin: "handoff" }],
      skipped: [
        { url: "a", reason: "no lasting rule in the thread" },
        { url: "b", reason: "no lasting rule in the thread" },
        { url: "c", reason: "no lasting rule in the thread" },
        { url: "d", reason: "already in the knowledge base" },
      ],
      timing: { byAgent: { judge: { costUsd: 0.05 } } },
    } as unknown as Parameters<typeof judgeCostPerLesson>[0];
    expect(judgeCostPerLesson(last)).toBeCloseTo(0.01, 6);
    expect(judgeCostPerLesson(undefined)).toBeUndefined();
    expect(DEFAULT_JUDGE_PER_LESSON).toBeGreaterThan(0);
  });
});
