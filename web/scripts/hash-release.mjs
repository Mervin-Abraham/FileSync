// After the build: list the SHA-256 of every file in the release, so anyone can check that the page
// they are served is the page published for this version (SHA256SUMS.txt).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = fileURLToPath(new URL("../out", import.meta.url));

function* files(dir) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (name !== "SHA256SUMS.txt") yield path;
  }
}

const lines = [];
for (const path of files(OUT)) {
  lines.push(
    `${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${relative(OUT, path).replaceAll("\\", "/")}`,
  );
}
writeFileSync(join(OUT, "SHA256SUMS.txt"), `${lines.join("\n")}\n`);
console.log(`Wrote SHA256SUMS.txt with ${lines.length} files.`);
