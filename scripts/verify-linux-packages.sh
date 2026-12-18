#!/usr/bin/env bash
# Exercise the actual release payloads without installing into the runner's /opt
# or requiring a FUSE mount. Neither package may rely on build-time plugin inputs.
set -euo pipefail
version=${1:?Expected release version}
image="$PWD/release/TritonAI-Harness-x86_64.AppImage"
if [[ $version == *-nightly.* ]]; then image="$PWD/release/TritonAI-Harness-Nightly-x86_64.AppImage"; fi
deb="$PWD/release/TritonAI-Harness-$version-amd64.deb"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

unset TRITONAI_PLUGIN_CONFIGURATION_JSON TRITONAI_PLUGIN_COMPOSITION_SOURCE ELECTRON_RUN_AS_NODE
(cd "$scratch" && "$image" --appimage-extract >/dev/null)
dpkg-deb -x "$deb" "$scratch/deb"
package=tritonai-harness
if [[ $version == *-nightly.* ]]; then package+=-nightly; fi
[[ $(dpkg-deb -f "$deb" Package) == "$package" ]]
[[ $(dpkg-deb -f "$deb" Architecture) == amd64 ]]
[[ $(cat "$scratch"/deb/opt/*/resources/package-type) == deb ]]
cmp "$scratch/squashfs-root/resources/app.asar" "$scratch"/deb/opt/*/resources/app.asar

export XDG_CURRENT_DESKTOP=GNOME
for executable in "$scratch/squashfs-root/AppRun" "$scratch"/deb/opt/*/"$package"; do
  echo "Checking $executable"
  xvfb-run -a -s "-screen 0 1920x1080x24" dbus-run-session -- bash -euo pipefail -c '
    printf "%s" "ci-desktop-smoke" | gnome-keyring-daemon --unlock --components=secrets
    node scripts/smoke-desktop-app.ts --executable "$1" --release-version "$2" \
      --plugin-manifest .release-input/plugins/manifest.json
  ' -- "$executable" "$version"
done
node scripts/finalize-managed-plugin-proof.ts --platform linux --arch x64 \
  --artifact "$deb" --output-dir release
