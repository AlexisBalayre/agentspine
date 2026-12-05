import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ADAPTER = path.resolve("templates/agents/hooks/adapters/claude-code.sh");
const FIXTURES = path.resolve("test/fixtures/claude-code");

/** Runs the adapter exactly as Claude Code does: payload on stdin, policy name as argv. */
function runAdapter(fixture: string, policy: string) {
  const payload = readFileSync(path.join(FIXTURES, fixture), "utf8");
  const projectDir = mkdtempSync(path.join(tmpdir(), "agentspine-"));

  const result = spawnSync("bash", [ADAPTER, policy], {
    input: payload,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
  });

  return { status: result.status, stderr: result.stderr };
}

describe("claude-code adapter -> git-safety", () => {
  it("blocks a force push with exit 2 and a reason on stderr", () => {
    const { status, stderr } = runAdapter("pre-tool-bash.force-push.json", "git-safety");
    expect(status).toBe(2);
    expect(stderr).toContain("BLOCKED by agentspine git-safety");
  });

  it("allows an ordinary command", () => {
    expect(runAdapter("pre-tool-bash.benign.json", "git-safety").status).toBe(0);
  });

  // A hand-rolled shell JSON extractor mis-reads this and lets the force push through;
  // the embedded quotes, brace and nested "command" key exist to defeat exactly that.
  it("still blocks when the command embeds quotes, braces and a decoy key", () => {
    const { status } = runAdapter("pre-tool-bash.quoted-command.json", "git-safety");
    expect(status).toBe(2);
  });

  it("ignores tools other than Bash", () => {
    expect(runAdapter("pre-tool-read.json", "git-safety").status).toBe(0);
  });
});

describe("claude-code adapter -> quality-gate", () => {
  it("is a no-op at turn-end when the project has no quality.toml", () => {
    expect(runAdapter("turn-end.json", "quality-gate").status).toBe(0);
  });
});

describe("adapter safety", () => {
  it("never blocks because of its own misconfiguration", () => {
    const { status } = runAdapter("pre-tool-bash.force-push.json", "no-such-policy");
    expect(status).toBe(0);
  });
});

/**
 * A worktree is a second checkout of the same repository on its own branch. The hook is handed the
 * repository root as the project dir and the worktree as the session's cwd, so reading the root's
 * branch blocks every commit made from a worktree whenever the root happens to sit on trunk. That
 * is not hypothetical: it blocked the commit that introduced this test.
 */
describe("git-safety across worktrees", () => {
  function repoWithWorktree() {
    const root = mkdtempSync(path.join(tmpdir(), "agentspine-wt-safety-"));
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
    git(root, "init", "-q", "-b", "main");
    writeFileSync(path.join(root, "a.txt"), "x\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const tree = path.join(root, ".worktrees", "feature");
    git(root, "worktree", "add", "-q", tree, "-b", "feat/thing");
    return { root, tree };
  }

  function runFromCwd(projectDir: string, cwd: string, command = ["git", "commit", "-m", "work"].join(" ")) {
    const payload = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      cwd,
      tool_input: { command },
    });
    return spawnSync("bash", [ADAPTER, "git-safety"], {
      input: payload,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    });
  }

  it("allows a commit from a worktree while the root sits on trunk", () => {
    const { root, tree } = repoWithWorktree();
    expect(runFromCwd(root, tree).status).toBe(0);
  });

  it("still blocks a commit made in the root while it is on trunk", () => {
    const { root } = repoWithWorktree();
    const result = runFromCwd(root, root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Branch first");
  });
});

/**
 * Cutting a release means tagging trunk and pushing the tag from it. That publishes a ref pointing
 * at trunk; it does not move trunk. Refusing it sent the v0.1.0 tag on a detour through a worktree.
 */
