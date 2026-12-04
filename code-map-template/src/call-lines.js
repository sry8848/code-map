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

export function clearCallLines(svg, root = null) {
  svg.querySelectorAll('[data-call-line], [data-call-arrow]')
    .forEach((element) => element.remove());
  if (root) resetDynamicLayout(root);
}

/**
 * 只改变现有调用线的阅读焦点，不重新计算端口或通道。
 *
 * @param {SVGElement} svg 覆盖在代码树上的 SVG 图层。
 * @param {{methodId: string, direction: 'incoming'|'outgoing'} | null} focus
 *   当前聚焦的方法与方向；null 表示恢复全部线路的原始样式。
 */
export function applyCallLineFocus(svg, focus) {
  svg.querySelectorAll('[data-call-line]').forEach((path) => {
    const focused = Boolean(focus) && (
      focus.direction === 'incoming'
        ? path.dataset.targetMethodId === focus.methodId
        : path.dataset.sourceMethodId === focus.methodId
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
 * @param {Array<object>} calls 当前所有已展开来源方法的调用关系。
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
  const portGroups = groupBy(routes, (route) => `${route.call.targetMethodId}:${route.targetSide}`);
  prepareTargetHeights(portGroups);

  // 2. 先数各条竖走廊需要的车道，再撑宽并重新读取画布上的真实坐标。
  const preliminary = measureVerticalLanes(svg, content, routes, portGroups);
  applyCorridorSpacing(root, preliminary.lanesByCorridor);
  const { contentBottom, lanesByCorridor } = measureVerticalLanes(svg, content, routes, portGroups);

  // 3. 用竖车道的最终 X 坐标划分底部横向车道，然后绘制 SVG。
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

  svg.append(...routes.flatMap((route) => {
    const busLane = busLanes.get(route.call.id);
    const busY = busLane === undefined ? null : contentBottom + CORRIDOR_MARGIN + busLane * LANE_GAP;
    return buildCallElements(svg, route, busY);
  }));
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
  const sourceMethod = findByData(root, 'methodId', call.sourceMethodId);
  const targetMethod = findByData(root, 'methodId', call.targetMethodId);
  const sourceCall = findByData(sourceMethod, 'callId', call.id);
  const sourceStep = sourceCall?.closest('[data-step-id]');
  const targetTitle = targetMethod?.querySelector('[data-method-target]');
  const sourceColumn = columnIndexes.get(sourceMethod?.closest('[data-lane-column]'));
  const targetColumn = columnIndexes.get(targetMethod?.closest('[data-lane-column]'));
  if (!sourceStep || !targetTitle || sourceColumn === undefined || targetColumn === undefined) {
    throw new Error(`调用 ${call.id} 找不到来源行、目标方法或目录`);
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
/** 根据端口和车道坐标创建三段或五段线，以及箭头点击区域。 */
function buildCallElements(svg, route, busY) {
  const { sourceX, sourceY, targetX, targetY, sourceLaneX, targetLaneX } = route;
  const start = `M ${sourceX} ${sourceY} H ${sourceLaneX}`;
  const bus = busY === null ? '' : ` V ${busY} H ${targetLaneX}`;
  const path = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'path');
  const kind = route.call.kind;
  const tone = route.sourceStep.dataset.tone === 'error' ? 'error' : kind === 'bridge' ? 'bridge' : 'normal';
  path.setAttribute('d', `${start}${bus} V ${targetY} H ${targetX}`);
  path.classList.add('call-line', `call-line--${kind}`, `call-line--${tone}`);
  path.setAttribute('data-call-line', '');
  path.setAttribute('data-call-id', route.call.id);
  path.setAttribute('data-source-method-id', route.call.sourceMethodId);
  path.setAttribute('data-target-method-id', route.call.targetMethodId);
  path.setAttribute('data-tone', tone);
  path.setAttribute('marker-end', `url(#arrow-${tone})`);

  const title = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'title');
  title.textContent = route.call.label;
  path.append(title);

  const arrow = svg.ownerDocument.createElementNS(SVG_NAMESPACE, 'circle');
  const arrowOffset = route.targetSide === 'left' ? -8 : 8;
  arrow.setAttribute('class', 'call-arrow-hit');
  arrow.setAttribute('cx', targetX + arrowOffset);
  arrow.setAttribute('cy', route.targetY);
  arrow.setAttribute('r', '10');
  arrow.setAttribute('data-call-arrow', '');
  arrow.setAttribute('data-source-method-id', route.call.sourceMethodId);
  arrow.setAttribute('data-target-method-id', route.call.targetMethodId);
  return [path, arrow];
}

function resetDynamicLayout(root) {
  root.querySelectorAll('.directory-children > [style]').forEach((branch) => {
    branch.style.removeProperty('--corridor-gap-right');
  });
  root.style.removeProperty('--route-right-gutter');
  root.style.removeProperty('--route-bottom-gutter');
  root.querySelectorAll('[data-method-target]').forEach((title) => {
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
