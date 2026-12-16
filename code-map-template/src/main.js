import Panzoom from '@panzoom/panzoom';
import {
  buildInterfaceRenderCallId,
  renderFile,
  renderNodeHeader,
} from './block-view.js';
import {
  applyCallLineFocus,
  clearCallLines,
  drawCallLines,
} from './call-lines.js';
import { mapData } from './map-data.js';
import { orderSiblingIds } from './route-layout.js';
import { createSourcePanel } from './source-panel.js';
import './styles.css';

const MIN_SCALE = 0.35;
const MAX_SCALE = 2.4;
const ZOOM_STEP = 1.2;
const DRAG_CLICK_THRESHOLD_PX = 5;
const HIGHLIGHT_DURATION_MS = 1400;

/** 画布视口、错误提示栏与源码侧栏根元素。 */
const app = document.querySelector('#app');
const errorPanel = document.querySelector('#error-panel');
const sourcePanelElement = document.querySelector('#source-panel');

/** 基于后端 MapData 建立的只读查询索引。 */
const blockById = new Map(mapData.blocks.map((block) => [block.blockId, block]));
const fileById = new Map(mapData.files.map((file) => [file.id, file]));
const blocksByFileId = groupBy(mapData.blocks, (block) => block.fileId);
const callsBySourceStepId = groupBy(mapData.calls, (call) => call.sourceStepId);
const filesByDirectoryId = groupBy(mapData.files, (file) => file.directoryId);
const directoriesByParentId = groupBy(mapData.directories, (directory) => directory.parentId);

/** 运行期状态：缩放实例、重绘帧、聚焦状态、跳转栈和拖拽判别坐标。 */
const runtimeErrors = { lines: null, panzoom: null };
const navigationStack = [];
let panzoomInstance = null;
let redrawFrame = null;
let lineFocus = null;
let pointerDownPoint = null;
let activeHighlightTimer = null;
let activeHighlightElement = null;

// 1. 初始化页面标题、描述与全局源码侧栏。
document.title = mapData.meta.title;
document.querySelector('#map-title').textContent = mapData.meta.title;
const descriptionElement = document.querySelector('#map-description');
descriptionElement.textContent = mapData.meta.description ?? '';
descriptionElement.hidden = !mapData.meta.description;

const sourcePanel = createSourcePanel(sourcePanelElement, {
  onVisibilityChange: () => {
    syncSourceOpenButtons();
    requestRedraw();
  },
});

// 2. 渲染目录树和 SVG 连线层并挂载到画布。
const canvas = createElement('section', 'panzoom-content');
const callSvg = createCallSvg();
const codeTree = renderCodeTree();
canvas.append(callSvg, codeTree);
app.replaceChildren(canvas);

// 3. 绑定块展开、调用跳转、线聚焦、源码侧栏和画布缩放事件。
bindBlockInteraction();
bindCallNavigation();
bindLineFocusControls();
bindSourcePanelTriggers();
document.addEventListener('keydown', handleEscapeKey);
requestRedraw();
initializePanzoom();

window.addEventListener('resize', requestRedraw);
document.fonts?.ready.then(requestRedraw);

/**
 * 将后端输出的真实目录树压缩后渲染为固定列序的画布结构。
 *
 * @returns {HTMLElement} 根目录 DOM 节点。
 */
function renderCodeTree() {
  // 1. 先按父子关系组装完整树，再压缩无直属文件且无独立说明的连续单子目录。
  const [rawRoot] = directoriesByParentId.get(null) ?? [];
  if (!rawRoot) {
    throw new Error('MapData 缺少根目录节点');
  }
  const compressedRoot = compressDirectoryNode(buildDirectoryNode(rawRoot));

  // 2. 从压缩后的根节点开始递归渲染，并传入内部块渲染上下文。
  const renderContext = {
    blockById,
    fileById,
    callsBySourceStepId,
    onLayoutChange: requestRedraw,
  };
  return renderDirectory(compressedRoot, 0, renderContext);
}

/**
 * 递归构造目录树节点，汇总子树内的内部块 ID 与入口数量。
 *
 * @param {{ id: string, name: string, path: string, description?: string }} directory 原始目录记录。
 * @returns {object} 带统计信息的目录节点。
 */
