import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { computeMethodDigest } from "../dist/analyzers/java/scip-extractor.js";
import { buildMapData, MethodGraphStore, runCli, writeMapOutput } from "../dist/app/index.js";

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), "codemap-step8-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function explanation(meaning, calls = []) {
  return {
    meaning,
    input: { summary: "接收调用参数" },
    output: { summary: "返回处理结果" },
    steps: [{ text: meaning, tone: "normal", calls }],
  };
}

function makeMethod(filePath, signature, hasBody = true) {
  const name = signature.slice(0, signature.indexOf("(")).split(" ").at(-1);
  return {
    methodId: `scip-java maven demo 1.0 ${filePath.slice("src/main/java/".length, -".java".length)}#${name}().`,
    name,
    filePath,
    range: { startLine: 0, startCol: 0, endLine: 0, endCol: signature.length },
    signature,
    hasBody,
    digest: computeMethodDigest(signature, []),
  };
}

function rebuildStore(store, methods, callEdges = [], implEdges = []) {
  store.rebuildStaticGraph({ methods, callEdges, implEdges, skippedMissingFiles: [] });
}

test("Stage 3 map builder: nested directories, multiple entries, and static calls plus bridges", async (t) => {
  const project = temporaryDirectory(t);
  const store = new MethodGraphStore(":memory:");
  try {
    // 1. 写入 SQLite 底图和缓存。临时项目目录没有源码文件。
    const base = "src/main/java/demo";
    const entry = makeMethod(`${base}/cms/controller/PortalController.java`, "void entryA() {}");
    const banner = makeMethod(`${base}/cms/service/impl/BannerServiceImpl.java`, "void list() {}");
    const wechat = makeMethod(`${base}/cms/service/impl/WechatPayImpl.java`, "void pay() { wechat(); }");
    const alipay = makeMethod(`${base}/cms/service/impl/AlipayImpl.java`, "void pay() { alipay(); }");
    const mapper = makeMethod(`${base}/cms/service/helper/OrderMapper.java`, "void selectOrder();", false);
    const listener = makeMethod(`${base}/mq/CouponListener.java`, "void onMsg() {}");
    const bannerBase = makeMethod(`${base}/cms/service/BannerService.java`, "void list();", false);
    const payBase = makeMethod(`${base}/cms/service/PayStrategy.java`, "void pay();", false);
    const log = makeMethod(`${base}/LogUtil.java`, "void info() {}");
    const included = [entry, banner, wechat, alipay, mapper, listener];
    const callEdges = [bannerBase, mapper, payBase, log].map((target, edgeIndex) => ({
      callerMethodId: entry.methodId, edgeIndex, calleeMethodId: target.methodId,
      line: 0, relLine: 0, startCol: edgeIndex, endCol: edgeIndex + 1,
    }));
    const implEdges = [
      { baseMethodId: bannerBase.methodId, implMethodId: banner.methodId },
      { baseMethodId: payBase.methodId, implMethodId: wechat.methodId },
      { baseMethodId: payBase.methodId, implMethodId: alipay.methodId },
    ];
    rebuildStore(store, [...included, bannerBase, payBase, log], callEdges, implEdges);

    const override = { sourceMethod: "PortalController#entryA", edgeIndex: 2, targetMethods: ["WechatPayImpl#pay"] };
    const bridge = {
      sourceMethod: "PortalController#entryA", sourceStepIndex: 2, targetMethod: listener.methodId,
      tag: " MQ触发 ", label: "消费优惠券消息",
    };
    const spec = {
      title: "门户优惠券",
      subtitle: "两个业务入口",
      methods: [
        ...included.map(({ methodId }) => ({ method: methodId })),
        { method: "PortalController#entryA", entry: true },
        { method: listener.methodId, entry: true },
      ],
      directoryDescriptions: { [`${base}/cms`]: "内容管理", service: "业务服务", [base]: "示例代码" },
      fileDescriptions: { [mapper.filePath]: "订单查询接口" },
      callOverrides: [override],
      bridges: [bridge],
    };

    assert.throws(() => buildMapData(store, project, spec), (err) => {
      assert.match(err.message, /prepare.*save/);
      for (const method of included) assert.ok(err.message.includes(method.methodId));
      return true;
    });
    const entryExplanation = explanation("组织门户首页", callEdges.map(({ edgeIndex }) => ({
      edgeIndex, kind: "conditional", tag: "同步", label: `调用 ${edgeIndex}`,
    })));
    entryExplanation.steps.push({ text: "发布优惠券消息", tone: "normal" });
    for (const method of included) {
      store.saveExplanation(method.digest, JSON.stringify(
        method === entry ? entryExplanation : explanation(`处理 ${method.name}`),
      ));
    }

    // 2. 检查公开数据结构及各类连线的优先级。
    const data = buildMapData(store, project, spec);
    assert.deepEqual(data.meta, { title: spec.title, subtitle: spec.subtitle });
    assert.deepEqual(data.methods.map(({ id }) => id), included.map(({ methodId }) => methodId));
    assert.deepEqual(data.methods.filter((method) => method.defaultExpanded).map(({ id }) => id), [
      entry.methodId, listener.methodId,
    ]);
    assert.deepEqual(data.methods[0], {
      id: entry.methodId,
      fileId: `file:${entry.filePath}`,
      name: entry.name,
      signature: entry.signature,
      meaning: entryExplanation.meaning,
      input: entryExplanation.input,
      output: entryExplanation.output,
      source: { path: entry.filePath, startLine: 1, endLine: 1 },
      defaultExpanded: true,
      steps: [
        { id: `${entry.methodId}::step-1`, text: "组织门户首页", tone: "normal" },
        { id: `${entry.methodId}::step-2`, text: "发布优惠券消息", tone: "normal" },
      ],
    });
    assert.deepEqual(data.directories.map(({ path, parentId }) => [path, parentId]), [
      [base, null],
      [`${base}/cms`, `dir:${base}`],
      [`${base}/cms/controller`, `dir:${base}/cms`],
      [`${base}/cms/service`, `dir:${base}/cms`],
      [`${base}/cms/service/helper`, `dir:${base}/cms/service`],
      [`${base}/cms/service/impl`, `dir:${base}/cms/service`],
      [`${base}/mq`, `dir:${base}`],
    ]);
    assert.equal(data.directories[0].name, base);
    assert.equal(data.directories[0].description, "示例代码");
    assert.equal(data.directories.find(({ name }) => name === "cms").description, "内容管理");
    assert.equal(data.directories.find(({ name }) => name === "service").description, "业务服务");
    assert.deepEqual(data.files.find(({ path }) => path === mapper.filePath), {
      id: `file:${mapper.filePath}`, directoryId: `dir:${base}/cms/service/helper`,
      path: mapper.filePath, name: "OrderMapper.java", description: "订单查询接口",
    });
    assert.deepEqual(data.calls.map(({ targetMethodId }) => targetMethodId), [
      banner.methodId, mapper.methodId, wechat.methodId, listener.methodId,
    ]);
    assert.deepEqual(data.calls[0], {
      id: `call:${entry.methodId}#e0->${banner.methodId}`, sourceMethodId: entry.methodId,
      sourceStepId: data.methods[0].steps[0].id, targetMethodId: banner.methodId,
      kind: "conditional", tag: "同步", label: "调用 0",
    });
    assert.deepEqual(data.calls[3], {
      id: `bridge:0:${entry.methodId}->${listener.methodId}`, sourceMethodId: entry.methodId,
      sourceStepId: data.methods[0].steps[1].id, targetMethodId: listener.methodId,
      kind: "bridge", tag: "MQ触发", label: bridge.label,
    });
    assert.ok(data.calls.every((call) => !("targetSide" in call) && !("lane" in call)));
    const ids = [
      ...data.directories, ...data.files, ...data.methods, ...data.methods.flatMap(({ steps }) => steps),
    ].map(({ id }) => id);
    assert.equal(new Set(ids).size, ids.length);

    const withoutOverride = buildMapData(store, project, { ...spec, callOverrides: [] });
    assert.deepEqual(new Set(withoutOverride.calls.slice(2, 4).map(({ targetMethodId }) => targetMethodId)),
      new Set([wechat.methodId, alipay.methodId]));
    const truncated = buildMapData(store, project, {
      ...spec, callOverrides: [{ ...override, targetMethods: [] }],
      bridges: [{ ...bridge, tag: " " }],
    });
    assert.deepEqual(truncated.calls.map(({ targetMethodId }) => targetMethodId), [
      banner.methodId, mapper.methodId, listener.methodId,
    ]);
    assert.equal(truncated.calls.at(-1).tag, "解耦触发");

    // 3. 检查入口及调用绑定错误，以及可导入的模板输出。
    assert.throws(() => buildMapData(store, project, { ...spec, title: " " }), /title/);
    assert.throws(() => buildMapData(store, project, { ...spec, methods: [] }), /methods/);
    assert.throws(() => buildMapData(store, project, {
      ...spec, methods: [{ method: entry.methodId }],
    }), /entry/);
    assert.throws(() => buildMapData(store, project, {
      ...spec, bridges: [{ ...bridge, sourceStepIndex: 3 }],
    }), /sourceStepIndex/);
    rebuildStore(store, [...included, bannerBase, payBase, log], callEdges.slice(0, -1), implEdges);
    assert.throws(() => buildMapData(store, project, spec), /edgeIndex 3.*prepare.*save/);

    const templateDir = createTemplate(project);
    const output = writeMapOutput(data, join(project, "output"), templateDir);
    assert.deepEqual(output.stats, { directories: 7, files: 6, methods: 6, calls: 4 });
    assert.equal(existsSync(join(output.outputDir, "index.html")), true);
    assert.equal(existsSync(join(output.outputDir, "node_modules")), false);
    assert.equal(existsSync(join(output.outputDir, "dist")), false);
    const { mapData } = await import(pathToFileURL(output.mapDataPath).href);
    assert.deepEqual(mapData, data);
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

test("Stage 3 CLI: prepare, partial save, retry, and both map output modes", async (t) => {
  const project = temporaryDirectory(t);
  const dbPath = join(project, "graph.sqlite");
  const base = "src/main/java/demo";
  const entry = makeMethod(`${base}/order/OrderController.java`, "void submit() {}");
  const service = makeMethod(`${base}/order/OrderService.java`, "void place() {}");
  const store = new MethodGraphStore(dbPath);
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
  const prepare = ["prepare", ...args];
  const first = invokeCli([...prepare, "--method", "OrderController#submit", "--method", service.methodId]);
  assert.deepEqual(first.cached, []);
  assert.deepEqual(first.pending.map(({ methodId }) => methodId), [entry.methodId, service.methodId]);
  const fromStdin = invokeCli([...prepare, "--input", "-"], { stdin: JSON.stringify([entry.methodId]) });
  assert.deepEqual(fromStdin, { cached: [], pending: [first.pending[0]] });

  const save = ["save", ...args, "--input", "-"];
  const submit = { method: entry.methodId, digest: first.pending[0].digest, explanation: explanation("提交订单") };
  const place = { method: service.methodId, digest: first.pending[1].digest, explanation: explanation("创建订单") };
  const partial = invokeCli(save, {
    stdin: JSON.stringify([submit, { ...place, explanation: {} }]), expectedCode: 1,
  });
  assert.equal(partial.saved[0].methodId, entry.methodId);
  assert.equal(partial.failed.length, 1);
  assert.equal(partial.failed[0].methodId, service.methodId);
  assert.match(partial.failed[0].errors.join("\n"), /meaning/);
  const retry = invokeCli(save, { stdin: JSON.stringify([place]) });
  assert.deepEqual(retry.failed, []);
  assert.equal(retry.saved[0].methodId, service.methodId);
  const cached = invokeCli([...prepare, "--method", entry.methodId]);
  assert.deepEqual(cached.pending, []);
  assert.deepEqual(cached.cached[0].explanation, submit.explanation);
  assert.deepEqual(invokeCli([...prepare, "--method", entry.methodId, "--force"]), {
    cached: [], pending: [first.pending[0]],
  });

  const spec = {
    title: "提交订单",
    methods: [{ method: entry.methodId, entry: true }, { method: service.methodId }],
  };
  const specPath = join(project, "map-spec.json");
  writeFileSync(specPath, JSON.stringify(spec));
  const map = invokeCli(["build-map", ...args, "--spec", specPath]);
  assert.equal(map.methods.length, 2);
  assert.deepEqual(map.directories, [
    { id: `dir:${base}`, name: base, path: base, parentId: null },
    { id: `dir:${base}/order`, name: "order", path: `${base}/order`, parentId: `dir:${base}` },
  ]);
  assert.ok(map.files.every(({ directoryId }) => directoryId === `dir:${base}/order`));
  const outputDir = join(project, "output");
  const output = invokeCli(
    ["build-map", ...args, "--spec", "-", "--output", outputDir, "--template", createTemplate(project)],
    { stdin: JSON.stringify(spec) },
  );
  assert.deepEqual(output, {
    outputDir, mapDataPath: join(outputDir, "src", "map-data.js"),
    stats: { directories: 2, files: 2, methods: 2, calls: 0 },
  });
  const { mapData } = await import(pathToFileURL(output.mapDataPath).href);
  assert.deepEqual(mapData, map);
});

const bizeduIndex = process.env.CODE_MAP_BIZEDU_INDEX ?? "D:\\bizedu\\BizEdu-server-codemap-analysis\\index.scip";
const bizeduSource = process.env.CODE_MAP_BIZEDU_SOURCE ?? "D:\\bizedu\\BizEdu-server";

test("Stage 3 BizEdu: rebuild through map export, including interface dispatch and recursion", {
  skip: !existsSync(bizeduIndex) || !existsSync(bizeduSource),
}, async (t) => {
  const temp = temporaryDirectory(t);
  const args = ["--project", bizeduSource, "--db", join(temp, "graph.sqlite")];
  const rebuilt = invokeCli(["rebuild", ...args, "--scip", bizeduIndex]);
  assert.ok(rebuilt.stats.implEdges > 0);
  const [entry] = invokeCli(["find", ...args, "--query", "/mobile/home"]);
  assert.equal(entry.name, "mobileHome");
  const graph = invokeCli(["subgraph", ...args, "--method", entry.methodId, "--depth", "4"]);
  const selected = graph.methods.filter(({ methodId }) => methodId === entry.methodId || methodId.includes("ServiceImpl#"));
  assert.equal(selected.length, 7);
  assert.equal(graph.implEdges.length, 4);
  const { pending, cached } = invokeCli(["prepare", ...args, "--input", "-"], {
    stdin: JSON.stringify(selected.map(({ methodId }) => methodId)),
  });
  assert.deepEqual(cached, []);
  assert.equal(pending.length, 7);
  const saved = invokeCli(["save", ...args, "--input", "-"], {
    stdin: JSON.stringify(pending.map(({ methodId, name, digest, calls }) => ({
      method: methodId,
      digest,
      explanation: explanation(`执行 ${name}`, calls.map(({ edgeIndex, calleeSignature }) => ({
        edgeIndex, kind: "certain", label: calleeSignature,
      }))),
    }))),
  });
  assert.equal(saved.saved.length, 7);
  assert.deepEqual(saved.failed, []);

  const output = invokeCli(["build-map", ...args, "--spec", "-", "--output", join(temp, "output")], {
    stdin: JSON.stringify({
      title: "BizEdu 移动端门户",
      methods: selected.map(({ methodId }) => ({ method: methodId, entry: methodId === entry.methodId })),
    }),
  });
  assert.equal(existsSync(join(output.outputDir, "index.html")), true);
  const { mapData } = await import(pathToFileURL(output.mapDataPath).href);
  assert.equal(mapData.methods.length, 7);
  const entryCalls = mapData.calls.filter(({ sourceMethodId }) => sourceMethodId === entry.methodId);
  assert.equal(entryCalls.length, 4);
  assert.deepEqual(
    new Set(entryCalls.map(({ targetMethodId }) => targetMethodId)),
    new Set(graph.implEdges.map(({ implMethodId }) => implMethodId)),
  );
  const recursive = mapData.methods.find(({ name }) => name === "buildChildren");
  assert.ok(recursive);
  assert.ok(mapData.calls.some(({ sourceMethodId, targetMethodId }) =>
    sourceMethodId === recursive.id && targetMethodId === recursive.id));
});
