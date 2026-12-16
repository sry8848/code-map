import {
  assignIntervalLanes,
  assignTargetPorts,
} from './route-layout.js';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const LANE_GAP = 14;
const LANE_CLEARANCE = 6;
const CORRIDOR_MARGIN = 20;
const TARGET_PORT_MARGIN = 6;
const TARGET_PORT_GAP = 6;
const DEFAULT_CORRIDOR_GAP = 160;

/**
 * 清除 SVG 图层中的全部调用线、点击热区与箭头，并重置动态布局间距。
 *
 * @param {SVGElement} svg 调用线 SVG 图层。
 * @param {Element | null} root 目录树根节点，传入时同步清理动态间距。
 */
export function clearCallLines(svg, root = null) {
  svg.querySelectorAll('[data-call-line], [data-call-line-hit], [data-call-arrow]')
    .forEach((element) => element.remove());
  if (root) resetDynamicLayout(root);
}

/**
 * 只改变现有调用线的阅读焦点，不重新计算端口或通道。
 *
 * @param {SVGElement} svg 覆盖在代码树上的 SVG 图层。
 * @param {{ blockId: string, direction: 'incoming' | 'outgoing' } | null} focus
 *   当前聚焦的内部块与方向；null 表示恢复全部线路的原始样式。
 */
export function applyCallLineFocus(svg, focus) {
  svg.querySelectorAll('[data-call-line]').forEach((path) => {
    const focused = Boolean(focus) && (
      focus.direction === 'incoming'
        ? path.dataset.targetBlockId === focus.blockId
        : path.dataset.sourceBlockId === focus.blockId
    );
    path.classList.toggle('call-line--focused', focused);
    path.classList.toggle('call-line--dimmed', Boolean(focus) && !focused);
    path.setAttribute(
      'marker-end',
      `url(#arrow-${focused ? 'focus' : path.dataset.tone})`,
    );
  });
}

/**
 * 根据当前 DOM 的真实位置自动分配走廊、通道和目标端口，再绘制调用线。
 *
 * @param {SVGElement} svg 覆盖在代码树上的 SVG 图层。
 * @param {Element} root 代码目录树根节点。
 * @param {Array<{ id: string, sourceBlockId: string, sourceStepId: string, targetBlockId: string, kind: string, label: string }>} calls
 *   当前所有已展开且可见的单目标绘制连线。
 */
export function drawCallLines(svg, root, calls) {
  clearCallLines(svg, root);
  if (calls.length === 0) return;

  // 1. 确定每条线使用的目录走廊，并为目标标题预留端口高度。
  const columns = [...root.querySelectorAll('[data-lane-column]')]
    .sort((left, right) => left.getBoundingClientRect().left - right.getBoundingClientRect().left);
  const columnIndexes = new Map(columns.map((column, index) => [column, index]));
  const content = root.querySelector(':scope > .directory-children');
  const corridors = columns.slice(0, -1).map((column, index) => ({
    anchor: findCorridorOwner(column, columns[index + 1]),
  }));
  const outerRight = { anchor: content.lastElementChild, outer: true };
  const routes = calls.map((call, index) => describeRoute(root, call, index, columnIndexes, corridors, outerRight));
  const portGroups = groupBy(routes, (route) => `${route.call.targetBlockId}:${route.targetSide}`);
  prepareTargetHeights(portGroups);

  // 2. 先数各条竖走廊需要的车道，再撑宽并重新读取画布上的真实坐标。
  const preliminary = measureVerticalLanes(svg, content, routes, portGroups);
  applyCorridorSpacing(root, preliminary.lanesByCorridor);
  const { contentBottom, lanesByCorridor } = measureVerticalLanes(svg, content, routes, portGroups);

  // 3. 用竖车道的最终 X 坐标划分底部横向车道，然后分层写入可见线、线身热区和箭头热区。
  const corridorX = new Map([...lanesByCorridor.keys()].map((corridor) => [
    corridor,
    toSvgRect(svg, corridor.anchor.getBoundingClientRect()).right + CORRIDOR_MARGIN,
  ]));
  for (const route of routes) {
    const { sourceCorridor, targetCorridor, call } = route;
    route.sourceLaneX = corridorX.get(sourceCorridor) + lanesByCorridor.get(sourceCorridor).get(call.id) * LANE_GAP;
    if (targetCorridor) {
      route.targetLaneX = corridorX.get(targetCorridor) + lanesByCorridor.get(targetCorridor).get(call.id) * LANE_GAP;
    }
  }
  const busLanes = assignIntervalLanes(routes.filter((route) => route.targetCorridor).map((route) => ({
    id: route.call.id,
    startY: route.sourceLaneX,
    endY: route.targetLaneX,
    sortHint: route.index,
  })), LANE_CLEARANCE);
  if (busLanes.size > 0) {
    const laneCount = Math.max(...busLanes.values()) + 1;
    root.style.setProperty('--route-bottom-gutter', `${corridorWidth(laneCount)}px`);
  }

  const elements = routes.map((route) => {
    const busLane = busLanes.get(route.call.id);
    const busY = busLane === undefined ? null : contentBottom + CORRIDOR_MARGIN + busLane * LANE_GAP;
    return buildCallElements(svg, route, busY);
  });
  // 将箭头热区统一放到所有线身热区之上，避免邻近线身遮挡反向跳转点击。
  svg.append(
    ...elements.map(({ path }) => path),
    ...elements.map(({ hitPath }) => hitPath),
    ...elements.map(({ arrow }) => arrow),
  );
}

