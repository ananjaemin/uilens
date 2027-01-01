import { describe, expect, it } from "vitest";
import { hash, splitCaptured, splitGroups } from "../capture-android.js";
import { planSplits } from "../playwright-collector.js";
import { createRng, splitForSeed } from "../random.js";
import { planStratifiedGroups, type GroupStats, type SplitPlan } from "../split-planner.js";
import type { Split } from "../types.js";

const SPLITS = ["train", "val", "test"] as const;

/** Group names, frame counts and roles of a real 60-frame capture of the Android settings. */
const ANDROID: GroupStats[] = ([
  ["home", 6, "menu_item icon_button"],
  ["search", 4, "icon_button text_input menu_item"],
  ["network-internet", 5, "icon_button menu_item checkbox_toggle"],
  ["connected-devices", 4, "icon_button menu_item"],
  ["apps", 6, "icon_button menu_item checkbox_toggle"],
  ["notifications", 4, "icon_button menu_item button text_input"],
  ["battery", 4, "icon_button menu_item checkbox_toggle text_input"],
  ["storage", 6, "icon_button menu_item checkbox_toggle card button"],
  ["sound-vibration", 6, "icon_button menu_item button"],
  ["display", 3, "icon_button menu_item checkbox_toggle"],
  ["wallpaper", 2, "icon_button menu_item"],
  ["accessibility", 4, "icon_button menu_item checkbox_toggle button"],
  ["security-privacy", 2, "icon_button modal_close button menu_item"],
  ["location", 2, "icon_button menu_item checkbox_toggle"],
  ["system", 2, "icon_button menu_item"],
] as const).map(([group, frames, roles]) => ({ group, frames, roles: roles.split(" ") }));

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const rng = createRng(seed);
  return items.map((item) => ({ item, key: rng() })).sort((a, b) => a.key - b.key).map(({ item }) => item);
}

/** Groups with the role in each split. */
function groupsWith(role: string, groups: readonly GroupStats[], splits: ReadonlyMap<string, Split>): Record<Split, number> {
  const counts = { train: 0, val: 0, test: 0 };
  for (const { group, roles = [] } of groups) if ([...roles].includes(role)) counts[splits.get(group)!]++;
  return counts;
}

const missingIn = (split: Split, groups: readonly GroupStats[], splits: ReadonlyMap<string, Split>) =>
  [...new Set(groups.flatMap(({ roles = [] }) => [...roles]))].filter((role) => !groupsWith(role, groups, splits)[split]).sort();