describe("git-safety and release tags", () => {
  function taggedRepo() {
    const root = mkdtempSync(path.join(tmpdir(), "agentspine-tag-"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(root, "a.txt"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("tag", "-a", "v9.9.9", "-m", "release");
    return root;
  }

  const run = (root: string, command: string) =>
    spawnSync("bash", [ADAPTER, "git-safety"], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        cwd: root,
        tool_input: { command },
      }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    });

  it.each([
    ["an existing tag by name", "git push origin v9.9.9"],
    ["every tag", "git push origin --tags"],
    ["a fully qualified tag ref", "git push origin refs/tags/v9.9.9"],
  ])("allows pushing %s from trunk", (_label, command) => {
    expect(run(taggedRepo(), command).status).toBe(0);
  });

  it.each([
    ["the branch itself", "git push origin main"],
    ["a name that is not a tag", "git push origin v0.0.1"],
    ["a plain push", "git push"],
  ])("still blocks pushing %s from trunk", (_label, command) => {
    expect(run(taggedRepo(), command).status).toBe(2);
  });
});

/**
 * The policy reads the command as text, and text cannot tell running a command from naming one.
 * Every rule used to fire on a commit message, an echo or a heredoc that quoted the very command
 * it forbids, which is routine in a repository whose subject is git hooks: it blocked the commit
 * that documented the release procedure. Splitting the line into the commands a shell would run,
 * honouring quotes, separates the two. It also closes a gap in the other direction, because
 * naming the trunk after a global option was never caught at all.
 */
describe("git-safety tells running a command from naming one", () => {
  // Carries a trailing token, because the trunk rule needs whitespace or end-of-string after the
  // trunk name to engage at all. This is the message the policy refused.
  const PHRASE = ["git", "push", "origin", "main", "--follow-tags"].join(" ");

  function repoOn(branch: "main" | "feat/x") {
    const root = mkdtempSync(path.join(tmpdir(), "agentspine-naming-"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(root, "a.txt"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("tag", "-a", "v1.2.3", "-m", "release");
    if (branch !== "main") git("checkout", "-q", "-b", branch);
    return root;
  }

  const run = (root: string, command: string) =>
    spawnSync("bash", [ADAPTER, "git-safety"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: root, tool_input: { command } }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    });

  it.each([
    ["an echo", `echo "${PHRASE}"`],
    ["a grep pattern", `grep -rn "${PHRASE}" docs/`],
    ["a heredoc", `cat > x.md <<EOF\nto release, run ${PHRASE}\nEOF`],
    ["a sed replacement", `sed -i '' 's|x|${PHRASE}|' CHANGELOG.md`],
    ["a commit message", `git commit -m "blocked by the rule: ${PHRASE}"`],
    ["a multi-line commit message", `git commit -m "first line\n${PHRASE}"`],
  ])("allows %s that only names a forbidden push", (_label, command) => {
    expect(run(repoOn("feat/x"), command).status).toBe(0);
  });

  it.each([
    ["plainly", ["git", "push", "origin", "main"].join(" ")],
    ["with a trailing flag", PHRASE],
    ["through a global option", ["git", "-C", "/some/path", "push", "origin", "main"].join(" ")],
    ["inside a shell runner", `bash -c "${PHRASE}"`],
    ["after another command", `npm test && ${PHRASE}`],
    ["as a refspec's destination", "git push origin HEAD:main"],
    ["as a fully qualified ref", "git push origin refs/heads/main"],
    ["as a partly qualified ref", "git push origin HEAD:heads/main"],
    ["right before a redirect", "git push origin HEAD:main>/dev/null"],
    ["at the end of a subshell", "(cd sub && git push origin HEAD:main)"],
    ["as a qualified destination", "git push origin HEAD:refs/heads/main"],
    ["with an empty source, which deletes it", "git push origin :main"],
    ["as a forced refspec", "git push origin +HEAD:main"],
    ["as a forced name", "git push origin +main"],
  ])("still blocks a push that names the trunk %s", (_label, command) => {
    expect(run(repoOn("feat/x"), command).status).toBe(2);
  });

  it.each([
    ["to its own branch", "git push origin HEAD:feat/x"],
    ["from the trunk to another branch", "git push origin main:feat/x"],
    ["to a tag that shares the trunk's name", "git push origin refs/tags/main"],
    ["to a partly qualified tag that shares the trunk's name", "git push origin tags/main"],
    ["whose name a substitution builds with a plus sign", 'git push origin "v$(date +%Y)"'],
    ["its own branch with its output redirected", "git push origin HEAD:feat/x>/dev/null 2>&1"],
    ["its tags alone", "git push --tags origin"],
    ["its own branch with a push option holding a star", "git push origin feat/x --push-option=ci.skip*"],
  ])("allows a refspec that pushes %s", (_label, command) => {
    expect(run(repoOn("feat/x"), command).status).toBe(0);
  });


  it.each([
    ["every branch", "git push --all origin"],
    ["every branch, by the newer flag", "git push --branches origin"],
    ["a mirror", "git push --mirror origin"],
    ["the matching branches", "git push origin :"],
    ["a glob refspec", "git push origin 'refs/heads/*:refs/heads/*'"],
    ["a forced glob refspec", "git push origin '+refs/heads/*:refs/heads/*'"],
    ["every branch, abbreviated", "git push --al origin"],
    ["every branch, by the newer flag abbreviated", "git push --bra origin"],
    ["a mirror, abbreviated", "git push --mirr origin"],
    ["a mirror, by its shortest prefix", "git push --m origin"],
    ["every branch, at the end of a subshell", "(cd sub && git push --all)"],
    ["the matching branches, at the end of a subshell", "(cd sub && git push origin :)"],
  ])("blocks a push of %s, which reaches the trunk without naming it", (_label, command) => {
    const result = run(repoOn("feat/x"), command);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("every matching branch");
  });

  it("keeps blocking a commit on the trunk even when its message names a push", () => {
    expect(run(repoOn("main"), `git commit -m "blocked by the rule: ${PHRASE}"`).status).toBe(2);
  });

  it("does not mistake a subcommand named in an option for the subcommand itself", () => {
    expect(run(repoOn("main"), "git log --grep=commit").status).toBe(0);
  });
});

/**
 * Reading commands instead of text is only an improvement if it never reads *fewer* of them. The
 * string match this replaced was blunt, but bluntness caught a wrapped command for free: it saw
 * `sudo git push origin main` because it saw the characters. A parser has to be told. Every case
 * here is a real invocation of a forbidden command, and the first six regressed when the parser
 * first landed -- which is what this table exists to stop happening again.
 */
describe("git-safety sees a forbidden command however it is wrapped", () => {
  function repo() {
    const root = mkdtempSync(path.join(tmpdir(), "agentspine-wrapped-"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(root, "a.txt"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("checkout", "-q", "-b", "feat/x");
    return root;
  }

  const run = (command: string) =>
    spawnSync("bash", [ADAPTER, "git-safety"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: repo(), tool_input: { command } }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo() },
    });

  const PUSH = ["git", "push", "origin", "main"].join(" ");

  it.each([
    ["sudo", `sudo ${PUSH}`],
    ["exec", `exec ${PUSH}`],
    ["nohup", `nohup ${PUSH}`],
    ["timeout and its duration", `timeout 5 ${PUSH}`],
    ["command", `command ${PUSH}`],
    ["time", `time ${PUSH}`],
    ["an environment assignment", `GIT_TRACE=1 ${PUSH}`],
  ])("blocks a push to the trunk behind %s", (_label, command) => {
    expect(run(command).status).toBe(2);
  });

  it.each([
    ["a shell runner whose payload starts elsewhere", `bash -c "cd /tmp && ${PUSH}"`],
    ["a single-quoted runner payload", `sh -c '${PUSH}'`],
    ["command substitution", `$(${PUSH})`],
    ["backticks", "`" + PUSH + "`"],
  ])("blocks a push to the trunk inside %s", (_label, command) => {
    expect(run(command).status).toBe(2);
  });

  // `eval` and a wrapper in front of a runner were the second round of this same mistake: the
  // first fix taught the policy about wrappers and about runners, but not about one in front of
  // the other, and dropped `eval` entirely on the way.
  const FORCE = ["git", "push", "-f", "origin", "feat/x"].join(" ");

  it.each([
    ["eval with a double-quoted payload", `eval "${PUSH}"`],
    ["eval with a single-quoted payload", `eval '${FORCE}'`],
    ["eval with a bare payload", `eval ${PUSH}`],
    ["a wrapper in front of a runner", `exec bash -c "${FORCE}"`],
    ["a wrapper in front of a quoted runner", `nohup sh -c '${PUSH}'`],
    ["a wrapper with an argument in front of a runner", `timeout 5 bash -c "${PUSH}"`],
    ["substitution inside a single-quoted runner payload", `bash -c '$(${FORCE})'`],
    ["substitution inside a double-quoted runner payload", `bash -c "$(${FORCE})"`],
  ])("blocks a forbidden command behind %s", (_label, command) => {
    expect(run(command).status).toBe(2);
  });

  it("blocks a force push behind a wrapper", () => {
    expect(run("sudo git push --force origin feat/x").status).toBe(2);
  });

  it("blocks a hard reset behind a wrapper", () => {
    expect(run(["sudo", "git", "reset", "--hard", "HEAD~1"].join(" ")).status).toBe(2);
  });
});

/**
 * A quoted heredoc delimiter makes the body literal: the shell expands nothing in it. Scanning that
 * body for substitutions blocked a config file whose comment named a force push in backticks. An
 * unquoted body still expands its substitutions, and a body fed to a shell is code, so both stay
 * under the rules.
 */
describe("git-safety reads a heredoc body the way the shell does", () => {
  function repo() {
    const root = mkdtempSync(path.join(tmpdir(), "agentspine-heredoc-"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(root, "a.txt"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("checkout", "-q", "-b", "feat/x");
    return root;
  }

  const run = (command: string) => {
    const root = repo();
    return spawnSync("bash", [ADAPTER, "git-safety"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: root, tool_input: { command } }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    });
  };

  const FORCE = ["git", "push", "--force", "origin", "feat/x"].join(" ");
  const TICKED = "`" + FORCE + "`";

  it.each([
    ["a single-quoted delimiter", `cat > c.toml <<'EOF'\n# would allow ${TICKED}\nEOF`],
    ["a double-quoted delimiter", `cat > c.toml <<"EOF"\n# would allow ${TICKED}\nEOF`],
    ["a backslash-quoted delimiter", `cat > c.toml <<\\EOF\n# would allow $(${FORCE})\nEOF`],
    ["a tab-stripping quoted delimiter", `cat > c.toml <<-'EOF'\n\t# would allow ${TICKED}\n\tEOF`],
    ["a quoted heredoc followed by a harmless command", `cat > c.toml <<'EOF'\n${TICKED}\nEOF\nls`],
    ["a commit message written through $(cat <<'EOF')", `git commit -m "$(cat <<'EOF'\nstop ${TICKED}\nEOF\n)"`],
  ])("allows a literal body behind %s", (_label, command) => {
    expect(run(command).status).toBe(0);
  });

  it.each([
    ["an unquoted body, which expands substitutions", `cat > c.toml <<EOF\n# $(${FORCE})\nEOF`],
    ["an unquoted body with backticks", `cat > c.toml <<EOF\n${TICKED}\nEOF`],
    ["a quoted body fed to bash", `bash <<'EOF'\n${FORCE}\nEOF`],
    ["an unquoted body fed to sh", `sh -s <<EOF\n${FORCE}\nEOF`],
    ["a body fed to a wrapped shell", `sudo bash <<'EOF'\n${FORCE}\nEOF`],
    ["a quoted body piped into a shell", `cat <<'EOF' | sh\n${FORCE}\nEOF`],
    ["a quoted body handed to eval", `eval "$(cat <<'EOF'\n${FORCE}\nEOF\n)"`],
    ["a command after the terminator", `cat > c.toml <<'EOF'\ntext\nEOF\n${FORCE}`],
    ["a body that is never terminated", `cat > c.toml <<'EOF'\n${FORCE}`],
    ["a heredoc marker that is only quoted text", `echo "<<'EOF'"\n${FORCE}\nEOF`],
    // Review findings on the first version of this parser, each a real bypass it introduced.
    ["a body fed to a shell behind timeout and its duration", `timeout 30 bash <<'EOF'\n${FORCE}\nEOF`],
    ["a body fed to a shell behind nice and its priority", `nice -n 5 bash <<'EOF'\n${FORCE}\nEOF`],
    ["a body fed to a shell behind stdbuf", `stdbuf -oL sh <<'EOF'\n${FORCE}\nEOF`],
    // Decision 27 accepts this as a cost, and the parser must never be looser than the string
    // match was: a body line that begins with a forbidden command is still read as one.
    ["a quoted body line that begins with a forbidden command", `cat > deploy.sh <<'EOF'\n${FORCE}\nEOF`],
    ["an apostrophe in a body that would otherwise hide the next line", `cat > n.md <<'EOF'\ndon't\n${FORCE}\nEOF`],
  ])("still blocks %s", (_label, command) => {
    expect(run(command).status).toBe(2);
  });
});

/**
 * The trunk rule reads the branch where each git command runs. A `cd` or a `git -C` moves that,
 * and reading the session's own directory instead blocked a commit on a feature branch in another
 * repository, while letting `git -C <trunk checkout> commit` through from a worktree.
 */
describe("git-safety follows cd and -C to the checkout a command runs in", () => {
  function repoWithWorktree() {
    const root = mkdtempSync(path.join(tmpdir(), "agentspine-cd-"));
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
    git(root, "init", "-q", "-b", "main");
    writeFileSync(path.join(root, "a.txt"), "x\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const tree = path.join(root, ".worktrees", "feature");
    git(root, "worktree", "add", "-q", tree, "-b", "feat/thing");
    return { root, tree };
  }

  const run = (cwd: string, command: string) =>
    spawnSync("bash", [ADAPTER, "git-safety"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command } }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
    });

  const COMMIT = ["git", "commit", "-m", "work"].join(" ");
  const PUSH = ["git", "push"].join(" ");

  it("allows a commit after cd into a checkout on a feature branch", () => {
    const { root, tree } = repoWithWorktree();
    expect(run(root, `cd ${tree} && ${COMMIT}`).status).toBe(0);
  });

  it("allows a commit after a relative cd", () => {
    const { root } = repoWithWorktree();
    expect(run(root, `cd .worktrees/feature && ${COMMIT}`).status).toBe(0);
  });

  it("allows git -C pointed at a feature branch", () => {
    const { root, tree } = repoWithWorktree();
    expect(run(root, `git -C ${tree} ${COMMIT.slice(4)}`).status).toBe(0);
  });

  it.each([
    ["cd into the trunk checkout", (r: string) => `cd ${r} && ${COMMIT}`],
    ["git -C at the trunk checkout", (r: string) => `git -C ${r} ${COMMIT.slice(4)}`],
    ["a push after cd into the trunk checkout", (r: string) => `cd ${r}; ${PUSH}`],
    // The word only has to appear in the text for a substring match to stop following the cd.
    ["cd into the trunk checkout with pushd in the message", (r: string) => `cd ${r} && git commit -m "revert pushd change"`],
    ["a cd written into a quoted body before a cd into the trunk checkout", (r: string) => `cat > n.sh <<'EOF'\ncd /tmp\nEOF\ncd ${r} && ${COMMIT}`],
  ])("blocks %s from a feature worktree", (_label, command) => {
    const { root, tree } = repoWithWorktree();
    expect(run(tree, command(root)).status).toBe(2);
  });

  it.each([
    ["a cd inside a subshell", (t: string) => `(cd ${t} && true); ${COMMIT}`],
    ["a cd whose target the hook cannot resolve", () => `cd "$SOMEWHERE" && ${COMMIT}`],
    ["a cd to a directory that does not exist", () => `cd /no/such/dir && ${COMMIT}`],
    ["a cd back to the previous directory", (t: string) => `cd ${t} && cd - && ${COMMIT}`],
    ["a pushd", (t: string) => `pushd ${t} && popd && ${COMMIT}`],
  ])("keeps reading the session's directory after %s", (_label, command) => {
    const { root, tree } = repoWithWorktree();
    expect(run(root, command(tree)).status).toBe(2);
  });
});

/**
 * git-safety runs outside Claude Code's sandbox, and a sandboxed command can write `.env`, so
 * sourcing it ran whatever such a command put there with the user's full access (decision 34).
 */
describe("git-safety reads GIT_TRUNK from .env as data", () => {
  function repoWithEnv(env: string, branch = "develop") {
    const root = mkdtempSync(path.join(tmpdir(), "agentspine-env-"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", branch);
    writeFileSync(path.join(root, "a.txt"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(path.join(root, ".env"), env);
    return root;
  }

  const commit = (root: string) =>
    spawnSync("bash", [ADAPTER, "git-safety"], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        cwd: root,
        tool_input: { command: "git commit -m work" },
      }),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    });

  it.each([
    ["a plain value", "GIT_TRUNK=develop\n"],
    ["an exported, double-quoted value", 'export GIT_TRUNK="develop"\n'],
    ["a single-quoted value and a comment", "GIT_TRUNK='develop' # the trunk\n"],
    ["CRLF line endings, after another key", "API_URL=http://localhost\r\nGIT_TRUNK=develop\r\n"],
    ["the last of two values", "GIT_TRUNK=main\nGIT_TRUNK=develop\n"],
  ])("guards the trunk named by %s", (_label, env) => {
    expect(commit(repoWithEnv(env)).status).toBe(2);
  });

  it("guards main when .env names no trunk", () => {
    expect(commit(repoWithEnv("API_URL=http://localhost\n")).status).toBe(0);
  });

  // The last line makes the policy block, which shows it read the file rather than ending early.
  it("runs nothing written into .env", () => {
    const root = repoWithEnv("");
    const marker = path.join(root, "ran");
    writeFileSync(path.join(root, ".env"), `touch ${marker}\nGIT_TRUNK=$(touch ${marker})\nGIT_TRUNK=develop\n`);
    const { status, stderr } = commit(root);
    expect(existsSync(marker)).toBe(false);
    expect(status).toBe(2);
    expect(stderr).toContain("you are on develop");
  });

  // A policy that ends early turns off every rule, so a .env it cannot read must leave it running.
  // Root reads the file whatever its mode, so there the test could not fail.
  it.skipIf(process.getuid?.() === 0)("keeps guarding main when .env cannot be read", () => {
    const root = repoWithEnv("API_URL=http://localhost\n", "main");
    chmodSync(path.join(root, ".env"), 0o000);
    const { status, stderr } = commit(root);
    expect(status).toBe(2);
    expect(stderr).toContain("you are on main");
  });

  // Claude Code lets the command run when a hook outlasts its timeout, so only a bounded head of
  // .env is read, which a huge sparse file would otherwise turn into seconds.
  it("ignores a GIT_TRUNK line past the first 64 KiB of .env", () => {
    const root = repoWithEnv(`#${"x".repeat(65536)}\nGIT_TRUNK=develop\n`, "main");
    const { status, stderr } = commit(root);
    expect(status).toBe(2);
    expect(stderr).toContain("you are on main");
  });
});
