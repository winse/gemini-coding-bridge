/**
 * Crisp 16x16 linear SVG icons created strictly via `document.createElementNS` (zero `innerHTML`).
 * Restrained neutral strokes modeled for calm, high-density coding conversations.
 */
const SVG_NS = 'http://www.w3.org/2000/svg';

export type WorkbenchIconName =
  | 'chevron-right'
  | 'chevron-down'
  | 'terminal'
  | 'file-text'
  | 'file-code'
  | 'braces'
  | 'folder'
  | 'search'
  | 'pencil'
  | 'plug'
  | 'layers'
  | 'copy'
  | 'check'
  | 'arrow-down'
  | 'alert-triangle'
  | 'info'
  | 'lightbulb'
  | 'shield-alert'
  | 'bookmark'
  | 'agent-explore'
  | 'agent-coder'
  | 'agent-verifier'
  | 'agent-reviewer';

type SvgPrimitive =
  | { tag: 'path'; d: string; fill?: string; stroke?: string; strokeWidth?: string }
  | { tag: 'rect'; x: string; y: string; width: string; height: string; rx?: string }
  | { tag: 'circle'; cx: string; cy: string; r: string; fill?: string }
  | { tag: 'line'; x1: string; y1: string; x2: string; y2: string };

const ICON_SHAPES: Record<WorkbenchIconName, readonly SvgPrimitive[]> = {
  'chevron-right': [{ tag: 'path', d: 'M6 4l4 4-4 4' }],
  'chevron-down': [{ tag: 'path', d: 'M4 6l4 4 4-4' }],
  terminal: [
    { tag: 'rect', x: '2', y: '3', width: '12', height: '10', rx: '2.2' },
    { tag: 'path', d: 'M5 6.5L7.2 8.2 5 9.9' },
    { tag: 'line', x1: '8.5', y1: '9.9', x2: '11', y2: '9.9' },
  ],
  'file-text': [
    { tag: 'path', d: 'M4.5 2.2h4.8l2.7 2.7v8.9a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z' },
    { tag: 'path', d: 'M9.2 2.2v2.8H12' },
    { tag: 'line', x1: '5.8', y1: '8.2', x2: '10.2', y2: '8.2' },
    { tag: 'line', x1: '5.8', y1: '10.7', x2: '9.2', y2: '10.7' },
  ],
  'file-code': [
    { tag: 'path', d: 'M4.5 2.2h4.8l2.7 2.7v8.9a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1z' },
    { tag: 'path', d: 'M9.2 2.2v2.8H12' },
    { tag: 'path', d: 'M6.8 8.3L5.4 9.7l1.4 1.4' },
    { tag: 'path', d: 'M9.2 8.3l1.4 1.4-1.4 1.4' },
  ],
  braces: [
    { tag: 'path', d: 'M5.5 3.2C4.4 3.2 4 3.9 4 4.8v1.5c0 .8-.4 1.4-1.2 1.7.8.3 1.2.9 1.2 1.7v1.5c0 .9.4 1.6 1.5 1.6' },
    { tag: 'path', d: 'M10.5 3.2c1.1 0 1.5.7 1.5 1.6v1.5c0 .8.4 1.4 1.2 1.7-.8.3-1.2.9-1.2 1.7v1.5c0 .9-.4 1.6-1.5 1.6' },
  ],
  folder: [
    { tag: 'path', d: 'M2.2 4.4A1.2 1.2 0 0 1 3.4 3.2h3l1.3 1.5h4.9a1.2 1.2 0 0 1 1.2 1.2v5.9a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.4z' },
    { tag: 'line', x1: '2.4', y1: '6.8', x2: '13.6', y2: '6.8' },
  ],
  search: [
    { tag: 'circle', cx: '7.1', cy: '7.1', r: '4.1' },
    { tag: 'path', d: 'M10.2 10.2L13.4 13.4' },
  ],
  pencil: [
    { tag: 'path', d: 'M10.8 2.8l2.4 2.4-7.4 7.4-3 .6.6-3 7.4-7.4z' },
    { tag: 'path', d: 'M9.4 4.2l2.4 2.4' },
  ],
  plug: [
    { tag: 'path', d: 'M6 2.6v3' },
    { tag: 'path', d: 'M10 2.6v3' },
    { tag: 'path', d: 'M4.4 5.6h7.2v2.2a3.6 3.6 0 0 1-7.2 0V5.6z' },
    { tag: 'path', d: 'M8 11.4v2.2' },
  ],
  layers: [
    { tag: 'path', d: 'M8 2.6L2.4 5.8 8 9l5.6-3.2L8 2.6z' },
    { tag: 'path', d: 'M2.4 8.5L8 11.7l5.6-3.2' },
    { tag: 'path', d: 'M2.4 11.1L8 14.2l5.6-3.1' },
  ],
  copy: [
    { tag: 'rect', x: '5.6', y: '5.6', width: '7.4', height: '7.4', rx: '1.4' },
    { tag: 'path', d: 'M10.4 5.6V4.2A1.2 1.2 0 0 0 9.2 3H4.2A1.2 1.2 0 0 0 3 4.2v5a1.2 1.2 0 0 0 1.2 1.2h1.4' },
  ],
  check: [{ tag: 'path', d: 'M3.4 8.3l3.1 3.1 6.1-6.5' }],
  'arrow-down': [
    { tag: 'path', d: 'M8 3.2v9.2' },
    { tag: 'path', d: 'M4.4 9.1L8 12.7l3.6-3.6' },
  ],
  'alert-triangle': [
    { tag: 'path', d: 'M7.15 2.7a1 1 0 0 1 1.7 0l5.1 8.9a1 1 0 0 1-.85 1.5H2.9a1 1 0 0 1-.85-1.5l5.1-8.9z' },
    { tag: 'line', x1: '8', y1: '6.2', x2: '8', y2: '9.2' },
    { tag: 'circle', cx: '8', cy: '11.2', r: '0.75', fill: 'currentColor' },
  ],
  info: [
    { tag: 'circle', cx: '8', cy: '8', r: '5.8' },
    { tag: 'line', x1: '8', y1: '7.4', x2: '8', y2: '11.2' },
    { tag: 'circle', cx: '8', cy: '5.2', r: '0.75', fill: 'currentColor' },
  ],
  lightbulb: [
    { tag: 'path', d: 'M5.6 10.6c-.9-.7-1.5-1.8-1.5-3.1a3.9 3.9 0 1 1 7.8 0c0 1.3-.6 2.4-1.5 3.1-.4.3-.6.8-.6 1.3v.3H6.2v-.3c0-.5-.2-1-.6-1.3z' },
    { tag: 'line', x1: '6.4', y1: '13.7', x2: '9.6', y2: '13.7' },
  ],
  'shield-alert': [
    { tag: 'path', d: 'M8 2.2l4.8 1.9v3.7c0 3-2 5.2-4.8 6.1-2.8-.9-4.8-3.1-4.8-6.1V4.1L8 2.2z' },
    { tag: 'line', x1: '8', y1: '5.8', x2: '8', y2: '8.9' },
    { tag: 'circle', cx: '8', cy: '10.9', r: '0.75', fill: 'currentColor' },
  ],
  bookmark: [
    { tag: 'path', d: 'M4.4 2.6h7.2a1 1 0 0 1 1 1v10.2L8 11.1l-4.6 2.7V3.6a1 1 0 0 1 1-1z' },
  ],
  'agent-explore': [
    { tag: 'line', x1: '8', y1: '2.5', x2: '8', y2: '13.5' },
    { tag: 'line', x1: '3.2', y1: '5.2', x2: '12.8', y2: '10.8' },
    { tag: 'line', x1: '12.8', y1: '5.2', x2: '3.2', y2: '10.8' },
  ],
  'agent-coder': [
    { tag: 'circle', cx: '8', cy: '8', r: '4.6', fill: 'currentColor' },
    { tag: 'path', d: 'M8 5.4v5.2M5.4 8h5.2', stroke: '#ffffff', strokeWidth: '1.3' },
  ],
  'agent-verifier': [
    { tag: 'path', d: 'M8 2.4l1.6 3.7 3.8 1.9-3.8 1.9L8 13.6l-1.6-3.7L2.6 8l3.8-1.9L8 2.4z', fill: 'currentColor' },
  ],
  'agent-reviewer': [
    { tag: 'circle', cx: '8', cy: '8', r: '4.8' },
    { tag: 'circle', cx: '8', cy: '8', r: '1.9', fill: 'currentColor' },
  ],
};

