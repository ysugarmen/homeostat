# Homeostat

**The team knowledge base that maintains itself.** Conventions, decisions and system docs, learned from code review and given to every coding agent. Kept current on its own, in a repo you own.

[Website](https://homeostat-site.sugaryoni3.workers.dev/) · [Quickstart](docs/guide/quickstart.md) · [Benchmarks](https://homeostat-site.sugaryoni3.workers.dev/#benchmarks) · [An example knowledge base](examples/starter-kb)

![How it works: a review comment becomes a scored rule in the knowledge base, which corrects itself and reaches every agent](docs/how-it-works.gif)

```sh
# In a clone of a new or existing repo for your team's knowledge base:
npx --yes homeostat@0.6.6 setup
```

## Why not just CLAUDE.md or agent memory?

| | CLAUDE.md, AGENTS.md | Agent memory | Homeostat |
| --- | --- | --- | --- |
| Where it comes from | Written by hand | Picked up by one person's agent | Learned from reviews, developers and the code |
| Staying correct | Goes stale silently | Never retired | Scored, judged, retired when stale |
| Who gets it | One file per repo | One person, one tool | Every agent on the team |
| Who governs it | Whoever edits it last | Nobody reviews it | Pull requests; people decide only the uncertain ones |

- **It learns from the team's work.** A daily run drafts a rule wherever a reviewer's comment led to a fix, and proposes one-section updates to the documents it touches. Developers add what they teach their agents (`homeostat learn`), and `bootstrap` drafts a first base from the code and its docs.
- **It corrects itself.** Every change is scored for confidence. Confident ones merge by pull request on their own; only the uncertain ones reach a reviewer. A weekly deep dive merges duplicates, marks contradictions and retires stale rules.
- **It reaches every agent.** Claude Code through a plugin, any MCP client, and Cursor, Copilot and AGENTS.md through exported files.

In a before-and-after benchmark on one team's review history (32 tasks, Claude Code with the plugin off and then on), agents answered 5× more questions about the codebase fully right (15% → 75%) and repeated a reviewer's correction on 17% of coding tasks instead of 46%. [How it was measured](https://homeostat-site.sugaryoni3.workers.dev/#benchmarks), and how to [run it on your own history](docs/guide/bench.md).

## Runs on yours, not ours

There is no Homeostat service, account or server, and no telemetry.

- **The knowledge** is Markdown in a git repo you own, on GitHub or Bitbucket. Every change is a pull request.
- **The daily and weekly runs** are jobs in that repo's CI (GitHub Actions or Bitbucket Pipelines), or `homeostat up` on a box of yours.
- **Sessions** read a local clone through hooks and an MCP server in each developer's Claude Code. Nothing is scheduled on laptops.
- **Model calls** use your credential, with the provider you choose: Anthropic's API, Amazon Bedrock, Google Vertex AI, or a Claude Code login.
- **The code talks to** your git host, your model provider and, if you add it, Slack. Nothing else.

What is sent where, and how to turn each part off: [data handling](docs/data-handling.md). Who can change what your agents are told: [security](docs/security.md).

## Get started

```sh
# In a clone of a new or existing repo for your team's knowledge base:
npx --yes homeostat@0.6.6 setup

# Then each developer, once, in their own clone (installs the Claude Code plugin):
npx --yes homeostat@0.6.6 setup --join
```

`setup` is a re-runnable checklist: it asks only for what is missing, checks each step with a real call, and stores the CI secrets for you ([every step](docs/guide/setup.md)). The [quickstart](docs/guide/quickstart.md) takes you from there to the first daily run in about ten minutes. How it works for the whole team, from the admin's setup to each developer's clone staying current: [How a team uses it](docs/guide/team.md). The full guide starts at [docs/index.md](docs/index.md).

In the terminal, on the example knowledge base (rendered with `vhs docs/demo.tape`):

![A lesson becomes a team rule that any agent can search and explain](docs/demo.gif)

How it works technically: [docs/architecture.md](docs/architecture.md).

## How it works

1. **Start.** `homeostat bootstrap` builds a first base for each repo from its checkout: its existing docs, plus documents on its architecture, conventions, database schemas and infrastructure, in one PR per repo to review.
2. **Capture.** Developers add lessons with `homeostat learn` or `/homeostat:learn`, and sessions leave handoff notes. A lesson applies to its author's sessions at once. Each morning a daily run in CI also reads merged PRs, keeps review comments that were followed by a code change, and drafts one rule each with Claude. It also proposes one-section updates to the team documents those comments affect.
3. **Govern.** The daily run packs each developer's lessons into one PR a day. It scores every lesson for confidence (its source, the role of whoever vouches for it, how specific it is, flags and conflicts) and decides. Before a rule drafted from a review merges with nobody reading it, a second model checks it against its thread; a rule that claims more than the thread is narrowed to what it says and checked again. Confident lessons merge themselves, weak ones are declined, and the rest go to a review PR (one per developer, or one per lesson) for the team's named reviewers (or the area's owners), mentioned in Slack when it is set up. A reviewer who wants a rule reworded, generalised or rescoped says so in a comment on its PR; the next run rewrites it on the PR and replies. A thread whose lesson was declined is never drafted again. Secrets and risky instructions never merge unreviewed. Developers' sessions sync in the background, with no laptop scheduler and no per-developer setup. The dashboard shows every decision, the review queue, and who is syncing. A weekly deep dive merges duplicates, marks contradictions and retires stale entries.
4. **Distribute.** The Claude Code plugin injects the rules relevant to the files you are touching at session start, within a token budget: the session's own repo's rules plus the shared ones, the document sections that name those files, and a short guide that counts the rest and says when to look things up and how to credit what was used. Every message adds the rules its words match, and every file the agent opens brings the rules about that file, before it plans around it. Each laptop runs the Homeostat version the KB's CI pins, read from its clone, so the team upgrades by moving that one pin; a hook takes about 0.3 s, with the parsed KB kept in the clone between calls. Any agent can use the MCP server. `homeostat export` writes the same rules and documents as Claude, Cursor, Copilot and AGENTS.md files.

Nothing scheduled runs on a laptop: the agents run in the KB repo's CI (or `homeostat up` on a shared box).

## Commands

Every command also works under the short alias `homeo` (`homeo learn`, `homeo validate`, ...).

| Command | What it does |
| --- | --- |
| `homeostat setup [--check] [--step <name>] [--join]` | Guided, re-runnable setup of a team KB: checks each step, asks only for what is missing, verifies tokens and stores them as CI secrets; `--join` sets up a developer's machine |
| `homeostat init` | Scaffold `homeostat.yaml`, `knowledge/` and the CI jobs (validate on PRs, the daily run, weekly deep dive) in a KB repo |
| `homeostat validate [--fix]` | Check the config and every entry; `--fix` rewrites stale scores and token counts |
| `homeostat learn [comment-url]` | Save one lesson from flags, prompts or a PR review comment; it applies to your sessions now and goes to tomorrow's daily run |
| `homeostat codeowners [--check]` | Generate CODEOWNERS from members, areas and entry owners |
| `homeostat daily` | The daily run (CI): one scored PR per developer, merged, declined or sent to a reviewer; ends with its calls, tokens and cost, and stops at `agents.maxCostUsd` (or `--max-cost`) |
| `homeostat review list`, `show`, `merge`, `close`, `comment` | Work the review queue on GitHub or Bitbucket: merge a review PR to accept its lessons, close it to decline them; `merge --all` merges the whole queue after a preview |
| `homeostat sync` | Pull the team KB and send your pending lessons (the plugin runs it in the background) |
| `homeostat curate` | Draft rules from review comments on their own, without the daily decisions |
| `homeostat deep-dive` | The deep-dive run (CI) |
| `homeostat export --out <repo>` | Write accepted entries into a code repo as each tool's rules files |
| `homeostat up` | Serve the dashboard and run the daily run and deep dive on their schedules (a shared box; also the Docker image) |
| `homeostat dashboard [--build <dir>]` | Serve just the dashboard on localhost:4747, or build a shared read-only copy for CI to publish |
| `homeostat search`, `explain`, `list`, `status` | Read the KB from the terminal (`--json` for agents) |
| `homeostat events` | The local event log, one line per event |
| `homeostat metrics` | Performance metrics: decisions, calibration, review latency, reach and runtime (`--json` for scripts) |
| `homeostat eval` | Score rule selection against your cases in `eval/selection.yaml`: hits, MRR, nDCG and recall at 1, 3, 5 and 10, no model call (`--json`, `--min` floors for CI) |
| `homeostat bench run`, `bench report` | Before/after benchmark: the same tasks through headless Claude Code with the plugin off and on, under a `--budget`, resumable; compares accuracy, corrections, cost, time and turns (`--json` aggregates for a public page). Spends usage: see [the guide](docs/guide/bench.md) |
| `homeostat flag <id>` | Report that an entry is wrong: it loses score and goes back to review |
| `homeostat mcp` | Serve the KB to any agent over MCP (stdio) |
| `homeostat docs convert <file...>` | Bring existing markdown documents into `knowledge/[<repo>/]<area>/docs/`, with section ids and provenance; `# ` headings demoted and long sections split |
| `homeostat docs fix [--dry-run]` | Apply the same clean-up to the documents already in the KB |
| `homeostat bootstrap` | A first base for each repo: its existing docs, plus code, data and infrastructure documents drafted from its checkout (manual only; one PR per repo) |
| `homeostat seed <checkout>` | Draft first documents from one local repo (manual only: with `bootstrap`, the only commands that send code to a model) |
| `homeostat migrate` | Move a 0.1 KB into repo folders, and with `--topics` into topic files |
| `homeostat digest` | Post the weekly digest to Slack (CI) |
| `homeostat doctor --security` | Check a setup: what is read, what leaves, who can change the rules, the blast radius |

The Claude Code plugin is in [`packages/plugin`](packages/plugin).

## Security and data

The daily run reads review comments, never source code; only `bootstrap` and `seed`, run by hand after a preview, send code to a model. Secrets are redacted before any model call and fail validation, so they cannot be merged. A lesson merges unreviewed only above the confidence threshold and with no secret or risky-content findings; risky instructions always go to a human. Model calls can stay in your own AWS or Google Cloud account. [`docs/data-handling.md`](docs/data-handling.md) is the one-page answer for a security review, [`docs/security.md`](docs/security.md) is the threat model, and [`SECURITY.md`](SECURITY.md) explains how to report a vulnerability.

## Layout

| Path | What |
| --- | --- |
| `packages/core` | Entry schema, config, scoring, validation, providers (Bitbucket, GitHub), the daily run's drafting, deep dive, bootstrap, export |
| `packages/cli` | The `homeostat` command and the plugin's hook handlers |
| `packages/plugin` | Claude Code plugin: skills and hooks |
| `packages/mcp` | MCP server: context, search, explain, docs, read, report (and learn, flag when enabled) |
| `packages/dashboard` | Local dashboard: setup forms and metrics, server-rendered |
| `examples/starter-kb` | A small example knowledge base |
| `examples/starter-multi-kb` | The same, laid out for two code repos |

## Development

```sh
pnpm install
pnpm check   # lint + typecheck + tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[Apache-2.0](LICENSE).
