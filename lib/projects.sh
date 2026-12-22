#!/bin/bash
# Serverboy projects: one main website and a branch (website) per team member, in one git
# repository that lives outside the websites (no .git folder in a website, so nothing to serve or
# tamper with). Run as root by Serverboy:  P=<project folder> bash projects.sh <command> [args]
#
#   <project folder>/repo.git      bare repository: refs/heads/main and one branch per member
#   <project folder>/project.json  written by Serverboy (branches, merge requests)
#
# A website folder is only changed from one saved state to another (sync), so files git ignores
# (node_modules, .env…) are never touched. Every command holds the project's lock.
set -euo pipefail
umask 022
: "${P:?project folder}"
R="$P/repo.git"
export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 LC_ALL=C
g() { git --git-dir="$R" -c core.quotepath=off -c core.autocrlf=false "$@"; }
die() { echo "ERROR: $*" >&2; exit 1; }
who() {
  export GIT_AUTHOR_NAME="${AUTHOR:-serverboy}" GIT_AUTHOR_EMAIL="${AUTHOR:-serverboy}@serverboy"
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
}
tip() { g rev-parse -q --verify "refs/heads/$1^{commit}" 2>/dev/null || true; }
lock() {
  mkdir -p "$P"
  exec 9>"$P/.lock"
  flock -w 120 9 || die "Another change to this project is still running. Try again in a minute."
}