export function createWorkbenchIcon(name: WorkbenchIconName, className = 'wb-svg-icon'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name.startsWith('agent-') ? '1.6' : '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);

  for (const shape of ICON_SHAPES[name]) {
    const node = document.createElementNS(SVG_NS, shape.tag);
    if (shape.tag === 'path') {
      node.setAttribute('d', shape.d);
      if (shape.fill) node.setAttribute('fill', shape.fill);
      if (shape.stroke) node.setAttribute('stroke', shape.stroke);
      if (shape.strokeWidth) node.setAttribute('stroke-width', shape.strokeWidth);
    } else if (shape.tag === 'rect') {
      node.setAttribute('x', shape.x);
      node.setAttribute('y', shape.y);
      node.setAttribute('width', shape.width);
      node.setAttribute('height', shape.height);
      if (shape.rx) node.setAttribute('rx', shape.rx);
    } else if (shape.tag === 'circle') {
      node.setAttribute('cx', shape.cx);
      node.setAttribute('cy', shape.cy);
      node.setAttribute('r', shape.r);
      if (shape.fill) {
        node.setAttribute('fill', shape.fill);
        node.setAttribute('stroke', 'none');
      }
    } else if (shape.tag === 'line') {
      node.setAttribute('x1', shape.x1);
      node.setAttribute('y1', shape.y1);
      node.setAttribute('x2', shape.x2);
      node.setAttribute('y2', shape.y2);
    }
    svg.appendChild(node);
  }
  return svg;
}
