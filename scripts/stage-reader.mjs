import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifiedSources } from "../clients/mcp-server/article.mjs";

// Chromium's vendored sources remain unmodified and outside clients/.
// Validate the complete input before replacing any output.
export function stageReader(source, bundle) {
  const input = verifiedSources(source);
  const licenses = process.env.GADOR_SPDX_DIR || "/usr/share/licenses/spdx";
  for (const name of ["Apache-2.0.txt", "MPL-2.0.txt"])
    input.set(name, fs.readFileSync(path.join(licenses, name)));
  input.set("LICENSE.md", fs.readFileSync(path.join(source, "LICENSE.md")));
  input.set("package.json", Buffer.from('{"type":"commonjs"}\n'));
  input.set(
    "SOURCE.txt",
    Buffer.from(
      "Mozilla Readability 0.6.0 (Apache-2.0), JSDOMParser.js (MPL-2.0)\nhttps://github.com/mozilla/readability/tree/d7949dc47dd9ed9ee1d3b34ffdcf3bce28cde435\n",
    ),
  );
  const target = path.resolve(bundle, "lib/gador-readability");
  fs.mkdirSync(target, { recursive: true });
  for (const [name, data] of input) {
    const tmp = path.join(target, "." + name + "." + process.pid);
    fs.writeFileSync(tmp, data, { flag: "wx" });
    fs.renameSync(tmp, path.join(target, name));
  }
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  stageReader(process.argv[2], process.argv[3]);
}
