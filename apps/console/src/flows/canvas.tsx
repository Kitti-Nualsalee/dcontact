/**
 * #1201: the Flow canvas — a picture of the same document the outline lists, drawn top to bottom.
 *
 * - steps are buttons in one roving-tabindex group: up/down follow the outline order, right/left follow an
 *   exit to the next step and back, Enter selects, Shift+arrows move (draft), Delete removes, A adds after
 * - pan by dragging the background or with the wheel, Ctrl/Cmd+wheel or + − 0 1 zoom; the canvas scrolls to
 *   the focused step, so a keyboard user never pans by hand
 * - the minimap is a pointer aid only (`aria-hidden`): the outline is the keyboard way round a large flow
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { useTranslation } from '@d-contact/i18n/react';
import { outputPorts, type FlowDocumentV1 } from '@d-contact/flow-engine';
import { Button } from '@d-contact/ui-react';
import {
  NODE_HEIGHT,
  allNodes,
  edgeFrom,
  findNode,
  layoutOf,
  nodeWidth,
  outlineOrder,
  type FlowCommand,
} from './model.js';
import {
  nodeKind,
  nodeName,
  nodeSummary,
  nodeTypeLabel,
  portLabel,
  unconnectedLabel,
} from './labels.js';
import { isOptionalPort } from '@d-contact/flow-engine';
import { usePromptLibrary } from './prompt-library.js';

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 1.5;
const ZOOM_STEP = 0.1;
const MOVE_STEP = 20;
const STUB = 28;
const MINIMAP = { width: 160, height: 112 };

export function canvasNodeId(nodeId: string) {
  return `flow-canvas-${nodeId}`;
}

export interface CanvasHandle {
  focusNode(nodeId: string): void;
  fit(): void;
}

interface View {
  x: number;
  y: number;
  zoom: number;
}

const clampZoom = (zoom: number) =>
  Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(zoom * 100) / 100));

export const FlowCanvas = forwardRef<
  CanvasHandle,
  {
    document: FlowDocumentV1;
    selectedNodeId: string | null;
    readOnly: boolean;
    problems: ReadonlyMap<string, number>;
    onSelect: (nodeId: string) => void;
    onCommand: (command: FlowCommand) => void;
    onAddAfter: (nodeId: string) => void;
    /** path of a test run: steps passed, exits taken (`nodeId:portId`) and the step it waits on */
    trail?: {
      visited: ReadonlySet<string>;
      taken: ReadonlySet<string>;
      current: string | null;
    } | null;
    /** #1372 6e the name of a published subflow, for the summary of a SUBFLOW step */
    subflowName?: (id: string) => string;
    /** #1372 6f the name of a data table, for the summary of a LOOKUP step */
    tableName?: (id: string) => string;
  }
