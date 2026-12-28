/* global __dirname */
const test = require("node:test");
const assert = require("node:assert/strict");
const { cpSync, mkdtempSync, appendFileSync, rmSync } = require("node:fs");
const { join, relative } = require("node:path");
const { tmpdir } = require("node:os");
const { spawnSync } = require("node:child_process");

const ROOT = join(__dirname, "..");

// 仓库所在路径不该影响检查结果：带空格和中文时曾直接崩，含 .git 字样时曾跳过全部文件还显示通过。
for (const parent of ["plain", "带 空格", "x.github.io"]) {
  test(`文档核对：仓库放在「${parent}」下，照样拦得住作废说法`, () => {
    const tmp = mkdtempSync(join(tmpdir(), "tenglu-doc-"));
    try {
      const repo = join(tmp, parent, "tenglu");
      cpSync(ROOT, repo, {
        recursive: true,
        filter: (src) => !/^(node_modules|\.git)(\/|$)/.test(relative(ROOT, src)),
      });
      const run = () => spawnSync(process.execPath, [join(repo, "verify/doc-consistency.mjs")], {
        encoding: "utf8",
        env: { ...process.env, TENGLU_EXTRA_DOCS: "" },
      });
      const clean = run();
      assert.equal(clean.status, 0, clean.stdout + clean.stderr);
      appendFileSync(join(repo, "docs/story.md"), "\nM2 可选\n");
      const stale = run();
      assert.equal(stale.status, 1, stale.stdout + stale.stderr);
      assert.match(stale.stdout, /M2 可选/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}
