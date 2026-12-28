#!/usr/bin/env bash
# Nightly iOS/iPadOS build, uploaded to TestFlight from this Mac by launchd.
# Each run assembles DEV_BRANCH from scratch and pushes it to FORK_REMOTE: upstream main, the fork's
# main, every still-open pull request in TEST_PRS (a conflicting one is skipped), then the local
# PATCH_BRANCH's own commits (this script and the team and bundle ID settings).
#
#   scripts/ios-nightly.sh install    copy this script out of the repo and schedule it (03:00)
#   scripts/ios-nightly.sh run        build and upload now if any input moved (FORCE=1 to rebuild)
#   scripts/ios-nightly.sh uninstall  unschedule it
#
# Settings live in ~/.config/t3code/ios-nightly.env (see require_config). Builds go to TestFlight
# internal testing, which needs an App Store Connect app record for T3CODE_IOS_BUNDLE_ID.
set -euo pipefail

LABEL="local.t3code.ios-nightly"
CONFIG="${T3CODE_IOS_NIGHTLY_CONFIG:-$HOME/.config/t3code/ios-nightly.env}"
STATE_DIR="$HOME/Library/Application Support/t3code-ios-nightly"
LOG="$HOME/Library/Logs/t3code-ios-nightly.log"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

notify() {
  osascript -e "display notification \"$1\" with title \"T3 Code iOS nightly\"" >/dev/null 2>&1 || true
}

require_config() {
  [[ -f "$CONFIG" ]] || { log "Missing $CONFIG"; exit 1; }
  # shellcheck disable=SC1090
  source "$CONFIG"
  : "${T3CODE_IOS_TEAM_ID:?set T3CODE_IOS_TEAM_ID in $CONFIG}"
  : "${T3CODE_IOS_BUNDLE_ID:?set T3CODE_IOS_BUNDLE_ID in $CONFIG}"
  : "${MAIN_CHECKOUT:?set MAIN_CHECKOUT (the repo clone to fetch from) in $CONFIG}"
  : "${ASC_KEY_ID:?set ASC_KEY_ID (App Store Connect API key) in $CONFIG}"
  : "${ASC_ISSUER_ID:?set ASC_ISSUER_ID in $CONFIG}"
  BASE_REMOTE="${BASE_REMOTE:-upstream}"
  BASE_BRANCH="${BASE_BRANCH:-main}"
  PATCH_BRANCH="${PATCH_BRANCH:-ios-nightly}"
  FORK_REMOTE="${FORK_REMOTE:-origin}"
  DEV_BRANCH="${DEV_BRANCH:-jeroen/next}"
  TEST_PRS="${TEST_PRS:-}"
  WORKTREE="${WORKTREE:-$HOME/.t3/worktrees/t3code/ios-nightly}"
  export T3CODE_IOS_TEAM_ID T3CODE_IOS_BUNDLE_ID
  # Optional: build with a specific Xcode without changing the machine-wide xcode-select.
  if [[ -n "${DEVELOPER_DIR:-}" ]]; then export DEVELOPER_DIR; fi
}

install_job() {
  require_config
  mkdir -p "$STATE_DIR" "$(dirname "$PLIST")"
  # launchd runs a copy: the build resets the worktree this script would otherwise be read from.
  cp "$0" "$STATE_DIR/ios-nightly.sh"
  cat >"$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string><string>-i</string>
    <string>/bin/bash</string><string>$STATE_DIR/ios-nightly.sh</string><string>run</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  log "Scheduled $LABEL daily at 03:00 (runs on wake if the Mac was asleep). Log: $LOG"
}

uninstall_job() {
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  log "Removed $LABEL"
}