>(function FlowCanvas(
  {
    document,
    selectedNodeId,
    readOnly,
    problems,
    onSelect,
    onCommand,
    onAddAfter,
    trail,
    subflowName,
    tableName,
  },
  ref,
) {
  const { t, i18n } = useTranslation('flows');
  const { name: promptName } = usePromptLibrary();
  const viewport = useRef<HTMLDivElement>(null);
  const order = useMemo(() => outlineOrder(document), [document]);
  const layout = useMemo(() => layoutOf(document), [document]);
  const [view, setView] = useState<View>({ x: 0, y: 0, zoom: 1 });
  const [focusId, setFocusId] = useState(order[0]!);
  const [dragPoint, setDragPoint] = useState<{ nodeId: string; x: number; y: number } | null>(null);
  const drag = useRef<
    | { kind: 'node'; nodeId: string; dx: number; dy: number; moved: boolean }
    | { kind: 'pan'; startX: number; startY: number; viewX: number; viewY: number }
    | null
  >(null);

  // the tab stop follows the step that last had focus, so Tab out and back returns there
  const rovingId = order.includes(focusId)
    ? focusId
    : order.includes(selectedNodeId ?? '')
      ? selectedNodeId!
      : order[0]!;
  const point = (nodeId: string) =>
    dragPoint?.nodeId === nodeId ? dragPoint : (layout.get(nodeId) ?? { x: 0, y: 0 });
  const nodes = allNodes(document);
  const bounds = useMemo(() => {
    let right = 640;
    let bottom = 360;
    for (const node of nodes) {
      const p = layout.get(node.nodeId) ?? { x: 0, y: 0 };
      right = Math.max(right, p.x + nodeWidth(node) + 80);
      bottom = Math.max(bottom, p.y + NODE_HEIGHT + STUB + 80);
    }
    return { width: right, height: bottom };
  }, [nodes, layout]);

  const size = () => {
    const element = viewport.current;
    return { width: element?.clientWidth ?? 800, height: element?.clientHeight ?? 500 };
  };

  const fit = useCallback(() => {
    const { width, height } = size();
    const zoom = clampZoom(Math.min(1, width / bounds.width, height / bounds.height));
    setView({
      zoom,
      x: Math.round((width - bounds.width * zoom) / 2),
      y: Math.round(Math.max(0, (height - bounds.height * zoom) / 2)),
    });
  }, [bounds]);

  /** keep a step inside the visible area: pan only as far as needed */
  const reveal = useCallback(
    (nodeId: string) => {
      const node = findNode(document, nodeId);
      const p = layout.get(nodeId);
      if (!node || !p) return;
      const { width, height } = size();
      setView((current) => {
        const left = p.x * current.zoom + current.x;
        const top = p.y * current.zoom + current.y;
        const w = nodeWidth(node) * current.zoom;
        const h = NODE_HEIGHT * current.zoom;
        let { x, y } = current;
        if (left < 16) x += 16 - left;
        else if (left + w > width - 16) x -= left + w - (width - 16);
        if (top < 16) y += 16 - top;
        else if (top + h > height - 16) y -= top + h - (height - 16);
        return x === current.x && y === current.y ? current : { ...current, x, y };
      });
    },
    [document, layout],
  );

  const focusNode = useCallback(
    (nodeId: string) => {
      setFocusId(nodeId);
      reveal(nodeId);
      requestAnimationFrame(() => window.document.getElementById(canvasNodeId(nodeId))?.focus());
    },
    [reveal],
  );

  useImperativeHandle(ref, () => ({ focusNode, fit }), [focusNode, fit]);

  // open a flow fitted to the screen once its size is known
  const fitted = useRef(false);
  useEffect(() => {
    if (fitted.current) return;
    fitted.current = true;
    fit();
  }, [fit]);

  useEffect(() => {
    if (selectedNodeId) reveal(selectedNodeId);
  }, [selectedNodeId, reveal]);

  const zoomTo = (zoom: number, anchor?: { x: number; y: number }) => {
    const { width, height } = size();
    const at = anchor ?? { x: width / 2, y: height / 2 };
    setView((current) => {
      const next = clampZoom(zoom);
      const ratio = next / current.zoom;
      return {
        zoom: next,
        x: Math.round(at.x - (at.x - current.x) * ratio),
        y: Math.round(at.y - (at.y - current.y) * ratio),
      };
    });
  };

  const onWheel = (event: globalThis.WheelEvent) => {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const box = viewport.current!.getBoundingClientRect();
      zoomTo(view.zoom * (event.deltaY < 0 ? 1.1 : 0.9), {
        x: event.clientX - box.left,
        y: event.clientY - box.top,
      });
    } else {
      setView((current) => ({
        ...current,
        x: current.x - event.deltaX,
        y: current.y - event.deltaY,
      }));
    }
  };

  // React's wheel listener is passive, so Ctrl/Cmd+wheel would zoom the whole page too
  const wheelHandler = useRef(onWheel);
  wheelHandler.current = onWheel;
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const listener = (event: globalThis.WheelEvent) => wheelHandler.current(event);
    element.addEventListener('wheel', listener, { passive: false });
    return () => element.removeEventListener('wheel', listener);
  }, []);
  useEffect(() => {
    if (selectedNodeId) setFocusId(selectedNodeId);
  }, [selectedNodeId]);

  const onBackgroundDown = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('.flow-node')) return;
    drag.current = {
      kind: 'pan',
      startX: event.clientX,
      startY: event.clientY,
      viewX: view.x,
      viewY: view.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current) return;
    if (current.kind === 'pan') {
      setView((v) => ({
        ...v,
        x: current.viewX + event.clientX - current.startX,
        y: current.viewY + event.clientY - current.startY,
      }));
      return;
    }
    const box = viewport.current!.getBoundingClientRect();
    const x = (event.clientX - box.left - view.x) / view.zoom - current.dx;
    const y = (event.clientY - box.top - view.y) / view.zoom - current.dy;
    current.moved = true;
    setDragPoint({ nodeId: current.nodeId, x: Math.max(0, x), y: Math.max(0, y) });
  };

  const onPointerUp = () => {
    const current = drag.current;
    drag.current = null;
    if (current?.kind === 'node' && current.moved && dragPoint)
      onCommand({ type: 'MOVE', nodeId: current.nodeId, x: dragPoint.x, y: dragPoint.y });
    setDragPoint(null);
  };

  const onNodeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, nodeId: string) => {
    const index = order.indexOf(nodeId);
    const node = findNode(document, nodeId)!;
    if (event.shiftKey && event.key.startsWith('Arrow')) {
      event.preventDefault();
      if (readOnly) return;
      const p = point(nodeId);
      const [dx, dy] = {
        ArrowUp: [0, -MOVE_STEP],
        ArrowDown: [0, MOVE_STEP],
        ArrowLeft: [-MOVE_STEP, 0],
        ArrowRight: [MOVE_STEP, 0],
      }[event.key] ?? [0, 0];
      onCommand({ type: 'MOVE', nodeId, x: Math.max(0, p.x + dx!), y: Math.max(0, p.y + dy!) });
      return;
    }
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const next = order[index + (event.key === 'ArrowDown' ? 1 : -1)];
        if (next) focusNode(next);
        return;
      }
      case 'ArrowRight': {
        event.preventDefault();
        const target = outputPorts(node)
          .map((portId) => edgeFrom(document, nodeId, portId)?.target.nodeId)
          .find(Boolean);
        if (target) focusNode(target);
        return;
      }
      case 'ArrowLeft': {
        event.preventDefault();
        const source = document.edges.find((edge) => edge.target.nodeId === nodeId)?.source.nodeId;
        if (source) focusNode(source);
        return;
      }
      case 'Enter':
      case ' ':
        event.preventDefault();
        onSelect(nodeId);
        return;
      case 'Delete':
      case 'Backspace':
        if (readOnly || nodeId === document.trigger.nodeId) return;
        event.preventDefault();
        onCommand({ type: 'REMOVE_NODE', nodeId });
        if (order[index - 1]) focusNode(order[index - 1]!);
        return;
      case 'a':
      case 'A':
        if (readOnly || event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        onAddAfter(nodeId);
        return;
      case '+':
      case '=':
        event.preventDefault();
        zoomTo(view.zoom + ZOOM_STEP);
        return;
      case '-':
        event.preventDefault();
        zoomTo(view.zoom - ZOOM_STEP);
        return;
      case '0':
        event.preventDefault();
        fit();
        return;
      case '1':
        event.preventDefault();
        zoomTo(1);
        return;
    }
  };

  // ── edges: from each exit on the bottom edge to the top centre of its target ──
  const portPoint = (nodeId: string, portIndex: number, portCount: number) => {
    const node = findNode(document, nodeId)!;
    const p = point(nodeId);
    const width = nodeWidth(node);
    return { x: p.x + (width * (portIndex + 1)) / (portCount + 1), y: p.y + NODE_HEIGHT };
  };
  const edges = nodes.flatMap((node) => {
    const ports = outputPorts(node);
    return ports.map((portId, index) => {
      const from = portPoint(node.nodeId, index, ports.length);
      const edge = edgeFrom(document, node.nodeId, portId);
      const target = edge ? findNode(document, edge.target.nodeId) : undefined;
      const label = portLabel(t, node, portId, i18n.language);
      // each exit's label gets its share of the step's width so neighbouring labels never overlap
      const room = Math.floor(nodeWidth(node) / (ports.length + 1)) - 4;
      if (!edge || !target)
        return {
          key: `${node.nodeId}:${portId}`,
          from,
          to: null,
          label,
          node,
          room,
          // #1372 6b an exit that may stay open is not shown as a problem
          open: `${label} · ${isOptionalPort(node, portId) ? unconnectedLabel(t, node, portId) : t('canvas.notConnected')}`,
          // the canvas has room for a word only; the outline and the Exits tab say what happens
          short: isOptionalPort(node, portId)
            ? t('canvas.optionalShort', { label })
            : `${label} · ${t('canvas.notConnected')}`,
          optional: isOptionalPort(node, portId),
        };
      const tp = point(target.nodeId);
      const to = { x: tp.x + nodeWidth(target) / 2, y: tp.y };
      return {
        key: `${node.nodeId}:${portId}`,
        from,
        to,
        label,
        node,
        room,
        open: label,
        short: label,
        optional: false,
      };
    });
  });

  const edgePath = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    if (to.y > from.y + 8) {
      const mid = (from.y + to.y) / 2;
      return `M${from.x},${from.y} C${from.x},${mid} ${to.x},${mid} ${to.x},${to.y}`;
    }
    // a loop back up runs round the side
    const side = Math.max(from.x, to.x) + 60;
    return `M${from.x},${from.y} C${from.x},${from.y + 60} ${side},${from.y + 60} ${side},${(from.y + to.y) / 2} S${to.x},${to.y - 60} ${to.x},${to.y}`;
  };

  const { width: vw, height: vh } = size();
  const miniScale = Math.min(MINIMAP.width / bounds.width, MINIMAP.height / bounds.height);

  return (
    <div className="flow-canvas">
      <div className="flow-canvas-tools" role="toolbar" aria-label={t('canvas.label')}>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('canvas.zoomOut')}
          onPress={() => zoomTo(view.zoom - ZOOM_STEP)}
          isDisabled={view.zoom <= MIN_ZOOM}
        >
          −
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('canvas.zoomReset')}
          onPress={() => zoomTo(1)}
        >
          <span className="flows-numeric">{Math.round(view.zoom * 100)}%</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('canvas.zoomIn')}
          onPress={() => zoomTo(view.zoom + ZOOM_STEP)}
          isDisabled={view.zoom >= MAX_ZOOM}
        >
          +
        </Button>
        <Button size="sm" variant="ghost" onPress={fit}>
          {t('canvas.fit')}
        </Button>
      </div>
      <div
        ref={viewport}
        className="flow-canvas-viewport"
        onPointerDown={onBackgroundDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div
          className="flow-canvas-plane"
          style={{
            width: bounds.width,
            height: bounds.height,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
          }}
        >
          <svg
            className="flow-edges"
            width={bounds.width}
            height={bounds.height}
            aria-hidden="true"
          >
            {edges.map((edge) =>
              edge.to ? (
                <g key={edge.key}>
                  <path
                    d={edgePath(edge.from, edge.to)}
                    className={
                      trail?.taken.has(edge.key)
                        ? 'flow-edge flow-edge-trail'
                        : !trail && edge.node.nodeId === selectedNodeId
                          ? 'flow-edge flow-edge-active'
                          : 'flow-edge'
                    }
                  />
                </g>
              ) : (
                <g key={edge.key}>
                  <path
                    d={`M${edge.from.x},${edge.from.y} v${STUB}`}
                    className={
                      edge.optional ? 'flow-edge flow-edge-optional' : 'flow-edge flow-edge-open'
                    }
                  />
                </g>
              ),
            )}
          </svg>
          {edges.map((edge) => (
            <span
              key={`label:${edge.key}`}
              aria-hidden="true"
              className={
                edge.to || edge.optional ? 'flow-port-label' : 'flow-port-label flow-port-open'
              }
              style={{ left: edge.from.x, top: edge.from.y + 4, maxWidth: Math.max(48, edge.room) }}
              title={edge.open}
            >
              {edge.short}
            </span>
          ))}
          <div role="group" aria-label={t('canvas.label')}>
            {order.map((nodeId) => {
              const node = findNode(document, nodeId)!;
              const p = point(nodeId);
              const count = problems.get(nodeId) ?? 0;
              const name = nodeName(t, node);
              const type = nodeTypeLabel(t, node);
              const summary = nodeSummary(
                t,
                node,
                i18n.language,
                promptName,
                subflowName,
                tableName,
              );
              return (
                <button
                  key={nodeId}
                  id={canvasNodeId(nodeId)}
                  type="button"
                  className="flow-node"
                  data-selected={nodeId === selectedNodeId || undefined}
                  data-problem={count > 0 || undefined}
                  data-visited={trail?.visited.has(nodeId) || undefined}
                  data-current={trail?.current === nodeId || undefined}
                  tabIndex={nodeId === rovingId ? 0 : -1}
                  aria-pressed={nodeId === selectedNodeId}
                  aria-label={[
                    t('canvas.nodeLabel', { type, name }),
                    count > 0 ? t('canvas.nodeProblems', { count }) : '',
                    trail?.current === nodeId
                      ? t('sim.nodeCurrent')
                      : trail?.visited.has(nodeId)
                        ? t('sim.nodeVisited')
                        : '',
                  ]
                    .filter(Boolean)
                    .join(', ')}
                  style={{ left: p.x, top: p.y, width: nodeWidth(node), height: NODE_HEIGHT }}
                  onFocus={() => setFocusId(nodeId)}
                  onClick={() => onSelect(nodeId)}
                  onKeyDown={(event) => onNodeKeyDown(event, nodeId)}
                  onPointerDown={(event) => {
                    if (readOnly || event.button !== 0) return;
                    const box = viewport.current!.getBoundingClientRect();
                    drag.current = {
                      kind: 'node',
                      nodeId,
                      dx: (event.clientX - box.left - view.x) / view.zoom - p.x,
                      dy: (event.clientY - box.top - view.y) / view.zoom - p.y,
                      moved: false,
                    };
                  }}
                >
                  <span className="flow-node-type">
                    <NodeIcon kind={nodeKind(node)} />
                    {type}
                    {count > 0 ? (
                      <span className="flow-node-problem" aria-hidden="true">
                        ⚠ {count}
                      </span>
                    ) : null}
                  </span>
                  <span className="flow-node-name">{name}</span>
                  {summary ? <span className="flow-node-summary">{summary}</span> : null}
                </button>
              );
            })}
          </div>
        </div>
        {nodes.length <= 2 && !readOnly ? (
          <p className="flow-canvas-hint">{t('canvas.empty')}</p>
        ) : null}
      </div>
      <svg
        className="flow-minimap"
        width={MINIMAP.width}
        height={MINIMAP.height}
        aria-hidden="true"
        onPointerDown={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          const x = (event.clientX - box.left) / miniScale;
          const y = (event.clientY - box.top) / miniScale;
          setView((current) => ({
            ...current,
            x: Math.round(vw / 2 - x * current.zoom),
            y: Math.round(vh / 2 - y * current.zoom),
          }));
        }}
      >
        {nodes.map((node) => {
          const p = layout.get(node.nodeId) ?? { x: 0, y: 0 };
          return (
            <rect
              key={node.nodeId}
              x={p.x * miniScale}
              y={p.y * miniScale}
              width={Math.max(2, nodeWidth(node) * miniScale)}
              height={Math.max(2, NODE_HEIGHT * miniScale)}
              className={
                problems.get(node.nodeId) ? 'flow-mini-node flow-mini-problem' : 'flow-mini-node'
              }
            />
          );
        })}
        <rect
          className="flow-mini-view"
          x={(-view.x / view.zoom) * miniScale}
          y={(-view.y / view.zoom) * miniScale}
          width={(vw / view.zoom) * miniScale}
          height={(vh / view.zoom) * miniScale}
        />
      </svg>
    </div>
  );
});