describe("planStratifiedGroups", () => {
  it("gives the same plan in the same order, however the groups are ordered", () => {
    const entries = ({ splits, uncoveredRoles }: SplitPlan) => [[...splits], uncoveredRoles];
    const expected = entries(planStratifiedGroups(ANDROID, { guarantee: true, homeGroup: "home" }));
    for (let seed = 0; seed < 50; seed++) {
      expect(entries(planStratifiedGroups(shuffled(ANDROID, seed), { guarantee: true, homeGroup: "home" }))).toEqual(expected);
    }
  });

  it("keeps the plain hash split when it already covers every role", () => {
    const groups = Array.from({ length: 200 }, (_, i) => ({ group: `group-${i}`, frames: 1 + (i % 4), roles: ["button", i % 2 ? "link" : "tab"] }));
    const { splits, uncoveredRoles } = planStratifiedGroups(groups, { guarantee: true });
    for (const { group } of groups) expect(splits.get(group)).toBe(splitForSeed(parseInt(hash(group).slice(0, 8), 16)));
    expect(uncoveredRoles).toEqual({ train: [], val: [], test: [] });
  });

  it("puts a role of exactly 3 in 12 groups in every split", () => {
    for (let run = 0; run < 50; run++) {
      const groups = Array.from({ length: 12 }, (_, i) => ({ group: `run-${run}-${i}`, frames: 2, roles: i % 4 ? ["button"] : ["button", "toast"] }));
      const { splits, uncoveredRoles } = planStratifiedGroups(groups, { guarantee: true });
      expect(groupsWith("toast", groups, splits)).toEqual({ train: 1, val: 1, test: 1 });
      expect(uncoveredRoles).toEqual({ train: [], val: [], test: [] });
    }
  });

  it("covers the rare roles of an Android capture that the hash alone keeps out of val", () => {
    // Names only, which is how captures were split before roles counted.
    const byHash = splitGroups(ANDROID.map(({ group }) => group), true);
    expect(missingIn("val", ANDROID, byHash)).toEqual(["button", "card", "checkbox_toggle", "modal_close", "text_input"]);
    expect(missingIn("train", ANDROID, byHash)).toEqual(["card"]);

    const { splits, uncoveredRoles } = planStratifiedGroups(ANDROID, { guarantee: true, homeGroup: "home" });
    expect(splits.get("home")).toBe("train");
    expect(missingIn("train", ANDROID, splits)).toEqual([]);
    // One group each, which is needed for training.
    expect(missingIn("val", ANDROID, splits)).toEqual(["card", "modal_close"]);
    expect(missingIn("test", ANDROID, splits)).toEqual(["card", "modal_close"]);
    expect(uncoveredRoles).toEqual({ train: [], val: [], test: [] });

    const frames = { train: 0, val: 0, test: 0 };
    for (const { group, frames: count } of ANDROID) frames[splits.get(group)!] += count;
    expect(frames.train).toBeGreaterThan(frames.val + frames.test);
  });

  it("moves a role that only val or test has to train, without emptying the split", () => {
    for (let run = 0; run < 50; run++) {
      const groups = Array.from({ length: 6 }, (_, i) => ({ group: `rare-${run}-${i}`, frames: 1, roles: i ? ["button"] : ["button", "card"] }));
      const { splits } = planStratifiedGroups(groups, { guarantee: true });
      expect(groupsWith("card", groups, splits)).toEqual({ train: 1, val: 0, test: 0 });
      expect(new Set(splits.values())).toEqual(new Set(SPLITS));
    }
  });

  it("fills train, then val, then test", () => {
    for (let run = 0; run < 50; run++) {
      const groups = [0, 1, 2].map((i) => ({ group: `few-${run}-${i}`, frames: 1 }));
      const used = (count: number) => [...planStratifiedGroups(groups.slice(0, count), { guarantee: true }).splits.values()].sort();
      expect(used(1)).toEqual(["train"]);
      expect(used(2)).toEqual(["train", "val"]);
      expect(used(3)).toEqual(["test", "train", "val"]);
    }
    expect(planStratifiedGroups([], { guarantee: true }).splits.size).toBe(0);
  });

  it("counts pinned groups when it looks for empty splits, and never moves them", () => {
    for (const pinnedSplit of SPLITS) {
      for (let run = 0; run < 30; run++) {
        const groups: GroupStats[] = [{ group: "pinned", frames: 1, roles: ["card"], pinnedSplit }, { group: `a-${run}`, frames: 5 }, { group: `b-${run}`, frames: 2 }];
        const { splits } = planStratifiedGroups(groups, { guarantee: true });
        expect(splits.get("pinned")).toBe(pinnedSplit);
        expect(new Set(splits.values())).toEqual(new Set(SPLITS));
      }
    }
  });

  it("reports a role that pins keep out of a split", () => {
    const groups: GroupStats[] = ["a", "b", "c"].map((group) => ({ group, frames: 1, roles: ["tab"], pinnedSplit: "val" }));
    expect(planStratifiedGroups([...groups, { group: "d", frames: 1 }], { guarantee: true }).uncoveredRoles).toEqual({ train: ["tab"], val: [], test: ["tab"] });
  });

  it("ends and says what is missing when not every role fits in every split", () => {
    // Each role is on another three of four groups, so each would need all three splits for its groups.
    const groups = ["a", "b", "c", "d"].map((group, i) => ({ group, frames: 1, roles: ["r0", "r1", "r2", "r3"].filter((_, role) => role !== i) }));
    const plan = planStratifiedGroups(groups, { guarantee: true });
    const missing = SPLITS.map((split) => missingIn(split, groups, plan.splits));
    expect(SPLITS.map((split) => [...plan.uncoveredRoles[split]].sort())).toEqual(missing);
    // Two groups have to share a split. That costs two roles one split each, and no plan does better.
    expect(missing.flat()).toHaveLength(2);
    expect(plan.uncoveredRoles.train).toEqual([]);
    for (let seed = 0; seed < 24; seed++) expect(planStratifiedGroups(shuffled(groups, seed), { guarantee: true })).toEqual(plan);
  });

  it("holds its promises for random groups, roles and pins", () => {
    for (let seed = 0; seed < 500; seed++) {
      const rng = createRng(seed);
      const groups = Array.from({ length: 1 + Math.floor(rng() * 20) }, (_, i): GroupStats => ({
        group: `g-${seed}-${i}`,
        frames: 1 + Math.floor(rng() * 9),
        roles: ["a", "b", "c", "d", "e"].filter(() => rng() < 0.3),
        pinnedSplit: rng() < 0.1 ? SPLITS[Math.floor(rng() * 3)] : undefined,
      }));
      const plan = planStratifiedGroups(groups, { guarantee: true });
      expect(planStratifiedGroups(shuffled(groups, seed + 1), { guarantee: true })).toEqual(plan);
      expect(plan.splits.size).toBe(groups.length);
      for (const { group, pinnedSplit } of groups) if (pinnedSplit) expect(plan.splits.get(group)).toBe(pinnedSplit);
      const free = groups.filter(({ pinnedSplit }) => !pinnedSplit).length;
      if (free >= 3) expect(new Set(plan.splits.values())).toEqual(new Set(SPLITS));
      for (const split of SPLITS) {
        const common = missingIn(split, groups, plan.splits).filter((role) => groups.filter(({ roles }) => [...roles!].includes(role)).length >= 3);
        expect([...plan.uncoveredRoles[split]].sort()).toEqual(common);
      }
    }
  });

  it("adds up repeated groups and rejects conflicting pins", () => {
    const once = planStratifiedGroups([{ group: "a", frames: 3, roles: ["tab", "link"] }, { group: "b", frames: 1 }], { guarantee: true });
    const parts = planStratifiedGroups([{ group: "a", frames: 1, roles: ["tab"] }, { group: "b", frames: 1 }, { group: "a", frames: 2, roles: ["link"] }], { guarantee: true });
    expect(parts).toEqual(once);
    expect(() => planStratifiedGroups([{ group: "a", frames: 1, pinnedSplit: "val" }, { group: "a", frames: 1, pinnedSplit: "test" }])).toThrow(/conflicting splits for a: val and test/i);
  });
});