run_build() {
  require_config
  mkdir -p "$STATE_DIR"
  if ! mkdir "$STATE_DIR/lock" 2>/dev/null; then
    log "Another build holds $STATE_DIR/lock; skipping."
    return 0
  fi
  trap 'rm -rf "$STATE_DIR/lock"' EXIT
  trap 'log "Build failed"; notify "Build failed, see ~/Library/Logs/t3code-ios-nightly.log"' ERR
  # launchd's PATH has no Homebrew, where gh lives.
  export PATH="/opt/homebrew/bin:$PATH"

  git -C "$MAIN_CHECKOUT" fetch --quiet "$BASE_REMOTE" "$BASE_BRANCH"
  git -C "$MAIN_CHECKOUT" fetch --quiet "$FORK_REMOTE" main
  local base fork_main patch sha pr state inputs
  base="$(git -C "$MAIN_CHECKOUT" rev-parse "refs/remotes/$BASE_REMOTE/$BASE_BRANCH")"
  fork_main="$(git -C "$MAIN_CHECKOUT" rev-parse "refs/remotes/$FORK_REMOTE/main")"
  patch="$(git -C "$MAIN_CHECKOUT" rev-parse "refs/heads/$PATCH_BRANCH")"
  inputs="$base $fork_main $patch"

  # Merged pull requests are already in main; closed ones are dropped.
  local open_prs=()
  for pr in $TEST_PRS; do
    state="$(gh pr view "$pr" -R "$(git -C "$MAIN_CHECKOUT" remote get-url "$BASE_REMOTE")" --json state -q .state 2>/dev/null || echo OPEN)"
    if [[ "$state" != "OPEN" ]]; then
      log "PR #$pr is $state; not merging it."
      continue
    fi
    git -C "$MAIN_CHECKOUT" fetch --quiet "$BASE_REMOTE" "+pull/$pr/head:refs/remotes/$BASE_REMOTE/pr/$pr"
    open_prs+=("$pr")
    inputs="$inputs #$pr:$(git -C "$MAIN_CHECKOUT" rev-parse "refs/remotes/$BASE_REMOTE/pr/$pr")"
  done

  if [[ "${FORCE:-0}" != "1" && "$(cat "$STATE_DIR/last-built" 2>/dev/null)" == "$inputs" ]]; then
    log "Nothing moved since the last build; nothing to build."
    return 0
  fi

  if [[ ! -d "$WORKTREE" ]]; then
    git -C "$MAIN_CHECKOUT" worktree add --detach "$WORKTREE" "$base"
    ln -s "$MAIN_CHECKOUT/.env" "$WORKTREE/.env"
  fi
  cd "$WORKTREE"
  git rebase --abort 2>/dev/null || true
  git merge --abort 2>/dev/null || true
  git cherry-pick --abort 2>/dev/null || true
  git checkout --quiet --force --detach "$base"
  git reset --quiet --hard "$base"
  git merge --quiet --no-edit -m "Merge $FORK_REMOTE/main" "$fork_main"

  local merged=() skipped=()
  for pr in ${open_prs[@]+"${open_prs[@]}"}; do
    if git merge --quiet --no-ff --no-edit -m "Merge PR #$pr for testing" "refs/remotes/$BASE_REMOTE/pr/$pr"; then
      merged+=("#$pr")
    else
      git merge --abort
      skipped+=("#$pr")
      log "PR #$pr conflicts with the rest; skipped."
    fi
  done

  if ! git cherry-pick "$(git merge-base "$patch" "$base")..$patch" >/dev/null; then
    git cherry-pick --abort
    log "$PATCH_BRANCH no longer applies; rebase it onto $BASE_REMOTE/$BASE_BRANCH by hand."
    false
  fi
  sha="$(git rev-parse HEAD)"
  git push --quiet --force "$FORK_REMOTE" "HEAD:refs/heads/$DEV_BRANCH"
  log "Building $DEV_BRANCH ${sha:0:11}: $BASE_REMOTE/$BASE_BRANCH ${base:0:11}, PRs merged: ${merged[*]:-none}, skipped: ${skipped[*]:-none}"
  if [[ ${#skipped[@]} -gt 0 ]]; then notify "Skipped conflicting PRs: ${skipped[*]}"; fi

  # vp's own pnpm shim is rejected by the repo's vp; put the managed pnpm for packageManager first.
  local pnpm_version
  pnpm_version="$(sed -nE 's/.*"packageManager": *"pnpm@([^"]+)".*/\1/p' package.json)"
  # launchd starts jobs without a locale, and CocoaPods fails on a non-UTF-8 one.
  export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
  export PATH="$HOME/.vite-plus/package_manager/pnpm/$pnpm_version/pnpm/bin:$HOME/.vite-plus/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  vp i

  local build_number out
  build_number="$(date -u +%Y%m%d%H%M)"
  out="$STATE_DIR/build"
  rm -rf "$out"
  mkdir -p "$out"

  cd apps/mobile
  # The preview variant carries the nightly icon and its own name and URL scheme.
  APP_VARIANT=preview T3CODE_MOBILE_UPDATES_ENABLED=0 EXPO_NO_GIT_STATUS=1 \
    pnpm exec expo prebuild --clean --platform ios

  # TestFlight needs a new CFBundleVersion each upload, and extensions must match the app's.
  while IFS= read -r plist; do
    /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $build_number" "$plist" 2>/dev/null || true
  done < <(find ios -name Info.plist -not -path 'ios/Pods/*' -not -path 'ios/build/*')

  local workspace scheme
  workspace="$(find ios -maxdepth 1 -name '*.xcworkspace' | head -1)"
  scheme="$(basename "$workspace" .xcworkspace)"
  if [[ -z "$workspace" ]]; then
    log "Prebuild made no Xcode workspace; see pod install above."
    false
  fi

  xcodebuild -workspace "$workspace" -scheme "$scheme" -configuration Release \
    -destination generic/platform=iOS -archivePath "$out/T3Code.xcarchive" \
    -allowProvisioningUpdates \
    DEVELOPMENT_TEAM="$T3CODE_IOS_TEAM_ID" CURRENT_PROJECT_VERSION="$build_number" \
    archive -quiet

  cat >"$out/ExportOptions.plist" <<EXPORT
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>$T3CODE_IOS_TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
EXPORT

  xcodebuild -exportArchive -archivePath "$out/T3Code.xcarchive" \
    -exportOptionsPlist "$out/ExportOptions.plist" -exportPath "$out/export" \
    -allowProvisioningUpdates -quiet

  # Xcode's own upload fails for this account ("Actor/relationships/providerId"); altool with an
  # API key works. altool finds AuthKey_<ASC_KEY_ID>.p8 in ~/.private_keys or ~/.appstoreconnect.
  xcrun altool --upload-app -f "$out/export/$scheme.ipa" -t ios \
    --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"

  echo "$inputs" >"$STATE_DIR/last-built"
  log "Uploaded build $build_number (${sha:0:11}) to TestFlight"
  notify "Build $build_number uploaded to TestFlight"
}

# Run everything inside main so bash has parsed the whole script before the build touches files.
main() {
  case "${1:-}" in
    install) install_job ;;
    uninstall) uninstall_job ;;
    run) run_build ;;
    *) sed -n '2,9p' "$0"; exit 64 ;;
  esac
}
main "$@"
exit