/**
 * 找到相邻泳道在最近公共分组中左侧的分支元素。
 * 嵌套目录的走廊从整个分支的右边缘开始，否则竖线会压上父目录的边框。
 */
function findCorridorOwner(leftColumn, rightColumn) {
  let branch = leftColumn;
  while (!branch.parentElement.classList.contains('directory-children')
    || !branch.parentElement.contains(rightColumn)) {
    branch = branch.parentElement;
  }
  return branch;
}

/** 根据调用两端所在的列，为端口和竖走廊确定方向。 */
function describeRoute(root, call, index, columnIndexes, corridors, outerRight) {
  const sourceBlock = findByData(root, 'blockId', call.sourceBlockId);
  const targetBlock = findByData(root, 'blockId', call.targetBlockId);
  const sourceCall = findByData(sourceBlock, 'callId', call.id);
  const sourceStep = sourceCall?.closest('[data-step-id]');
  const targetTitle = targetBlock?.querySelector('[data-block-target]');
  const sourceColumn = columnIndexes.get(sourceBlock?.closest('[data-lane-column]'));
  const targetColumn = columnIndexes.get(targetBlock?.closest('[data-lane-column]'));
  if (!sourceStep || !targetTitle || sourceColumn === undefined || targetColumn === undefined) {
    throw new Error(`调用 ${call.id} 找不到来源行、目标内部块或目录`);
  }

  const sourceSide = targetColumn < sourceColumn ? 'left' : 'right';
  const targetSide = targetColumn > sourceColumn ? 'left' : 'right';
  const sourceCorridorIndex = sourceSide === 'left' ? sourceColumn - 1 : sourceColumn;
  const targetCorridorIndex = targetSide === 'left' ? targetColumn - 1 : targetColumn;
  return {
    call,
    index,
    sourceCall,
    sourceStep,
    targetTitle,
    sourceSide,
    targetSide,
    sourceCorridor: corridors[sourceCorridorIndex] ?? outerRight,
    targetCorridor: Math.abs(sourceColumn - targetColumn) > 1 ? corridors[targetCorridorIndex] : null,
  };
}

/** 按入线最多的一侧撑高标题，左右两侧可以独立使用同一高度。 */
function prepareTargetHeights(portGroups) {
  const heights = new Map();
  for (const group of portGroups.values()) {
    const title = group[0].targetTitle;
    // 留出一个像素，避免缩放后的测量误差把刚好够用的端口间距判为不足。
    const height = TARGET_PORT_MARGIN * 2 + (group.length - 1) * TARGET_PORT_GAP + 1;
    heights.set(title, Math.max(heights.get(title) ?? 0, height));
  }
  for (const [title, height] of heights) {
    title.style.setProperty('min-height', `${height}px`);
  }
}

