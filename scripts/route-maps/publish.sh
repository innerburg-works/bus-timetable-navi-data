#!/usr/bin/env bash
set -euo pipefail
result=$1
branch=route-maps
remote="https://github.com/$GITHUB_REPOSITORY.git"
storage="$RUNNER_TEMP/published-route-maps"
published=$(gh api "repos/$GITHUB_REPOSITORY/pages/builds/latest" --jq 'select(.status == "built") | .commit')
if [[ "$published" != "$SOURCE" ]]; then
    echo "::notice::A newer Pages version is being published. Keeping the previous route maps."
    exit 0
fi
gh auth setup-git
if git ls-remote --exit-code --heads "$remote" "refs/heads/$branch" >/dev/null; then
    git clone --depth=1 --branch "$branch" --single-branch "$remote" "$storage"
else
    code=$?
    [[ "$code" == 2 ]]
    git init --initial-branch="$branch" "$storage"
    git -C "$storage" remote add origin "$remote"
fi
git -C "$storage" config user.name 'github-actions[bot]'
git -C "$storage" config user.email '41898282+github-actions[bot]@users.noreply.github.com'
for dir in route-map-data route-map-sitemaps; do
    mkdir -p "$storage/$dir"
    rsync -a --delete "$result/$dir/" "$storage/$dir/"
done
cp "$result/report.json" "$storage/report.json"
git -C "$storage" add route-map-data route-map-sitemaps report.json
git -C "$storage" commit --allow-empty -m "Build route maps for $SOURCE"
artifact=$(git -C "$storage" rev-parse HEAD)
jq -n --arg source "$SOURCE" --arg artifact "$artifact" \
    --argjson parts "$(find "$storage/route-map-sitemaps" -type f -name '*.xml.gz' -exec basename {} \; | sort | jq -R . | jq -s .)" \
    '{source:$source,artifact:$artifact,parts:$parts}' > "$storage/current.json"
git -C "$storage" add current.json
git -C "$storage" commit -m "Activate route maps for $SOURCE"
git -C "$storage" push origin "HEAD:refs/heads/$branch"
cat "$result/report.json" >> "$GITHUB_STEP_SUMMARY"
