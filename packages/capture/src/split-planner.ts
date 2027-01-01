import { createHash } from "node:crypto";
import { splitForSeed } from "./random.js";
import type { Split } from "./types.js";

/** Frames that have to share a split, and what they show. */
export interface GroupStats {
  group: string;
  frames: number;
  /** Roles on any of its frames. Without them only the hash and `guarantee` decide. */
  roles?: Iterable<string>;
  /** A split that was asked for. It is never changed. */
  pinnedSplit?: Split;
}

export interface SplitPlanOptions {
  /** Fill val when there are two groups and also test when there are three. Default false. */
  guarantee?: boolean;
  /** Always in train, unless it has a `pinnedSplit`. */
  homeGroup?: string;
}

export interface SplitPlan {
  /** The home group first, then the others by hash, whatever order they were given in. */
  splits: Map<string, Split>;
  /** Roles in at least three groups that a split still has no group for, rarest first. */
  uncoveredRoles: Record<Split, string[]>;
}

/** A role needs this many groups to be in train, val and test at once. */
const MIN_GROUPS = 3;
/** Which split is filled first when there are not enough groups for all. */
const PRIORITY = ["train", "val", "test"] as const satisfies readonly Split[];

interface Group {
  readonly name: string;
  readonly key: number;
  readonly roles: Set<string>;
  frames: number;
  pinned?: Split;
  split: Split;
}

