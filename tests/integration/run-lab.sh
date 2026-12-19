#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
export GADOR_WPT_CASES="${GADOR_WPT_CASES:-$PWD/build/wpt-cases}"
if [[ "${1:-}" == "--prepare" ]]; then
  node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const lock=JSON.parse(fs.readFileSync("tests/integration/wpt-lock.json"));
for(const [name,digest] of Object.entries(lock.files)){
  const output=path.join(process.env.GADOR_WPT_CASES,name);
  const verify=data=>createHash("sha256").update(data).digest("hex")===digest;
  if(fs.existsSync(output) && verify(fs.readFileSync(output))) continue;
  const data=execFileSync("curl",["--proto","=https","-fsSL","--retry","2","--max-time","40",
    "https://raw.githubusercontent.com/web-platform-tests/wpt/"+lock.commit+"/"+name]);
  if(!verify(data)) throw Error("WPT integrity failure: "+name);
  fs.mkdirSync(path.dirname(output),{recursive:true});
  fs.writeFileSync(output,data);
}
NODE
  exit 0
fi
if [[ "${1:-}" == "--mock" ]]; then
  image='ghcr.io/navikt/mock-oauth2-server@sha256:67da92438a93d4a79d5b7104c3bca6c150a12c21d8f5de154269bec741a2d531'
  id=$(docker run --rm -d --cap-drop ALL --security-opt no-new-privileges --memory=512m -p 127.0.0.1::8080 "$image")
  trap 'docker stop -t 3 "$id" >/dev/null || true' EXIT
  addr=$(docker port "$id" 8080/tcp)
  [[ "$addr" =~ ^127\.0\.0\.1:[0-9]+$ ]]
  export GADOR_MOCK_ISSUER="http://$addr/default"
  for i in {1..50}; do
    if curl --noproxy '*' -fs --max-time 1 "$GADOR_MOCK_ISSUER/.well-known/openid-configuration" >/dev/null; then break; fi
    sleep 0.4
  done
  curl --noproxy '*' -fsS --max-time 2 "$GADOR_MOCK_ISSUER/.well-known/openid-configuration" >/dev/null
fi
# Use local Playwright if explicitly provided, then the desktop runtime if available.
desktop_pw="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs"
if [[ -z "${GADOR_PLAYWRIGHT:-}" && -f "$desktop_pw" ]]; then
  export GADOR_PLAYWRIGHT="$desktop_pw"
fi
node tests/integration/browser-lab.mjs