function buildDirectoryNode(directory) {
  const files = filesByDirectoryId.get(directory.id) ?? [];
  const children = (directoriesByParentId.get(directory.id) ?? []).map(buildDirectoryNode);
  const directBlocks = files.flatMap((file) => blocksByFileId.get(file.id) ?? []);
  return {
    id: directory.id,
    name: directory.name,
    path: directory.path,
    description: directory.description,
    files,
    children,
    blockIds: directBlocks
      .map(({ blockId }) => blockId)
      .concat(children.flatMap((child) => child.blockIds)),
    // 入口统计严格读取 entry 字段，与卡片初始是否展开解耦。
    entryCount: directBlocks.filter(({ entry }) => entry).length
      + children.reduce((count, child) => count + child.entryCount, 0),
  };
}

/**
 * 在不修改原始 MapData 的前提下，合并连续单子目录以减少无效空框。
 *
 * @param {object} node 目录树节点。
 * @returns {object} 压缩后的目录树节点。
 */
function compressDirectoryNode(node) {
  // 1. 自底向上先压缩全部子目录。
  let current = {
    ...node,
    children: node.children.map(compressDirectoryNode),
  };

  // 2. 当前目录既无直属文件、也无独立业务说明、且仅有一个子目录时合并展示。
  while (current.files.length === 0 && current.children.length === 1 && !current.description) {
    const [onlyChild] = current.children;
    const mergedName = current.name === '.' ? onlyChild.name : `${current.name}/${onlyChild.name}`;
    current = {
      ...onlyChild,
      name: mergedName,
    };
  }
  return current;
}

/**
 * 按同层子树间的全部调用方向排列兄弟目录，保持列序稳定不随折叠跳动。
 *
 * @param {Array<object>} children 同层目录节点。
 * @returns {Array<object>} 从左到右排好序的目录节点。
 */
function orderDirectoryChildren(children) {
  if (children.length < 2) return children;

  // 1. 建立每个内部块到所属同层目录的映射，并记录各目录入口数。
  const childById = new Map(children.map((child) => [child.id, child]));
  const childIdByBlockId = new Map();
  const entryCounts = new Map();
  for (const { id, blockIds, entryCount } of children) {
    entryCounts.set(id, entryCount);
    blockIds.forEach((blockId) => childIdByBlockId.set(blockId, id));
  }

  // 2. 将普通调用和多实现接口的全部目标映射为目录间的方向边。
  const edges = [];
  for (const call of mapData.calls) {
    const from = childIdByBlockId.get(call.sourceBlockId);
    if (!from) continue;
    const targetIds = call.target.kind === 'interface'
      ? call.target.implementationBlockIds
      : [call.target.blockId];
    for (const targetBlockId of targetIds) {
      const to = childIdByBlockId.get(targetBlockId);
      if (to && from !== to) edges.push({ from, to });
    }
  }
  return orderSiblingIds([...childById.keys()], edges, entryCounts)
    .map((id) => childById.get(id));
}

/**
 * 递归渲染目录框，并标记承载文件的最内层走线列。
 *
 * @param {object} node 压缩后的目录节点。
 * @param {number} depth 目录深度，0 表示顶层目录。
 * @param {object} renderContext 内部块渲染上下文。
 * @returns {HTMLElement} 目录容器元素。
 */
function renderDirectory(node, depth, renderContext) {
  // 1. 渲染目录头和当前目录下的直属文件。
  const { id, name, description, files, children } = node;
  const isRoot = depth === 0;
  const container = createElement('section', `directory ${isRoot ? 'directory--root' : 'directory--child'}`);
  container.dataset.directoryId = id;
  container.dataset.depth = String(depth);
  if (!isRoot && depth % 2 === 0) container.classList.add('directory--alternate');
  container.append(renderNodeHeader(isRoot ? '顶层目录' : '目录', name, description));

  const fileList = createElement('div', 'file-list');
  files.forEach((file) => {
    fileList.append(renderFile(file, blocksByFileId.get(file.id) ?? [], renderContext));
  });

  // 2. 非根叶子目录直接作为走线列；根框或混合目录通过 directory-children 并排组织列。
  if (children.length === 0 && !isRoot) {
    container.dataset.laneColumn = '';
    container.append(fileList);
    return container;
  }

  const branches = createElement('div', 'directory-children');
  if (files.length > 0) {
    // 单列地图也让文件列与根框分开，给右侧走廊留出独立的测量边界。
    fileList.classList.add('file-column');
    fileList.dataset.laneColumn = '';
    branches.append(fileList);
  }
  for (const child of orderDirectoryChildren(children)) {
    branches.append(renderDirectory(child, depth + 1, renderContext));
  }
  container.append(branches);
  return container;
}

