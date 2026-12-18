# TritonAI updates

Use Harness for routine app updates. On Mac and Windows, use the full TritonAI Installer for
initial setup and repairs. On Linux, update Codex CLI separately with the tool you used to install it.

- **Harness application:** use **Settings > About > Check for Updates**. A Harness update also carries UCSD-managed configuration, built-in skills, and the managed plugin composition.
- **Managed Codex CLI:** TritonAI checks the installed Codex provider version. When an update is available, Harness installs it in the background after starting unless a Codex session is running; if that attempt is skipped or fails, use the provider update action in the sidebar or provider settings. The update is staged, verified, activated transactionally, and checked again by Harness.
- **Managed secure skills:** when a Harness release configures the authenticated secure-skills endpoint, Harness checks it at startup and on the configured polling interval. Only skills owned by the managed-skills manifest are replaced.
- **Public and community skills:** the catalog refreshes automatically. Installed copies remain user-controlled; remove and add a skill again to refresh its installed copy.
- **Managed Node.js runtime:** use the full TritonAI Installer when Node must change or when the managed runtime needs repair.

If a Codex update cannot run on the current managed Node.js version, no staged update is activated. Run the latest full Installer to update or repair the managed runtime, then retry from Harness.

Windows loads the credentials saved by TritonAI Installer when you open Harness directly or restart after an update. Credentials saved in Harness settings take precedence.

On Windows, managed engine updates use the Node.js and npm installed by TritonAI Installer, including when Harness is opened directly. You do not need to add them to your system PATH. Updates allow a short retry period when Windows temporarily locks engine files during verification.

## Installer version

**Settings > General > Diagnostics > View diagnostics** shows the installer version recorded on this desktop device. It identifies the installer used for setup; it does not change when Harness updates itself. If the record is missing or unreadable, the version shows as **Unavailable**.

This is diagnostic information. Harness does not check for newer installer releases or offer an installer update button.

## Stable and Nightly

Stable and Nightly have separate desktop apps and data profiles. **Settings > About** shows the installed app's update track:
stable receives stable releases, and Nightly receives Nightly releases.

On macOS, existing releases share part of the system updater. Finish updating one app before
starting an update in the other. Once an update is ready, install it before checking for another.

If a Nightly release is withdrawn, Harness stays on the installed version. Check for a newer
Nightly or follow the recovery instructions in the release notes. Routine updates never install
an older build.

macOS validates downloaded updates before offering restart. If installation fails before the
updater closes the app, its window remains open and its local server restarts so you can retry.
An administrator-owned installation may still require macOS authorization to replace it.

Nightly starts with its own chats, settings, sign-in sessions, and local server data. It does not
copy or move your stable profile. Shared project folders and external services remain shared when
you choose to use them from both apps.

If you configured a custom data home with `TRITONAI_HOME` or `T3CODE_HOME`, Nightly uses a `nightly`
subfolder there so the two apps still keep separate data.

Older Nightly installers used the stable installation identity. If one already replaced or
partially removed stable, installing a corrected Nightly build does not restore stable's application
files. Keep your existing data and reinstall stable separately; do not delete all TritonAI profiles
or uninstall TritonAI Installer as a Nightly setup step.

## Nightly and Dev appearance

The development app now uses a white trident over teal Aurora waves, matching the circular main and nightly icons.

In web and desktop, **Settings > Appearance > Show header artwork** controls the decorative Nightly and Dev artwork. It is on by default. Turn it off for a plain header; the **(Nightly)** or **(Dev)** label stays visible. Your choice is saved and can be changed at any time. The artwork preference applies to every theme. Stable builds hide the artwork, environment label, and artwork setting, including its search result.

UCSD-managed Codex engine updates follow the version approved in your Harness release. A newer upstream Codex release alone does not trigger an update. Harness offers an engine update only when the approved version is available and newer than your installed engine; it never downgrades a newer installation. If approval information is unavailable, managed engine updates stay disabled. Personal and custom provider updates retain their usual behavior.

You can start conversations while a managed engine update downloads. If a Codex session is running when the update is ready to install, installation is deferred; close the sessions and retry the update. Starting a session during installation waits for the engine to become available. After an interrupted update, Harness can restore the retained engine automatically on startup if the active launcher is missing. A failed health check does not replace an existing launcher with an older backup. Recovery after a forced shutdown may take about half a minute while the previous update lock expires.

If Harness is force-quit while a session is starting and cannot determine which process started, it keeps engine updates deferred. Restarting the computer clears that protection once Harness verifies the new boot.
