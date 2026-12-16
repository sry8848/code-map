import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { computeBlockDigest } from "../dist/graph/block-source.js";
import { buildMapData, BlockGraphStore, runCli, writeMapOutput } from "../dist/app/index.js";

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), "codemap-step8-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function explanation(meaning, calls = [], startLine = 1, endLine = startLine) {
  return {
    meaning,
    input: { summary: "接收调用参数" },
    output: { summary: "返回处理结果" },
    steps: [{ text: meaning, tone: "normal", startLine, endLine, calls }],
  };
}

function makeMethod(filePath, signature, hasBody = true) {
  const name = signature.slice(0, signature.indexOf("(")).split(" ").at(-1);
  const blockId = `scip-java maven demo 1.0 ${filePath.slice("src/main/java/".length, -".java".length)}#${name}().`;
  return {
    kind: "method",
    blockId,
    name,
    filePath,
    ranges: [{ startLine: 0, startCol: 0, endLine: 0, endCol: signature.length }],
    signature,
    hasBody,
    digest: computeBlockDigest(blockId, [signature], []),
  };
}

function rebuildStore(store, methods, callEdges = [], implEdges = []) {
  store.rebuildStaticGraph({ blocks: methods, callEdges, implEdges, skippedMissingFiles: [] });
}

