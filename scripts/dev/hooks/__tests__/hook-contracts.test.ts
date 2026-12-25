import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

// ── Paths (relative to __dirname) ─────────────────────────────────────

const DEV_ROOT = path.resolve(__dirname, "../..");

interface TestEnv {
  mainRepo: string;
  worktree: string;
  branch: string;
}

function runBash(
  script: string,
  cwd: string,
  hookInput?: string
): { exitCode: number; stdout: string; stderr: string } {
  // 清除 git 环境变量，防止外层 git 仓库干扰测试中的临时 repo
  const cleanEnv = { ...(process.env as Record<string, string>) };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("GIT_") && key !== "GIT_EDITOR") {
      delete cleanEnv[key];
    }
  }
  try {
    const stdout = execFileSync("/bin/bash", [script], {
      encoding: "utf-8",
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 15_000,
      env: cleanEnv,
      input: hookInput,
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      exitCode: e.status ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

/** Create an isolated git repo + worktree for testing */
function createTestEnv(name: string): TestEnv {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `hook-test-${name}-`));
  const mainRepo = path.join(base, "main");
  const branch = "cp-03050000-test-branch";

  fs.mkdirSync(mainRepo, { recursive: true });

  execFileSync("git", ["init", mainRepo], { encoding: "utf-8" });
  execFileSync("git", ["-C", mainRepo, "config", "user.email", "test@test.com"], { encoding: "utf-8" });
  execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"], { encoding: "utf-8" });
  fs.writeFileSync(path.join(mainRepo, "README.md"), "init");
  execFileSync("git", ["-C", mainRepo, "add", "."], { encoding: "utf-8" });
  execFileSync("git", ["-C", mainRepo, "-c", "core.hooksPath=/dev/null", "commit", "-m", "init"], { encoding: "utf-8" });

  execFileSync("git", ["-C", mainRepo, "branch", branch], { encoding: "utf-8" });
  const worktree = path.join(base, "wt");
  execFileSync("git", ["-C", mainRepo, "worktree", "add", worktree, branch], { encoding: "utf-8" });

  return { mainRepo, worktree, branch };
}

/** Clean up test environment */
function destroyTestEnv(env: TestEnv): void {
  const base = path.dirname(env.mainRepo);
  try {
    execFileSync("git", ["-C", env.mainRepo, "worktree", "remove", env.worktree, "--force"], {
      encoding: "utf-8",
      stdio: "pipe",
    });
  } catch {
    // ignore
  }
  fs.rmSync(base, { recursive: true, force: true });
}

describe("Worktree 检测契约", () => {
  let env: TestEnv;

  beforeAll(() => { env = createTestEnv("worktree"); });
  afterAll(() => { destroyTestEnv(env); });

  it("worktree 的 git-dir 满足检测条件（含 worktrees 或有 gitdir 文件）", () => {
    const gitDir = execFileSync("git", ["-C", env.worktree, "rev-parse", "--git-dir"], {
      encoding: "utf-8",
    }).trim();

    const hasWorktreesPath = gitDir.includes("worktrees");
    const hasGitdirFile = fs.existsSync(path.join(gitDir, "gitdir"));
    expect(hasWorktreesPath || hasGitdirFile).toBe(true);
  });

  it("主仓库的 git-dir 不满足 worktree 检测条件", () => {
    const gitDir = execFileSync("git", ["-C", env.mainRepo, "rev-parse", "--git-dir"], {
      encoding: "utf-8",
    }).trim();

    expect(gitDir.includes("worktrees")).toBe(false);
    const gitdirPath = path.resolve(env.mainRepo, gitDir, "gitdir");
    expect(fs.existsSync(gitdirPath)).toBe(false);
  });

  it("branch-protect 拒绝主仓库中的 cp-* 分支（非 worktree）", () => {
    const testBranch = "cp-03050001-test-main-repo";
    execFileSync("git", ["-C", env.mainRepo, "branch", testBranch], {
      encoding: "utf-8", stdio: "pipe",
    });
    execFileSync("git", ["-C", env.mainRepo, "checkout", testBranch], {
      encoding: "utf-8", stdio: "pipe",
    });

    const hookPath = path.join(DEV_ROOT, "hooks/branch-protect.sh");
    const input = JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: path.join(env.mainRepo, "test.ts"), content: "// test" },
    });

    const result = runBash(hookPath, env.mainRepo, input);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("worktree");

    // Restore to default branch (main or master depending on git version/config)
    const defaultBranch = execFileSync("git", ["-C", env.mainRepo, "branch", "--list", "main", "master"], {
      encoding: "utf-8", stdio: "pipe",
    }).includes("main") ? "main" : "master";
    execFileSync("git", ["-C", env.mainRepo, "checkout", defaultBranch], {
      encoding: "utf-8", stdio: "pipe",
    });
  });

  it("branch-protect 允许 worktree 中有效的 cp-* 分支", () => {
    fs.writeFileSync(path.join(env.worktree, `.dev-mode.${env.branch}`), "dev\n");

    const hookPath = path.join(DEV_ROOT, "hooks/branch-protect.sh");
    const input = JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: path.join(env.worktree, "src/feature.ts"), content: "export const x = 1;" },
    });

    const result = runBash(hookPath, env.worktree, input);
    expect(result.exitCode).toBe(0);
  });
});

describe("hook-utils 共享函数契约", () => {
  let env: TestEnv;

  beforeAll(() => { env = createTestEnv("utils"); });
  afterAll(() => { destroyTestEnv(env); });

  function runUtilTest(body: string): { exitCode: number; stdout: string; stderr: string } {
    const testScript = path.join(env.worktree, "test-utils.sh");
    const utilsLib = path.join(DEV_ROOT, "lib/hook-utils.sh");
    fs.writeFileSync(testScript, `#!/bin/bash\nsource "${utilsLib}"\n${body}\n`, { mode: 0o755 });
    return runBash(testScript, env.worktree);
  }

  it("clean_number 移除非数字字符", () => {
    const result = runUtilTest('echo "$(clean_number "12abc3")"');
    expect(result.stdout.trim()).toBe("123");
  });

  it("clean_number 空值返回 0", () => {
    const result = runUtilTest('echo "$(clean_number "")"');
    expect(result.stdout.trim()).toBe("0");
  });

  it("get_current_branch 在 worktree 中返回正确分支名", () => {
    const result = runUtilTest('echo "$(get_current_branch)"');
    expect(result.stdout.trim()).toBe(env.branch);
  });

  it("is_protected_branch 正确识别 main/develop", () => {
    const result = runUtilTest(
      'is_protected_branch "main" && echo "YES" || echo "NO"\nis_protected_branch "cp-test" && echo "YES" || echo "NO"'
    );
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toBe("YES");
    expect(lines[1]).toBe("NO");
  });

  it("text_contains_token 检测真实凭据模式", () => {
    const result = runUtilTest(
      'text_contains_token "ghp_abcdefghijklmnopqrstuvwxyz1234567890" && echo "DETECTED" || echo "SAFE"'
    );
    expect(result.stdout.trim()).toBe("DETECTED");
  });

  it("text_contains_token 放行占位符", () => {
    const result = runUtilTest(
      'text_contains_token "ghp_YOUR_example_placeholder_token_here_12345" && echo "DETECTED" || echo "SAFE"'
    );
    expect(result.stdout.trim()).toBe("SAFE");
  });
});
