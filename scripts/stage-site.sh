#!/usr/bin/env bash
set -euo pipefail

site=$1
repo=robit-man/quick-tunnel
node scripts/embed-share.mjs --check
mkdir -p "$site"
if [[ -n ${TTY_PUBLIC_TRANSPORTS:-} ]]; then
    node scripts/configure-transports.mjs - "$site/index.html"
else
    cp index.html "$site/index.html"
fi

# Resolve Latest once so every package and checksum comes from the same release.
tag=$(gh release view --repo "$repo" --json tagName --jq .tagName)
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
downloads="downloads/$tag"
mkdir -p "$site/$downloads"
gh release download "$tag" --repo "$repo" --dir "$site/$downloads" --clobber \
    --pattern quick-tunnel-amd64.deb --pattern quick-tunnel-arm64.deb --pattern 'quick-tunnel-macos-*.pkg' \
    --pattern 'quick-tunnel-windows-*.exe' --pattern SHA256SUMS
(cd "$site/$downloads" &&
    sed -nE '/  quick-tunnel-((amd64|arm64)\.deb|macos-.*\.pkg|windows-.*\.exe)$/p' SHA256SUMS | sha256sum --strict -c -)

python3 - "$site" "$repo" "$downloads" <<'PY'
import re
import sys
from pathlib import Path

site = Path(sys.argv[1])
page = site / "index.html"
prefix = f"https://github.com/{sys.argv[2]}/releases/latest/download/"
downloads = sys.argv[3]
html = page.read_text(encoding="utf-8")
assets = set(re.findall(re.escape(prefix) + r'(quick-tunnel-[a-z0-9.-]+)"', html))
checksums = (site / downloads / "SHA256SUMS").read_text(encoding="utf-8").splitlines()
verified = {line[66:] for line in checksums}
if len(assets) != 5 or not assets <= verified:
    raise SystemExit("The release is missing one or more installers linked from TTY")
if any(not (site / downloads / asset).is_file() for asset in assets):
    raise SystemExit("One or more verified installers are missing from the site")
page.write_text(html.replace(prefix, downloads + "/"), encoding="utf-8")
PY