test("Stage 3 map builder: nested directories, multiple entries, and static calls plus bridges", async (t) => {
  const project = temporaryDirectory(t);
  const dbPath = join(project, "graph.sqlite");
  const store = new BlockGraphStore(dbPath);
  try {
    // 1. 写入源码文件、静态底图和解释缓存。
    const base = "src/main/java/demo";
    const entry = makeMethod(`${base}/cms/controller/PortalController.java`, "void entryA() {}");
    const banner = makeMethod(`${base}/cms/service/impl/BannerServiceImpl.java`, "void list() {}");
    const bannerChild = makeMethod(`${base}/cms/service/impl/CachedBannerService.java`, "void list() { super.list(); }");
    const wechat = makeMethod(`${base}/cms/service/impl/WechatPayImpl.java`, "void pay() { wechat(); }");
    const alipay = makeMethod(`${base}/cms/service/impl/AlipayImpl.java`, "void pay() { alipay(); }");
    const mapper = makeMethod(`${base}/cms/service/helper/OrderMapper.java`, "void selectOrder();", false);
    const listener = makeMethod(`${base}/mq/CouponListener.java`, "void onMsg() {}");
    const bannerBase = makeMethod(`${base}/cms/service/BannerService.java`, "void list();", false);
    const bannerExtension = makeMethod(`${base}/cms/service/BannerExtension.java`, "void list();", false);
    const payBase = makeMethod(`${base}/cms/service/PayStrategy.java`, "void pay();", false);
    const log = makeMethod(`${base}/LogUtil.java`, "void info() {}");
    const included = [entry, banner, wechat, alipay, mapper, listener, bannerChild];
    const callEdges = [bannerBase, mapper, payBase, log, mapper, mapper].map((target, edgeIndex) => ({
      callerBlockId: entry.blockId, edgeIndex, calleeBlockId: target.blockId,
      line: 0, rangeIndex: 0, relLine: 0, startCol: edgeIndex, endCol: edgeIndex + 1,
    }));
    const superCall = {
      callerBlockId: bannerChild.blockId, edgeIndex: 0, calleeBlockId: banner.blockId,
      line: 0, rangeIndex: 0, relLine: 0, startCol: 20, endCol: 24,
    };
    const implEdges = [
      { baseMethodId: bannerBase.blockId, implMethodId: bannerExtension.blockId },
      { baseMethodId: bannerExtension.blockId, implMethodId: banner.blockId },
      { baseMethodId: banner.blockId, implMethodId: bannerChild.blockId },
      { baseMethodId: payBase.blockId, implMethodId: wechat.blockId },
      { baseMethodId: payBase.blockId, implMethodId: alipay.blockId },
    ];
    const allBlocks = [...included, bannerBase, bannerExtension, payBase, log];
    entry.digest = computeBlockDigest(entry.blockId, [entry.signature], callEdges);
    bannerChild.digest = computeBlockDigest(bannerChild.blockId, [bannerChild.signature], [superCall]);
    for (const { filePath, signature } of allBlocks) {
      const path = join(project, filePath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, signature);
    }
    rebuildStore(store, allBlocks, [...callEdges, superCall], implEdges);

    const override = { sourceBlockId: entry.blockId, edgeIndex: 2, targetBlockIds: [wechat.blockId, wechat.blockId] };
    const bridge = {
      sourceBlockId: entry.blockId, sourceStepIndex: 2, targetBlockId: listener.blockId,
      tag: "MQ触发", label: "消费优惠券消息",
    };
    const mapperBridge = { ...bridge, sourceStepIndex: 1, targetBlockId: mapper.blockId };
    const wechatBridge = { ...bridge, sourceStepIndex: 1, targetBlockId: wechat.blockId };
    const spec = {
      title: "门户优惠券",
      description: "两个业务入口",
      blocks: [
        ...included.map(({ blockId }) => ({ blockId })),
        { blockId: entry.blockId, entry: true },
        { blockId: listener.blockId, entry: true, defaultExpanded: false },
      ],
      directoryDescriptions: { [`${base}/cms`]: "内容管理", service: "业务服务", [base]: "示例代码", "src/main": "主源码" },
      fileDescriptions: { [mapper.filePath]: "订单查询接口" },
      callOverrides: [override],
      bridges: [mapperBridge, { ...mapperBridge, sourceStepIndex: 2 }, wechatBridge, bridge, bridge],
    };

    assert.deepEqual(buildMapData(store, project, spec).errors, included.map(({ blockId, filePath }) => ({
      blockId, filePath, code: "missing-explanation",
    })));
    const entryExplanation = explanation("组织门户首页", callEdges.slice(0, -1).map(({ edgeIndex }) => ({
      edgeIndex, kind: "conditional", tag: "同步", label: `调用 ${edgeIndex}`,
    })));
    entryExplanation.steps.push({ text: "发布优惠券消息", tone: "normal", startLine: 1, endLine: 1 });
    for (const block of included) {
      const calls = block === bannerChild ? [{ edgeIndex: 0, kind: "certain", label: "调用父类" }] : [];
      store.saveExplanation(block, block === entry ? entryExplanation : explanation(`处理 ${block.name}`, calls));
    }

    // 2. 检查块卡片、目录树及各类连线的优先级。
    const data = buildMapData(store, project, spec);
    assert.deepEqual(data.meta, { title: spec.title, description: spec.description });
    assert.deepEqual(data.blocks.map(({ blockId }) => blockId), included.map(({ blockId }) => blockId));
    assert.deepEqual(data.blocks.filter(({ entry }) => entry).map(({ blockId }) => blockId), [
      entry.blockId, listener.blockId,
    ]);
    assert.deepEqual(data.blocks.filter(({ defaultExpanded }) => defaultExpanded).map(({ blockId }) => blockId), [entry.blockId]);
    assert.deepEqual(data.blocks[0].source, {
      path: entry.filePath, segments: [{ text: entry.signature, range: entry.ranges[0] }],
    });
    assert.deepEqual(data.blocks[0].steps.map(({ startLine, endLine }) => [startLine, endLine]), [[1, 1], [1, 1]]);
    assert.deepEqual(data.directories.map(({ path, parentId }) => [path, parentId]), [
      [".", null],
      ["src", "dir:."],
      ["src/main", "dir:src"],
      ["src/main/java", "dir:src/main"],
      [base, "dir:src/main/java"],
      [`${base}/cms`, `dir:${base}`],
      [`${base}/cms/controller`, `dir:${base}/cms`],
      [`${base}/cms/service`, `dir:${base}/cms`],
      [`${base}/cms/service/helper`, `dir:${base}/cms/service`],
      [`${base}/cms/service/impl`, `dir:${base}/cms/service`],
      [`${base}/mq`, `dir:${base}`],
    ]);
    assert.equal(data.directories.find(({ path }) => path === base).name, "demo");
    assert.equal(data.directories.find(({ path }) => path === base).description, "示例代码");
    assert.equal(data.directories.find(({ path }) => path === "src/main").description, "主源码");
    assert.equal(data.directories.find(({ name }) => name === "cms").description, "内容管理");
    assert.equal(data.directories.find(({ name }) => name === "service").description, "业务服务");
    assert.deepEqual(data.files.find(({ path }) => path === mapper.filePath), {
      id: `file:${mapper.filePath}`, directoryId: `dir:${base}/cms/service/helper`,
      path: mapper.filePath, name: "OrderMapper.java", description: "订单查询接口",
    });
    assert.deepEqual(data.calls.map(({ target }) => target.blockId), [
      banner.blockId, mapper.blockId, wechat.blockId, mapper.blockId, banner.blockId, mapper.blockId, listener.blockId,
    ]);
    assert.equal(data.calls[0].callSite.edgeIndex, 0);
    assert.equal(data.calls[0].sourceStepId, data.blocks[0].steps[0].id);
    assert.deepEqual(data.calls.filter(({ target, callSite }) => target.blockId === mapper.blockId && callSite)
      .map(({ callSite }) => callSite.edgeIndex), [1, 4]);
    assert.equal(data.calls[4].sourceBlockId, bannerChild.blockId);
    assert.equal(data.calls[5].kind, "bridge");
    assert.equal(data.calls[5].sourceStepId, data.blocks[0].steps[1].id);
    assert.equal(data.calls.at(-1).label, bridge.label);
    assert.equal(data.calls.at(-1).sourceStepId, data.blocks[0].steps[1].id);
    assert.equal(new Set(data.calls.map(({ id }) => id)).size, data.calls.length);
    assert.deepEqual(data.warnings, [{
      code: "unbound-call", sourceBlockId: entry.blockId, edgeIndex: 5, calleeBlockId: mapper.blockId, line: 1,
    }]);

    const withoutOverride = buildMapData(store, project, { ...spec, callOverrides: [] });
    assert.deepEqual(withoutOverride.calls[2].target, {
      kind: "interface", blockId: payBase.blockId, name: payBase.name, signature: payBase.signature,
      implementationBlockIds: [alipay.blockId, wechat.blockId],
    });
    assert.ok(!withoutOverride.calls.some(({ target, kind }) => target.blockId === wechat.blockId && kind === "bridge"));
    const truncated = buildMapData(store, project, {
      ...spec, callOverrides: [{ ...override, targetBlockIds: [] }],
    });
    assert.deepEqual(truncated.calls.map(({ target }) => target.blockId), [
      banner.blockId, mapper.blockId, mapper.blockId, banner.blockId, mapper.blockId, wechat.blockId, listener.blockId,
    ]);
    const withoutParent = buildMapData(store, project, {
      ...spec, blocks: spec.blocks.filter(({ blockId }) => blockId !== banner.blockId),
    });
    assert.ok(!withoutParent.calls.some(({ sourceBlockId }) => sourceBlockId === bannerChild.blockId));
    assert.ok(!withoutParent.calls.some(({ callSite }) => callSite?.edgeIndex === 0));

    // 3. 校验地图输入，并列齐多个不能生成的块。
    assert.throws(() => buildMapData(store, project, { ...spec, title: " " }), /title/);
    assert.throws(() => buildMapData(store, project, { ...spec, blocks: [] }), /blocks/);
    assert.throws(() => buildMapData(store, project, {
      ...spec, bridges: [{ ...bridge, sourceStepIndex: 3 }],
    }), /sourceStepIndex/);
    writeFileSync(join(project, banner.filePath), "edited");
    // 旧版本曾将没有行号的步骤直接写入 JSON。
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.prepare("UPDATE blocks SET explanation_json = ? WHERE block_id = ?")
        .run(JSON.stringify({ ...explanation("付款"), steps: [{ text: "付款", tone: "normal" }] }), wechat.blockId);
    } finally {
      legacyDb.close();
    }
    assert.deepEqual(buildMapData(store, project, spec).errors, [
      { blockId: banner.blockId, filePath: banner.filePath, code: "stale-source" },
      {
        blockId: wechat.blockId, filePath: wechat.filePath, code: "invalid-explanation",
        details: ["steps[0]: startLine and endLine must both be integers"],
      },
    ]);
    const templateDir = createTemplate(project);
    const output = writeMapOutput(data, join(project, "output"), templateDir);
    assert.deepEqual(output.stats, { directories: 11, files: 7, blocks: 7, calls: 7 });
    assert.equal(existsSync(join(output.outputDir, "index.html")), true);
    assert.equal(existsSync(join(output.outputDir, "node_modules")), false);
    assert.equal(existsSync(join(output.outputDir, "dist")), false);
    const { mapData } = await import(pathToFileURL(output.mapDataPath).href);
    assert.deepEqual(mapData, JSON.parse(JSON.stringify(data)));
  } finally {
    store.close();
  }
});

