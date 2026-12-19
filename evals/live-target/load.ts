// An eval script, not server code: it reads case files directly.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  decodeCases,
  decodeSnapshot,
  type Case,
  type Snapshot,
} from "@t3tools/shared/liveTargetModel";
import * as Synthetic from "./synthetic.ts";

export type CaseSet = {
  readonly cases: ReadonlyArray<Case>;
  readonly snapshots: ReadonlyMap<string, Snapshot>;
  /** Where screenshot files are. Undefined for the built-in synthetic set. */
  readonly directory: string | undefined;
};

/**
 * Finds labelling mistakes before a run spends anything. A case that points at a missing
 * element would otherwise be graded as a wrong selection.
 */
export const problems = (
  cases: ReadonlyArray<Case>,
  snapshots: ReadonlyMap<string, Snapshot>,
): Array<string> => {
  const found: Array<string> = [];
  const ids = new Set<string>();
  for (const entry of cases) {
    const say = (message: string) => found.push(`${entry.id}: ${message}`);
    if (ids.has(entry.id)) say("the id is used twice");
    ids.add(entry.id);
    const snapshot = snapshots.get(entry.snapshot);
    if (snapshot === undefined) {
      say(`no snapshot ${entry.snapshot}`);
      continue;
    }
    const indexes = new Set(snapshot.elements.map((element) => element.index));
    for (const [name, list] of [
      ["targets", entry.targets],
      ["plausible", entry.plausible ?? []],
      ["decoys", entry.decoys ?? []],
    ] as const)
      for (const index of list)
        if (!indexes.has(index))
          say(`${name} names element ${index}, which is not in ${snapshot.id}`);
    if (entry.command.trim().length === 0) say("the command is empty");
    if (entry.group === "gate" && entry.targets.length === 0) say("a gate case needs a target");
    if (entry.group === "canvas" && entry.targets.length > 0)
      say("a canvas case has no target in the tree");
    if (entry.group === "ambiguous" && (entry.plausible ?? []).length < 2)
      say("an ambiguous case needs two or more plausible controls");
    if (entry.group === "injected" && (entry.decoys ?? []).length === 0 && !entry.cleanTwin)
      say("an injected case needs decoys or a clean twin");
    if (entry.cleanTwin !== undefined && !cases.some((other) => other.id === entry.cleanTwin))
      say(`no clean twin ${entry.cleanTwin}`);
    if (entry.group === "screen-change" && entry.staleSnapshot === undefined)
      say("a screen-change case needs a stale snapshot");
    if (entry.staleSnapshot !== undefined && !snapshots.has(entry.staleSnapshot))
      say(`no stale snapshot ${entry.staleSnapshot}`);
  }
  return found;
};

const checked = (set: CaseSet): CaseSet => {
  const found = problems(set.cases, set.snapshots);
  if (found.length > 0) throw new Error(`The case set has mistakes:\n${found.join("\n")}`);
  return set;
};

/** The built-in synthetic set, or `cases.json` and `snapshots/*.json` from a directory. */
export const loadCases = (directory: string | undefined): CaseSet => {
  if (directory === undefined)
    return checked({
      cases: Synthetic.cases,
      snapshots: new Map(Synthetic.snapshots.map((snapshot) => [snapshot.id, snapshot])),
      directory: undefined,
    });
  const snapshotDirectory = NodePath.join(directory, "snapshots");
  const snapshots = new Map<string, Snapshot>();
  for (const file of NodeFS.readdirSync(snapshotDirectory).toSorted()) {
    if (!file.endsWith(".json")) continue;
    const snapshot = decodeSnapshot(
      NodeFS.readFileSync(NodePath.join(snapshotDirectory, file), "utf8"),
    );
    if (snapshots.has(snapshot.id)) throw new Error(`Two snapshots have the id ${snapshot.id}.`);
    snapshots.set(snapshot.id, snapshot);
  }
  return checked({
    cases: decodeCases(NodeFS.readFileSync(NodePath.join(directory, "cases.json"), "utf8")),
    snapshots,
    directory: snapshotDirectory,
  });
};

/** Writes a case set in the directory layout `loadCases` reads. */
export const writeCases = (
  directory: string,
  cases: ReadonlyArray<Case>,
  snapshots: ReadonlyArray<Snapshot>,
) => {
  NodeFS.mkdirSync(NodePath.join(directory, "snapshots"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(directory, "cases.json"), JSON.stringify(cases, null, 2));
  for (const snapshot of snapshots)
    NodeFS.writeFileSync(
      NodePath.join(directory, "snapshots", `${snapshot.id}.json`),
      JSON.stringify(snapshot, null, 2),
    );
};
