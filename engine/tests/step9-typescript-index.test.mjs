import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCli, MethodGraphStore, resolveDefaultDbPath } from "../dist/app/index.js";

test("使用真实 SCIP 合并 TS 和无配置 JS，记录调用及分段位置", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codemap-js ts 中文 "));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. 创建两个模块，JS 通过别名调用 TS 的箭头函数。
  for (const name of ["lib", "api"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  }
  writeFileSync(join(root, "lib", "tsconfig.json"), JSON.stringify({ include: ["*.ts"] }));
  writeFileSync(join(root, "lib", "index.ts"), [
    "export function save(x: string) { return x }",
    "export const call = (x: string) => save(x);",
    "export interface Job { execute(): void }",
    'export class Work implements Job { execute() { call("work") } }',
  ].join("\n"));
  writeFileSync(join(root, "lib", "local.ts"), [
    "import { save } from './index';",
    "export function outer() { const local = () => save('local'); return local() }",
  ].join("\n"));
  const api = join(root, "api", "index.js");
  const apiSource = [
    'import { call as run, save, Work } from "../lib/index";',
    "export { save };",
    'const init = run("init");',
    'export const task = () => run("task");',
    '["foo"].map(save);',
    "task();",
    "new Work().execute();",
  ].join("\n");
  writeFileSync(api, apiSource);

  const args = ["rebuild", "--project", root, "--module", "typescript:lib", "--module", "typescript:api"];
  const stdout = [];
  const stderr = [];
  const io = { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) };
  assert.equal(runCli(args, io), 0, stderr.join("\n"));
  assert.ok(JSON.parse(stdout[0]).stats.blocks);
  assert.equal(existsSync(join(root, "api", "tsconfig.json")), false);

  // 2. 从实际数据库读回块、调用位置和接口实现。
  const store = new MethodGraphStore(resolveDefaultDbPath(root));
  try {
    const lib = store.findMethods("lib/index.ts");
    const js = store.findMethods("api/index.js");
    const [code] = js.filter(({ kind }) => kind === "code");
    assert.equal(js.filter(({ kind }) => kind === "code").length, 1);
    assert.deepEqual(code.ranges.map(({ startLine, endLine }) => [startLine, endLine]), [[2, 2], [4, 6]]);
    assert.equal(lib.some(({ kind }) => kind === "code"), false);
    const task = js.find(({ name }) => name === "task");
    const call = lib.find(({ name }) => name === "call");
    const save = lib.find(({ name }) => name === "save");
    const job = lib.find(({ name, hasBody }) => name === "execute" && !hasBody);
    const work = lib.find(({ name, hasBody }) => name === "execute" && hasBody);
    assert.equal(task.kind, "method");
    assert.equal(call.kind, "method");
    assert.equal(save.kind, "method");
    const targets = (block) => store.getOutgoingCalls(block.blockId).map(({ calleeBlockId }) => calleeBlockId);
    assert.deepEqual(targets(code), [call.blockId, task.blockId, work.blockId]);
    assert.deepEqual(targets(task), [call.blockId]);
    assert.deepEqual(targets(call), [save.blockId]);
    assert.deepEqual(targets(work), [call.blockId]);
    assert.deepEqual(store.getImplementationsOfBase(job.blockId).map(({ implMethodId }) => implMethodId), [work.blockId]);
    const local = store.findMethods("lib/local.ts");
    assert.deepEqual(local.map(({ name }) => name), ["outer"]);
    assert.deepEqual(targets(local[0]), [save.blockId]);
    const taskEdge = store.getOutgoingCalls(code.blockId)[1];
    assert.equal(taskEdge.rangeIndex, 1);
    assert.equal(taskEdge.relLine, 1);

    // 3. 中间的方法增行后，顶层代码仍对应同一个缓存指纹。
    writeFileSync(api, apiSource.replace('() => run("task")', '() =>\n  run("task")'));
    assert.equal(runCli(args, io), 0, stderr.join("\n"));
    const moved = store.getBlockById(code.blockId);
    assert.equal(moved.digest, code.digest);
    assert.equal(moved.ranges[1].startLine, code.ranges[1].startLine + 1);

    assert.equal(runCli([...args, "--module", "typescript:missing"], io), 1);
    assert.match(stderr.at(-1), /missing/);
    assert.deepEqual(store.getBlockById(code.blockId), moved);

    mkdirSync(join(root, "empty"));
    assert.equal(runCli([...args, "--module", "typescript:empty"], io), 1);
    assert.match(stderr.at(-1), /no indexed source files:.*empty/);
    assert.deepEqual(store.getBlockById(code.blockId), moved);

    // 4. 带 jsconfig 的模块也保留配置自己的文件范围。
    writeFileSync(join(root, "api", "ignored.js"), "export function ignored() {}");
    writeFileSync(join(root, "api", "jsconfig.json"), '{"include":["index.js"]}');
    assert.equal(runCli(args, io), 0, stderr.join("\n"));
    assert.equal(store.findMethods("ignored.js").length, 0);
    assert.equal(store.getBlockById(code.blockId).digest, code.digest);
  } finally {
    store.close();
  }
});

