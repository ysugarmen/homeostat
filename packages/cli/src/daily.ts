import { resolve } from "node:path";
import {
  applyUpdate,
  ClaudeConsolidator,
  ClaudeDocPatcher,
  ClaudeDrafter,
  ClaudeDraftJudge,
  ClaudeDraftNarrower,
  ClaudeRetractor,
  ClaudeReviewRewriter,
  ClaudeRuleFixer,
  type Confidence,
  type Config,
  type CuratedEntry,
  candidatesBranch,
  comparable,
  confidence,
  countTokens,
  curate,
  type DecisionRecord,
  type DecisionsFile,
  decisionsPath,
  type Entry,
  explainConfidence,
  findRule,
  fixProblems,
  flagEntry,
  formatEntry,
  HEARTBEAT_PATH,
  isDocPath,
  JUDGE_CONFIRMATIONS,
  type JudgeInput,
  judgeDraft,
  judgeModelFor,
  kbSnapshot,
  lessonHash,
  logEvent,
  loginKey,
  MAX_DECISIONS,
  mergeCandidates,
  mergeStateFiles,
  type OpenPullRequest,
  overlayPending,
  type PoolRule,
  parseDoc,
  parseEntry,
  REVIEW_REMINDER_DAYS,
  type RepoRef,
  type ReviewThread,
  type RunReport,
  readKbFiles,
  resolveDispute,
  retiredRule,
  retractCitations,
  SpendingCapError,
  sameLesson,
  scanRisk,
  slugify,
  startPool,
  stateBranch,
  THREAD_TOKENS,
  type Verdict,
  validate,
} from "@homeostat/core";
import { askerFor, capLine, formatRunUse, newRunStats, type RunStats, runCost } from "./agents.ts";
import type { Io } from "./cli.ts";
import { plural } from "./format.ts";
import { commitTree, git, mergeText, pushCommit, showFile } from "./git.ts";
import { foldChanges, nudgeBranch, refFiles, showRule } from "./kb-write.ts";
import { CliError, providerFor } from "./provider.ts";
import { type FileChange, publish } from "./publish.ts";
import { applyReviewComments } from "./review-comments.ts";

/**
 * `homeostat daily`: the one scheduled job (the KB repo's CI, or `homeostat up`). Laptops need not
 * be on: it reads only what is already on the server. For each developer it:
 *
 * 1. takes their pending lessons (pushed to `candidates/<member>` by their sync) and the lessons
 *    drafted from review comments on their own merged PRs
 * 2. scores each lesson (confidence, step 3): merge, decline, or a reviewer
 * 3. opens ONE daily PR with the confident lessons and merges it, every decision explained
 * 4. opens a review PR for the uncertain ones, asking the area's owners to review
 * 5. records decisions, heartbeats and a run report on `homeostat/state`, which the developers'
 *    sync reads to clear decided lessons, and the dashboard reads to show it all
 *
 * It also settles earlier review PRs: merged by a reviewer means merged, closed means declined.
 */
export interface DailyOptions {
  dir?: string;
  since?: string;
  dryRun?: boolean;
  /** Skip drafting from review comments (no model calls): pending lessons only. */
  noReviews?: boolean;
  /** `--max-cost <usd>`: this run's spending cap, over `agents.maxCostUsd`. */
  maxCost?: string;
}

/**
 * With a spending cap and a judge, drafting stops at this share of the cap, so the rest pays for
 * judging what was drafted. Without it a backlog bigger than one run's cap is drafted again every
 * run and never judged: the confident drafts are dropped at the cap and nothing merges.
 */
export const DRAFT_SHARE = 0.7;
/** What judging one drafted lesson costs when no run has measured it yet (Haiku, with retries). */
export const DEFAULT_JUDGE_PER_LESSON = 0.012;
/** The share of the cap kept for consolidation and narrowing after drafting and judging. */
export const RESERVE_SHARE = 0.08;

/**
 * Where drafting stops so that the judge can still afford every draft made: the cap, less a
 * reserve, less the judge's cost for the drafts so far. The fixed share alone left a third of
 * the drafts unjudged at the cap in a team trial, and they were drafted again the next run.
 */
export function draftStopUsd(at: {
  maxCostUsd: number;
  judgePerLesson: number;
  draftsSoFar: number;
}): number {
  const reserve = at.maxCostUsd * RESERVE_SHARE;
  return Math.min(
    at.maxCostUsd * DRAFT_SHARE,
    at.maxCostUsd - reserve - at.judgePerLesson * at.draftsSoFar,
  );
}

/**
 * The last run's judge cost per thread drafted, to size this run's drafting. Per draft, not per
 * lesson: with the drafting bar most drafts hold no rule and are never judged, so the judge's
 * cost spread over lessons alone overstated it three times and drafting stopped at $2.2 of a
 * $5 cap while the backlog grew.
 */
export function judgeCostPerLesson(last: RunReport | undefined): number | undefined {
  const cost = last?.timing?.byAgent?.judge?.costUsd;
  const lessons = last?.lessons.filter((l) => l.origin === "review").length ?? 0;
  const dropped = last?.skipped?.filter((s) => s.reason.startsWith("no lasting rule")).length ?? 0;
  if (cost === undefined || !lessons) return undefined;
  return cost / (lessons + dropped);
}

/** Tries at writing the state branch when other runs keep moving it, before the run fails. */
export const STATE_PUSH_ATTEMPTS = 5;

interface Lesson {
  member: string;
  path: string;
  /** The text the daily PR commits. */
  text: string;
  /** Hash of the text as submitted, which the developer's sync matches on. */
  hash: string;
  id: string;
  title: string;
  kind: "new" | "update" | "flag" | "doc" | "dispute" | "retire";
  origin: "pending" | "review";
  originator: string;
  url?: string;
  decision: DecisionRecord["decision"];
  reason: string;
  confidence?: Confidence;
  duplicateOf?: string;
  /** Another developer's daily PR commits this change, combined with theirs. */
  carriedBy?: string;
  /** Filed under general: the topic the drafter would add for it. */
  suggestedTopic?: string;
  /** The model's answer on whether this new lesson updates, repeats or adds to existing rules. */
  verdict?: Verdict;
  /**
   * A new lesson turned into an update of the rule it refines: its own text, as evidence, and the
   * rule it rewrites.
   */
  update?: { lesson: Entry; lessonId: string; reason: string; base: Entry };
  /** The redacted review thread a drafted lesson came from, for the judge. */
  thread?: ReviewThread;
  /** The judge's kept failure: what the rule says that its thread does not. */
  judged?: { problems: string[]; contradicts: boolean; oneOff: boolean; tally: string };
  /** Waits with this lesson, which is in an open review PR. */
  twin?: string;
}

const repoRef = (ref: string): RepoRef => {
  const [owner = "", name = ""] = ref.split("/");
  return { owner, name };
};

const accepted = (text: string) => text.replace(/^status: candidate$/m, "status: accepted");