/** the keys of a phone */
const KEYPAD = [3, 8, 13].flatMap((y) => [3, 8, 13].map((x) => `M${x - 1} ${y}h2`)).join('');

export function NodeIcon({ kind }: { kind: string }) {
  const paths: Record<string, string> = {
    TRIGGER: 'M4 3l8 5-8 5z',
    PLAY: 'M2 3h12v8H6l-3 3v-3H2z',
    PLAY_AUDIO: 'M2 6h3l4-3v10l-4-3H2zM12 5.5a4 4 0 0 1 0 5',
    COLLECT_MENU: KEYPAD,
    COLLECT_DIGITS: KEYPAD,
    COLLECT: 'M8 2a5 5 0 0 1 5 5c0 2-1.5 3-3 3.5V12H6v-1.5C4.5 10 3 9 3 7a5 5 0 0 1 5-5zM6 14h4',
    CONDITION: 'M8 1l7 7-7 7-7-7z',
    SETVAR: 'M3 4h10M3 8h10M3 12h6',
    QUEUE: 'M2 4h12M2 8h12M2 12h12M12 10l2 2-2 2',
    END: 'M3 3h10v10H3z',
    BOT: 'M3 5h10v8H3zM8 2v3M6 8.5v1M10 8.5v1',
    API: 'M5 4L1 8l4 4M11 4l4 4-4 4M9 3L7 13',
    IDENTIFY: 'M8 2a3 3 0 1 1 0 6a3 3 0 0 1 0-6zM2.5 14c.8-3 3-4.5 5.5-4.5s4.7 1.5 5.5 4.5',
    // a grid with a magnifier: a row found in a table
    LOOKUP: 'M2 3h9v8H2zM2 7h9M6 3v8M11.5 10.5a2 2 0 1 1 0 .01M13 12l2 2',
    // a cassette: two reels on a tape
    VOICEMAIL:
      'M4.5 6a2.5 2.5 0 1 1 0 5a2.5 2.5 0 0 1 0-5zM11.5 6a2.5 2.5 0 1 1 0 5a2.5 2.5 0 0 1 0-5zM4.5 11h7',
    // an arrow leaving a box: the call goes out of the contact center
    TRANSFER: 'M9 3H3v10h6M7 8h8M12 5l3 3-3 3',
    // a box inside a box: a flow inside this one
    SUBFLOW: 'M2 3h12v10H2zM5 6h6v4H5z',
    // a star: how the customer rates the service
    SURVEY: 'M8 1.5l1.9 4 4.4.5-3.3 3 .9 4.4L8 11.2l-3.9 2.2.9-4.4-3.3-3 4.4-.5z',
    CALLBACK:
      'M3 2h3l1 3-1.5 1a7 7 0 0 0 3.5 3.5l1-1.5 3 1v3a1 1 0 0 1-1 1A11 11 0 0 1 2 3a1 1 0 0 1 1-1zM10 2h4v4M14 2l-4 4',
  };
  return (
    <svg className="flow-node-icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d={paths[kind] ?? paths[kind.split('_')[0]!] ?? paths.PLAY}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
    </svg>
  );
}
