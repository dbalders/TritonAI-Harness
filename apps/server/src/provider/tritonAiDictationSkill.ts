import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import {
  discardProviderSkillInstallRollback,
  installSkillBundle,
  readProviderSkillDirectoryBundle,
} from "./installProviderSkill.ts";

const name = "install-tritonai-dictation";
const skill = `---
name: ${name}
description: Install or update the standalone TritonAI Dictation desktop app. Use for “Install TritonAI Dictation”, “Update Triton AI Dictation” or “install the dictation app”. Exclude dictating a message, Harness voice input and operating system dictation.
---

# TritonAI Dictation

Only install or update when requested. Answer setup questions without changing the computer.
Target the user's desktop. If the session runs on a remote host, clarify the destination before installing.
Support Apple silicon with macOS 13 or later and Windows x64 with WebView2.
Explain the pilot signing status before running the installer. The Mac app is ad hoc signed and unnotarized. Windows is unsigned.
Respect device policy and normal approval prompts. Never bypass security controls, elevate privileges, change privacy settings or collect a key.

Use a new private temporary directory. No separate skill install, manual ZIP, repository URL from the user or GitHub login is needed.
Fetch release.json and only the matching scripts/ file from
https://raw.githubusercontent.com/bpollak/tritonai-dictation/main/skills/install-tritonai-dictation/
over HTTPS, preserving the scripts subdirectory. Verify the script SHA-256 before running it.
Stop on any download or checksum failure. Never run a substituted script.

- Mac: scripts/install-mac.sh must match 3226be572d08eddbf60a6b895ae66cdb67683023c6b48a0cee6587d164ee51ce. Run /bin/bash scripts/install-mac.sh install.
- Windows: scripts/install-windows.ps1 must match b74bd392e9b7b3fec21ac4e8c82454ab1c659cdfdba20d93b830f32df2e08047. Run powershell.exe -NoProfile -File scripts/install-windows.ps1 -Action Install.

Before upgrading, let the user finish recording and quit Dictation. Never force quit.
The installer checks the app against release.json and preserves a recognized prior build.
Verify with the same script using status or -Action Status. Report the verified version and any backup.
Distinguish a launch request from a confirmed launch. Clean up only the temporary directory you created.
For setup, use Check mic and allow Accessibility on Mac for insertion. Follow the shortcut shown in Dictation.
If prompted, enter a personal TritonAI key in Dictation itself. Harness can close once the standalone app is installed.
`;

// On-prem and cloud providers can start together with the same shared home.
const lock = Semaphore.makeUnsafe(1);

export const seedDictationSkill = Effect.fn("seedDictationSkill")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillsDirectory = path.join(home, "skills");
  const directory = path.join(skillsDirectory, name);
  // Only a previous default can authorize a refresh. A missing directory after setup is an opt-out.
  const marker = path.join(home, ".tritonai-dictation-skill-seeded");
  let previous: string | null = null;
  if (yield* fs.exists(marker)) {
    const info = yield* fs.stat(marker);
    if (
      info.type !== "File" ||
      info.size > 64 * 1024 ||
      (yield* fs.readLink(marker).pipe(Effect.isSuccess))
    )
      return;
    previous = yield* fs.readFileString(marker);
  }
  if (previous === skill || previous === "personal") return;

  const exists = yield* fs.exists(directory);
  if (!exists && previous !== null) return;
  if (exists) {
    const bundle = yield* readProviderSkillDirectoryBundle(directory);
    if (bundle.skillId !== name) return;
    const current = bundle.files.find((file) => file.path === "SKILL.md")?.content;
    if (current === skill || previous === null) {
      yield* writeFileStringAtomically({
        filePath: marker,
        contents: current === skill ? skill : "personal",
        mode: 0o600,
      });
      return;
    }
    if (current !== previous || (yield* fs.readDirectory(directory)).length !== 1) return;
  }
  const installed = yield* installSkillBundle({
    bundle: { version: 1, skillId: name, files: [{ path: "SKILL.md", content: skill }] },
    skillsDirectory,
    expectedSingleFile: previous,
  });
  yield* discardProviderSkillInstallRollback(installed.rollback).pipe(Effect.ignore);
  yield* writeFileStringAtomically({ filePath: marker, contents: skill, mode: 0o600 });
}, lock.withPermits(1));