# Links pointing out of the website would let it read other folders once merged.
checklinks() {
  local bad
  bad=$(g ls-tree -r -z "$1" | while IFS= read -r -d '' line; do
    case "$line" in
      120000\ *)
        local obj=${line#* blob }; obj=${obj%%$'\t'*}
        local target; target=$(g cat-file blob "$obj")
        case "/$target/" in /\/* | */../*) printf '%s -> %s\n' "${line#*$'\t'}" "$target" ;; esac
        ;;
    esac
  done)
  [ -z "$bad" ] || die "These links point outside the website and are not allowed: $bad"
  # Each website keeps its own settings and packages, even if a .gitignore tries to include them.
  bad=$(g ls-tree -r --name-only "$1" | grep -E '(^|/)(\.env(\.[^/]*)?|node_modules/.*)$' | head -5 || true)
  [ -z "$bad" ] || die "Settings files (.env) and node_modules are never copied between websites; remove them from the saved files (a .gitignore that includes them): $(echo "$bad" | tr '\n' ' ')"
}

# Write the working copy of a branch: from saved state $2 to saved state $3, into folder $1.
# Changed files are written (new ones get the owner of their folder), removed files deleted.
sync() {
  local W=$1 old=$2 new=$3
  [ "$old" = "$new" ] && return 0
  checklinks "$new"
  local list newdirs
  list=$(mktemp); newdirs=$(mktemp)
  if [ -n "$old" ]; then g diff -z --no-renames --name-only --diff-filter=d "$old" "$new" >"$list"; else g ls-tree -r -z --name-only "$new" >"$list"; fi
  # Folders that do not exist yet (created by tar, then given their parent's owner).
  while IFS= read -r -d '' f; do
    local d; d=$(dirname -- "$f")
    while [ "$d" != "." ] && [ ! -e "$W/$d" ]; do printf '%s\0' "$d"; d=$(dirname -- "$d"); done
  done <"$list" | sort -zu >"$newdirs"
  if [ -s "$list" ]; then
    # A file that became a folder (or the other way round): remove the old one first.
    while IFS= read -r -d '' f; do [ -d "$W/$f" ] && [ ! -L "$W/$f" ] && rm -rf -- "${W:?}/$f"; done <"$list"
    (cd "$W" && xargs -0 -r -n 500 git --git-dir="$R" archive --format=tar "$new" -- <"$list" | tar -xi --no-same-owner -f - -C "$W")
  fi
  if [ -n "$old" ]; then
    g diff -z --no-renames --name-only --diff-filter=D "$old" "$new" | while IFS= read -r -d '' f; do
      rm -f -- "${W:?}/$f"
      rmdir -p --ignore-fail-on-non-empty -- "$(dirname -- "$W/$f")" 2>/dev/null || true
    done
  fi
  cat "$newdirs" "$list" | while IFS= read -r -d '' f; do
    [ -e "$W/$f" ] || [ -L "$W/$f" ] || continue
    local parent; parent=$(dirname -- "$W/$f")
    chown -h --reference="$parent" -- "$W/$f" 2>/dev/null || true
    if [ ! -L "$W/$f" ] && [ -g "$parent" ]; then chmod g+rwX -- "$W/$f"; [ -d "$W/$f" ] && chmod g+s -- "$W/$f"; fi
  done
  rm -f "$list" "$newdirs"
}

# Save the folder as the branch's new state. With $5 (a commit): a merge of that commit.
save() {
  local B=$1 W=$2 MSG=$3 MERGE=${4:-}
  [ -d "$W" ] || die "The folder $W does not exist"
  who
  local OLD; OLD=$(tip "$B")
  export GIT_INDEX_FILE="$P/index-$B"
  if [ -n "$OLD" ]; then g read-tree "$OLD"; else g read-tree --empty; fi
  (cd "$W" && g --work-tree="$W" add -A -- . 2>&1 | grep -v '^warning: adding embedded' >&2 || true)
  local T; T=$(g write-tree)
  unset GIT_INDEX_FILE
  if [ -n "$MERGE" ]; then
    local left
    left=$(g grep -l -E '^(<<<<<<<|>>>>>>>) ' "$T" -- "${CONFLICTS[@]}" 2>/dev/null | sed "s/^$T://" || true)
    [ -z "$left" ] || die "These files still have conflict marks (<<<<<<< / >>>>>>>): pick what stays and remove the marks, then save again: $(echo "$left" | tr '\n' ' ')"
  fi
  if [ -n "$OLD" ] && [ -z "$MERGE" ] && [ "$T" = "$(g rev-parse "$OLD^{tree}")" ]; then echo "UNCHANGED $OLD"; return 0; fi
  local C
  C=$(printf '%s\n' "$MSG" | g commit-tree "$T" ${OLD:+-p "$OLD"} ${MERGE:+-p "$MERGE"})
  g update-ref "refs/heads/$B" "$C" ${OLD:+"$OLD"}
  echo "SAVED $C"
}

# Merge branch $2 into branch $1 (whose folder is $3). Clean: saved and written to the folder.
# Conflicts: nothing changes (exit 3), unless KEEP_CONFLICTS=1: then the folder gets the merged
# files with conflict marks, to finish by hand and save (MERGING <commit> tells Serverboy).
merge() {
  local INTO=$1 FROM=$2 W=$3 MSG=$4
  who
  local OLD SRC; OLD=$(tip "$INTO"); SRC=$(tip "$FROM")
  [ -n "$OLD" ] && [ -n "$SRC" ] || die "Unknown branch"
  if g merge-base --is-ancestor "$SRC" "$OLD"; then echo "UPTODATE $OLD"; return 0; fi
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  git clone -q --shared --no-checkout "$R" "$TMP/w"
  local NEW
  (
    cd "$TMP/w"
    export GIT_DIR="$TMP/w/.git" GIT_WORK_TREE="$TMP/w"
    # Named branches, so conflict marks say whose lines they are (<<<<<<< priya / >>>>>>> main).
    git checkout -q -B "$INTO" "$OLD"
    [ "$FROM" = "$INTO" ] || git update-ref "refs/heads/$FROM" "$SRC"
    if git -c core.quotepath=off merge -q --no-ff --no-edit -m "$MSG" "$FROM" >"$TMP/out" 2>&1; then
      git rev-parse HEAD >"$TMP/result"
    else
      git diff -z --name-only --diff-filter=U >"$TMP/conflicts" || true
      [ -s "$TMP/conflicts" ] || { cat "$TMP/out" >&2; exit 1; }
      # "<<<<<<< HEAD" says whose lines they are: the branch's name.
      xargs -0 -r sed -i "s/^<<<<<<< HEAD\$/<<<<<<< $INTO/" <"$TMP/conflicts" 2>/dev/null || true
      git add -A >/dev/null 2>&1
      git write-tree >"$TMP/conflicttree"
    fi
  )
  if [ -s "$TMP/result" ]; then
    NEW=$(cat "$TMP/result")
    # The objects of the merge commit go back into the project's repository.
    git --git-dir="$TMP/w/.git" push -q "$R" "$NEW:refs/serverboy/merge-tmp" >/dev/null 2>&1
    g update-ref -d refs/serverboy/merge-tmp
    checklinks "$NEW"
    sync "$W" "$OLD" "$NEW"
    g update-ref "refs/heads/$INTO" "$NEW" "$OLD"
    echo "MERGED $NEW"
    return 0
  fi
  tr '\0' '\n' <"$TMP/conflicts" | sed 's/^/CONFLICT /'
  if [ "${KEEP_CONFLICTS:-}" = 1 ]; then
    local T; T=$(cat "$TMP/conflicttree")
    git --git-dir="$TMP/w/.git" push -q "$R" "$(echo "conflicts" | git --git-dir="$TMP/w/.git" commit-tree "$T" -p "$OLD"):refs/serverboy/conflict-tmp" >/dev/null 2>&1
    local CT; CT=$(g rev-parse refs/serverboy/conflict-tmp)
    g update-ref -d refs/serverboy/conflict-tmp
    sync "$W" "$OLD" "$CT"
    echo "MERGING $SRC"
    return 0
  fi
  exit 3
}

cmd=${1:-}; shift || true
case "$cmd" in
  init)  # init <folder> <message>   (repository + main from the main website's folder)
    lock
    command -v git >/dev/null || { (apt-get install -y -q git || (apt-get update -q && apt-get install -y -q git)) >/dev/null 2>&1 || die "git could not be installed"; }
    [ -d "$R" ] || git init -q --bare "$R"
    chmod 700 "$P"
    g symbolic-ref HEAD refs/heads/main
    mkdir -p "$R/info"; printf '%s\n' "${IGNORE:-node_modules/}" >"$R/info/exclude"
    save main "$1" "$2"
    ;;
  ignore)  # ignore   (IGNORE: the patterns, one per line)
    lock; printf '%s\n' "$IGNORE" >"$R/info/exclude"; echo OK ;;
  branch)  # branch <name> <folder> keep|main <message>
    lock
    NAME=$1 W=$2 MODE=$3
    [ -z "$(tip "$NAME")" ] || die "There is already a branch $NAME"
    MAIN=$(tip main)
    if [ "$MODE" = keep ]; then
      g update-ref "refs/heads/$NAME" "$MAIN"
      save "$NAME" "$W" "$4"
    else
      # Its current files are kept in the history (refs/serverboy/before/<name>), then it gets main.
      g update-ref "refs/heads/$NAME" "$MAIN"
      BEFORE=$( (save "$NAME" "$W" "Files of $NAME before it started from main") | awk '{print $2}')
      g update-ref "refs/serverboy/before/$NAME" "$BEFORE"
      sync "$W" "$BEFORE" "$MAIN"
      g update-ref "refs/heads/$NAME" "$MAIN"
      echo "BRANCHED $MAIN"
    fi
    ;;
  unbranch)  # unbranch <name>   (the website's files stay as they are)
    lock; g update-ref -d "refs/heads/$1"; rm -f "$P/index-$1"; echo OK ;;
  save)  # save <branch> <folder> <message> [<merge commit>]   (CONFLICTS: files that had conflicts)
    lock
    read -r -a CONFLICTS <<<"${CONFLICT_FILES:-}"
    save "$@" ;;
  status)  # status <branch> <folder>
    lock
    B=$1 W=$2 T=$(tip "$1") M=$(tip main)
    export GIT_INDEX_FILE="$P/status-$B"
    g read-tree "$T"
    (cd "$W" && g --work-tree="$W" status --porcelain=v1 -uall --no-renames 2>/dev/null) | sed 's/^/CHANGE /' || true
    rm -f "$GIT_INDEX_FILE"; unset GIT_INDEX_FILE
    echo "TIP $T"
    echo "COUNTS $(g rev-list --left-right --count "$M...$T")"
    ;;
  update)  # update <branch> <folder> <message>   (main into the branch; conflicts stay in the folder)
    lock
    KEEP_CONFLICTS=1 merge "$1" main "$2" "$3" ;;
  merge)  # merge <branch> <main folder> <message>   (the branch into main; conflicts change nothing)
    lock
    merge main "$1" "$2" "$3" ;;
  restore)  # restore <branch> <folder> <commit> <message>   (a new state with that commit's files)
    lock
    who
    OLD=$(tip "$1"); C=$(g rev-parse -q --verify "$3^{commit}") || die "Unknown saved state $3"
    g merge-base --is-ancestor "$C" "$OLD" || die "$3 is not in the history of $1"
    NEW=$(printf '%s\n' "$4" | g commit-tree "$C^{tree}" -p "$OLD")
    sync "$2" "$OLD" "$NEW"
    g update-ref "refs/heads/$1" "$NEW" "$OLD"
    echo "RESTORED $NEW" ;;
  log)  # log <branch> [count]
    g log --topo-order --format='%H%x09%an%x09%aI%x09%P%x09%s' -n "${2:-50}" "refs/heads/$1" -- 2>/dev/null || true ;;
  diff)  # diff <base> <head>   (what head brings, from where they split; base/head: branch or commit)
    A=$(g rev-parse -q --verify "refs/heads/$1^{commit}" || g rev-parse -q --verify "$1^{commit}")
    Bh=$(g rev-parse -q --verify "refs/heads/$2^{commit}" || g rev-parse -q --verify "$2^{commit}")
    BASE=$(g merge-base "$A" "$Bh" || echo "$A")
    echo "RANGE $BASE $Bh"
    g diff --no-renames --numstat "$BASE" "$Bh" | sed 's/^/STAT /'
    echo "PATCH"
    g diff --no-renames --no-color -U3 "$BASE" "$Bh" | head -c "${MAXBYTES:-400000}" ;;
  *) die "unknown command $cmd" ;;
esac