function createTemplate(dir) {
  const templateDir = join(dir, "template");
  for (const subdir of ["node_modules", "dist"]) {
    const path = join(templateDir, subdir);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "excluded.txt"), "");
  }
  writeFileSync(join(templateDir, "index.html"), "<!doctype html>");
  return templateDir;
}

function invokeCli(args, { stdin, expectedCode = 0 } = {}) {
  const stdout = [];
  const stderr = [];
  const code = runCli(args, { stdin, stdout: (text) => stdout.push(text), stderr: (text) => stderr.push(text) });
  assert.equal(code, expectedCode, stderr.join("\n"));
  assert.deepEqual(stderr, []);
  assert.equal(stdout.length, 1);
  return JSON.parse(stdout[0]);
}

test("Stage 3 CLI: node, partial save, retry, and both map output modes", async (t) => {
  const project = temporaryDirectory(t);
  const dbPath = join(project, "graph.sqlite");
  const base = "src/main/java/demo";
  const entry = makeMethod(`${base}/order/OrderController.java`, "void submit() {}");
  const service = makeMethod(`${base}/order/OrderService.java`, "void place() {}");
  const store = new BlockGraphStore(dbPath);
  try {
    rebuildStore(store, [entry, service]);
  } finally {
    store.close();
  }
  for (const method of [entry, service]) {
    const sourcePath = join(project, method.filePath);
    mkdirSync(dirname(sourcePath), { recursive: true });
    writeFileSync(sourcePath, method.signature);
  }

  const args = ["--project", project, "--db", dbPath];
  const node = ["node", ...args, "--view", "full"];
  const first = invokeCli([...node, "--id", entry.blockId, "--id", service.blockId]);
  assert.deepEqual(first.blocks.map(({ blockId }) => blockId), [entry.blockId, service.blockId]);
  assert.ok(first.blocks.every(({ cached, stale }) => !cached && !stale));
  const fromStdin = invokeCli([...node, "--input", "-"], { stdin: JSON.stringify([entry.blockId]) });
  assert.deepEqual(fromStdin.blocks, [first.blocks[0]]);

  const save = ["savenode", ...args, "--input", "-"];
  const submit = { blockId: entry.blockId, digest: first.blocks[0].digest, explanation: explanation("提交订单") };
  const place = { blockId: service.blockId, digest: first.blocks[1].digest, explanation: explanation("创建订单") };
  const partial = invokeCli(save, {
    stdin: JSON.stringify([submit, { ...place, explanation: {} }]), expectedCode: 1,
  });
  assert.equal(partial.saved[0].blockId, entry.blockId);
  assert.equal(partial.failed.length, 1);
  assert.equal(partial.failed[0].blockId, service.blockId);
  assert.match(partial.failed[0].errors.join("\n"), /meaning/);
  const retry = invokeCli(save, { stdin: JSON.stringify([place]) });
  assert.deepEqual(retry.failed, []);
  assert.equal(retry.saved[0].blockId, service.blockId);
  const cached = invokeCli(["node", ...args, "--view", "cache", "--id", entry.blockId]);
  assert.equal(cached.blocks[0].cached, true);
  assert.deepEqual(cached.blocks[0].explanation, submit.explanation);
  assert.equal(Object.hasOwn(cached.blocks[0], "ranges"), false);

  const spec = {
    title: "提交订单",
    blocks: [{ blockId: entry.blockId, entry: true }, { blockId: service.blockId }],
  };
  const specPath = join(project, "map.json");
  writeFileSync(specPath, JSON.stringify(spec));
  const map = invokeCli(["build", ...args, "--input", specPath]);
  assert.equal(map.blocks.length, 2);
  assert.deepEqual(map.directories, [
    { id: "dir:.", name: ".", path: ".", parentId: null },
    { id: "dir:src", name: "src", path: "src", parentId: "dir:." },
    { id: "dir:src/main", name: "main", path: "src/main", parentId: "dir:src" },
    { id: "dir:src/main/java", name: "java", path: "src/main/java", parentId: "dir:src/main" },
    { id: `dir:${base}`, name: "demo", path: base, parentId: "dir:src/main/java" },
    { id: `dir:${base}/order`, name: "order", path: `${base}/order`, parentId: `dir:${base}` },
  ]);
  assert.ok(map.files.every(({ directoryId }) => directoryId === `dir:${base}/order`));
  const outputDir = join(project, "output");
  const output = invokeCli(
    ["build", ...args, "--input", "-", "--output", outputDir, "--template", createTemplate(project)],
    { stdin: JSON.stringify(spec) },
  );
  assert.deepEqual(output, {
    outputDir, mapDataPath: join(outputDir, "src", "map-data.js"),
    stats: { directories: 6, files: 2, blocks: 2, calls: 0 }, warnings: [],
  });
  const { mapData } = await import(pathToFileURL(output.mapDataPath).href);
  assert.deepEqual(mapData, map);
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test("Stage 3 BizEdu: index through map export, including interface dispatch and recursion", {
  skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource),
}, async (t) => {
  const temp = temporaryDirectory(t);
  const args = ["--project", bizeduSource, "--db", join(temp, "graph.sqlite")];
  const rebuilt = invokeCli(["index", ...args, "--scip", bizeduIndex]);
  assert.ok(rebuilt.stats.implEdges > 0);
  const [entry] = invokeCli(["search", ...args, "--query", "/mobile/home"]).blocks;
  assert.equal(entry.name, "mobileHome");
  const graph = invokeCli(["subgraph", ...args, "--id", entry.blockId, "--direction", "down", "--depth", "4"]);
  const selected = graph.blocks.filter(({ blockId }) => blockId === entry.blockId || blockId.includes("ServiceImpl#"));
  assert.equal(selected.length, 7);
  assert.equal(graph.implEdges.length, 4);
  const { blocks } = invokeCli(["node", ...args, "--input", "-", "--view", "full"], {
    stdin: JSON.stringify(selected.map(({ blockId }) => blockId)),
  });
  assert.ok(blocks.every(({ cached, stale }) => !cached && !stale));
  assert.equal(blocks.length, 7);
  const saved = invokeCli(["savenode", ...args, "--input", "-"], {
    stdin: JSON.stringify(blocks.map(({ blockId, name, digest, calls, ranges }) => ({
      blockId, digest,
      explanation: explanation(`执行 ${name}`, calls.map(({ edgeIndex, calleeBlockId }) => ({
        edgeIndex, kind: "certain", label: calleeBlockId,
      })), ranges[0].startLine + 1),
    }))),
  });
  assert.equal(saved.saved.length, 7);
  assert.deepEqual(saved.failed, []);

  const output = invokeCli(["build", ...args, "--input", "-", "--output", join(temp, "output")], {
    stdin: JSON.stringify({
      title: "BizEdu 移动端门户",
      blocks: selected.map(({ blockId }) => ({ blockId, entry: blockId === entry.blockId })),
    }),
  });
  assert.equal(existsSync(join(output.outputDir, "index.html")), true);
  const { mapData } = await import(pathToFileURL(output.mapDataPath).href);
  assert.equal(mapData.blocks.length, 7);
  const entryCalls = mapData.calls.filter(({ sourceBlockId }) => sourceBlockId === entry.blockId);
  assert.equal(entryCalls.length, 4);
  assert.deepEqual(
    new Set(entryCalls.map(({ target }) => target.blockId)),
    new Set(graph.implEdges.map(({ implMethodId }) => implMethodId)),
  );
  const recursive = mapData.blocks.find(({ name }) => name === "buildChildren");
  assert.ok(recursive);
  assert.ok(mapData.calls.some(({ sourceBlockId, target }) =>
    sourceBlockId === recursive.blockId && target.blockId === recursive.blockId));
});
