import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ExtractedBlockGraph } from "../contracts/block-graph.js";
import { extractJavaGraphs, extractMethodGraph } from "./java/scip-extractor.js";
import { generateJavaScipIndex, type ScipIndexOptions } from "./java/scip-indexer.js";

import { isWithinDirectory, type ExtractOptions } from "./scip.js";
import { extractTypeScriptGraph } from "./typescript/scip-extractor.js";
import { generateTypeScriptScipIndex } from "./typescript/scip-indexer.js";

export type { ExtractOptions, ScipIndexOptions };

/** 当前已接入的语言标识；后续新增语言在此联合类型与字典中扩展。 */
export type SupportedLanguage = "java" | "typescript";

export type ScipIndexer = (
  projectRoot: string,
  outputScipPath: string,
  options?: ScipIndexOptions,
) => void;

export type MethodGraphExtractor = (
  scipBytes: Uint8Array,
  projectRoot: string,
  options?: ExtractOptions,
) => ExtractedBlockGraph;

export interface LanguageAnalyzer {
  readonly indexScip: ScipIndexer;
  readonly extractGraph: MethodGraphExtractor;
}

const LANGUAGE_ANALYZERS: Record<SupportedLanguage, LanguageAnalyzer> = {
  java: {
    indexScip: generateJavaScipIndex,
    extractGraph: extractMethodGraph,
  },
  typescript: {
    indexScip: (projectRoot, outputPath) => generateTypeScriptScipIndex(projectRoot, outputPath),
    extractGraph: extractTypeScriptGraph,
  },
};

export function isSupportedLanguage(lang: string): lang is SupportedLanguage {
  return Object.hasOwn(LANGUAGE_ANALYZERS, lang);
}

export function getLanguageAnalyzer(lang: string): LanguageAnalyzer {
  if (!isSupportedLanguage(lang)) {
    throw unsupportedLanguage(lang);
  }
  return LANGUAGE_ANALYZERS[lang];
}

/** 报告用户选择的语言和可用的语言标识。 */
function unsupportedLanguage(language: string): Error {
  return new Error(`Unsupported language "${language}". Supported languages: ${Object.keys(LANGUAGE_ANALYZERS).join(", ")}`);
}

/** 返回项目默认的本地 SCIP 索引文件路径：<projectRoot>/.code-map/index.scip */
export function resolveDefaultScipPath(projectRoot: string): string {
  return join(projectRoot, ".code-map", "index.scip");
}

/** 按指定语言调用对应 SCIP 索引器，从项目源码生成二进制 `index.scip`。 */
export function generateScipIndex(
  language: SupportedLanguage,
  projectRoot: string,
  outputScipPath: string = resolveDefaultScipPath(projectRoot),
  options?: ScipIndexOptions,
): string {
  getLanguageAnalyzer(language).indexScip(projectRoot, outputScipPath, options);
  return outputScipPath;
}

interface SelectedModule {
  language: SupportedLanguage;
  moduleRoot: string;
  path: string;
}

/** 读取并验证 AI 显式选择的语言和项目相对模块路径。 */
function parseModules(projectRoot: string, selections: string[]): SelectedModule[] {
  const modules = new Map<string, SelectedModule>();
  const realRoot = realpathSync(projectRoot);

  // 1. 验证模块都属于项目，不依赖自动目录扫描。
  for (const selection of selections) {
    const separator = selection.indexOf(":");
    const language = selection.slice(0, separator);
    const path = selection.slice(separator + 1);
    if (separator < 1 || !path || isAbsolute(path)) {
      throw new Error(`Invalid --module "${selection}". Expected <language>:<relative-directory>.`);
    }
    if (!isSupportedLanguage(language)) throw unsupportedLanguage(language);
    const moduleRoot = resolve(projectRoot, path);
    if (!isWithinDirectory(projectRoot, moduleRoot) || !statSync(moduleRoot, { throwIfNoEntry: false })?.isDirectory() ||
        !isWithinDirectory(realRoot, realpathSync(moduleRoot))) {
      throw new Error(`Module "${selection}" is missing or outside project "${projectRoot}".`);
    }
    const normalizedPath = relative(projectRoot, moduleRoot).replaceAll("\\", "/") || ".";
    const key = `${language}:${process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath}`;
    if (!modules.has(key)) {
      modules.set(key, { language, moduleRoot, path: normalizedPath });
    }
  }
  return [...modules.values()];
}

/** 分语言生成 SCIP，并返回一次写库所需的合并图和覆盖范围。 */
export function indexSelectedModules(projectRoot: string, selections: string[], options: ExtractOptions) {
  // 1. 先验证所有模块，再分别生成索引。
  const modules = parseModules(projectRoot, selections);
  const outputDir = join(projectRoot, ".code-map");
  const javaModules = modules.filter(({ language }) => language === "java");
  const jsModules = modules.filter(({ language }) => language === "typescript");
  const scipPaths: string[] = [];
  const javaIndexes = javaModules.map(({ moduleRoot }, moduleIndex) => {
    const scipPath = join(outputDir, `index-java-${moduleIndex + 1}.scip`);
    generateJavaScipIndex(moduleRoot, scipPath);
    scipPaths.push(scipPath);
    return { moduleRoot, bytes: readFileSync(scipPath) };
  });

  // 2. JS/TS 共享一次索引运行，模块间导入保留同一组符号。
  const graphs: ExtractedBlockGraph[] = [];
  if (jsModules.length) {
    const scipPath = join(outputDir, "index-typescript.scip");
    const moduleRoots = jsModules.map(({ moduleRoot }) => moduleRoot);
    generateTypeScriptScipIndex(projectRoot, scipPath, moduleRoots);
    scipPaths.push(scipPath);
    graphs.push(extractTypeScriptGraph(readFileSync(scipPath), projectRoot, options, moduleRoots));
  }
  if (javaIndexes.length) graphs.push(extractJavaGraphs(javaIndexes, projectRoot, options));

  // 3. 各语言的块、边都准备完成后，才交给入口一起写入 SQLite。
  const graph: ExtractedBlockGraph = {
    blocks: graphs.flatMap(({ blocks }) => blocks),
    callEdges: graphs.flatMap(({ callEdges }) => callEdges),
    implEdges: graphs.flatMap(({ implEdges }) => implEdges),
    skippedMissingFiles: [...new Set(graphs.flatMap(({ skippedMissingFiles }) => skippedMissingFiles))].sort(),
  };
  return { graph, scipPaths, modules: modules.map(({ language, path }) => ({ language, path })) };
}