/** 测量当前的端口坐标，并在每条竖走廊中为所有竖段分道。 */
function measureVerticalLanes(svg, content, routes, portGroups) {
  // 1. 先确定实际端口位置，保证同一侧的入线端口分开。
  for (const route of routes) {
    const sourceRect = toSvgRect(svg, route.sourceCall.getBoundingClientRect());
    route.sourceX = sourceRect[route.sourceSide];
    route.sourceY = sourceRect.top + sourceRect.height / 2;
  }
  for (const group of portGroups.values()) {
    const targetRect = toSvgRect(svg, group[0].targetTitle.getBoundingClientRect());
    const ports = assignTargetPorts(
      group.map((route) => ({ id: route.call.id, sourceY: route.sourceY, sortHint: route.index })),
      targetRect.top + TARGET_PORT_MARGIN,
      targetRect.bottom - TARGET_PORT_MARGIN,
      TARGET_PORT_GAP,
    );
    for (const route of group) {
      route.targetX = targetRect[route.targetSide];
      route.targetY = ports.get(route.call.id);
    }
  }

  // 2. 同一条竖走廊内，相邻列的直连段和跨列线的两端一起分道。
  const contentBottom = toSvgRect(svg, content.getBoundingClientRect()).bottom;
  // 总线的每条横车道都在内容下方。先以第一条横车道作为所有竖段的下界，
  // 最终分配到更低的横车道也不会改变任何竖段之间的重叠关系。
  const firstBusY = contentBottom + CORRIDOR_MARGIN;
  const segments = [];
  for (const route of routes) {
    const { call, index, sourceCorridor, targetCorridor, sourceY, targetY } = route;
    segments.push({
      corridor: sourceCorridor, id: call.id, startY: sourceY,
      endY: targetCorridor ? firstBusY : targetY, sortHint: index,
    });
    if (targetCorridor) {
      segments.push({
        corridor: targetCorridor, id: call.id, startY: targetY, endY: firstBusY, sortHint: index,
      });
    }
  }
  const lanesByCorridor = new Map();
  for (const [corridor, group] of groupBy(segments, (segment) => segment.corridor)) {
    lanesByCorridor.set(corridor, assignIntervalLanes(group, LANE_CLEARANCE));
  }
  return { contentBottom, lanesByCorridor };
}

/** 按各条竖走廊自己的车道数更新相邻分支间距。 */
function applyCorridorSpacing(root, lanesByCorridor) {
  for (const [corridor, lanes] of lanesByCorridor) {
    const width = corridorWidth(Math.max(...lanes.values()) + 1);
    if (corridor.outer) {
      root.style.setProperty('--route-right-gutter', `${width}px`);
    } else {
      corridor.anchor.style.setProperty('--corridor-gap-right', `${Math.max(DEFAULT_CORRIDOR_GAP, width)}px`);
    }
  }
}

function corridorWidth(laneCount) {
  return CORRIDOR_MARGIN * 2 + laneCount * LANE_GAP;
}

/**
 * 根据端口和车道坐标创建可见折线、透明加宽点击路径和箭头反向跳转热区。
 *
 * @param {SVGElement} svg SVG 容器。
 * @param {object} route 测量完成的路由对象。
 * @param {number | null} busY 跨列总线 Y 坐标，相邻列直连时为 null。
 * @returns {{ path: SVGPathElement, hitPath: SVGPathElement, arrow: SVGCircleElement }} 绘制元素组。
 */
