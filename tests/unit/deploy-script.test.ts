// deploy/deploy.sh, the one thing CI may run on the box, run for real in a temporary folder with
// stand-ins for docker, curl and sleep: a release that does not come up must leave the box on the
// previous tag, whichever way it fails.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const OLD = "sha-1111111";
const NEW = "sha-2222222";
let box: string;

const file = (name: string) => path.join(box, name);
const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");

/** docker notes its tag and arguments; `noPull`, `noUp` and `mute` list the tags that fail to pull, start or answer. */
function deploy(tag: string, fails: { noPull?: string[]; noUp?: string[]; mute?: string[] } = {}) {
  const stub = (name: string, body: string) => writeFileSync(file(`bin/${name}`), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const one = (tags: string[] = []) => ` ${tags.join(" ")} `;
  stub("docker", `
echo "$LANDING_TAG $4" >> "${file("calls")}"
case "$4" in
  pull) [[ "${one(fails.noPull)}" != *" $LANDING_TAG "* ]] ;;
  up) [[ "${one(fails.noUp)}" != *" $LANDING_TAG "* ]] && echo "$LANDING_TAG" > "${file("running")}" ;;
esac`);
  stub("curl", `[[ "${one(fails.mute)}" != *" $(cat "${file("running")}") "* ]]`);
  stub("sleep", "exit 0");
  const r = spawnSync("bash", [file("deploy.sh")], {
    env: { PATH: `${file("bin")}:${process.env.PATH}`, SSH_ORIGINAL_COMMAND: `deploy ${tag}`, SSH_CONNECTION: "203.0.113.1 1 2 3" } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  return { code: r.status, err: r.stderr, tag: read("tag").trim(), running: read("running").trim(), log: read("deploy.log"), calls: read("calls").trim().split("\n") };
}

beforeEach(() => {
  box = mkdtempSync(path.join(tmpdir(), "landing-deploy-"));
  execFileSync("mkdir", [file("bin")]);
  copyFileSync(path.resolve(__dirname, "../../deploy/deploy.sh"), file("deploy.sh"));
  writeFileSync(file("tag"), `${OLD}\n`);
  writeFileSync(file("running"), `${OLD}\n`);
});
afterEach(() => rmSync(box, { recursive: true, force: true }));

describe("deploy.sh", () => {
  it("puts a good release live", () => {
    expect(deploy(NEW)).toMatchObject({ code: 0, tag: NEW, running: NEW, calls: [`${NEW} pull`, `${NEW} up`] });
    expect(read("deploy.log")).toContain(`deploy ${NEW} ok`);
  });

  it("goes back when the container does not even start", () => {
    const r = deploy(NEW, { noUp: [NEW] });
    expect(r).toMatchObject({ code: 1, tag: OLD, running: OLD, calls: [`${NEW} pull`, `${NEW} up`, `${OLD} up`] });
    expect(r.log).toContain(`deploy ${NEW} FAILED, back on ${OLD}`);
  });

  it("goes back when it starts but never answers", () => {
    const r = deploy(NEW, { mute: [NEW] });
    expect(r).toMatchObject({ code: 1, tag: OLD, running: OLD });
    expect(r.log).toContain(`back on ${OLD}`);
  });

  it("says the site is down when the previous release does not come back either", () => {
    for (const fails of [{ noUp: [NEW, OLD] }, { mute: [NEW, OLD] }]) {
      const r = deploy(NEW, fails);
      expect(r).toMatchObject({ code: 1, tag: OLD });
      expect(r.log).toContain("site DOWN");
      expect(r.log).not.toContain("back on");
      expect(r.err).toContain("the site is down");
      rmSync(file("deploy.log"));
    }
  });

  it("changes nothing when the image can't be pulled or the tag is not one", () => {
    expect(deploy(NEW, { noPull: [NEW] })).toMatchObject({ tag: OLD, running: OLD, calls: [`${NEW} pull`] });
    rmSync(file("calls"));
    for (const bad of ["latest", "sha-xyz", "main;id"]) expect(deploy(bad)).toMatchObject({ code: 2, tag: OLD, calls: [""] });
  });
});
