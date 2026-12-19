#!/usr/bin/env bash
# Optional dependencies are staged outside Gador. Never install into a live tree.
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd -P)
target=${1:?Specify a new absolute staging directory}
[[ "$target" == /* && ! -e "$target" && ! -L "$target" ]] || { echo "Use a new absolute directory" >&2; exit 2; }
mkdir "$target"
mkdir "$target/singlefile"
cp "$here"/package{,-lock}.json "$target/singlefile/"
(
  cd "$target/singlefile"
  npm ci --ignore-scripts --no-fund --no-audit
  node_modules/.bin/esbuild node_modules/single-file-core/single-file.js \
    --format=iife --global-name=singlefile --bundle --platform=browser \
    --minify --legal-comments=inline --outfile=singlefile.js
  echo "bdbddb5a7453334706dfb3771ceb8b68258cbef71fb98c48d2d6531376226661  singlefile.js" | sha256sum -c -
  cp node_modules/single-file-core/LICENSE SINGLEFILE-LICENSE
)
uv venv --relocatable --no-python-downloads --python 3.13 "$target/trafilatura"
uv pip install --python "$target/trafilatura/bin/python" --require-hashes --only-binary :all: -r "$here/trafilatura.lock"
"$target/trafilatura/bin/python" -I -B -c 'import trafilatura; assert trafilatura.__version__ == "2.4.0"'
cp "$here/trafilatura.lock" "$target/"
echo "Optional web tools ready in $target"