/** 绑定内部块折叠/展开事件，同步清理失效聚焦并触发连线重绘。 */
function bindBlockInteraction() {
  codeTree.querySelectorAll('[data-block-id]').forEach((details) => {
    details.addEventListener('toggle', () => {
      if (!details.open && lineFocus?.blockId === details.dataset.blockId) {
        lineFocus = null;
      }
      requestRedraw();
    });
  });
}

/** 绑定“查看入线 / 查看出线”聚焦切换按钮。 */
function bindLineFocusControls() {
  codeTree.querySelectorAll('[data-focus-block-id]').forEach((button) => {
    button.addEventListener('click', () => {
      const nextFocus = {
        blockId: button.dataset.focusBlockId,
        direction: button.dataset.focusDirection,
      };
      lineFocus = lineFocus?.blockId === nextFocus.blockId
        && lineFocus.direction === nextFocus.direction
        ? null
        : nextFocus;
      const calls = getVisibleCalls();
      updateLineFocusControls(calls);
      applyCallLineFocus(callSvg, lineFocus);
    });
  });
}

/** 绑定卡片底栏的“查看源码”按钮。 */
function bindSourcePanelTriggers() {
  codeTree.querySelectorAll('[data-open-source-block-id]').forEach((button) => {
    button.addEventListener('click', () => {
      const block = blockById.get(button.dataset.openSourceBlockId);
      if (!block) return;
      sourcePanel.openBlock(block);
      syncSourceOpenButtons();
    });
  });
}

/** 同步所有“查看源码”按钮的激活状态。 */
function syncSourceOpenButtons() {
  const activeId = sourcePanel.getActiveBlockId();
  codeTree.querySelectorAll('[data-open-source-block-id]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.openSourceBlockId === activeId));
  });
}

/** 绑定调用名称正向跳转、线身正向跳转以及箭头反向跳转。 */
function bindCallNavigation() {
  // 1. 在捕获阶段记录画布按下位置，避免拖动画布松手时误触 SVG 连线跳转。
  // Panzoom 在子元素 canvas 上会调用 stopPropagation()，必须用捕获阶段才能收到按下事件。
  app.addEventListener('pointerdown', (event) => {
    pointerDownPoint = { x: event.clientX, y: event.clientY };
  }, { capture: true });

  // 2. 点击步骤中的普通调用名或展开后的接口实现名，正向跳转到目标块标题。
  codeTree.querySelectorAll('[data-target-block-id]').forEach((button) => {
    button.addEventListener('click', () => {
      const sourceBlock = button.closest('[data-block-id]');
      const sourceStep = button.closest('[data-step-id]');
      const sourceCall = button.closest('[data-call-id]');
      if (!sourceBlock) return;
      jumpToTargetBlock({
        sourceBlockId: sourceBlock.dataset.blockId,
        sourceStepId: sourceStep?.dataset.stepId ?? null,
        sourceCallId: sourceCall?.dataset.callId ?? null,
        targetBlockId: button.dataset.targetBlockId,
      });
    });
  });

  // 3. 点击 SVG 箭头反向追溯来源步骤，点击线身热区正向跳转到目标块。
  callSvg.addEventListener('click', (event) => {
    const dragged = isDragGesture(event);
    pointerDownPoint = null;
    if (dragged) return;

    const clickedArrow = event.target.closest('[data-call-arrow]');
    if (clickedArrow) {
      const arrow = findNearestArrow(event.clientX, event.clientY) ?? clickedArrow;
      jumpToSourceStep({
        sourceBlockId: arrow.dataset.sourceBlockId,
        sourceStepId: arrow.dataset.sourceStepId,
        sourceCallId: arrow.dataset.callId,
        targetBlockId: arrow.dataset.targetBlockId,
      });
      return;
    }

    const clickedLine = event.target.closest('[data-call-line-hit]');
    if (!clickedLine) return;
    jumpToTargetBlock({
      sourceBlockId: clickedLine.dataset.sourceBlockId,
      sourceStepId: clickedLine.dataset.sourceStepId,
      sourceCallId: clickedLine.dataset.callId,
      targetBlockId: clickedLine.dataset.targetBlockId,
    });
  });
}

