// A release's notes, as GitHub shows them: docs/releases/<tag>.md, written by hand for the people who use
// acp-chat, its images (docs/releases/images/, linked relatively so they show in the repository too) linked
// at `ref` so they show on the release page, then how to install it.
//   node tools/release-notes.ts <tag> [ref]      ref: where the images are (default: the tag itself)
// Fails when the notes are missing: a release is not made without them (.github/workflows/release.yml).

import { readFileSync } from "node:fs";

const REPO = "sigmaSd/acp-chat";
const SITE = "https://sigmasd.github.io/acp-chat/";

export function releaseNotes(markdown: string, tag: string, ref: string): string {
  const raw = `https://raw.githubusercontent.com/${REPO}/${ref}/docs/releases/images/`;
  return `${markdown.trim().replace(/\]\(images\//g, `](${raw}`)}

---

**Install:** \`npm install https://github.com/${REPO}/releases/download/${tag}/sigmasd-acp-chat-${tag.replace(/^v/, "")}.tgz\` (the package attached below) · how to use it: ${SITE}
`;
}

if (import.meta.main) {
  const [tag, ref = tag] = process.argv.slice(2);
  if (!tag) {
    console.error("usage: node tools/release-notes.ts <tag> [ref]");
    process.exit(1);
  }
  let markdown: string;
  try {
    markdown = readFileSync(new URL(`../docs/releases/${tag}.md`, import.meta.url), "utf8");
  } catch {
    console.error(`no release notes for ${tag}: write docs/releases/${tag}.md first`);
    process.exit(1);
  }
  process.stdout.write(releaseNotes(markdown, tag, ref));
}
