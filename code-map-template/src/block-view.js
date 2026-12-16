/** 调用类型对应的中文标签映射。 */
const CALL_KIND_LABELS = {
  certain: '确定调用',
  conditional: '条件调用',
  bridge: '解耦触发',
};

/**
 * 为多实现接口展开后的单条实现分支生成唯一的绘制 ID。
 *
 * @param {string} callId 后端输出的原始调用 ID。
 * @param {string} implementationBlockId 具体实现块的 ID。
 * @returns {string} 供 DOM 和 SVG 走线共用的唯一标识。
 */
export function buildInterfaceRenderCallId(callId, implementationBlockId) {
  // 用 JSON 数组序列化避免原始 ID 中的分隔符冲突。
  return `iface:${JSON.stringify([callId, implementationBlockId])}`;
}

/**
 * 按内部块类型生成卡片标题和调用按钮上的展示名称。
 *
 * @param {{ kind: 'method' | 'code', name: string }} block 内部块对象。
 * @returns {string} 方法块带括号，顶层代码块直接返回原名。
 */
export function formatBlockDisplayName(block) {
  return block.kind === 'method' ? `${block.name}()` : block.name;
}

/**
 * 为多实现接口下的具体实现生成带文件名前缀的展示名称。
 *
 * @param {{ kind: 'method' | 'code', fileId: string, name: string }} block 实现块对象。
 * @param {Map<string, { name: string }>} fileById 文件 ID 到文件对象的索引。
 * @returns {string} 形如 WechatPayService.pay() 的区分名称。
 */
export function formatImplementationDisplayName(block, fileById) {
  // 1. 取出所属文件名并去掉最后一个扩展名作为限定前缀。
  const fileName = fileById.get(block.fileId)?.name ?? '';
  const stem = fileName.replace(/\.[^.]+$/, '');
  const baseName = formatBlockDisplayName(block);
  if (!stem) return baseName;

  // 2. 方法块按类名习惯用点连接，顶层代码块避免重复拼出文件名。
  return block.kind === 'method' ? `${stem}.${baseName}` : baseName;
}

/**
 * 将后端 0-based 左闭右开源码范围转换为 1-based 含首尾行号。
 *
 * @param {{ startLine: number, startCol: number, endLine: number, endCol: number }} range 源码范围。
 * @returns {{ startLine: number, endLine: number }} 面向用户阅读的起止行号。
 */
export function toDisplayLineRange(range) {
  const startLine = range.startLine + 1;
  // 左闭右开范围若结束在第 0 列，说明该行本身不含代码。
  const endLine = range.endCol === 0 && range.endLine > range.startLine
    ? range.endLine
    : range.endLine + 1;
  return { startLine, endLine };
}

/**
 * 格式化单个行号区间为 Lx 或 Lx-y。
 *
 * @param {number} startLine 1-based 起始行号。
 * @param {number} endLine 1-based 结束行号。
 * @returns {string} 简洁的行号文本。
 */