/**
 * 正向跳转到目标内部块：记录来源步骤、展开目标并优先定位目标标题。
 *
 * @param {{ sourceBlockId: string, sourceStepId: string | null, sourceCallId: string | null, targetBlockId: string }} jump 跳转上下文。
 */
function jumpToTargetBlock({ sourceBlockId, sourceStepId, sourceCallId, targetBlockId }) {
  const targetBlock = findByData(codeTree, 'blockId', targetBlockId);
  if (!targetBlock) return;

  navigationStack.push({
    returnBlockId: sourceBlockId,
    returnStepId: sourceStepId,
    returnCallId: sourceCallId,
    openedTargetBlockId: targetBlockId,
    openedTargetWasOpen: targetBlock.open,
  });

  targetBlock.open = true;
  requestRedraw();
  const targetHeader = targetBlock.querySelector('[data-block-target]') ?? targetBlock;
  focusElement(targetHeader, targetHeader, targetHeader);
}

/**
 * 反向跳转到来源调用步骤：优先定位到具体调用行并短暂高亮。
 *
 * @param {{ sourceBlockId: string, sourceStepId: string | null, sourceCallId: string | null, targetBlockId: string }} jump 反向追溯上下文。
 */
function jumpToSourceStep({ sourceBlockId, sourceStepId, sourceCallId, targetBlockId }) {
  const sourceBlock = findByData(codeTree, 'blockId', sourceBlockId);
  if (!sourceBlock) return;

  navigationStack.push({
    returnBlockId: targetBlockId,
    returnStepId: null,
    returnCallId: null,
    openedTargetBlockId: null,
    openedTargetWasOpen: null,
  });

  sourceBlock.open = true;
  const anchor = resolveBlockAnchor(sourceBlock, sourceStepId, sourceCallId);
  requestRedraw();
  focusElement(anchor.viewportTarget, anchor.highlightTarget, anchor.focusTarget);
}

/**
 * 处理 Esc 快捷键：优先按导航栈返回上一次阅读位置，栈空时关闭源码侧栏。
 *
 * @param {KeyboardEvent} event 键盘事件。
 */
function handleEscapeKey(event) {
  if (event.key !== 'Escape') return;

  if (navigationStack.length > 0) {
    event.preventDefault();
    const jump = navigationStack.pop();
    const returnBlock = findByData(codeTree, 'blockId', jump.returnBlockId);
    if (!returnBlock) return;

    if (jump.openedTargetBlockId) {
      const openedTarget = findByData(codeTree, 'blockId', jump.openedTargetBlockId);
      returnBlock.open = true;
      if (openedTarget && !jump.openedTargetWasOpen) openedTarget.open = false;
      requestRedraw();
    }

    const anchor = resolveBlockAnchor(returnBlock, jump.returnStepId, jump.returnCallId);
    focusElement(anchor.viewportTarget, anchor.highlightTarget, anchor.focusTarget);
    return;
  }

  if (sourcePanel.isOpen()) {
    event.preventDefault();
    sourcePanel.close();
  }
}

/**
 * 在内部块中定位最具体的返回锚点：优先调用行，其次步骤，最后块标题。
 *
 * @param {HTMLDetailsElement} blockElement 内部块卡片元素。
 * @param {string | null} stepId 步骤 ID。
 * @param {string | null} callId 调用绘制 ID。
 * @returns {{ viewportTarget: Element, highlightTarget: Element, focusTarget: Element }} 视口、高亮和键盘焦点目标。
 */
