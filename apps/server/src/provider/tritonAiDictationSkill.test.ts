import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { extractFrontmatter, installSkillBundle } from "./installProviderSkill.ts";
import { seedDictationSkill } from "./tritonAiDictationSkill.ts";

const name = "install-tritonai-dictation";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  const skills = path.join(home, "skills");
  const directory = path.join(skills, name);
  return {
    fs,
    home,
    skills,
    directory,
    marker: path.join(home, ".tritonai-dictation-skill-seeded"),
    entry: path.join(directory, "SKILL.md"),
  };
});

it.layer(NodeServices.layer)("Dictation installer discovery", (it) => {
  it.effect("shares one instructions-only skill between gateways and respects removal", () =>
    Effect.gen(function* () {
      const { fs, home, directory, entry } = yield* fixture;
      yield* Effect.all([seedDictationSkill(home), seedDictationSkill(home)], { concurrency: 2 });
      expect(yield* fs.readDirectory(directory)).toEqual(["SKILL.md"]);
      const metadata = yield* extractFrontmatter(yield* fs.readFileString(entry));
      expect(metadata.name).toBe(name);
      yield* fs.remove(directory, { recursive: true });
      yield* seedDictationSkill(home);
      expect(yield* fs.exists(directory)).toBe(false);
    }),
  );

  it.effect("preserves a personal installer even when it appears during setup", () =>
    Effect.gen(function* () {
      const { fs, home, skills, directory, entry } = yield* fixture;
      const personal = `---\nname: ${name}\ndescription: Personal installer\n---\n`;
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(entry, personal);
      yield* seedDictationSkill(home);
      yield* installSkillBundle({
        skillsDirectory: skills,
        expectedSingleFile: null,
        bundle: {
          version: 1,
          skillId: name,
          files: [{ path: "SKILL.md", content: personal + "Changed" }],
        },
      }).pipe(Effect.flip);
      expect(yield* fs.readFileString(entry)).toBe(personal);
    }),
  );

  it.effect("leaves managed names alone and retries after ownership is repaired", () =>
    Effect.gen(function* () {
      const { fs, home, skills, directory } = yield* fixture;
      const path = yield* Path.Path;
      const manifest = path.join(skills, ".tritonai-managed-skills.json");
      yield* fs.makeDirectory(skills);
      yield* fs.writeFileString(
        manifest,
        JSON.stringify({ version: 1, kind: "tritonai-secure", skills: [name] }),
      );
      yield* seedDictationSkill(home).pipe(Effect.flip);
      expect(yield* fs.exists(directory)).toBe(false);
      yield* fs.remove(manifest);
      yield* seedDictationSkill(home);
      expect(yield* fs.exists(directory)).toBe(true);
    }),
  );

  it.effect("retries an incomplete destination without recording a successful setup", () =>
    Effect.gen(function* () {
      const { fs, home, directory, marker, entry } = yield* fixture;
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* seedDictationSkill(home).pipe(Effect.flip);
      expect(yield* fs.exists(marker)).toBe(false);
      yield* fs.remove(directory, { recursive: true });
      yield* seedDictationSkill(home);
      expect(yield* fs.exists(entry)).toBe(true);
    }),
  );

  it.effect("updates unchanged defaults while preserving user edits and extra files", () =>
    Effect.gen(function* () {
      const { fs, home, directory, marker, entry } = yield* fixture;
      const path = yield* Path.Path;
      const old = `---\nname: ${name}\ndescription: Earlier installer\n---\n`;
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(marker, old);
      yield* fs.writeFileString(entry, old + "Edited");
      yield* seedDictationSkill(home);
      expect(yield* fs.readFileString(entry)).toBe(old + "Edited");
      yield* fs.writeFileString(entry, old);
      const extra = path.join(directory, ".notes");
      yield* fs.writeFileString(extra, "Personal");
      yield* seedDictationSkill(home);
      expect(yield* fs.readFileString(extra)).toBe("Personal");
      yield* fs.remove(extra);
      yield* seedDictationSkill(home);
      const updated = yield* fs.readFileString(entry);
      expect(updated).not.toBe(old);
      expect(yield* fs.readFileString(marker)).toBe(updated);
    }),
  );
});
