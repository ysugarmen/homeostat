import { describe, expect, test } from "vitest";
import {
  areaWideScopes,
  type Entry,
  originDistance,
  rankForFile,
  rulesForCode,
  selectEntries,
  strongMatch,
  usableTrigger,
} from "../src/index.ts";

const AREA = ["services/billing/**", "packages/billing/**"];

function rule(id: string, fm: Partial<Entry["frontmatter"]> = {}, text = `Rule ${id}.`): Entry {
  return {
    frontmatter: {
      id,
      title: `Title ${id}`,
      area: "billing",
      scope: AREA,
      status: "accepted",
      score: 3,
      owner: "ana",
      source: { type: "pr-feedback", author: "ana" },
      created: "2026-10-01",
      lastConfirmed: "2026-10-01",
      tokens: 20,
      ...fm,
    },
    body: "",
    sections: { rule: text, why: "Because." },
  } as Entry;
}

const learnedAt = (path: string) => ({
  source: { type: "pr-feedback" as const, author: "ana", path },
});

describe("where a rule was learned", () => {
  test("the same file, its folder, the folder above; nothing farther", () => {
    const f = "services/billing/invoices/totals.py";
    expect(originDistance(f, f)).toBe(0);
    expect(originDistance("services/billing/invoices/tax.py", f)).toBe(1);
    expect(originDistance("services/billing/refunds/api.py", f)).toBe(2);
    expect(originDistance("services/shipping/rates.py", f)).toBeUndefined();
    expect(originDistance(undefined, f)).toBeUndefined();
    // The repository root is not a folder: a rule learned on a root file is not "near" another.
    expect(originDistance("bitbucket-pipelines.yml", "check_data.py")).toBeUndefined();
    expect(originDistance("README.md", "README.md")).toBe(0);
  });

  test("a file's own rules come before the area's, which only say what area it is in", () => {
    // Every rule here is scoped to the whole billing area: by scope alone, all tie.
    const entries = [
      rule("area-only-a", { score: 9 }),
      rule("area-only-b", { score: 8 }),
      rule("learned-in-folder", learnedAt("services/billing/invoices/tax.py")),
      rule("learned-here", learnedAt("services/billing/invoices/totals.py")),
      rule("everywhere", { scope: ["**"] }),
    ];
    const ranked = rankForFile(entries, "services/billing/invoices/totals.py", {
      broad: areaWideScopes({ billing: AREA }),
    });
    expect(ranked.map((r) => [r.entry.frontmatter.id, r.tier])).toEqual([
      ["learned-here", 0],
      ["learned-in-folder", 2],
      ["area-only-a", 4],
      ["area-only-b", 4],
    ]);
  });

  test("within a tier, the rule naming what the code calls comes first", () => {
    const here = learnedAt("services/billing/invoices/totals.py");
    const entries = [
      rule("rounding", { ...here, score: 9 }, "Round money with round_half_even only."),
      rule("retries", { ...here, score: 1 }, "Wrap ledger_client.post in with_retry."),
    ];
    const ranked = rankForFile(entries, "services/billing/invoices/totals.py", {
      code: "result = ledger_client.post(batch)",
    });
    expect(ranked.map((r) => r.entry.frontmatter.id)).toEqual(["retries", "rounding"]);
  });

  test("at session start an area-wide match ranks below a precise one", () => {
    const entries = [
      rule("area-wide", { score: 9 }),
      rule("precise", { scope: ["services/billing/invoices/**"], score: 1 }),
    ];
    const selection = selectEntries(entries, {
      paths: ["services/billing/invoices/totals.py"],
      tokenBudget: 10_000,
      broad: areaWideScopes({ billing: AREA }),
    });
    expect(selection.items.map((i) => i.entry.frontmatter.id)).toEqual(["precise", "area-wide"]);
  });
});

describe("code triggers", () => {
  test("only fragments specific enough to say something about the code fire", () => {
    for (const ok of [
      "Literal[",
      "freeze_time(",
      "MappingProxyType(",
      "# TODO(",
      "send_to_tracker=False",
      "RuntimeError",
      "lock_timeout",
    ])
      expect(usableTrigger(ok), ok).toBe(true);
    for (const no of [
      "# ",
      '"""',
      "def",
      "import ",
      "match ",
      "module docstring",
      "customer.*=.*@",
      "\\bfoo\\b",
      "ab",
      // One plain word: in a trial "agent" and "refused" raised rules on imports and names.
      "agent",
      "refused",
      "Health",
    ])
      expect(usableTrigger(no), no).toBe(false);
  });

  test("a rule fires on code containing its trigger, in any file its scope covers", () => {
    const entries = [
      rule("strenum", { scope: ["**"], triggers: ["Literal["] }),
      rule("billing-only", { triggers: ["Literal["] }),
      rule("candidate", { scope: ["**"], status: "candidate", triggers: ["Literal["] }),
      rule("no-triggers", { scope: ["**"] }),
    ];
    const code = 'Kind = Literal["a", "b"]';
    expect(
      rulesForCode(entries, "services/shipping/kinds.py", code).map((e) => e.frontmatter.id),
    ).toEqual(["strenum"]);
    expect(
      rulesForCode(entries, "services/billing/kinds.py", code).map((e) => e.frontmatter.id),
    ).toEqual(["billing-only", "strenum"]);
    expect(rulesForCode(entries, "services/billing/kinds.py", "Kind = str")).toEqual([]);
  });

  test("the rule more of whose triggers the code holds comes first, then the longer match", () => {
    const entries = [
      rule("short", { scope: ["**"], triggers: ["(batch)"] }),
      rule("long", { scope: ["**"], triggers: ["ledger_client.post("] }),
      rule("two", { scope: ["**"], triggers: ["(batch)", "with_retry("] }),
      // Inside a longer name is not a match: "ledger_cli" is part of "ledger_client".
      rule("inside", { scope: ["**"], triggers: ["ledger_cli"] }),
    ];
    const code = "with_retry(lambda: ledger_client.post(batch))";
    expect(rulesForCode(entries, "a.py", code).map((e) => e.frontmatter.id)).toEqual([
      "two",
      "long",
      "short",
    ]);
  });

  test("a finding needs a strong match: two triggers, or a name the rule mentions in the file", () => {
    // In a trial, "max_length=" raised a rule about one service's scheduling inputs on any model.
    const scheduling = rule(
      "scheduling",
      { scope: ["**"], triggers: ["max_length="] },
      "In `instagram_scheduling.py`, bound fields with `MAX_MESSAGE_LENGTH`.",
    );
    const pydantic = rule(
      "pydantic",
      { scope: ["**"], triggers: ["Field("] },
      "Declare checks on the field, e.g. `min_length`, not by hand.",
    );
    const code = "name: str = Field(min_length=1, max_length=80)";
    expect(strongMatch(scheduling, code, code)).toBe(false);
    expect(strongMatch(pydantic, code, code)).toBe(true);
  });
});