function resolveBlockAnchor(blockElement, stepId, callId) {
  const header = blockElement.querySelector('[data-block-target]') ?? blockElement;
  const callItem = callId ? findByData(blockElement, 'callId', callId) : null;
  if (callItem) {
    // 若调用行位于折叠的多实现列表内，自动展开该接口列表以显示来源行。
    const interfaceDetails = callItem.closest('[data-interface-call-id]');
    if (interfaceDetails) interfaceDetails.open = true;
    const focusButton = callItem.querySelector('.call-target') ?? header;
    return { viewportTarget: callItem, highlightTarget: callItem, focusTarget: focusButton };
  }

  const stepElement = stepId ? findByData(blockElement, 'stepId', stepId) : null;
  if (stepElement) {
    return { viewportTarget: stepElement, highlightTarget: stepElement, focusTarget: header };
  }

  return { viewportTarget: header, highlightTarget: header, focusTarget: header };
}

/**
 * 等待下一帧布局稳定后，将指定元素平滑移至视口中央并短暂高亮。
 *
 * @param {Element} viewportTarget 需要移入视口中心的元素。
 * @param {Element} highlightTarget 需要高亮闪烁的元素。
 * @param {Element} focusTarget 接收键盘焦点的元素。
 */
function focusElement(viewportTarget, highlightTarget, focusTarget) {
  requestAnimationFrame(() => {
    centerElement(viewportTarget);
    flashHighlight(highlightTarget);
    if (focusTarget instanceof HTMLElement) {
      focusTarget.focus({ preventScroll: true });
    }
  });
}

/** 将目标元素中心移动到当前画布视口中心。 */
function centerElement(target) {
  if (!panzoomInstance) {
    target.scrollIntoView({ block: 'center', inline: 'center' });
    return;
  }
  const targetRect = target.getBoundingClientRect();
  const viewportRect = app.getBoundingClientRect();
  const scale = panzoomInstance.getScale();
  const pan = panzoomInstance.getPan();
  const deltaX = viewportRect.left + viewportRect.width / 2
    - (targetRect.left + targetRect.width / 2);
  const deltaY = viewportRect.top + viewportRect.height / 2
    - (targetRect.top + targetRect.height / 2);
  panzoomInstance.pan(
    pan.x + deltaX / scale,
    pan.y + deltaY / scale,
    { animate: true },
  );
}

/** 为跳转落点添加短暂高亮，帮助用户快速锁定位置。 */
function flashHighlight(element) {
  if (activeHighlightElement) {
    activeHighlightElement.classList.remove('is-jump-highlight');
  }
  if (activeHighlightTimer !== null) {
    clearTimeout(activeHighlightTimer);
  }
  activeHighlightElement = element;
  // 强制重排以确保连续跳转到同一元素时能重新播放高亮动画。
  void element.getBoundingClientRect();
  element.classList.add('is-jump-highlight');
  activeHighlightTimer = setTimeout(() => {
    element.classList.remove('is-jump-highlight');
    activeHighlightElement = null;
    activeHighlightTimer = null;
  }, HIGHLIGHT_DURATION_MS);
}

/** 合并同一帧内的多次重绘请求，重新测量可见调用并刷新 SVG。 */
function requestRedraw() {
  if (redrawFrame !== null) return;
  redrawFrame = requestAnimationFrame(() => {
    redrawFrame = null;
    const expandedBlockIds = getExpandedBlockIds();
    if (expandedBlockIds.size === 0) {
      clearCallLines(callSvg, codeTree);
      lineFocus = null;
      updateLineFocusControls([]);
      runtimeErrors.lines = null;
      renderErrors();
      return;
    }

    const calls = getVisibleCalls(expandedBlockIds);
    updateLineFocusControls(calls);
    try {
      drawCallLines(callSvg, codeTree, calls);
      applyCallLineFocus(callSvg, lineFocus);
      runtimeErrors.lines = null;
    } catch (error) {
      clearCallLines(callSvg, codeTree);
      runtimeErrors.lines = error instanceof Error ? error.message : String(error);
    }
    renderErrors();
  });
}

