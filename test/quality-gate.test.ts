import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ADAPTER = path.resolve("templates/agents/hooks/adapters/claude-code.sh");
const TURN_END = readFileSync(path.resolve("test/fixtures/claude-code/turn-end.json"), "utf8");

/** A throwaway repository with one dirty file and the given gate config. */
function projectWithGate(gate: string, dirtyFile = "a.ts") {
  const dir = mkdtempSync(path.join(tmpdir(), "agentspine-gate-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(path.join(dir, dirtyFile), "export const x = 1;\n");
  mkdirSync(path.join(dir, ".agents"));
  writeFileSync(path.join(dir, ".agents", "quality.toml"), gate);
  return dir;
}

function runGate(dir: string, cwd?: string) {
  const payload = cwd ? JSON.stringify({ ...JSON.parse(TURN_END), cwd }) : TURN_END;
  const result = spawnSync("bash", [ADAPTER, "quality-gate"], {
    input: payload,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  return { status: result.status, stderr: result.stderr };
}

describe("quality gate", () => {
  // Regression: a regex written as a TOML basic string arrived with its backslashes
  // doubled, matched nothing, and the gate reported success while running no checks.
  // A gate that silently passes is the exact failure this project exists to prevent.
  it("runs the configured command when a dirty file matches", () => {
    const dir = projectWithGate("[[gate]]\nfiles = '\\.ts$'\nlint = \"false\"\n");
    expect(runGate(dir).status).toBe(2);
  });

  it("passes when the configured command succeeds", () => {
    const dir = projectWithGate("[[gate]]\nfiles = '\\.ts$'\nlint = \"true\"\n");
    expect(runGate(dir).status).toBe(0);
  });

  it("skips gates whose file pattern matches nothing", () => {
    const dir = projectWithGate("[[gate]]\nfiles = '\\.py$'\nlint = \"false\"\n");
    expect(runGate(dir).status).toBe(0);
  });

  it("restricts a gate to its paths", () => {
    const dir = projectWithGate("[[gate]]\npaths = 'services/'\nfiles = '\\.ts$'\nlint = \"false\"\n");
    expect(runGate(dir).status).toBe(0);
  });

  it("is a no-op when the project has no gate config", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agentspine-nogate-"));
    spawnSync("git", ["init", "-q"], { cwd: dir });
    expect(runGate(dir).status).toBe(0);
  });

  it.each([
    ["a space", "a b.ts"],
    ["a quote", "it's.ts"],
  ])("hands a file name holding %s to the command as one argument", (_label, name) => {
    const dir = projectWithGate("[[gate]]\nfiles = '\\.ts$'\nlint = \"test -f\"\n", name);
    expect(runGate(dir).status).toBe(0);
  });

  it("shows only the tail of a failing lint", () => {
    const dir = projectWithGate("[[gate]]\nfiles = '\\.ts$'\nlint = \"seq 1 100; false\"\n");
    const { status, stderr } = runGate(dir);
    expect(status).toBe(2);
    const lines = stderr.split("\n");
    expect(lines).toContain("61");
    expect(lines).not.toContain("60");
  });

  it("keeps the formatter's output out of the session", () => {
    const dir = projectWithGate("[[gate]]\nfiles = '\\.ts$'\nlint_fix = \"echo formatted\"\n");
    expect(runGate(dir).stderr).not.toContain("formatted");
  });
});

/** A repository whose main checkout is clean and whose worktree, outside it, has a dirty file. */
function repoWithDirtyWorktree() {
  const dir = projectWithGate("[[gate]]\nfiles = '\\.ts$'\nlint = \"false\"\n", "seed.ts");
  const git = (cwd: string, ...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  const worktree = path.join(mkdtempSync(path.join(tmpdir(), "agentspine-gate-wt-")), "w");
  git(dir, "worktree", "add", "-q", "-b", "w", worktree);
  writeFileSync(path.join(worktree, "b.ts"), "export const y = 2;\n");
  return { dir, worktree };
}

/**
 * A session started in the main checkout that works in a worktree used to have the clean main
 * checkout checked, so its own changes never met the gate.
 */
describe("quality gate in a worktree", () => {
  it("checks the worktree the session works in", () => {
    const { dir, worktree } = repoWithDirtyWorktree();
    expect(runGate(dir, worktree).status).toBe(2);
  });

  it("checks the project when the session works in another repository", () => {
    const { dir } = repoWithDirtyWorktree();
    const other = projectWithGate("[[gate]]\nfiles = '\\.ts$'\nlint = \"false\"\n");
    expect(runGate(dir, other).status).toBe(0);
  });

  it("takes its commands from the project, never from the worktree's copy", () => {
    const { dir, worktree } = repoWithDirtyWorktree();
    writeFileSync(path.join(dir, ".agents", "quality.toml"), "[[gate]]\nfiles = '\\.ts$'\nlint = \"true\"\n");
    expect(runGate(dir, worktree).status).toBe(0);
  });
});
