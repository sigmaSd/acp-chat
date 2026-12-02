// After `vp pack` (the package's prepack): the element's built file (dist/element.mjs) written into the server's
// code as a string (server.ts BUILT_ELEMENT), so an app that bundles acp-chat into its own files still serves
// the panel: it would otherwise look for element.mjs beside a bundle where it isn't. Fails loudly when the
// marker to replace isn't found exactly once (the build changed how it writes it).

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const element = readFileSync(join(dist, "element.mjs"), "utf8");
const MARK = '"%%acp-chat: the element, embedded by tools/embed-element.ts%%"';

const hits = readdirSync(dist)
  .filter((file) => file.endsWith(".mjs"))
  .flatMap((file) => {
    const code = readFileSync(join(dist, file), "utf8");
    const found = code.split(MARK).length - 1;
    return found ? [{ file, code, found }] : [];
  });
if (hits.length !== 1 || hits[0].found !== 1) {
  console.error(
    `embed-element: the marker ${MARK} found ${hits.map((h) => `${h.found}× in ${h.file}`).join(", ") || "nowhere"} in dist/`,
  );
  process.exit(1);
}
const [{ file, code }] = hits;
writeFileSync(
  join(dist, file),
  code.replace(MARK, () => JSON.stringify(element)),
);
console.log(
  `embed-element: dist/element.mjs (${element.length.toLocaleString()} characters) into dist/${file}`,
);