/**
 * 收集当前已展开内部块与已展开多实现接口对应的单目标绘制连线列表。
 *
 * @param {Set<string> | null} expandedBlockIds 已展开块 ID 集合，省略时现场查询 DOM。
 * @returns {Array<{ id: string, sourceBlockId: string, sourceStepId: string, targetBlockId: string, kind: string, label: string }>} 可见连线列表。
 */
function getVisibleCalls(expandedBlockIds = null) {
  const openBlocks = expandedBlockIds ?? getExpandedBlockIds();
  const openInterfaces = new Set(
    [...codeTree.querySelectorAll('[data-interface-call-id][open]')]
      .map((details) => details.dataset.interfaceCallId),
  );

  // 将普通调用和展开的多实现接口统一扁平化为单起点到单终点的绘制线。
  const visible = [];
  for (const call of mapData.calls) {
    if (!openBlocks.has(call.sourceBlockId)) continue;
    if (call.target.kind === 'block') {
      if (!blockById.has(call.target.blockId)) continue;
      visible.push({
        id: call.id,
        sourceBlockId: call.sourceBlockId,
        sourceStepId: call.sourceStepId,
        targetBlockId: call.target.blockId,
        kind: call.kind,
        label: call.label,
      });
      continue;
    }

    if (!openInterfaces.has(call.id)) continue;
    for (const implBlockId of call.target.implementationBlockIds) {
      if (!blockById.has(implBlockId)) continue;
      visible.push({
        id: buildInterfaceRenderCallId(call.id, implBlockId),
        sourceBlockId: call.sourceBlockId,
        sourceStepId: call.sourceStepId,
        targetBlockId: implBlockId,
        kind: call.kind,
        label: call.label,
      });
    }
  }
  return visible;
}

/** 读取当前处于展开状态的全部内部块 ID。 */
function getExpandedBlockIds() {
  return new Set(
    [...codeTree.querySelectorAll('[data-block-id][open]')]
      .map((details) => details.dataset.blockId),
  );
}

/** 根据当前可见连线刷新各内部块的“查看入线 / 查看出线”可用状态与激活态。 */
function updateLineFocusControls(calls) {
  if (lineFocus) {
    const focusedBlock = findByData(codeTree, 'blockId', lineFocus.blockId);
    const hasFocusedLine = focusedBlock?.open && calls.some((call) => (
      lineFocus.direction === 'incoming'
        ? call.targetBlockId === lineFocus.blockId
        : call.sourceBlockId === lineFocus.blockId
    ));
    if (!hasFocusedLine) lineFocus = null;
  }

  codeTree.querySelectorAll('[data-focus-block-id]').forEach((button) => {
    const blockId = button.dataset.focusBlockId;
    const direction = button.dataset.focusDirection;
    const available = calls.some((call) => (
      direction === 'incoming'
        ? call.targetBlockId === blockId
        : call.sourceBlockId === blockId
    ));
    button.disabled = !available;
    button.setAttribute(
      'aria-pressed',
      String(lineFocus?.blockId === blockId && lineFocus.direction === direction),
    );
  });
}

/** 在多条入线箭头紧凑相邻时，返回离点击坐标最近的箭头热区。 */
function findNearestArrow(clientX, clientY) {
  return [...callSvg.querySelectorAll('[data-call-arrow]')]
    .reduce((nearest, candidate) => {
      const rect = candidate.getBoundingClientRect();
      const distance = Math.hypot(
        clientX - (rect.left + rect.width / 2),
        clientY - (rect.top + rect.height / 2),
      );
      return !nearest || distance < nearest.distance
        ? { element: candidate, distance }
        : nearest;
    }, null)?.element ?? null;
}

/** 判断本次点击是否属于拖动画布操作。 */
function isDragGesture(event) {
  if (!pointerDownPoint) return false;
  return Math.hypot(
    event.clientX - pointerDownPoint.x,
    event.clientY - pointerDownPoint.y,
  ) > DRAG_CLICK_THRESHOLD_PX;
}