export async function runDaily(opts: DailyOptions, io: Io): Promise<number> {
  const run: { stats?: RunStats } = {};
  try {
    return await daily(opts, io, run);
  } catch (e) {
    // A run that fails after its model calls still says what they cost.
    if (run.stats?.calls) io.stdout(`the run failed; ${formatRunUse(run.stats)}`);
    if (e instanceof CliError) {
      io.stderr(`${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

async function daily(opts: DailyOptions, io: Io, run: { stats?: RunStats }): Promise<number> {
  const root = resolve(opts.dir ?? ".");
  const files = readKbFiles(root);
  const kb = validate(files);
  const config = kb.config;
  if (!config) throw new CliError("homeostat.yaml is missing or invalid; run homeostat validate");
  const sources = config.sources;
  if (!sources)
    throw new CliError("homeostat.yaml has no sources section; the daily run needs one");
  const base = sources.baseBranch;
  const kbRepo = repoRef(sources.kbRepo);
  const now = io.now?.() ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const maxCost = opts.maxCost === undefined ? config.agents.maxCostUsd : Number(opts.maxCost);
  if (maxCost !== undefined && !(maxCost > 0))
    throw new CliError("--max-cost must be a positive amount in US dollars, e.g. --max-cost 5");
  const stats = newRunStats(maxCost);
  run.stats = stats;
  // What the run prints that a person should act on, kept in the run report as well.
  const notices: string[] = [];
  const notice = (line: string) => {
    notices.push(line.trim());
    io.stdout(`${line}\n`);
  };
  const provider = providerFor(sources.host, io, "read pull requests and open the daily PRs");
  const remote = (ref: string) => `refs/remotes/origin/${ref}`;

  git(root, "fetch", "--quiet", "origin", `+refs/heads/${base}:${remote(base)}`);
  git(
    root,
    "fetch",
    "--quiet",
    "origin",
    "+refs/heads/candidates/*:refs/remotes/origin/candidates/*",
  );
  // This KB branch's own history: another branch's run never settles or counts these PRs.
  const STATE = stateBranch(base);
  git(root, "fetch", "--quiet", "origin", `+refs/heads/${STATE}:${remote(STATE)}`);
  const onState = (path: string) => git(root, "show", `${remote(STATE)}:${path}`);
  // A rule's path reads through its topic file when the KB groups rules by topic.
  const onBase = (path: string) => showRule(root, remote(base), path);
  // Each PR is folded onto the latest base: an earlier PR of this run may have merged since.
  const onFreshBase = (changes: FileChange[]) => {
    git(root, "fetch", "--quiet", "origin", `+refs/heads/${base}:${remote(base)}`);
    return foldChanges(root, remote(base), changes, config);
  };

  const members = config.team.members.map((m) => m.id);
  const decisions = new Map<string, DecisionsFile>();
  for (const m of members) {
    try {
      decisions.set(m, JSON.parse(onState(decisionsPath(m)) ?? "") as DecisionsFile);
    } catch {
      decisions.set(m, { member: m, decided: [] });
    }
  }

  // Settle review PRs from earlier runs that a reviewer has since merged or closed.
  const open = new Set(
    (await provider.listOpenPullRequests(kbRepo)).map((p: OpenPullRequest) => p.sourceBranch),
  );
  let settled = 0;
  // A dispute PR closed without merging retires its rule.
  const retiring: DecisionRecord[] = [];
  const closed = [...decisions.values()].flatMap((d) =>
    d.decided.filter((r) => r.decision === "review" && r.pr && !open.has(r.pr)),
  );
  if (closed.length) {
    // Ask the host which review PRs were merged: a document has no id line to look for on main.
    const since = new Date(Math.min(...closed.map((r) => Date.parse(r.at))) - 86_400_000);
    const mergedPrs = await provider.listMergedPullRequests(kbRepo, since);
    const merged = new Set(mergedPrs.map((p) => p.sourceBranch));
    // The host's merge time (Bitbucket gives the last update) measures how long a review waited.
    const mergedAt = new Map(mergedPrs.map((p) => [p.sourceBranch, p.mergedAt]));
    for (const r of closed) {
      const onMain = onBase(r.path);
      // A reviewer can drop one lesson by deleting its file from the PR before merging.
      const landed = onMain !== undefined && (isDocPath(r.path) || onMain.includes(`id: ${r.id}`));
      if (r.pr && merged.has(r.pr)) {
        r.decision = landed ? "merged" : "declined";
        r.reason = landed ? "merged by a reviewer" : "removed from the review PR by a reviewer";
      } else {
        r.decision = "declined";
        r.reason = "closed by a reviewer";
        if (r.pr?.startsWith(DISPUTE_PREFIX)) retiring.push(r);
      }
      r.at = now.toISOString();
      r.settledAt = (r.pr && mergedAt.get(r.pr)) || now.toISOString();
      settled++;
    }
  }

  // Reviewers' comments on open review PRs ("generalise this", "scope it to all Python"): the
  // rule is rewritten on the PR's branch, checked and answered, before anything waits on it.
  if (!opts.dryRun) {
    try {
      const rewritten = await applyReviewComments({
        root,
        base,
        config,
        provider,
        kbRepo,
        rewriter:
          io.reviewRewriter ??
          new ClaudeReviewRewriter(askerFor(config, "curator", io, root, stats)),
        io,
      });
      if (rewritten) io.stdout(`rewrote ${plural(rewritten, "review PR")} as reviewers asked\n`);
    } catch (e) {
      // A comment the run could not apply waits for a person; the run goes on.
      io.stdout(`could not apply reviewers' comments: ${(e as Error).message}\n`);
    }
  }

  // Lessons still waiting in an open review PR: a new lesson that repeats one waits with it.
  git(
    root,
    "fetch",
    "--quiet",
    "origin",
    "+refs/heads/homeostat/review-*:refs/remotes/origin/homeostat/review-*",
  );
  const inReview = [...decisions.values()].flatMap((d) =>
    d.decided.flatMap((r) => {
      if (r.decision !== "review" || !r.pr || !open.has(r.pr)) return [];
      const entry = parseEntry(showRule(root, remote(r.pr), r.path) ?? "").entry;
      return entry ? [{ path: r.path, entry }] : [];
    }),
  );

  // The review comments behind them, rules and document sections alike, are not drafted again.
  const waitingUrls = [...decisions.values()].flatMap((d) =>
    d.decided.flatMap((r) => {
      if (r.decision !== "review" || !r.pr || !open.has(r.pr)) return [];
      if (isDocPath(r.path)) {
        const doc = parseDoc(showFile(root, remote(r.pr), r.path) ?? "").doc;
        return doc?.sections.flatMap((s) => s.provenance?.url ?? []) ?? [];
      }
      return [];
    }),
  );
  // Rules: read from their review branches above.
  for (const { entry } of inReview)
    if (entry.frontmatter.source.url) waitingUrls.push(entry.frontmatter.source.url);

  const lessons: Lesson[] = [];
  const decidedHashes = (m: string) => new Set(decisions.get(m)?.decided.map((r) => r.hash));
  const heartbeats: Record<string, string> = {};

  // 1a. Pending lessons, from each developer's candidates branch.
  for (const m of members) {
    const branch = candidatesBranch(m);
    const ref = remote(branch);
    if (git(root, "rev-parse", "--verify", "--quiet", ref) === undefined) continue;
    const hb = git(root, "show", `${ref}:${HEARTBEAT_PATH}`);
    if (hb) heartbeats[m] = hb;
    const changed = (
      git(
        root,
        "diff",
        "--name-status",
        "--no-renames",
        `${remote(base)}...${ref}`,
        "--",
        "knowledge",
      ) ?? ""
    )
      .split("\n")
      .filter(Boolean);
    const seen = decidedHashes(m);
    for (const line of changed) {
      const [status, path = ""] = line.split("\t");
      if (status !== "A" && status !== "M") continue;
      const text = showFile(root, ref, path) ?? "";
      const hash = lessonHash(text);
      if (seen.has(hash)) continue;
      // A pending flag on a rule in a topic file arrives as a new one-rule file; the base has it.
      lessons.push(pendingLesson(m, path, text, hash, onBase(path)));
    }
  }

  // 1b. Lessons from review comments, filed under the developer whose PR it was.
  let drafted: CuratedEntry[] = [];
  let skipped: { url: string; reason: string }[] = [];
  let since = opts.since
    ? new Date(opts.since)
    : new Date(now.getTime() - config.agents.curator.lookbackHours * 3_600_000);
  // The spending cap: lessons left undecided wait for the next run, and review threads not drafted.
  const held = new Set<Lesson>();
  let undrafted = 0;
  /** Where drafting stopped under the cap, for the notice. */
  let draftStoppedAt: number | undefined;
  // Where the next run reads from when this one stops at the cap: the PR drafting stopped in.
  let resumeFrom: string | undefined;
  let capError: SpendingCapError | undefined;
  const atCap = () => capError !== undefined || stats.capped === true;
  const hitCap = (e: unknown) => {
    if (!(e instanceof SpendingCapError)) return false;
    capError ??= e;
    return true;
  };
  if (!opts.noReviews) {
    // A run that stopped at the cap left threads undrafted: read from where it started.
    const last = lastRun(root, remote(STATE));
    if (!opts.since && last?.capped && Date.parse(last.capped.since) < since.getTime()) {
      since = new Date(last.capped.since);
      io.stdout(
        `reading reviews since ${last.capped.since}: the last run stopped at the spending cap\n`,
      );
    }
    // Never further back than maxLagDays: a lost night then costs that night's threads, not a
    // backlog that grows for a week while every run reads the oldest reviews first.
    const oldest = new Date(now.getTime() - config.agents.curator.maxLagDays * 86_400_000);
    if (!opts.since && since < oldest) {
      io.stdout(
        `reviews before ${oldest.toISOString()} are skipped: agents.curator.maxLagDays is ${config.agents.curator.maxLagDays}\n`,
      );
      since = oldest;
    }
    const judging = config.agents.curator.judgeCalls > 0;
    const maxCost = stats.maxCostUsd;
    const judgePerLesson = judgeCostPerLesson(last) ?? DEFAULT_JUDGE_PER_LESSON;
    const draftLimit =
      judging && maxCost !== undefined
        ? () =>
            draftStopUsd({
              maxCostUsd: maxCost,
              judgePerLesson,
              // The curator's calls so far: drafts, plus the few document checks among them.
              draftsSoFar: stats.byAgent?.curator?.calls ?? 0,
            })
        : undefined;
    const asker = askerFor(config, "curator", io, root, stats, draftLimit);
    const result = await curate({
      files,
      provider,
      drafter: io.drafter ?? new ClaudeDrafter(asker),
      patcher: io.patcher ?? new ClaudeDocPatcher(asker),
      since,
      today,
      waiting: waitingUrls,
      declined: declinedUrls(root, remote(STATE), decisions.values()),
    });
    drafted = result.entries;
    skipped = result.skipped.map((s) => ({ url: s.url, reason: s.reason }));
    if (result.trimmed)
      io.stdout(
        `  ${plural(result.trimmed, "long review thread")} cut to ${THREAD_TOKENS} tokens\n`,
      );
    if (result.capped) {
      // Stopped at the drafting share only (a limit under the cap): the run goes on, and judges
      // what was drafted.
      const atShare =
        stats.maxCostUsd !== undefined && result.capped.error.maxCostUsd < stats.maxCostUsd;
      if (!atShare) capError ??= result.capped.error;
      if (atShare) draftStoppedAt = result.capped.error.maxCostUsd;
      undrafted = result.capped.threads;
      resumeFrom = result.capped.from;
    }
    for (const e of drafted) {
      const member = e.prAuthor ?? e.frontmatter.source.author;
      if (decidedHashes(member).has(lessonHash(e.text))) continue;
      lessons.push({
        member,
        path: e.path,
        text: accepted(e.text),
        hash: lessonHash(e.text),
        id: e.frontmatter.id,
        title: e.frontmatter.title,
        kind: "new",
        origin: "review",
        originator: e.frontmatter.source.author,
        ...(e.frontmatter.source.url ? { url: e.frontmatter.source.url } : {}),
        ...(e.suggestedTopic ? { suggestedTopic: e.suggestedTopic } : {}),
        ...(e.thread ? { thread: e.thread } : {}),
        decision: "review",
        reason: "",
      });
    }
    for (const d of result.docs) {
      lessons.push({
        member: d.sections[0]?.prAuthor ?? members[0] ?? "",
        path: d.path,
        text: d.text,
        hash: lessonHash(d.text),
        id: d.path,
        title: `Update ${d.sections.map((s) => `#${s.id}`).join(", ")} in ${d.path}`,
        kind: "doc",
        origin: "review",
        originator: d.sections[0]?.prAuthor ?? "",
        ...(d.sections[0]?.url ? { url: d.sections[0].url } : {}),
        decision: "review",
        reason: "document edits go to the owning team",
      });
    }
  }

  // A developer's pending edit and a review-drafted patch to the same document become one change:
  // merged three ways against the base branch, or the developer's edit alone if they conflict.
  for (const doc of lessons.filter((l) => l.kind === "doc" && l.origin === "review")) {
    const mine = lessons.find(
      (l) => l !== doc && l.kind === "doc" && l.path === doc.path && l.member === doc.member,
    );
    if (!mine) continue;
    // Each side stamps the document's `updated:` line with its own day; take the later one, or
    // that single line would make every pair of edits from different days conflict.
    const day = (t: string) => /^updated: (.*)$/m.exec(t)?.[1] ?? "";
    const latest = [day(mine.text), day(doc.text)].sort().at(-1) ?? "";
    const stamp = (t: string) => (latest ? t.replace(/^updated: .*$/m, `updated: ${latest}`) : t);
    const merged = mergeText(onBase(doc.path) ?? "", stamp(mine.text), stamp(doc.text));
    lessons.splice(lessons.indexOf(doc), 1);
    if (merged === undefined) {
      mine.reason = `document edits go to the owning team; a section patch from review (${doc.url ?? "a review thread"}) touched the same lines and was left out`;
    } else {
      mine.text = merged;
      mine.reason = "document edits go to the owning team; includes a section patch from review";
    }
  }

  // Lessons are compared within their repo, or with shared rules; never across two repos.
  const inForce = kb.entries.filter((e) => e.entry.frontmatter.status === "accepted");
  const near = (a: string, b: string) => comparable(a, b, config);

  // 2a. Consolidate: a new lesson that refines a rule in force updates that rule, and one that
  // repeats it reconfirms it, instead of landing as a sibling. Candidates come from word and code
  // overlap (no model); one model call per lesson that has any decides. --no-reviews skips it.
  const consolidator = opts.noReviews
    ? undefined
    : (io.consolidator ?? new ClaudeConsolidator(askerFor(config, "curator", io, root, stats)));
  let budget = config.agents.curator.consolidateCalls;
  let unchecked = 0;
  // Rules another lesson of this run changes (a developer's edit or flag, or an earlier update).
  const claimed = new Set(lessons.filter((l) => l.kind !== "new").map((l) => l.path));
  for (const l of lessons) {
    if (l.kind !== "new" || !consolidator) continue;
    const entry = parseEntry(l.text).entry;
    if (!entry) continue;
    const pool: PoolRule[] = [
      ...inForce.filter((e) => near(e.path, l.path) && !claimed.has(e.path)),
      ...inReview.filter((r) => near(r.path, l.path)).map((r) => ({ ...r, waiting: true })),
    ];
    const candidates = mergeCandidates(entry, pool);
    if (!candidates.length) continue;
    if (budget <= 0) {
      unchecked++;
      continue;
    }
    // Past the spending cap a lesson the model would check waits, rather than be decided by words.
    if (atCap()) {
      held.add(l);
      continue;
    }
    budget--;
    let verdict: Verdict | null;
    try {
      verdict = await consolidator.decide(entry, candidates);
    } catch (e) {
      if (hitCap(e)) {
        held.add(l);
        continue;
      }
      // Without the model the run still decides, by word overlap, as before.
      io.stdout(`  could not check ${l.id} against existing rules: ${(e as Error).message}\n`);
      budget = 0;
      continue;
    }
    if (!verdict) continue;
    l.verdict = verdict;
    const target = verdict.action === "create" ? undefined : verdict.id;
    io.stdout(
      `  ${l.id}: ${verdict.action}${target ? ` ${target}` : ""} (${verdict.reason})${verdict.action === "create" && verdict.contradicts ? `; contradicts ${verdict.contradicts}` : ""}\n`,
    );
    const found = candidates.find((c) => c.entry.frontmatter.id === target);
    if (!found) continue;
    if (found.waiting) {
      l.twin = target;
      continue;
    }
    if (verdict.action !== "update") continue;
    l.update = { lesson: entry, lessonId: l.id, reason: verdict.reason, base: found.entry };
    l.kind = "update";
    l.path = found.path;
    l.id = found.entry.frontmatter.id;
    l.title = verdict.rule.title;
    l.text = applyUpdate(found.entry, verdict.rule, entry, today, config);
    claimed.add(found.path);
  }
  if (unchecked) {
    io.stdout(
      `  ${unchecked} more lesson(s) not checked against existing rules: agents.curator.consolidateCalls reached; word overlap decided them\n`,
    );
  }

  // 2. Decide each lesson.
  // New lessons that teach the same thing, from anyone in this run, are decided together.
  const fresh = lessons.flatMap((l) => {
    const entry = l.kind === "new" ? parseEntry(l.text).entry : undefined;
    return entry ? [{ l, entry }] : [];
  });
  const groups = new Map<Lesson, Lesson[]>();
  for (const a of fresh) {
    groups.set(
      a.l,
      fresh
        .filter((b) => b === a || (near(a.l.path, b.l.path) && sameLesson(a.entry, b.entry)))
        .map((b) => b.l),
    );
  }
  for (const l of lessons) {
    const peers = inForce.filter((e) => near(e.path, l.path)).map((e) => e.entry);
    decide(l, files, config, peers, groups.get(l)?.length ?? 1);
  }
  for (const { l, entry } of fresh) {
    // The model's answer, when it gave one, says whether a waiting rule is the same; else words do.
    const twin =
      l.twin ??
      inReview.find(
        (r) =>
          r.entry.frontmatter.id === entry.frontmatter.id ||
          (!l.verdict && near(r.path, l.path) && sameLesson(r.entry, entry)),
      )?.entry.frontmatter.id;
    if (!twin || l.decision === "declined") continue;
    l.decision = "review";
    l.reason =
      l.verdict?.action === "update"
        ? `refines ${twin}, which is waiting in review: decide them together (${l.verdict.reason})`
        : `the same lesson as ${twin}, which is waiting in review: decide them together`;
  }
  // If any copy of a lesson repeats a rule already in force, every copy reconfirms that rule.
  for (const [l, group] of groups) {
    const existing = group.find((x) => x.duplicateOf)?.duplicateOf;
    if (!existing || l.duplicateOf || l.decision === "declined") continue;
    l.decision = "declined";
    l.reason = `the same lesson as ${existing}, already in force, which it reconfirms`;
    l.duplicateOf = existing;
  }
  for (const [l, group] of groups) {
    if (group.length < 2) continue;
    const winner = group.reduce((best, x) =>
      (x.confidence?.score ?? -1) > (best.confidence?.score ?? -1) ? x : best,
    );
    if (winner === l || l.decision === "declined") continue;
    l.decision = "declined";
    l.reason = `the same lesson as ${winner.id} in this run, which carries it (${winner.decision})`;
  }

  // 2b. Judge: a drafted rule about to merge with no person is checked against its review thread
  // by a second model first (see core's curator/judge.ts). Only these: the middle band already
  // goes to a person, and lessons written by hand have no thread to hold them to.
  const judgeCalls = config.agents.curator.judgeCalls;
  const judge =
    opts.noReviews || judgeCalls === 0
      ? undefined
      : (io.draftJudge ?? new ClaudeDraftJudge(askerFor(config, "judge", io, root, stats)));
  // The drafter's model narrows a failed rule; it spends from what drafting left for judging.
  const narrower = judge
    ? (io.draftNarrower ??
      (io.draftJudge
        ? undefined
        : new ClaudeDraftNarrower(askerFor(config, "curator", io, root, stats))))
    : undefined;
  if (judge && !io.draftJudge && judgeModelFor(config) === config.agents.curator.model) {
    io.stdout(
      `  the judge runs on the drafter's own model (${config.agents.curator.model}), which tends to agree with itself; set agents.curator.judgeModel to another\n`,
    );
  }
  const toJudge = (l: Lesson) =>
    l.decision === "merged" &&
    l.origin === "review" &&
    !!l.thread &&
    (l.kind === "new" || l.kind === "update") &&
    !held.has(l);
  let judgeBudget = judgeCalls;
  // A backfill (--since) drafts weeks of reviews at once: the cap rises so that each confident
  // draft can be judged, even when every one fails and is re-asked, instead of going to a
  // person for want of calls. The spending cap still bounds it.
  const confident = lessons.filter(toJudge).length;
  const backfillCalls = confident * (1 + JUDGE_CONFIRMATIONS);
  if (judge && opts.since && backfillCalls > judgeCalls) {
    judgeBudget = backfillCalls;
    io.stdout(
      `  judge cap raised for the backfill: ${plural(confident, "confident draft")}, up to ${backfillCalls} calls (agents.curator.judgeCalls is ${judgeCalls})\n`,
    );
  }
  let judgeDown: string | undefined;
  let overJudgeCap = 0;
  // Judged several at a time (agents.curator.concurrency), as drafting is; decided in order.
  const judgeOne = async (l: Lesson): Promise<boolean> => {
    const entry = parseEntry(l.text).entry;
    if (!entry || !judge || !l.thread) return false;
    const unjudged = (why: string) => {
      l.decision = "review";
      l.reason = `${l.reason}; not judged (${why}), so a person reads it`;
    };
    if (judgeDown) {
      unjudged(judgeDown);
      return false;
    }
    // Past the spending cap the draft is left undecided: the next run drafts and judges it.
    if (atCap()) {
      held.add(l);
      return false;
    }
    if (judgeBudget <= 0) {
      unjudged("agents.curator.judgeCalls reached");
      overJudgeCap++;
      return false;
    }
    // One call is set aside as it starts, so judgments in flight together keep within the cap.
    judgeBudget--;
    const base = l.update?.base;
    const input: JudgeInput = {
      thread: l.thread,
      draft: {
        title: entry.frontmatter.title,
        rule: entry.sections.rule ?? "",
        why: entry.sections.why ?? "",
        scope: entry.frontmatter.scope,
      },
      ...(base
        ? {
            updates: {
              title: base.frontmatter.title,
              rule: base.sections.rule ?? "",
              why: base.sections.why ?? "",
            },
          }
        : {}),
    };
    let judged: Awaited<ReturnType<typeof judgeDraft>>;
    try {
      judged = await judgeDraft(judge, input);
    } catch (e) {
      if (hitCap(e)) {
        held.add(l);
        return false;
      }
      judgeDown = `the judge could not be reached: ${(e as Error).message}`;
      unjudged(judgeDown);
      return false;
    }
    judgeBudget -= (judged?.calls ?? 1) - 1;
    if (!judged) {
      io.stdout(`  judge ${l.id}: no usable answer\n`);
      unjudged("the judge gave no usable answer");
      return false;
    }
    const problems = judged.verdict.problems.map((p) => `${p.trap}: ${p.evidence}`);
    io.stdout(
      `  judge ${l.id}: ${judged.verdict.ok ? "ok" : "failed"} (${judged.tally})${problems.length ? `: ${problems.join("; ")}` : ""}\n`,
    );
    if (judged.verdict.ok) return false;
    // Claims the thread does not make, but nothing it contradicts: narrow the wording to what
    // the thread says and judge it again, rather than hand the rule to a person as it is.
    if (narrower && !judged.contradicts && !judged.oneOff && judgeBudget > 0) {
      try {
        const narrowed = await narrower.narrow({ ...input, problems: judged.verdict.problems });
        const again = narrowed
          ? await judgeDraft(judge, { ...input, draft: { ...narrowed, scope: input.draft.scope } })
          : null;
        judgeBudget -= again?.calls ?? 0;
        const body = narrowed ? `## Rule\n${narrowed.rule}\n\n## Why\n${narrowed.why}` : "";
        const text = narrowed
          ? formatEntry(
              { ...entry.frontmatter, title: narrowed.title, tokens: countTokens(body) },
              body,
            )
          : "";
        // The narrowed text meets the same checks as any draft (a rule's length, a title's):
        // otherwise it would merge past them and fail the KB's own validation.
        // And the same risk scan: a rewording can say something the draft did not ("fine to skip
        // if ..."), and a finding nobody signed off fails the KB's validation once merged.
        const risk = narrowed
          ? scanRisk(`${narrowed.title}\n${body}`, {
              allowedDomains: config.security.allowedDomains,
              bareHosts: true,
            })[0]
          : undefined;
        const invalid = narrowed
          ? (parseEntry(text).issues.find((i) => i.severity === "error") ??
            (risk ? { message: `its wording has a risk finding ("${risk.excerpt}")` } : undefined))
          : undefined;
        if (invalid)
          io.stdout(`  judge ${l.id}: narrowed, but ${invalid.message}; kept for review\n`);
        if (narrowed && again?.verdict.ok && !invalid) {
          l.text = text;
          l.title = narrowed.title;
          l.reason = `${l.reason}; narrowed to what its thread says after the judge found: ${problems.join("; ")}`;
          io.stdout(`  judge ${l.id}: narrowed, then ok (${again.tally})\n`);
          return false;
        }
        if (again && !again.verdict.ok) {
          judged = again;
          io.stdout(`  judge ${l.id}: narrowed, still failed (${again.tally})\n`);
        }
      } catch (e) {
        if (hitCap(e)) {
          held.add(l);
          return false;
        }
        // The narrowing could not be had: the rule goes to a person as it was.
      }
    }
    l.judged = {
      problems: judged.verdict.problems.map((p) => `${p.trap}: ${p.evidence}`),
      contradicts: judged.contradicts,
      oneOff: judged.oneOff,
      tally: judged.tally,
    };
    return true;
  };
  const queue = judge ? lessons.filter((l) => toJudge(l) && l.thread) : [];
  const outcomes = startPool(queue, Math.max(1, config.agents.curator.concurrency), judgeOne);
  for (const [i, l] of queue.entries()) {
    if (!(await outcomes[i])) continue;
    decide(
      l,
      files,
      config,
      inForce.filter((e) => near(e.path, l.path)).map((e) => e.entry),
      groups.get(l)?.length ?? 1,
    );
  }
  if (overJudgeCap) {
    notice(
      `  ${plural(overJudgeCap, "confident draft")} went to review because agents.curator.judgeCalls (${judgeCalls}) was reached; raise it to have them judged instead`,
    );
  }
  // A lesson left at the cap takes its copies with it: they are decided together next run.
  for (const l of [...held]) for (const x of groups.get(l) ?? []) held.add(x);
  for (const l of held) lessons.splice(lessons.indexOf(l), 1);

  // Flags on one rule from several developers go in as one change, or the second PR conflicts.
  const flagged = new Map<string, Lesson[]>();
  for (const l of lessons.filter((x) => x.kind === "flag")) {
    flagged.set(l.path, [...(flagged.get(l.path) ?? []), l]);
  }
  for (const [path, [first, ...rest]] of flagged) {
    if (!first || rest.length === 0) continue;
    let text = onBase(path);
    const seen = new Set(
      (parseEntry(text ?? "").entry?.frontmatter.flags ?? []).map((f) => JSON.stringify(f)),
    );
    for (const l of [first, ...rest]) {
      for (const f of parseEntry(l.text).entry?.frontmatter.flags ?? []) {
        const entry = parseEntry(text ?? "").entry;
        if (!entry || seen.has(JSON.stringify(f))) continue;
        seen.add(JSON.stringify(f));
        text = flagEntry(entry, f, config);
      }
    }
    if (!text) continue;
    first.text = text.replace(/^status: accepted$/m, "status: disputed");
    for (const l of rest) {
      l.carriedBy = first.member;
      l.reason = `${l.reason}; carried by ${first.member}'s daily PR with the other flags`;
    }
  }

  // Disputed rules: one review PR each, proposing a fix drafted from the flags, or retirement.
  // Merging applies it; closing retires the rule (next run, through the daily PR).
  const ownerOf = (e: Entry) => {
    const by = e.frontmatter.flags?.[0]?.by;
    return by && members.includes(by) ? by : (members[0] ?? "");
  };
  for (const r of retiring) {
    const entry = parseEntry(onBase(r.path) ?? "").entry;
    if (!entry || entry.frontmatter.status !== "disputed") continue;
    const text = resolveDispute(entry, null, today, config);
    lessons.push({
      member: ownerOf(entry),
      path: r.path,
      text,
      hash: lessonHash(text),
      id: entry.frontmatter.id,
      title: entry.frontmatter.title,
      kind: "retire",
      origin: "pending",
      originator: ownerOf(entry),
      decision: "merged",
      reason: "retired: a reviewer closed its dispute PR",
    });
  }
  // Documents that still state what a retired rule said: one-section patches, for a reviewer
  // (documents never merge on their own), in the review PR of the developer the retirement is
  // filed under. The retirement itself stays in the daily PR: a reviewer already decided it.
  const retiredNow = lessons.flatMap((l) => {
    if (l.kind !== "retire") return [];
    const entry = parseEntry(onBase(l.path) ?? "").entry;
    return entry ? [{ l, rule: retiredRule(entry, "a reviewer closed its dispute PR") }] : [];
  });
  if (retiredNow.length) {
    const retractCalls = config.agents.curator.retractCalls;
    const view = {
      ...files,
      ...Object.fromEntries(lessons.filter((l) => l.kind === "doc").map((l) => [l.path, l.text])),
    };
    const retracted = await retractCitations({
      files: view,
      retired: retiredNow.map((r) => r.rule),
      retractor:
        opts.noReviews || retractCalls === 0
          ? undefined
          : (io.retractor ?? new ClaudeRetractor(askerFor(config, "curator", io, root, stats))),
      inForce: new Map(inForce.map((e) => [e.entry.frontmatter.id, e.entry])),
      calls: retractCalls,
      today,
      source: "curator",
    });
    for (const n of retracted.notes) io.stdout(`  retraction: ${n}\n`);
    for (const d of retracted.docs) {
      const why = d.sections
        .map((s) => `#${s.id} no longer states the retired ${s.ruleId} (${s.reason})`)
        .join("; ");
      io.stdout(`  retraction: ${d.path}: ${why}\n`);
      const existing = lessons.find((l) => l.kind === "doc" && l.path === d.path);
      if (existing) {
        existing.text = d.text;
        existing.hash = lessonHash(d.text);
        existing.reason = `${existing.reason}; ${why}`;
        continue;
      }
      const owner = retiredNow.find((r) => r.rule.id === d.sections[0]?.ruleId)?.l.member;
      lessons.push({
        member: owner ?? members[0] ?? "",
        path: d.path,
        text: d.text,
        hash: lessonHash(d.text),
        id: d.path,
        title: `Retract ${[...new Set(d.sections.map((s) => s.ruleId))].join(", ")} from ${d.sections.map((s) => `#${s.id}`).join(", ")} in ${d.path}`,
        kind: "doc",
        origin: "review",
        originator: owner ?? "",
        decision: "review",
        reason: `${why}; document edits go to the owning team`,
      });
    }
  }

  // --no-reviews runs without the model: a dispute PR then proposes retiring the rule.
  const fixer =
    io.fixer ??
    (opts.noReviews
      ? { fix: async () => null }
      : new ClaudeRuleFixer(askerFor(config, "curator", io, root, stats)));
  let disputesLeft = 0;
  for (const { path, entry } of kb.entries) {
    const id = entry.frontmatter.id;
    if (entry.frontmatter.status !== "disputed") continue;
    if (lessons.some((l) => l.kind === "retire" && l.id === id)) continue;
    if ([...open].some((b) => b.startsWith(`${DISPUTE_PREFIX}${id}-`))) continue;
    // Past the spending cap the dispute PR waits: the next run drafts its fix and opens it.
    if (atCap()) {
      disputesLeft++;
      continue;
    }
    let fixed: Awaited<ReturnType<typeof fixer.fix>>;
    try {
      fixed = await fixer.fix(entry);
    } catch (e) {
      if (!hitCap(e)) throw e;
      disputesLeft++;
      continue;
    }
    const problems = fixed ? fixProblems(fixed) : [];
    if (problems.length) {
      io.stdout(`  the drafted fix for ${id} was unusable (${problems.join("; ")})\n`);
      fixed = null;
    }
    lessons.push({
      member: ownerOf(entry),
      path,
      text: resolveDispute(entry, fixed, today, config),
      hash: lessonHash(onBase(path) ?? ""),
      id,
      title: entry.frontmatter.title,
      kind: "dispute",
      origin: "pending",
      originator: ownerOf(entry),
      decision: "review",
      reason: fixed
        ? "flagged as wrong; the PR proposes a fix (close it to retire the rule)"
        : "flagged as wrong; the PR proposes retiring it",
    });
  }

  // 3–4. Per developer: one daily PR (merged), one review PR (assigned).
  const report: RunReport = {
    at: now.toISOString(),
    members: [],
    settled,
    lessons: [],
    ...(skipped.length ? { skipped } : {}),
  };
  if (skipped.length) {
    io.stdout(
      `reviews read with no lesson:\n${skipped.map((s) => `  ${s.url}: ${s.reason}\n`).join("")}`,
    );
  }
  const updating = new Set(
    lessons.filter((l) => l.update && l.decision !== "declined").map((l) => l.id),
  );
  const byMember = new Map<string, Lesson[]>();
  for (const l of lessons) byMember.set(l.member, [...(byMember.get(l.member) ?? []), l]);
  const later: (() => Promise<void>)[] = [];
  for (const [member, list] of byMember) {
    const merged = list.filter((l) => l.decision === "merged");
    const review = list.filter((l) => l.decision === "review" && l.kind !== "dispute");
    const disputes = list.filter((l) => l.kind === "dispute");
    const declined = list.filter((l) => l.decision === "declined");
    const row: RunReport["members"][number] = {
      member,
      merged: merged.length,
      declined: declined.length,
      review: review.length,
    };
    report.members.push(row);
    // One at a time: the host refuses the whole request if any login can't review (the PR's own
    // author, or someone who isn't a collaborator), and the others should still be asked.
    const askReviewers = async (pr: { id: number; url: string }, logins: string[]) => {
      if (!logins.length || !provider.requestReviewers) return;
      const asked: string[] = [];
      const refused: string[] = [];
      for (const login of logins) {
        try {
          await provider.requestReviewers(kbRepo, pr.id, [login]);
          asked.push(`@${login}`);
        } catch (e) {
          refused.push(`@${login} (${(e as Error).message.replace(/^.*: /, "")})`);
        }
      }
      if (asked.length) io.stdout(`  asked ${asked.join(", ")} to review ${pr.url}\n`);
      if (refused.length) {
        row.reviewError = `could not request ${refused.join(", ")}`;
        io.stdout(
          `  ${row.reviewError}; reviewers must have access to ${sources.kbRepo}, and not be the PR's author\n`,
        );
      }
    };
    io.stdout(
      `${member}: ${merged.length} merged, ${review.length} to review, ${declined.length} declined\n`,
    );
    for (const l of list) io.stdout(`  ${l.decision.padEnd(8)} ${l.id}: ${l.reason}\n`);
    if (opts.dryRun) continue;

    const reconfirm = declined
      .flatMap((l) =>
        // A rule this run updates is confirmed by its update; a reconfirmation would undo it.
        l.duplicateOf && !updating.has(l.duplicateOf)
          ? [reconfirmChange(files, kb.entries, l.duplicateOf, today)]
          : [],
      )
      .filter((c): c is FileChange => c !== undefined);
    const changes = [
      ...merged.filter((l) => !l.carriedBy).map((l) => change(l, "merge")),
      ...reconfirm,
    ];
    if (changes.length) {
      const pr = await publish({
        root,
        branch: `homeostat/daily-${member}-${today}`,
        changes: onFreshBase(changes),
        provider,
        kbRepo,
        base,
        title: `homeostat: daily lessons · ${member} · ${today}`,
        body: prBody(member, today, list, "daily"),
        io,
        // Merged at once: a pipeline on the branch would find it already deleted.
        skipCi: true,
      });
      if (pr.pr) {
        row.dailyPr = pr.pr.url;
        try {
          await provider.mergePullRequest(kbRepo, pr.pr.id, {
            message: `homeostat: daily lessons · ${member} · ${today}`,
          });
          io.stdout(`  merged ${pr.pr.url}\n`);
        } catch (e) {
          // Branch protection or a failing check: the confident lessons wait for a person instead.
          // The branch was pushed with [skip ci]; an ordinary commit lets a required build run.
          const tip = git(root, "rev-parse", `refs/heads/${pr.branch}`);
          if (tip) nudgeBranch(root, pr.branch, tip);
          row.mergeError = (e as Error).message;
          for (const l of merged) {
            l.decision = "review";
            l.reason = `${l.reason}; the host refused the merge`;
          }
          io.stdout(
            `  could not merge ${pr.pr.url}: ${row.mergeError}; it stays open for a reviewer\n`,
          );
        }
      }
      for (const l of merged) if (row.dailyPr) Object.assign(l, { pr: pr.branch });
    }
    // Review and dispute PRs open after every developer's daily PR has merged, on the base that
    // includes them: opened earlier, a PR sharing a topic file conflicts as soon as it opens.
    later.push(async () => {
      // One PR per developer, or with scoring.reviewPrs: lesson, one per lesson, so a reviewer
      // merges or closes each on its own. Topic files keep rules sorted by id, so two lessons in
      // one file usually land apart and their PRs merge without a conflict.
      const perLesson = config.scoring.reviewPrs === "lesson";
      for (const group of perLesson ? review.map((l) => [l]) : review.length ? [review] : []) {
        const one = perLesson ? group[0] : undefined;
        const pr = await publish({
          root,
          branch: one
            ? // A document's lesson id is its path: the branch takes a slug of it.
              `homeostat/review-${member}-${today}-${slugify(one.id) ?? "lesson"}`
            : `homeostat/review-${member}-${today}`,
          changes: onFreshBase(group.map((l) => change(l, "review"))),
          provider,
          kbRepo,
          base,
          title: one
            ? `homeostat: review ${one.update ? "update" : "lesson"} · ${one.title} · ${member}`
            : `homeostat: ${plural(review.length, "lesson")} to review · ${member} · ${today}`,
          body: prBody(member, today, one ? group : list, "review"),
          io,
        });
        if (pr.pr) {
          row.reviewPr ??= pr.pr.url;
          if (one) row.reviewPrs = [...(row.reviewPrs ?? []), { url: pr.pr.url, title: one.title }];
          await askReviewers(pr.pr, reviewerLogins(config, group, member));
        }
        for (const l of group) Object.assign(l, { pr: pr.branch });
      }
      for (const l of disputes) {
        const flags = parseEntry(onBase(l.path) ?? "").entry?.frontmatter.flags ?? [];
        const pr = await publish({
          root,
          branch: `${DISPUTE_PREFIX}${l.id}-${today}`,
          changes: onFreshBase([change(l, "review")]),
          provider,
          kbRepo,
          base,
          title: `homeostat: fix or retire ${l.id}`,
          body: disputeBody(l, flags),
          io,
        });
        if (pr.pr) {
          row.disputePrs = [...(row.disputePrs ?? []), pr.pr.url];
          io.stdout(`  opened ${pr.pr.url} for the disputed ${l.id}\n`);
          await askReviewers(pr.pr, reviewerLogins(config, [l], member));
        }
        Object.assign(l, { pr: pr.branch });
      }
    });
  }
  for (const open of later) await open();

  // 5. Record decisions, heartbeats and the report for the laptops and the dashboard.
  for (const l of lessons) {
    const parsed = l.kind === "doc" ? undefined : parseEntry(l.text).entry;
    const rule = parsed?.sections.rule;
    const source =
      l.kind === "doc"
        ? "doc"
        : (l.update?.lesson.frontmatter.source.type ?? parsed?.frontmatter.source.type);
    report.lessons.push({
      member: l.member,
      id: l.id,
      title: l.title,
      ...(rule ? { rule: excerpt(rule) } : {}),
      ...(l.url ? { url: l.url } : {}),
      decision: l.decision,
      ...(l.confidence ? { confidence: l.confidence.score } : {}),
      reason: l.reason,
      ...(source ? { source } : {}),
      origin: l.origin,
      ...(l.duplicateOf ? { duplicateOf: l.duplicateOf } : {}),
    });
    const record: DecisionRecord = {
      path: l.path,
      id: l.id,
      hash: l.hash,
      decision: l.decision,
      reason: l.reason,
      ...(l.confidence ? { confidence: l.confidence.score } : {}),
      ...((l as { pr?: string }).pr ? { pr: (l as { pr?: string }).pr } : {}),
      ...(l.url ? { url: l.url } : {}),
      at: now.toISOString(),
      openedAt: now.toISOString(),
    };
    const d = decisions.get(l.member) ?? { member: l.member, decided: [] };
    d.decided = [...d.decided.filter((r) => r.hash !== l.hash), record].slice(-MAX_DECISIONS);
    decisions.set(l.member, d);
  }
  // The run's own cost, and the KB's health after its merges, for the trend over runs.
  git(root, "fetch", "--quiet", "origin", `+refs/heads/${base}:${remote(base)}`);
  report.kb = kbSnapshot(
    validate(refFiles(root, remote(base))).entries.map((e) => e.entry),
    config,
    now,
  );
  report.timing = {
    started: now.toISOString(),
    finished: (io.now?.() ?? new Date()).toISOString(),
    modelCalls: stats.calls,
    chars: stats.chars,
    failedCalls: stats.failed,
    ...(stats.byAgent && Object.keys(stats.byAgent).length ? { byAgent: stats.byAgent } : {}),
  };
  if (atCap() || undrafted > 0) {
    const left = held.size + undrafted + disputesLeft;
    const { usd, estimated } = runCost(stats);
    report.capped = {
      spentUsd: Math.round(usd * 100) / 100,
      maxCostUsd: stats.maxCostUsd ?? 0,
      estimated,
      left,
      since: nextSince(since, resumeFrom, held).toISOString(),
    };
    notice(
      atCap()
        ? capLine(stats, left)
        : `drafting stopped at $${(Math.round((draftStoppedAt ?? 0) * 100) / 100).toFixed(2)} of the $${(stats.maxCostUsd ?? 0).toFixed(2)} cap, so the judge could afford every draft; ${left} review thread${left === 1 ? "" : "s"} left for the next run`,
    );
  }
  const slack = opts.dryRun ? undefined : slackProblem(config, io);
  if (slack) notice(slack);
  if (notices.length) report.notices = notices;
  if (!opts.dryRun) {
    const state: Record<string, string> = {
      // One file per run (a day can have several: the schedule, a manual run, a rerun).
      [`runs/${runName(now)}.json`]: `${JSON.stringify(report, null, 1)}\n`,
    };
    for (const [m, d] of decisions)
      if (d.decided.length) state[decisionsPath(m)] = `${JSON.stringify(d, null, 1)}\n`;
    for (const [m, hb] of Object.entries(heartbeats)) state[`heartbeats/${m}.json`] = `${hb}\n`;
    writeState(root, STATE, state, `homeostat: daily run ${today}`);
    await notifyReviewQueue(config, report, [...decisions.values()], now, io);
  }

  logEvent(root, {
    ts: now.toISOString(),
    type: "agent-run",
    agent: "daily",
    ok: true,
    summary: `${report.members.reduce((n, m) => n + m.merged, 0)} merged, ${report.members.reduce((n, m) => n + m.review, 0)} to review, ${report.members.reduce((n, m) => n + m.declined, 0)} declined, ${settled} settled`,
  });
  if (lessons.length === 0) io.stdout("no new lessons\n");
  io.stdout(formatRunUse(stats));
  if (opts.dryRun) io.stdout("dry run: nothing committed, opened or merged\n");
  return 0;
}

/** Review PRs for disputed rules: one per rule, named so `homeostat review` and settling find them. */
const DISPUTE_PREFIX = "homeostat/review-dispute-";

function disputeBody(l: Lesson, flags: { by: string; reason: string; date: string }[]): string {
  const retire = /status: retired/.test(l.text);
  return [
    `\`${l.id}\` was flagged as wrong, so sessions stopped getting it.`,
    "",
    ...flags.map((f) => `- ${f.by} (${f.date}): ${f.reason}`),
    "",
    retire
      ? "This PR retires it: no fix could be drafted from the flags. Merge to retire it, or edit the rule here and set `status: accepted` to keep a corrected version."
      : "This PR proposes a corrected rule, drafted from the flags. Merge to put it back in force (edit it here first if needed); close the PR to retire the rule.",
    "",
    "Decided through `homeostat daily`; the next run records the outcome.",
  ].join("\n");
}

/** The start of a rule, for the run report: enough to tell lessons apart. */
const excerpt = (text: string, max = 240) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/** `2026-10-17T10-26-28Z`: sortable, and safe in a file name. */
export const runName = (at: Date) => `${at.toISOString().slice(0, 19).replace(/:/g, "-")}Z`;

/**
 * Writes the run's state files on top of the branch as it is now, never over it: two runs on one
 * base can overlap (a schedule and a manual run), and a force-push once lost a run report that
 * way. Each try fetches the tip, merges this run's files into it (`mergeStateFiles`) and pushes
 * without force; when another run moved the branch in between, git refuses and it tries again.
 */
function writeState(root: string, branch: string, files: Record<string, string>, message: string) {
  const ref = `refs/remotes/origin/${branch}`;
  let last = "";
  for (let attempt = 1; attempt <= STATE_PUSH_ATTEMPTS; attempt++) {
    git(root, "fetch", "--quiet", "origin", `+refs/heads/${branch}:${ref}`);
    const tip = git(root, "rev-parse", "--verify", "--quiet", ref);
    const merged = tip ? mergeStateFiles(files, (p) => showFile(root, tip, p)) : files;
    const commit = commitTree(root, tip, merged, message);
    try {
      pushCommit(root, commit, branch);
      return;
    } catch (e) {
      last = (e as Error).message;
    }
  }
  throw new CliError(
    `could not record this run on ${branch}: it kept moving under other runs (${STATE_PUSH_ATTEMPTS} tries; last: ${last}). Its PRs are open or merged; rerun homeostat daily to record the decisions`,
  );
}

/** The latest run report on the state branch, if any. */
/**
 * Where the next run reads reviews from after this one stopped at the cap: the PR drafting
 * stopped in, or the PR of a drafted lesson left unjudged, whichever was merged first, a second
 * early so it is listed again. Before, the next run went back to where this one started, so a
 * run capped every day read from the same day on, a little further back each morning.
 */
export function nextSince(
  since: Date,
  resumeFrom: string | undefined,
  held: Iterable<Lesson>,
): Date {
  const points = [
    ...(resumeFrom ? [Date.parse(resumeFrom)] : []),
    ...[...held].flatMap((l) => (l.thread ? [Date.parse(l.thread.pullRequest.mergedAt)] : [])),
  ].filter((t) => !Number.isNaN(t));
  if (!points.length) return since;
  return new Date(Math.max(since.getTime(), Math.min(...points) - 1000));
}

/**
 * Review comments whose lesson was declined: by the run, or by a reviewer closing its PR. A
 * decision records its comment since 0.5.12; older ones are found through the run reports.
 */
function declinedUrls(root: string, ref: string, decisions: Iterable<DecisionsFile>): string[] {
  const urlOf = new Map<string, string>();
  for (const name of (git(root, "ls-tree", "--name-only", `${ref}:runs`) ?? "").split("\n")) {
    if (!name.endsWith(".json")) continue;
    try {
      const report = JSON.parse(showFile(root, ref, `runs/${name}`) ?? "") as RunReport;
      for (const l of report.lessons) if (l.url) urlOf.set(l.id, l.url);
    } catch {
      // A report this version cannot read names no thread.
    }
  }
  return [...decisions].flatMap((d) =>
    d.decided
      .filter((r) => r.decision === "declined")
      .flatMap((r) => r.url ?? urlOf.get(r.id) ?? []),
  );
}

function lastRun(root: string, ref: string): RunReport | undefined {
  const runs = (git(root, "ls-tree", "--name-only", `${ref}:runs`) ?? "").split("\n");
  const name = runs
    .filter((f) => f.endsWith(".json"))
    .sort()
    .at(-1);
  try {
    return name ? (JSON.parse(showFile(root, ref, `runs/${name}`) ?? "") as RunReport) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why the configured Slack webhook cannot be used in this run, for a visible warning: the
 * variable named in `notifications.slackWebhookEnv` is not set (a missing CI secret), or is not a
 * webhook URL. Undefined when Slack is not configured, or is fine.
 */
export function slackProblem(config: Config, io: Io): string | undefined {
  const variable = config.notifications.slackWebhookEnv;
  if (!variable) return undefined;
  const url = io.env?.[variable];
  if (!url) return `Slack: ${variable} is not set in this CI; no notice was posted`;
  if (!/^https:\/\/hooks\.slack\.com\//.test(url))
    return `Slack: ${variable} is not a Slack incoming-webhook URL (https://hooks.slack.com/...); no notice was posted`;
  return undefined;
}

function pendingLesson(
  member: string,
  path: string,
  text: string,
  hash: string,
  before: string | undefined,
): Lesson {
  const doc = isDocPath(path);
  const fm = doc ? undefined : parseEntry(text).entry?.frontmatter;
  const id = fm?.id ?? path;
  const flagOnly =
    !!fm &&
    before !== undefined &&
    (parseEntry(before).entry?.frontmatter.flags?.length ?? 0) < (fm.flags?.length ?? 0);
  return {
    member,
    path,
    text: doc ? text : accepted(text),
    hash,
    id,
    title: fm?.title ?? path,
    kind: doc ? "doc" : before === undefined ? "new" : flagOnly ? "flag" : "update",
    origin: "pending",
    originator: fm?.source.author ?? member,
    decision: "review",
    reason: "",
  };
}

function decide(
  l: Lesson,
  files: Record<string, string>,
  config: Config,
  inForce: Entry[],
  occurrences: number,
) {
  if (l.kind === "doc") {
    l.decision = "review";
    l.reason ||= "document edits go to the owning team";
    return;
  }
  if (l.kind === "flag") {
    // A flag needs no approval: it disputes the rule, which takes it out of sessions, until a
    // reviewer resolves it. Making it wait would keep a wrong rule in force.
    l.decision = "merged";
    l.reason = "a flag disputes the rule at once; a reviewer resolves it";
    l.text = l.text.replace(/^status: accepted$/m, "status: disputed");
    return;
  }
  const entry = parseEntry(l.text).entry as Entry | undefined;
  // An update or flag to a rule in a topic file replaces its section, not adds a second copy.
  // An update drafted from a lesson is validated as rewritten.
  const issues = validate(overlayPending(files, { [l.path]: l.text })).issues.filter(
    (i) => i.file === l.path && i.severity === "error",
  );
  if (!entry) {
    l.decision = "declined";
    l.reason = `does not parse: ${issues[0]?.message ?? "invalid entry"}`;
    return;
  }
  const fm = entry.frontmatter;
  const verdict = l.verdict;
  // The model's answer, when there is one, decides duplicates; without it, word overlap does.
  const dupOf =
    l.kind !== "new" || l.twin
      ? undefined
      : verdict
        ? verdict.action === "duplicate"
          ? verdict.id
          : undefined
        : inForce.find((x) => x.frontmatter.id !== fm.id && sameLesson(x, entry))?.frontmatter.id;
  const contradicts = verdict?.action === "create" ? verdict.contradicts : undefined;
  const conflicts = [...(fm.conflictsWith ?? []), ...(contradicts ? [contradicts] : [])];
  // An update is scored on the lesson's own evidence (its source and who it came from) and on the
  // rewritten rule's text; the rule keeps its first source.
  const scored = l.update
    ? { ...entry, frontmatter: { ...fm, source: l.update.lesson.frontmatter.source } }
    : entry;
  const c = confidence({
    entry: scored,
    config,
    originator: l.originator,
    occurrences,
    risks: issues.filter((i) => i.code.startsWith("risk.")).map((i) => i.message),
    errors: issues.filter((i) => !i.code.startsWith("risk.")).map((i) => i.message),
    ...(dupOf ? { duplicateOf: dupOf } : {}),
    ...(conflicts.length ? { conflictsWith: conflicts } : {}),
    ...(l.judged ? { judged: l.judged } : {}),
  });
  l.confidence = c;
  l.decision = c.decision;
  l.reason = l.update ? `updates ${l.id}: ${l.update.reason}; ${c.reason}` : c.reason;
  if (dupOf) l.duplicateOf = dupOf;
}

const change = (l: Lesson, kind: "merge" | "review"): FileChange => ({
  path: l.path,
  text: l.text,
  message: `homeostat: ${kind === "merge" ? "merge" : "propose"} ${l.id} (${l.reason})`,
});

/** A duplicate reconfirms the rule it repeats: its lastConfirmed moves to today. */
function reconfirmChange(
  files: Record<string, string>,
  entries: { path: string; entry: Entry }[],
  id: string,
  today: string,
): FileChange | undefined {
  const found = entries.find((e) => e.entry.frontmatter.id === id);
  // In a topic file the rule has no file of its own; its section's one-rule text stands in.
  const text = found ? findRule(files, found.path) : undefined;
  if (!found || !text) return undefined;
  return {
    path: found.path,
    text: text.replace(/^lastConfirmed: .*$/m, `lastConfirmed: ${today}`),
    message: `homeostat: reconfirm ${id} (a lesson repeated it)`,
  };
}

function reviewerLogins(config: Config, review: Lesson[], member: string): string[] {
  const handles = new Set<string>();
  const named = config.team.reviewers ?? [];
  for (const id of named) {
    const h = config.team.members.find((m) => m.id === id)?.handle;
    if (h?.startsWith("@") && !h.includes("/")) handles.add(h.slice(1));
  }
  for (const l of named.length ? [] : review) {
    const area = parseEntry(l.text).entry?.frontmatter.area ?? "core";
    const team = Object.values(config.teams).find((t) => t.areas.includes(area));
    const owners = team
      ? team.handle
        ? [team.handle]
        : team.members.map((id) => config.team.members.find((m) => m.id === id)?.handle)
      : config.team.members
          .filter((m) => m.areas.includes(area) && m.id !== member)
          .map((m) => m.handle);
    const fallback = config.team.members
      .filter((m) => m.role === "lead" || m.role === "senior")
      .map((m) => m.handle);
    for (const h of owners.length ? owners : fallback)
      if (h?.startsWith("@") && !h.includes("/")) handles.add(h.slice(1));
  }
  const self = config.team.members.find((m) => m.id === member)?.handle;
  return [...handles].filter((h) => !self || loginKey(h) !== loginKey(self));
}

/** What the judge found in lessons it kept from merging, one bullet per problem. */
function judgeFindings(list: Lesson[]): string[] {
  const judged = list.filter((l) => l.judged);
  if (judged.length === 0) return [];
  return [
    "",
    "The judge (a second model) found claims these drafted rules make that their review threads do not; check them against the thread before merging:",
    ...judged.flatMap((l) => [
      `- \`${l.id}\` (${l.judged?.tally ?? ""}${l.judged?.contradicts ? "; contradicts its thread, so declined" : l.judged?.oneOff ? "; no lesson beyond its own PR, so declined" : ""}):`,
      ...(l.judged?.problems ?? []).map((p) => `  - ${p}`),
    ]),
  ];
}

/** Lessons filed under general with a suggested topic: a note to add it to homeostat.yaml. */
function topicSuggestions(list: Lesson[]): string[] {
  const by = new Map<string, string[]>();
  for (const l of list) {
    if (l.suggestedTopic && l.decision !== "declined") {
      by.set(l.suggestedTopic, [...(by.get(l.suggestedTopic) ?? []), l.id]);
    }
  }
  if (by.size === 0) return [];
  return [
    "",
    "No topic fitted these, so they went to `general`. Add the suggested topic to homeostat.yaml if it is worth one; the deep dive then moves them:",
    ...[...by].map(([topic, ids]) => `- \`${topic}\`: ${ids.map((id) => `\`${id}\``).join(", ")}`),
  ];
}

function prBody(member: string, today: string, list: Lesson[], kind: "daily" | "review"): string {
  const rows = list.map((l) => {
    const why = l.confidence ? `${l.reason}<br>${explainConfidence(l.confidence)}` : l.reason;
    const src = l.url ? `[review](${l.url})` : l.origin === "pending" ? "written by hand" : "";
    const lesson = l.update ? `Update: ${l.title} (\`${l.id}\`)` : `${l.title} (\`${l.id}\`)`;
    return `| ${l.decision} | ${lesson} | ${l.confidence?.score ?? ""} | ${src} | ${why} |`;
  });
  return [
    kind === "daily"
      ? `Daily lessons for ${member}, ${today}. The lessons marked merged passed every check and the confidence threshold, so this PR merges itself. Declined lessons are listed for the record; lessons to review are in a separate PR.`
      : list.length === 1
        ? `A lesson for ${member}, ${today}, that the daily run could not decide. Merge to accept it, close to decline it, or edit it first. The developer's sync picks up the outcome.`
        : `Lessons for ${member}, ${today}, that the daily run could not decide. Merge to accept them, close to decline, or edit first. The developer's sync picks up the outcome.`,
    "",
    "| Decision | Lesson | Confidence | Source | Why |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    ...judgeFindings(list),
    ...topicSuggestions(list),
    "",
    "Decided by `homeostat daily`. Thresholds and weights are in `scoring.confidence` in homeostat.yaml; `homeostat flag <id>` sends any rule back for review.",
  ].join("\n");
}

/** The morning notice: today's review PRs, and a reminder for lessons waiting longer. */
async function notifyReviewQueue(
  config: Config,
  report: RunReport,
  decisions: DecisionsFile[],
  now: Date,
  io: Io,
) {
  const variable = config.notifications.slackWebhookEnv;
  const url = variable ? io.env?.[variable] : undefined;
  const waiting = report.members.filter((m) => m.review > 0 && m.reviewPr);
  const disputes = report.members.flatMap((m) => m.disputePrs ?? []);
  const refused = report.members.filter((m) => m.mergeError && m.dailyPr);
  const cutoff = new Date(now.getTime() - REVIEW_REMINDER_DAYS * 86_400_000).toISOString();
  const overdue = decisions.flatMap((d) =>
    d.decided
      .filter((r) => r.decision === "review" && r.at < cutoff)
      .map((r) => ({ member: d.member, ...r })),
  );
  if (!url || !/^https:\/\/hooks\.slack\.com\//.test(url)) return;
  if (!waiting.length && !overdue.length && !disputes.length && !refused.length) return;
  // Mention the named reviewers, so Slack notifies them wherever the webhook posts.
  const mentions = (config.team.reviewers ?? [])
    .map((id) => config.team.members.find((m) => m.id === id)?.slack)
    .filter((s): s is string => Boolean(s))
    .map((s) => `<@${s}>`);
  const lines = [
    ...(waiting.length
      ? [
          `*Homeostat: ${plural(
            waiting.reduce((n, m) => n + m.review, 0),
            "lesson",
          )} waiting for review*`,
          ...waiting.flatMap((m) =>
            m.reviewPrs?.length
              ? m.reviewPrs.map((p) => `• ${m.member}: ${p.title} — ${p.url}`)
              : [`• ${m.member}: ${m.review} — ${m.reviewPr}`],
          ),
        ]
      : []),
    ...(disputes.length
      ? [`*Rules flagged as wrong: fix or retire*`, ...disputes.map((u) => `• ${u}`)]
      : []),
    ...(refused.length
      ? [
          `*Daily PRs the host refused to merge*`,
          ...refused.map((m) => `• ${m.member}: ${m.dailyPr}`),
        ]
      : []),
    ...(overdue.length
      ? [
          `*Still waiting after ${REVIEW_REMINDER_DAYS} days: ${plural(overdue.length, "lesson")}*`,
          ...overdue.map(
            (r) => `• ${r.id} (${r.member}, since ${r.at.slice(0, 10)}) — ${r.pr ?? ""}`,
          ),
        ]
      : []),
  ];
  if (mentions.length && lines[0]) lines[0] = `${mentions.join(" ")} ${lines[0]}`;
  const text = lines.join("\n");
  try {
    await (io.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, mrkdwn: true }),
    });
  } catch {
    // The dashboard shows the queue too; a failed notice must not fail the run.
  }
}
