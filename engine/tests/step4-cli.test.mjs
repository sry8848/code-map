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
      ["search", "--project", tempDir, "--query", "foo"],
      { stderr: (s) => errLogs.push(s) },
    );
    assert.equal(codeNoDb, 1);
    assert.match(errLogs[0], /Run the "index" command first/);
    // 确保查询失败不会在磁盘上误创建空数据库
    assert.equal(existsSync(join(tempDir, ".code-map", "blocks.sqlite")), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test(
  "Step 4 CLI end-to-end subprocess: index -> search -> subgraph -> node on BizEdu",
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
      // 1. 写入静态底图。
      const indexed = execCliJson([
        "index",
        "--project",
        bizeduSource,
        "--scip",
        bizeduIndex,
        "--db",
        dbPath,
      ]);
      assert.equal(indexed.mode, "full-replacement");
      assert.equal(indexed.stats.blocks, 302);
      assert.equal(indexed.stats.implEdges, 20);
      assert.equal(indexed.skippedMissingFiles.length, 4);

      // 2. 按入口路由找到完整 ID。
      const searchRes = execCliJson([
        "search",
        "--project",
        bizeduSource,
        "--db",
        dbPath,
        "--query",
        "/mobile/home",
      ]);
      assert.equal(searchRes.blocks.length, 1);
      assert.equal(searchRes.blocks[0].name, "mobileHome");

      // 3. subgraph
      const subRes = execCliJson([
        "subgraph",
        "--project",
        bizeduSource,
        "--db",
        dbPath,
        "--id",
        searchRes.blocks[0].blockId,
        "--direction", "down",
        "--depth",
        "4",
      ]);
      assert.equal(subRes.blocks.length, 11);
      assert.equal(subRes.implEdges.length, 4);
      assert.equal(subRes.callEdges.length, 7);

      // 4. 使用子图里的完整 ID 批量读取节点。
      const [tree] = subRes.blocks.filter(({ blockId }) => blockId.includes("CmsChannelServiceImpl#tree"));
      const { blocks } = execCliJson([
        "node", "--project", bizeduSource, "--db", dbPath, "--view", "full",
        "--id", searchRes.blocks[0].blockId, "--id", tree.blockId,
      ]);
      assert.equal(blocks.length, 2);
      assert.ok(blocks.every(({ stale }) => !stale));
      assert.equal(blocks[0].ranges[0].startLine, 115);
      assert.equal(blocks[1].calls[0].line, 31);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  },
);