describe("splitCaptured", () => {
  it("balances roles by frame and keeps the start screen in train", () => {
    const frames = ANDROID.flatMap(({ group, frames: count, roles }) => Array.from({ length: count }, () => ({ screenGroup: group, roles: [...roles!] })));
    expect(splitCaptured(frames, true)).toEqual(planStratifiedGroups(ANDROID, { guarantee: true, homeGroup: "home" }));
  });
});

describe("planSplits with roles", () => {
  const byGroup = (frames: Parameters<typeof planSplits>[0]) => {
    const splits = planSplits(frames);
    return Object.fromEntries(frames.map(({ screenGroup }, i) => [screenGroup, splits[i]]).sort());
  };

  it("does not depend on the order of the captures, even when groups are equally large", () => {
    const frames = Array.from({ length: 36 }, (_, i) => ({ screenGroup: `/page-${i % 12}`, roles: i % 12 < 3 ? ["button", "toast"] : ["button"] }));
    const expected = byGroup(frames);
    expect(new Set([0, 1, 2].map((i) => expected[`/page-${i}`]))).toEqual(new Set(SPLITS));
    for (let seed = 0; seed < 50; seed++) expect(byGroup(shuffled(frames, seed))).toEqual(expected);
  });

  it("fills only what explicit splits leave open", () => {
    for (let run = 0; run < 30; run++) {
      const [small, large] = [`/small-${run}`, `/large-${run}`];
      const rest = [{ screenGroup: small }, { screenGroup: large }, { screenGroup: large }];
      expect(byGroup([{ screenGroup: "/x", split: "val" }, ...rest])).toEqual({ "/x": "val", [small]: "test", [large]: "train" });
      expect(byGroup([{ screenGroup: "/x", split: "test" }, ...rest])).toEqual({ "/x": "test", [small]: "val", [large]: "train" });
      expect(new Set(planSplits([{ screenGroup: "/x", split: "train" }, ...rest]))).toEqual(new Set(SPLITS));
    }
  });
});