/** Moves `group` to another split. `swap` takes its place in the split it came from. */
interface Change {
  group: Group;
  to: Split;
  swap?: Group;
  lostTrain: number;
  lostHeldOut: number;
  gained: number;
  /** Compared from left to right, lowest first. */
  cost: number[];
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function compareCosts(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** One entry per name, in an order that depends on the names alone. */
function canonicalGroups(stats: readonly GroupStats[], homeGroup?: string): Group[] {
  const groups = new Map<string, Group>();
  for (const { group: name, frames, roles = [], pinnedSplit } of stats) {
    let group = groups.get(name);
    if (!group) {
      const key = parseInt(createHash("sha256").update(name).digest("hex").slice(0, 8), 16);
      groups.set(name, (group = { name, key, roles: new Set(), frames: 0, split: "train" }));
    }
    group.frames += frames;
    for (const role of roles) group.roles.add(role);
    if (pinnedSplit && group.pinned && group.pinned !== pinnedSplit) {
      throw new Error(`Conflicting splits for ${name}: ${group.pinned} and ${pinnedSplit}`);
    }
    group.pinned ??= pinnedSplit;
  }
  const home = homeGroup === undefined ? undefined : groups.get(homeGroup);
  if (home) home.pinned ??= "train";
  for (const group of groups.values()) group.split = group.pinned ?? splitForSeed(group.key);
  return [...groups.values()].sort((a, b) => Number(b === home) - Number(a === home) || a.key - b.key || byText(a.name, b.name));
}

/** Current splits with the counts that decide what a change would cost. */
class Assignment {
  /** Groups of each role, over all splits. */
  readonly spread = new Map<string, number>();
  private readonly order: Map<Group, number>;
  private readonly totals = {
    train: { groups: 0, frames: 0, roles: new Map<string, number>() },
    val: { groups: 0, frames: 0, roles: new Map<string, number>() },
    test: { groups: 0, frames: 0, roles: new Map<string, number>() },
  } satisfies Record<Split, unknown>;

  constructor(readonly groups: readonly Group[]) {
    this.order = new Map(groups.map((group, index) => [group, index]));
    for (const group of groups) {
      this.count(group, 1);
      for (const role of group.roles) this.spread.set(role, (this.spread.get(role) ?? 0) + 1);
    }
  }

  size(split: Split): number {
    return this.totals[split].groups;
  }

  covers(split: Split, role: string): boolean {
    return this.with(split, role) > 0;
  }

  apply({ group, to, swap }: Change): void {
    const from = group.split;
    this.move(group, to);
    if (swap) this.move(swap, from);
  }

  /** The cheapest allowed change that brings a group, one with `role` if given, into `to`. */
  cheapest(to: Split, role: string | undefined, allowed: (change: Change) => boolean): Change | undefined {
    const free = this.groups.filter(({ pinned }) => !pinned);
    const swaps = [undefined, ...free.filter(({ split }) => split === to)];
    let best: Change | undefined;
    for (const group of free) {
      if (group.split === to || (role !== undefined && !group.roles.has(role))) continue;
      for (const swap of swaps) {
        const change = this.evaluate(group, to, swap);
        if (allowed(change) && (!best || compareCosts(change.cost, best.cost) < 0)) best = change;
      }
    }
    return best;
  }

  private with(split: Split, role: string): number {
    return this.totals[split].roles.get(role) ?? 0;
  }

  private count({ split, frames, roles }: Group, sign: 1 | -1): void {
    const total = this.totals[split];
    total.groups += sign;
    total.frames += sign * frames;
    for (const role of roles) total.roles.set(role, (total.roles.get(role) ?? 0) + sign);
  }

  private move(group: Group, to: Split): void {
    this.count(group, -1);
    group.split = to;
    this.count(group, 1);
  }

  private evaluate(group: Group, to: Split, swap?: Group): Change {
    const from = group.split;
    const lost: Record<Split, number> = { train: 0, val: 0, test: 0 };
    let gained = 0;
    let fragile = 0;
    const transfer = (roles: Set<string>, kept: Set<string> | undefined, source: Split, target: Split) => {
      for (const role of roles) {
        if (kept?.has(role)) continue;
        const wanted = (split: Split) => split === "train" || this.spread.get(role)! >= MIN_GROUPS;
        const left = this.with(source, role) - 1;
        if (left === 0 && wanted(source)) lost[source]++;
        if (left <= 1) fragile++;
        if (!this.covers(target, role) && wanted(target)) gained++;
      }
    };
    transfer(group.roles, swap?.roles, from, to);
    if (swap) transfer(swap.roles, group.roles, to, from);

    const moved = group.frames - (swap?.frames ?? 0);
    const surplus = from === "train" && this.totals.train.frames - moved >= this.totals[to].frames + moved;
    const lostHeldOut = lost.val + lost.test;
    const cost = [
      lost.train, lostHeldOut,
      // Emptying a split is only ever allowed when nothing else works.
      !swap && this.size(from) === 1 ? 1 : 0,
      surplus ? 0 : 1,
      swap ? 1 : 0,
      -gained, fragile,
      group.frames + (swap?.frames ?? 0),
      this.order.get(group)!, swap ? this.order.get(swap)! : 0,
    ];
    return { group, to, swap, lostTrain: lost.train, lostHeldOut, gained, cost };
  }
}

/**
 * Splits whole groups 80/10/10 by the hash of their name, then changes as few as it can so that
 * 1. with `guarantee`, no split is empty,
 * 2. train has every role, and
 * 3. val and test have every role that is in at least three groups, the rarest roles first.
 *
 * Every change in step 3 adds coverage and takes none away. It therefore always ends, also when not
 * every role fits everywhere; what is missing then is in `uncoveredRoles`. The result depends on the
 * groups alone, not on their order.
 */
export function planStratifiedGroups(groups: readonly GroupStats[], { guarantee = false, homeGroup }: SplitPlanOptions = {}): SplitPlan {
  const plan = new Assignment(canonicalGroups(groups, homeGroup));
  const empties = ({ group, swap }: Change) => !swap && plan.size(group.split) === 1;

  if (guarantee) {
    for (const [index, split] of PRIORITY.slice(0, plan.groups.length).entries()) {
      if (plan.size(split)) continue;
      // The only group of a split may still go to one that matters more.
      const change = plan.cheapest(split, undefined, (candidate) => !empties(candidate) || PRIORITY.indexOf(candidate.group.split) > index);
      if (change) plan.apply(change);
    }
  }

  const roles = [...plan.spread].sort(([a, countA], [b, countB]) => countA - countB || byText(a, b)).map(([role]) => role);
  for (const role of roles) {
    if (plan.covers("train", role)) continue;
    const change = plan.cheapest("train", role, (candidate) => !candidate.lostTrain && !(guarantee && empties(candidate)));
    if (change) plan.apply(change);
  }

  const common = roles.filter((role) => plan.spread.get(role)! >= MIN_GROUPS);
  for (let changed = true; changed;) {
    changed = false;
    for (const role of common) {
      for (const split of ["val", "test"] as const) {
        if (plan.covers(split, role)) continue;
        const change = plan.cheapest(split, role, (candidate) => !candidate.lostTrain && !candidate.lostHeldOut && !empties(candidate));
        if (!change) continue;
        plan.apply(change);
        changed = true;
      }
    }
  }

  const uncovered = (split: Split) => common.filter((role) => !plan.covers(split, role));
  return {
    splits: new Map(plan.groups.map(({ name, split }) => [name, split])),
    uncoveredRoles: { train: uncovered("train"), val: uncovered("val"), test: uncovered("test") },
  };
}