/** 初始化 Panzoom 画布平移缩放与顶部缩放工具栏。 */
function initializePanzoom() {
  const controls = ['zoom-in', 'zoom-out', 'reset-view']
    .map((id) => document.querySelector(`#${id}`));
  try {
    panzoomInstance = Panzoom(canvas, {
      maxScale: MAX_SCALE,
      minScale: MIN_SCALE,
      excludeClass: 'panzoom-exclude',
      origin: '0 0',
    });
    controls[0].addEventListener('click', () => zoomAtViewportCenter(ZOOM_STEP));
    controls[1].addEventListener('click', () => zoomAtViewportCenter(1 / ZOOM_STEP));
    controls[2].addEventListener('click', () => {
      app.scrollTo({ left: 0, top: 0 });
      panzoomInstance.reset({ animate: true });
    });
    app.addEventListener('wheel', handleCanvasWheel, { passive: false });
  } catch (error) {
    runtimeErrors.panzoom = `缩放拖动初始化失败：${error instanceof Error ? error.message : String(error)}`;
    controls.forEach((button) => { button.disabled = true; });
    renderErrors();
  }
}

function handleCanvasWheel(event) {
  if (!panzoomInstance) return;
  event.preventDefault();
  const deltaY = normalizeWheelDelta(event);
  if (event.altKey) {
    zoomAt(event.clientX, event.clientY, Math.exp(-deltaY * 0.0015));
    return;
  }

  const pan = panzoomInstance.getPan();
  const scale = panzoomInstance.getScale();
  panzoomInstance.pan(pan.x, pan.y - deltaY / scale, { animate: false });
}

function zoomAtViewportCenter(factor) {
  const viewportRect = app.getBoundingClientRect();
  zoomAt(
    viewportRect.left + viewportRect.width / 2,
    viewportRect.top + viewportRect.height / 2,
    factor,
  );
}

function zoomAt(clientX, clientY, factor) {
  const currentScale = panzoomInstance.getScale();
  const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, currentScale * factor));
  if (nextScale === currentScale) return;

  const pan = panzoomInstance.getPan();
  const canvasRect = canvas.getBoundingClientRect();
  const baseLeft = canvasRect.left - currentScale * pan.x;
  const baseTop = canvasRect.top - currentScale * pan.y;
  const nextX = pan.x + (clientX - baseLeft) * (1 / nextScale - 1 / currentScale);
  const nextY = pan.y + (clientY - baseTop) * (1 / nextScale - 1 / currentScale);

  panzoomInstance.zoom(nextScale, { animate: false });
  panzoomInstance.pan(nextX, nextY, { animate: false });
}

function normalizeWheelDelta(event) {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY * 16;
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * app.clientHeight;
  return event.deltaY;
}

function createCallSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'call-layer');
  svg.setAttribute('aria-hidden', 'true');
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  defs.append(createArrowMarker('arrow-normal', 'arrow-marker--normal'));
  defs.append(createArrowMarker('arrow-bridge', 'arrow-marker--bridge'));
  defs.append(createArrowMarker('arrow-error', 'arrow-marker--error'));
  defs.append(createArrowMarker('arrow-focus', 'arrow-marker--focus'));
  svg.append(defs);
  return svg;
}

function createArrowMarker(id, className) {
  const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
  marker.setAttribute('id', id);
  marker.setAttribute('viewBox', '0 0 10 10');
  marker.setAttribute('refX', '9');
  marker.setAttribute('refY', '5');
  marker.setAttribute('markerWidth', '5');
  marker.setAttribute('markerHeight', '5');
  marker.setAttribute('orient', 'auto-start-reverse');
  const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  arrow.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
  arrow.setAttribute('class', className);
  marker.append(arrow);
  return marker;
}

function renderErrors() {
  const messages = Object.values(runtimeErrors).filter(Boolean);
  errorPanel.hidden = messages.length === 0;
  errorPanel.replaceChildren(...messages.map((message) => createElement('p', '', message)));
}

function groupBy(values, getKey) {
  const groups = new Map();
  for (const value of values) {
    const key = getKey(value);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(value);
  }
  return groups;
}

function findByData(root, key, value) {
  return [...root.querySelectorAll(`[data-${toKebabCase(key)}]`)]
    .find((element) => element.dataset[key] === value);
}

function toKebabCase(value) {
  return value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function createElement(tag, className = '', text = null) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  return element;
}
