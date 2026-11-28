import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCli } from "../dist/app/index.js";

test("Step 4 CLI error handling: rejects missing args and uninitialized DB cleanly", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "codemap-cli-err-"));
  try {
    const errLogs = [];
    const codeNoCmd = runCli([], { stderr: (s) => errLogs.push(s) });
    assert.equal(codeNoCmd, 1);
    assert.match(errLogs[0], /Usage:/);

    errLogs.length = 0;
    const codeNoDb = runCli(
      ["find", "--project", tempDir, "--query", "foo"],
      { stderr: (s) => errLogs.push(s) },
    );
    assert.equal(codeNoDb, 1);
    assert.match(errLogs[0], /Run the "rebuild" command first/);
    // 确保查询失败不会在磁盘上误创建空数据库
    assert.equal(existsSync(join(tempDir, ".code-map", "graph.sqlite")), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test(
  "Step 4 CLI end-to-end subprocess: rebuild -> find -> subgraph -> source on BizEdu",
  { skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource) },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), "codemap-cli-e2e-"));
    const dbPath = join(tempDir, "graph.sqlite");
    const cliEntry = join(import.meta.dirname, "..", "dist", "app", "index.js");

    const execCliJson = (args) => {
      const stdout = execFileSync(process.execPath, [cliEntry, ...args], {
        encoding: "utf8",
      });
      return JSON.parse(stdout);
    };

    try {
      // 1. rebuild
      const rebuildRes = execCliJson([
        "rebuild",
        "--project",
        bizeduSource,
        "--scip",
        bizeduIndex,
        "--db",
        dbPath,
      ]);
      assert.equal(rebuildRes.stats.methods, 302);
      assert.equal(rebuildRes.stats.implEdges, 20);
      assert.equal(rebuildRes.skippedMissingFiles.length, 4);

      // 2. find
      const findRes = execCliJson([
        "find",
        "--project",
        bizeduSource,
        "--db",
        dbPath,
        "--query",
        "/mobile/home",
      ]);
      assert.equal(findRes.length, 1);
      assert.equal(findRes[0].name, "mobileHome");

      // 3. subgraph
      const subRes = execCliJson([
        "subgraph",
        "--project",
        bizeduSource,
        "--db",
        dbPath,
        "--method",
        "CmsPortalController#mobileHome",
        "--depth",
        "4",
      ]);
      assert.equal(subRes.methods.length, 11);
      assert.equal(subRes.implEdges.length, 4);
      assert.equal(subRes.callEdges.length, 7);

      // 4. source (支持一次传多个 --method)
      const srcRes = execCliJson([
        "source",
        "--project",
        bizeduSource,
        "--db",
        dbPath,
        "--method",
        "CmsPortalController#mobileHome",
        "--method",
        "CmsChannelServiceImpl#tree",
      ]);
      assert.equal(srcRes.length, 2);
      assert.equal(srcRes[0].stale, false);
      assert.equal(srcRes[1].stale, false);
      assert.match(srcRes[0].numberedSource, /116:.*@GetMapping/);
      assert.match(srcRes[1].numberedSource, /31:.*return makeTree\(all\);/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);