test("JS 配置保留默认和继承的源码范围，过滤空模块不覆盖已有库", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codemap-filter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["tests/app/dist", "only-tests"]) mkdirSync(join(root, dir), { recursive: true });
  const config = join(root, "tests/app/jsconfig.json");
  writeFileSync(config, '{"exclude":["dist"]}');
  writeFileSync(join(root, "tests/app/main.js"), "export function main() {}");
  writeFileSync(join(root, "tests/app/extra.js"), "export function extra() {}");
  writeFileSync(join(root, "tests/app/dist/output.js"), "export function output() {}");
  writeFileSync(join(root, "only-tests/main.test.ts"), "export function example() {}");

  const args = ["rebuild", "--project", root, "--module", "typescript:tests/app"];
  const errors = [];
  const io = { stdout: () => {}, stderr: (line) => errors.push(line) };
  assert.equal(runCli(args, io), 0, errors.join("\n"));
  const store = new MethodGraphStore(resolveDefaultDbPath(root));
  try {
    assert.equal(store.findMethods("output").length, 0);
    assert.equal(store.findMethods("extra").length, 1);
    writeFileSync(join(root, "tests/app/base.json"), '{"include":["main.js"]}');
    writeFileSync(config, '{"extends":"./base.json"}');
    assert.equal(runCli(args, io), 0, errors.join("\n"));
    assert.equal(store.findMethods("extra").length, 0);
    const [main] = store.findMethods("main");
    store.saveExplanation(main, { meaning: "入口", steps: [] });

    for (const modules of [["--module", "typescript:only-tests"], [...args.slice(3), "--module", "typescript:only-tests"]]) {
      assert.equal(runCli([...args.slice(0, 3), ...modules], io), 1);
      assert.match(errors.at(-1), /only-tests.*include-tests/s);
      assert.equal(store.getExplanation(main).meaning, "入口");
    }
    assert.equal(existsSync(join(root, "tests/app/tsconfig.json")), false);
  } finally {
    store.close();
  }
});

test("TS 保留重载实现和函数表达式，符号冲突时拒绝覆盖", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codemap-methods-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "entry.ts");
  writeFileSync(path, [
    "export function save(x: string): string;",
    "export function save(x: number): number;",
    "export function save(x: string | number) { return x; }",
    "export abstract class Base { abstract exec(): void; }",
    "export const run = function () { save!(1); (save)(2); };",
    "run();",
    "export class Item { constructor(x: string); constructor(x: number); constructor(x: string | number) {} }",
  ].join("\n"));
  const args = ["rebuild", "--project", root, "--lang", "typescript"];
  const errors = [];
  const io = { stdout: () => {}, stderr: (line) => errors.push(line) };
  assert.equal(runCli(args, io), 0, errors.join("\n"));
  const store = new MethodGraphStore(resolveDefaultDbPath(root));
  try {
    const [save] = store.findMethods("save");
    const [exec] = store.findMethods("exec");
    const [run] = store.findMethods("run");
    assert.equal(save.hasBody, true);
    assert.equal(save.ranges[0].startLine, 2);
    assert.equal(exec.hasBody, false);
    assert.equal(run.kind, "method");
    assert.deepEqual(store.getOutgoingCalls(run.blockId).map((edge) => edge.calleeBlockId), [save.blockId, save.blockId]);
    assert.deepEqual(store.getOutgoingCalls("code:entry.ts").map((edge) => edge.calleeBlockId), [run.blockId]);
    writeFileSync(path, "export class Job {\n  static run() {}\n  run() {}\n}");
    assert.equal(runCli(args, io), 1);
    assert.match(errors.at(-1), /Job#run.*entry\.ts:2.*entry\.ts:3/s);
    assert.deepEqual(store.getBlockById(run.blockId), run);
  } finally {
    store.close();
  }
});