function buildCallElements(svg, route, busY) {
  // 1. 生成三段或五段正交路径及可见线条。
  const { sourceX, sourceY, targetX, targetY, sourceLaneX, targetLaneX } = route;
  const start = `M ${sourceX} ${sourceY} H ${sourceLaneX}`;
  const bus = busY === null ? '' : ` V ${busY} H ${targetLaneX}`;
  const pathData = `${start}${bus} V ${targetY} H ${targetX}`;

  const path = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'path');
  const kind = route.call.kind;
  const tone = route.sourceStep.dataset.tone === 'error' ? 'error' : kind === 'bridge' ? 'bridge' : 'normal';
  path.setAttribute('d', pathData);
  path.classList.add('call-line', `call-line--${kind}`, `call-line--${tone}`);
  path.setAttribute('data-call-line', '');
  path.setAttribute('data-call-id', route.call.id);
  path.setAttribute('data-source-block-id', route.call.sourceBlockId);
  path.setAttribute('data-source-step-id', route.call.sourceStepId);
  path.setAttribute('data-target-block-id', route.call.targetBlockId);
  path.setAttribute('data-tone', tone);
  path.setAttribute('marker-end', `url(#arrow-${tone})`);

  // 2. 生成同路径透明加宽热区，方便用户直接点击细线正向跳转到目标块。
  const hitPath = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'path');
  hitPath.setAttribute('d', pathData);
  hitPath.setAttribute('class', 'call-line-hit');
  hitPath.setAttribute('data-call-line-hit', '');
  hitPath.setAttribute('data-call-id', route.call.id);
  hitPath.setAttribute('data-source-block-id', route.call.sourceBlockId);
  hitPath.setAttribute('data-source-step-id', route.call.sourceStepId);
  hitPath.setAttribute('data-target-block-id', route.call.targetBlockId);
  const hitTitle = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'title');
  hitTitle.textContent = `点击跳转目标：${route.call.label}`;
  hitPath.append(hitTitle);

  // 3. 在目标箭头位置创建反向追溯热区。
  const arrow = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'circle');
  const arrowOffset = route.targetSide === 'left' ? -8 : 8;
  arrow.setAttribute('class', 'call-arrow-hit');
  arrow.setAttribute('cx', targetX + arrowOffset);
  arrow.setAttribute('cy', route.targetY);
  arrow.setAttribute('r', '10');
  arrow.setAttribute('data-call-arrow', '');
  arrow.setAttribute('data-call-id', route.call.id);
  arrow.setAttribute('data-source-block-id', route.call.sourceBlockId);
  arrow.setAttribute('data-source-step-id', route.call.sourceStepId);
  arrow.setAttribute('data-target-block-id', route.call.targetBlockId);
  const arrowTitle = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'title');
  arrowTitle.textContent = `点击返回来源步骤：${route.call.label}`;
  arrow.append(arrowTitle);

  return { path, hitPath, arrow };
}

function resetDynamicLayout(root) {
  root.querySelectorAll('.directory-children > [style]').forEach((branch) => {
    branch.style.removeProperty('--corridor-gap-right');
  });
  root.style.removeProperty('--route-right-gutter');
  root.style.removeProperty('--route-bottom-gutter');
  root.querySelectorAll('[data-block-target]').forEach((title) => {
    title.style.removeProperty('min-height');
  });
}

function groupBy(values, getKey) {
  const groups = new Map();
  values.forEach((value) => {
    const key = getKey(value);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(value);
  });
  return groups;
}

function findByData(root, key, value) {
  if (!root) return null;
  return [...root.querySelectorAll(`[data-${toKebabCase(key)}]`)]
    .find((element) => element.dataset[key] === value);
}

function toKebabCase(value) {
  return value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function toSvgRect(svg, rect) {
  const topLeft = toSvgPoint(svg, rect.left, rect.top);
  const bottomRight = toSvgPoint(svg, rect.right, rect.bottom);
  return {
    left: topLeft.x,
    top: topLeft.y,
    right: bottomRight.x,
    bottom: bottomRight.y,
    width: bottomRight.x - topLeft.x,
    height: bottomRight.y - topLeft.y,
  };
}

function toSvgPoint(svg, x, y) {
  const matrix = svg.getScreenCTM();
  if (!matrix) throw new Error('无法读取 SVG 坐标变换');
  return new DOMPoint(x, y).matrixTransform(matrix.inverse());
}
