import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const root = new URL("../", import.meta.url);
const { version } = JSON.parse(
  await readFile(new URL("package.json", root), "utf8"),
);
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid version");
const stage = await mkdtemp(join(tmpdir(), "ring-onvif-package-"));
const name = `ring-onvif-${version}`;
try {
  for (const item of [
    "dist",
    "public",
    "scripts",
    "package.json",
    "package-lock.json",
    "README.md",
    "LICENSE",
    "UPSTREAM.md",
  ]) {
    await cp(new URL(item, root), join(stage, name, item), { recursive: true });
  }
  await mkdir(new URL("release/", root), { recursive: true });
  const archive = new URL(`release/${name}.tar.gz`, root);
  execFileSync("tar", ["-czf", archive.pathname, "-C", stage, name]);
  console.info(archive.pathname);
} finally {
  await rm(stage, { recursive: true, force: true });
}