export function formatLineRange(startLine, endLine) {
  return startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`;
}

/**
 * 渲染目录或文件的通用头部。
 *
 * @param {string} type 节点类型徽章文案（如 顶层目录 / 目录 / 文件）。
 * @param {string} name 节点展示名称。
 * @param {string | undefined} description 可选业务说明。
 * @returns {HTMLElement} 头部元素。
 */
export function renderNodeHeader(type, name, description) {
  const header = createElement('header', 'node-header');
  const title = createElement('div', 'node-title-row');
  title.append(
    createElement('span', 'node-type', type),
    createElement('code', 'node-name', name),
  );
  header.append(title);
  if (description) header.append(createElement('p', 'node-description', description));
  return header;
}

/**
 * 渲染单个文件容器，并按源码首段位置排列其内部块。
 *
 * @param {{ id: string, name: string, description?: string }} file 文件对象。
 * @param {Array<object>} fileBlocks 归属该文件的内部块列表。
 * @param {object} context 渲染上下文（块索引、文件索引、步骤调用索引、重绘回调）。
 * @returns {HTMLElement} 文件卡片节点。
 */
export function renderFile(file, fileBlocks, context) {
  // 1. 渲染文件标题，只展示文件名和业务说明，不重复展示完整路径。
  const container = createElement('article', 'file-node');
  container.dataset.fileId = file.id;
  container.append(renderNodeHeader('文件', file.name, file.description));

  // 2. 按首个源码片段的起始行和起始列排序后依次渲染内部块。
  const list = createElement('div', 'block-list');
  [...fileBlocks]
    .sort(compareBlocksBySource)
    .forEach((block) => list.append(renderBlock(block, context)));
  container.append(list);
  return container;
}

/**
 * 统一渲染方法块与顶层代码块卡片。
 *
 * @param {object} block 后端 MapData 中的内部块数据。
 * @param {object} context 渲染上下文。
 * @returns {HTMLDetailsElement} 可折叠的内部块卡片。
 */
export function renderBlock(block, context) {
  // 1. 创建卡片外壳，初始展开状态严格读取 defaultExpanded。
  const details = createElement(
    'details',
    `block-card block-card--${block.kind} panzoom-exclude`,
  );
  details.dataset.blockId = block.blockId;
  details.dataset.blockKind = block.kind;
  details.open = Boolean(block.defaultExpanded);

  // 2. 渲染卡片标题行，包含块名、可选类型/入口标记和业务含义。
  const summary = createElement('summary', 'block-summary panzoom-exclude');
  summary.dataset.blockTarget = '';
  const headingRow = createElement('div', 'block-heading-row');
  const displayName = createElement('code', 'block-name', formatBlockDisplayName(block));
  if (block.signature) displayName.title = block.signature;
  headingRow.append(displayName);

  const badges = createElement('div', 'block-badges');
  if (block.kind === 'code') {
    badges.append(createElement('span', 'block-badge block-badge--code', '顶层代码'));
  }
  if (block.entry) {
    badges.append(createElement('span', 'block-badge block-badge--entry', '入口'));
  }
  if (badges.childElementCount > 0) headingRow.append(badges);
  summary.append(headingRow, createElement('span', 'block-meaning', block.meaning));

  // 3. 组装展开后的正文：聚焦按钮、方法输入输出、执行步骤和源码底栏。
  const body = createElement('div', 'block-body');
  body.append(renderLineFocusControls(block));

  if (block.kind === 'method') {
    if (block.input) body.append(renderIoSection('输入', block.input, context.onLayoutChange));
    if (block.output) body.append(renderIoSection('输出', block.output, context.onLayoutChange));
  }

  const logic = createElement('section', 'logic-section');
  logic.append(createElement('h4', 'detail-title', '执行步骤'));
  block.steps.forEach((step, index) => {
    logic.append(renderStep(step, index + 1, context));
  });
  body.append(logic);

  body.append(renderSourceFooter(block));
  details.append(summary, body);
  return details;
}

/**
 * 渲染内部块的“查看入线 / 查看出线”按钮组。
 *
 * @param {{ blockId: string }} block 内部块。
 * @returns {HTMLDivElement} 按钮容器。
 */
function renderLineFocusControls(block) {
  const controls = createElement('div', 'line-focus-controls panzoom-exclude');
  for (const [direction, label] of [
    ['incoming', '查看入线'],
    ['outgoing', '查看出线'],
  ]) {
    const button = createElement('button', 'line-focus-button panzoom-exclude', label);
    button.type = 'button';
    button.dataset.focusBlockId = block.blockId;
    button.dataset.focusDirection = direction;
    button.setAttribute('aria-pressed', 'false');
    controls.append(button);
  }
  return controls;
}

/**
 * 为方法块的输入或输出创建可折叠区域。
 *
 * @param {string} label 区域标题（输入 / 输出）。
 * @param {{ summary: string, items?: Array<object> }} io 输入输出结构。
 * @param {() => void} onLayoutChange 展开或折叠时触发的重绘回调。
 * @returns {HTMLDetailsElement} 折叠容器。
 */
function renderIoSection(label, io, onLayoutChange) {
  const section = createElement('details', 'io-section panzoom-exclude');
  section.append(createElement('summary', 'io-toggle panzoom-exclude', label));
  const content = createElement('div', 'io-content');
  content.append(createElement('p', 'io-summary', io.summary));
  if (io.items?.length) {
    content.append(renderIoFieldList(io.items));
  }
  section.append(content);
  section.addEventListener('toggle', onLayoutChange);
  return section;
}

/**
 * 递归渲染任意深度的输入输出字段树。
 *
 * @param {Array<{ name: string, type?: string, desc: string, fields?: Array<object> }>} fields 字段列表。
 * @param {boolean} nested 是否为嵌套子字段列表。
 * @returns {HTMLUListElement} 字段列表元素。
 */
function renderIoFieldList(fields, nested = false) {
  const list = createElement('ul', nested ? 'field-children' : 'field-list');
  for (const field of fields) {
    const item = createElement('li', 'field-row');
    const summary = createElement('div', 'field-summary');
    summary.append(createElement('code', 'field-name', field.name));
    if (field.type) summary.append(createElement('code', 'field-type', field.type));
    summary.append(createElement('span', 'field-description', field.desc));
    item.append(summary);
    if (field.fields?.length) item.append(renderIoFieldList(field.fields, true));
    list.append(item);
  }
  return list;
}

/**
 * 渲染单条执行步骤及其关联的调用列表。
 *
 * @param {{ id: string, text: string, tone: string, startLine: number, endLine: number }} step 步骤数据。
 * @param {number} stepNumber 从 1 开始的步骤序号。
 * @param {object} context 渲染上下文。
 * @returns {HTMLElement} 步骤卡片元素。
 */
function renderStep(step, stepNumber, context) {
  // 1. 渲染步骤序号、文字说明和 1-based 源码行号。
  const container = createElement(
    'article',
    `logic-step logic-step--${step.tone} panzoom-exclude`,
  );
  container.dataset.stepId = step.id;
  container.dataset.tone = step.tone;

  const header = createElement('div', 'logic-step-header');
  header.append(
    createElement('span', 'step-index', String(stepNumber)),
    createElement('p', 'logic-text', step.text),
    createElement('code', 'step-lines', formatLineRange(step.startLine, step.endLine)),
  );
  container.append(header);

  // 2. 按步骤 ID 取出关联调用，并区分普通调用和多实现接口渲染。
  const calls = context.callsBySourceStepId.get(step.id) ?? [];
  if (calls.length > 0) {
    const callList = createElement('ul', 'step-call-list');
    calls.forEach((call) => {
      const rendered = renderCall(call, context);
      if (rendered) callList.append(rendered);
    });
    if (callList.childElementCount > 0) container.append(callList);
  }
  return container;
}

/**
 * 渲染步骤内的一条调用：普通块直接显示跳转按钮，多实现接口显示可展开实现列表。
 *
 * @param {object} call 后端 MapData 中的调用记录。
 * @param {object} context 渲染上下文。
 * @returns {HTMLLIElement | null} 调用列表项。
 */
function renderCall(call, context) {
  if (call.target.kind === 'interface') {
    return renderInterfaceCall(call, context);
  }

  // 1. 查找目标块并生成普通调用项。
  const target = context.blockById.get(call.target.blockId);
  if (!target) return null;

  const item = createElement('li', 'step-call-item');
  item.dataset.callId = call.id;
  const targetButton = createElement(
    'button',
    'call-target panzoom-exclude',
    formatBlockDisplayName(target),
  );
  targetButton.type = 'button';
  targetButton.dataset.targetBlockId = target.blockId;
  if (target.signature) targetButton.title = target.signature;

  item.append(
    renderCallKindBadge(call),
    targetButton,
    createElement('span', 'call-label', `：${call.label}`),
  );
  return item;
}

/**
 * 渲染多实现接口的行内折叠列表，默认折叠且与同图其他调用点独立。
 *
 * @param {object} call 目标类型为 interface 的调用记录。
 * @param {object} context 渲染上下文。
 * @returns {HTMLLIElement} 包含折叠列表的调用项。
 */
function renderInterfaceCall(call, context) {
  // 1. 构造折叠外壳，摘要行展示调用类型、接口方法名、说明和实现数。
  const item = createElement('li', 'step-call-item step-call-item--interface');
  const details = createElement('details', 'interface-call panzoom-exclude');
  details.dataset.interfaceCallId = call.id;
  details.addEventListener('toggle', context.onLayoutChange);

  const summary = createElement('summary', 'interface-call-summary panzoom-exclude');
  const interfaceName = createElement('code', 'interface-call-name', `${call.target.name}()`);
  if (call.target.signature) interfaceName.title = call.target.signature;

  summary.append(
    renderCallKindBadge(call),
    interfaceName,
    createElement('span', 'interface-impl-count', `${call.target.implementationBlockIds.length} 个实现`),
    createElement('span', 'call-label', `：${call.label}`),
  );

  // 2. 展开区逐项渲染具体实现，每一行作为独立的连线起点。
  const implList = createElement('ul', 'interface-impl-list');
  for (const implBlockId of call.target.implementationBlockIds) {
    const implBlock = context.blockById.get(implBlockId);
    if (!implBlock) continue;
    const renderCallId = buildInterfaceRenderCallId(call.id, implBlockId);
    const implItem = createElement('li', 'interface-impl-item');
    implItem.dataset.callId = renderCallId;

    const implButton = createElement(
      'button',
      'call-target panzoom-exclude',
      formatImplementationDisplayName(implBlock, context.fileById),
    );
    implButton.type = 'button';
    implButton.dataset.targetBlockId = implBlock.blockId;
    if (implBlock.signature) implButton.title = implBlock.signature;

    implItem.append(implButton);
    implList.append(implItem);
  }

  details.append(summary, implList);
  item.append(details);
  return item;
}

/**
 * 渲染调用类型徽章，优先使用自定义 tag。
 *
 * @param {{ kind: string, tag?: string }} call 调用记录。
 * @returns {HTMLSpanElement} 徽章元素。
 */
function renderCallKindBadge(call) {
  return createElement(
    'span',
    `call-kind call-kind--${call.kind}`,
    call.tag || CALL_KIND_LABELS[call.kind] || call.kind,
  );
}

/**
 * 渲染卡片底部的源码行号汇总与“查看源码”触发按钮。
 *
 * @param {object} block 内部块数据。
 * @returns {HTMLDivElement} 源码底栏元素。
 */
function renderSourceFooter(block) {
  // 1. 汇总全部源码片段的行号范围，兼容顶层代码块的多段不连续源码。
  const footer = createElement('div', 'source-footer');
  const location = createElement('p', 'source-location');
  const rangeSummary = block.source.segments
    .map(({ range }) => {
      const { startLine, endLine } = toDisplayLineRange(range);
      return formatLineRange(startLine, endLine);
    })
    .join('、');

  const code = createElement('code', '', rangeSummary || block.source.path);
  code.title = block.source.path;
  location.append(createElement('span', 'detail-label', '源码'), code);

  // 2. 提供独立的源码侧栏打开按钮。
  const openButton = createElement('button', 'source-open-button panzoom-exclude', '查看源码');
  openButton.type = 'button';
  openButton.dataset.openSourceBlockId = block.blockId;
  openButton.setAttribute('aria-pressed', 'false');

  footer.append(location, openButton);
  return footer;
}

/**
 * 比较同一文件内两个内部块的源码起始位置。
 *
 * @param {object} left 左侧内部块。
 * @param {object} right 右侧内部块。
 * @returns {number} 排序差值。
 */
function compareBlocksBySource(left, right) {
  const leftStart = left.source.segments[0]?.range;
  const rightStart = right.source.segments[0]?.range;
  if (!leftStart || !rightStart) return left.blockId.localeCompare(right.blockId);
  return (
    leftStart.startLine - rightStart.startLine
    || leftStart.startCol - rightStart.startCol
    || left.blockId.localeCompare(right.blockId)
  );
}

/**
 * 创建带可选类名和纯文本内容的 DOM 元素。
 *
 * @param {string} tag HTML 标签名。
 * @param {string} className CSS 类名。
 * @param {string | null} text 纯文本内容。
 * @returns {HTMLElement} 创建的元素。
 */
function createElement(tag, className = '', text = null) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== null) element.textContent = text;
  return element;
}
