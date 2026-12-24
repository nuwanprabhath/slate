#!/usr/bin/env bash
# mac-minimum-system.sh <Slate.app>: fails when a program or library in the app needs a newer macOS than the app says it
# runs on. One compiled here takes that from the machine, and an older Mac would refuse to load it.
set -euo pipefail
app=$1
says=$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$app/Contents/Info.plist")
bad=0; seen=0
while IFS= read -r file; do
  case "$(file -b "$file")" in *Mach-O*) ;; *) continue ;; esac
  # -m: a name ending in "(Renderer)" is not a member of an archive.
  needs=$(otool -m -l "$file" | awk '/LC_VERSION_MIN_MACOSX/ { old = 1 } ($1 == "minos" || (old && $1 == "version")) && !n++ { print $2 }')
  [ -n "$needs" ] || { echo "::error::${file#"$app"/} does not say which macOS it needs"; bad=1; continue; }
  seen=$((seen + 1))
  if [ "$(printf '%s\n%s\n' "$says" "$needs" | sort -V | tail -n 1)" != "$says" ]; then
    echo "::error::${file#"$app"/} needs macOS $needs; the app says $says"; bad=1
  fi
done < <(find "$app" -type f \( -name '*.node' -o -name '*.dylib' -o -perm +111 \))
[ "$seen" -gt 0 ] || { echo "::error::found no program to look at"; exit 1; }
[ "$bad" = 1 ] || echo "$seen programs and libraries run on macOS $says"
exit "$bad"
