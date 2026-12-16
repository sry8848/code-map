import Prism from 'prismjs';
import 'prismjs/components/prism-clike';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/plugins/line-numbers/prism-line-numbers';
import 'prismjs/themes/prism.css';
import 'prismjs/plugins/line-numbers/prism-line-numbers.css';
import { formatBlockDisplayName } from './block-view.js';

// 关闭 Prism 的页面自动扫描，统一由侧栏在打开源码时按元素高亮。
Prism.manual = true;

/** 文件扩展名到 Prism 语言标识的映射。 */
const LANGUAGE_BY_EXTENSION = {
  java: 'java',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
};

/**
 * 创建并管理画布右侧的全局源码侧栏。
 *
 * @param {HTMLElement} panel 侧栏根元素（位于 Panzoom 画布外）。
 * @param {{ onVisibilityChange?: (isOpen: boolean) => void }} options 生命周期回调。
 * @returns {{ openBlock: (block: object) => void, close: () => void, getActiveBlockId: () => string | null, isOpen: () => boolean }} 侧栏控制器。
 */
export function createSourcePanel(panel, options = {}) {
  // 1. 获取侧栏固定区域节点并绑定关闭按钮。
  const titleElement = panel.querySelector('#source-panel-title');
  const pathElement = panel.querySelector('#source-panel-path');
  const contentElement = panel.querySelector('#source-panel-content');
  const closeButton = panel.querySelector('#source-panel-close');
  /** 当前展示的内部块 ID，关闭时为 null。 */
  let activeBlockId = null;

  closeButton?.addEventListener('click', close);

  /** 打开侧栏并渲染指定内部块的全部源码片段。 */
  function openBlock(block) {
    // 1. 更新头部的文件名、块名与完整项目路径。
    const wasHidden = panel.hidden;
    activeBlockId = block.blockId;
    const fileName = block.source.path.split('/').pop() || block.source.path;
    titleElement.textContent = `${fileName} · ${formatBlockDisplayName(block)}`;
    pathElement.textContent = block.source.path;

    // 2. 先显示侧栏，确保 Prism 行号插件读取到可见元素尺寸。
    panel.hidden = false;
    contentElement.replaceChildren();

    // 3. 按片段顺序渲染源码，多段之间插入省略分隔线。
    const language = detectPrismLanguage(block.source.path);
    const codeElements = [];
    block.source.segments.forEach((segment, index) => {
      if (index > 0) {
        contentElement.append(createSegmentDivider());
      }
      const { pre, code } = createSegmentBlock(segment, language);
      contentElement.append(pre);
      codeElements.push(code);
    });

    // 4. 在元素挂载到 DOM 后执行高亮和行号生成，并将滚动位置归零。
    codeElements.forEach((code) => Prism.highlightElement(code));
    contentElement.scrollTop = 0;
    contentElement.scrollLeft = 0;

    if (wasHidden) options.onVisibilityChange?.(true);
  }

  /** 关闭源码侧栏并清空当前展示状态。 */
  function close() {
    if (panel.hidden && activeBlockId === null) return;
    panel.hidden = true;
    activeBlockId = null;
    contentElement.replaceChildren();
    options.onVisibilityChange?.(false);
  }

  return {
    openBlock,
    close,
    getActiveBlockId: () => activeBlockId,
    isOpen: () => !panel.hidden,
  };
}

/**
 * 为单个源码片段创建带真实起始行号的 pre/code 结构。
 *
 * @param {{ range: { startLine: number, endLine: number, endCol: number }, text: string }} segment 源码片段。
 * @param {string} language Prism 语言名称。
 * @returns {{ pre: HTMLPreElement, code: HTMLElement }} 创建的元素对。
 */
function createSegmentBlock(segment, language) {
  const pre = document.createElement('pre');
  pre.className = 'line-numbers source-segment-pre';
  // 后端 SourceRange 从 0 开始，传给 Prism 的展示行号需加 1。
  pre.dataset.start = String(segment.range.startLine + 1);

  const code = document.createElement('code');
  code.className = `language-${language}`;
  code.textContent = normalizeSegmentText(segment);
  pre.append(code);
  return { pre, code };
}

/**
 * 去掉左闭右开范围末尾多出的单个换行，避免行号插件多画一行空白编号。
 *
 * @param {{ range: { startLine: number, endLine: number, endCol: number }, text: string }} segment 源码片段。
 * @returns {string} 适合直接渲染的源码文本。
 */
function normalizeSegmentText(segment) {
  const { range, text } = segment;
  if (range.endCol === 0 && range.endLine > range.startLine) {
    return text.replace(/\r?\n$/, '');
  }
  return text;
}

/**
 * 创建不连续源码片段之间的省略分隔条。
 *
 * @returns {HTMLDivElement} 分隔元素。
 */
function createSegmentDivider() {
  const divider = document.createElement('div');
  divider.className = 'source-segment-divider';
  divider.setAttribute('aria-label', '省略中间其他源码');
  divider.textContent = '···';
  return divider;
}

/**
 * 根据源码路径后缀识别 Prism 语法高亮语言。
 *
 * @param {string} filePath 相对文件路径。
 * @returns {string} Prism 语言标识，未命中时回退为 none。
 */
function detectPrismLanguage(filePath) {
  const extension = filePath.split('.').pop()?.toLowerCase() ?? '';
  return LANGUAGE_BY_EXTENSION[extension] ?? 'none';
}
