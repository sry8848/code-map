import { join } from "node:path";
import type { ExtractedMethodGraph } from "../contracts/method-graph.js";
import { extractMethodGraph, type ExtractOptions } from "./java/scip-extractor.js";
import { generateJavaScipIndex, type ScipIndexOptions } from "./java/scip-indexer.js";

export type { ExtractOptions, ScipIndexOptions };

/** 当前已接入的语言标识；后续新增语言在此联合类型与字典中扩展。 */
export type SupportedLanguage = "java";

export type ScipIndexer = (
  projectRoot: string,
  outputScipPath: string,
  options?: ScipIndexOptions,
) => void;

export type MethodGraphExtractor = (
  scipBytes: Uint8Array,
  projectRoot: string,
  options?: ExtractOptions,
) => ExtractedMethodGraph;

export interface LanguageAnalyzer {
  readonly indexScip: ScipIndexer;
  readonly extractGraph: MethodGraphExtractor;
}

const LANGUAGE_ANALYZERS: Record<SupportedLanguage, LanguageAnalyzer> = {
  java: {
    indexScip: generateJavaScipIndex,
    extractGraph: extractMethodGraph,
  },
};

export function isSupportedLanguage(lang: string): lang is SupportedLanguage {
  return Object.hasOwn(LANGUAGE_ANALYZERS, lang);
}

export function getLanguageAnalyzer(lang: string): LanguageAnalyzer {
  if (!isSupportedLanguage(lang)) {
    const supported = Object.keys(LANGUAGE_ANALYZERS).join(", ");
    throw new Error(`Unsupported language "${lang}". Supported languages: ${supported}`);
  }
  return LANGUAGE_ANALYZERS[lang];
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
