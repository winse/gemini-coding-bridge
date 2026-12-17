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
  | 'arrow-up'
  | 'arrow-down'
  | 'stop-square'
  | 'alert-triangle'
  | 'info'
  | 'lightbulb'
  | 'shield-alert'
  | 'shield-check'
  | 'hand'
  | 'list-return'
  | 'corner-down-right'
  | 'trash'
  | 'more-horizontal'
  | 'bookmark'
  | 'infinity'
  | 'message-square'
  | 'pin'
  | 'archive'
  | 'more-vertical'
  | 'plus'
  | 'folder-plus'
  | 'sliders'
  | 'share'
  | 'mark-unread'
  | 'link'
  | 'external-link'
  | 'lock'
  | 'notebook'
  | 'clock'
  | 'square-pen'
  | 'settings'
  | 'list'
  | 'monitor'
  | 'sidebar-panel'
  | 'arrow-up-down'
  | 'calendar'
  | 'grip-vertical'
  | 'x'
  | 'download'
  | 'rotate-ccw'
  | 'agent-explore'
  | 'agent-coder'
  | 'agent-verifier'
  | 'agent-reviewer'
  | 'bp-menu-open'
  | 'bp-menu-closed'
  | 'bp-double-chevron-left'
  | 'bp-drawer-right'
  | 'bp-drawer-right-filled'
  | 'bp-filter'
  | 'bp-filter-remove'
  | 'bp-fullscreen'
  | 'bp-split-columns'
  | 'bp-double-chevron-right';

/**
 * Official 16px SVG path data from Palantir BlueprintJS (`@blueprintjs/icons`, resources/icons/16px).
 * Rendered as filled paths (`fill="currentColor"`, `fill-rule="evenodd"`) inside a 16x16 viewBox.
 */
export type BlueprintIconName =
  | 'bp-menu-open'
  | 'bp-menu-closed'
  | 'bp-double-chevron-left'
  | 'bp-drawer-right'
  | 'bp-drawer-right-filled'
  | 'bp-filter'
  | 'bp-filter-remove'
  | 'bp-fullscreen'
  | 'bp-split-columns'
  | 'bp-double-chevron-right';

const BLUEPRINT_ICON_PATHS: Record<BlueprintIconName, string> = {
  'bp-menu-open':
    'M9.99 11.99h-9c-.55 0-1 .45-1 1s.45 1 1 1h9c.55 0 1-.45 1-1s-.45-1-1-1m0-5h-9c-.55 0-1 .45-1 1s.45 1 1 1h9c.55 0 1-.45 1-1s-.45-1-1-1m0-5h-9c-.55 0-1 .45-1 1s.45 1 1 1h9c.55 0 1-.45 1-1s-.45-1-1-1m5.71 5.3-2-2a1.003 1.003 0 0 0-1.71.71v4a1.003 1.003 0 0 0 1.71.71l2-2c.18-.18.29-.43.29-.71s-.11-.53-.29-.71',
  'bp-menu-closed':
    'M14.99 6.99h-9c-.55 0-1 .45-1 1s.45 1 1 1h9c.55 0 1-.45 1-1s-.45-1-1-1m-12-2c-.28 0-.53.11-.71.29l-2 2a1.014 1.014 0 0 0 0 1.42l2 2a1.003 1.003 0 0 0 1.71-.71v-4c0-.55-.45-1-1-1m3-1h9c.55 0 1-.45 1-1s-.45-1-1-1h-9c-.55 0-1 .45-1 1s.45 1 1 1m9 8h-9c-.55 0-1 .45-1 1s.45 1 1 1h9c.55 0 1-.45 1-1s-.45-1-1-1',
  'bp-drawer-right':
    'M15 0a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V1a1 1 0 0 1 1-1zm-1 2h-4v12h4zM8 7H3.41L4.7 5.71c.19-.18.3-.43.3-.71a1.003 1.003 0 0 0-1.71-.71l-3 3C.11 7.47 0 7.72 0 8s.11.53.29.71l3 3a1.003 1.003 0 0 0 1.42-1.42L3.41 9H8z',
  'bp-double-chevron-left':
    'M7 8c0 .28.11.53.29.71l4 4a1.003 1.003 0 0 0 1.42-1.42L9.41 8l3.29-3.29c.19-.18.3-.43.3-.71a1.003 1.003 0 0 0-1.71-.71l-4 4C7.11 7.47 7 7.72 7 8m-4.71.71 4 4a1.003 1.003 0 0 0 1.42-1.42L4.41 8l3.29-3.29c.19-.18.3-.43.3-.71a1.003 1.003 0 0 0-1.71-.71l-4 4c-.18.18-.29.43-.29.71s.11.53.29.71',
  'bp-drawer-right-filled':
    'M9 0h6a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V1a1 1 0 0 1 1-1M8 7H3.41L4.7 5.71c.19-.18.3-.43.3-.71a1.003 1.003 0 0 0-1.71-.71l-3 3C.11 7.47 0 7.72 0 8s.11.53.29.71l3 3a1.003 1.003 0 0 0 1.42-1.42L3.41 9H8z',
  'bp-filter':
    'M13.99.99h-12a1.003 1.003 0 0 0-.71 1.71l4.71 4.71V14a1.003 1.003 0 0 0 1.71.71l2-2c.18-.18.29-.43.29-.71V7.41L14.7 2.7a1.003 1.003 0 0 0-.71-1.71',
  'bp-filter-remove':
    'M12 2c0-.55-.45-1-1-1H1a1.003 1.003 0 0 0-.71 1.71L4 6.41V12a1.003 1.003 0 0 0 1.71.71l2-2c.18-.18.29-.43.29-.71V6.41l3.71-3.71c.18-.17.29-.42.29-.7m2.41 10 1.29-1.29c.19-.18.3-.43.3-.71a1.003 1.003 0 0 0-1.71-.71L13 10.59 11.71 9.3A.97.97 0 0 0 11 9a1.003 1.003 0 0 0-.71 1.71l1.3 1.29-1.29 1.29c-.19.18-.3.43-.3.71a1.003 1.003 0 0 0 1.71.71l1.29-1.3 1.29 1.29c.18.19.43.3.71.3a1.003 1.003 0 0 0 .71-1.71z',
  'bp-fullscreen':
    'M3.41 2H5c.55 0 1-.45 1-1s-.45-1-1-1H1C.45 0 0 .45 0 1v4c0 .55.45 1 1 1s1-.45 1-1V3.41L5.29 6.7c.18.19.43.3.71.3a1.003 1.003 0 0 0 .71-1.71zM6 9c-.28 0-.53.11-.71.29L2 12.59V11c0-.55-.45-1-1-1s-1 .45-1 1v4c0 .55.45 1 1 1h4c.55 0 1-.45 1-1s-.45-1-1-1H3.41l3.29-3.29c.19-.18.3-.43.3-.71 0-.55-.45-1-1-1m9 1c-.55 0-1 .45-1 1v1.59L10.71 9.3A.97.97 0 0 0 10 9a1.003 1.003 0 0 0-.71 1.71l3.3 3.29H11c-.55 0-1 .45-1 1s.45 1 1 1h4c.55 0 1-.45 1-1v-4c0-.55-.45-1-1-1m0-10h-4c-.55 0-1 .45-1 1s.45 1 1 1h1.59l-3.3 3.29a1.003 1.003 0 0 0 1.42 1.42L14 3.41V5c0 .55.45 1 1 1s1-.45 1-1V1c0-.55-.45-1-1-1',
  'bp-split-columns':
    'M12 10a1.003 1.003 0 0 0 1.71.71l2-2c.18-.18.29-.43.29-.71s-.11-.53-.29-.71l-2-2a1.003 1.003 0 0 0-1.42 1.42l.3.29H9V2h3v1.71c.31-.13.64-.21 1-.21s.69.08 1 .21V1c0-.55-.45-1-1-1H3c-.55 0-1 .45-1 1v2.71c.31-.13.64-.21 1-.21s.69.08 1 .21V2h3v5H3.41l.29-.29c.19-.18.3-.43.3-.71a1.003 1.003 0 0 0-1.71-.71l-2 2C.11 7.47 0 7.72 0 8s.11.53.29.71l2 2a1.003 1.003 0 0 0 1.42-1.42L3.41 9H7v5H4v-1.71c-.31.13-.64.21-1 .21s-.69-.08-1-.21V15c0 .55.45 1 1 1h10c.55 0 1-.45 1-1v-2.71c-.31.13-.64.21-1 .21s-.69-.08-1-.21V14H9V9h3.59l-.29.29c-.19.18-.3.43-.3.71',
  'bp-double-chevron-right':
    'M9 8c0-.28-.11-.53-.29-.71l-4-4a1.003 1.003 0 0 0-1.42 1.42L6.59 8 3.3 11.29c-.19.18-.3.43-.3.71a1.003 1.003 0 0 0 1.71.71l4-4C8.89 8.53 9 8.28 9 8m4.71-.71-4-4a1.003 1.003 0 0 0-1.42 1.42L11.59 8 8.3 11.29c-.19.18-.3.43-.3.71a1.003 1.003 0 0 0 1.71.71l4-4c.18-.18.29-.43.29-.71s-.11-.53-.29-.71',
};

type LinearIconName = Exclude<WorkbenchIconName, BlueprintIconName>;

type SvgPrimitive =
  | { tag: 'path'; d: string; fill?: string; stroke?: string; strokeWidth?: string }
  | { tag: 'rect'; x: string; y: string; width: string; height: string; rx?: string; fill?: string; stroke?: string }
  | { tag: 'circle'; cx: string; cy: string; r: string; fill?: string }
  | { tag: 'line'; x1: string; y1: string; x2: string; y2: string };

const ICON_SHAPES: Record<LinearIconName, readonly SvgPrimitive[]> = {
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
  'arrow-up': [
    { tag: 'path', d: 'M8 12.6V3.5', strokeWidth: '1.8' },
    { tag: 'path', d: 'M4.3 7L8 3.3 11.7 7', strokeWidth: '1.8' },
  ],
  'arrow-down': [
    { tag: 'path', d: 'M8 3.2v9.2' },
    { tag: 'path', d: 'M4.4 9.1L8 12.7l3.6-3.6' },
  ],
  'stop-square': [
    { tag: 'rect', x: '4.4', y: '4.4', width: '7.2', height: '7.2', rx: '1.5', fill: 'currentColor', stroke: 'none' },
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
  'shield-check': [
    { tag: 'path', d: 'M8 2.2l4.8 1.9v3.7c0 3-2 5.2-4.8 6.1-2.8-.9-4.8-3.1-4.8-6.1V4.1L8 2.2z' },
    { tag: 'path', d: 'M5.9 8.1l1.5 1.5 2.8-3' },
  ],
  hand: [
    { tag: 'path', d: 'M11.6 7.5V4.4a.85.85 0 0 0-1.7 0V7' },
    { tag: 'path', d: 'M9.9 6.6V3.5a.85.85 0 0 0-1.7 0v3.3' },
    { tag: 'path', d: 'M8.2 6.8V4.1a.85.85 0 0 0-1.7 0v4.4' },
    { tag: 'path', d: 'M6.5 8.6L5.2 7.3a.9.9 0 0 0-1.3 1.25l2.6 3.75A3.6 3.6 0 0 0 9.45 13.8h.35a3.5 3.5 0 0 0 3.5-3.5V6.2a.85.85 0 0 0-1.7 0v1.5' },
  ],
  'list-return': [
    { tag: 'line', x1: '5.8', y1: '4.2', x2: '12.5', y2: '4.2' },
    { tag: 'line', x1: '5.8', y1: '7.4', x2: '10.8', y2: '7.4' },
    { tag: 'path', d: 'M3.2 4.2v5.4a1.6 1.6 0 0 0 1.6 1.6h7.2' },
    { tag: 'path', d: 'M9.8 9.1l2.2 2.1-2.2 2.1' },
  ],
  'corner-down-right': [
    { tag: 'path', d: 'M3.4 4.2v4.3a1.5 1.5 0 0 0 1.5 1.5h7.5' },
    { tag: 'path', d: 'M9.8 7.5l2.6 2.5-2.6 2.5' },
  ],
  trash: [
    { tag: 'line', x1: '3', y1: '4.4', x2: '13', y2: '4.4' },
    { tag: 'path', d: 'M6 4.4V3.2a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.2' },
    { tag: 'path', d: 'M4.4 4.4l.6 8.2a1.1 1.1 0 0 0 1.1 1h3.8a1.1 1.1 0 0 0 1.1-1l.6-8.2' },
    { tag: 'line', x1: '6.7', y1: '7.1', x2: '6.7', y2: '11.1' },
    { tag: 'line', x1: '9.3', y1: '7.1', x2: '9.3', y2: '11.1' },
  ],
  'more-horizontal': [
    { tag: 'circle', cx: '4', cy: '8', r: '1.05', fill: 'currentColor' },
    { tag: 'circle', cx: '8', cy: '8', r: '1.05', fill: 'currentColor' },
    { tag: 'circle', cx: '12', cy: '8', r: '1.05', fill: 'currentColor' },
  ],
  bookmark: [
    { tag: 'path', d: 'M4.4 2.6h7.2a1 1 0 0 1 1 1v10.2L8 11.1l-4.6 2.7V3.6a1 1 0 0 1 1-1z' },
  ],
  infinity: [
    {
      tag: 'path',
      d: 'M5.1 10.6a2.6 2.6 0 1 1 0-5.2c1.45 0 2.2 1.25 2.9 2.6.7 1.35 1.45 2.6 2.9 2.6a2.6 2.6 0 1 0 0-5.2c-1.45 0-2.2 1.25-2.9 2.6-.7 1.35-1.45 2.6-2.9 2.6z',
    },
  ],
  'message-square': [
    {
      tag: 'path',
      d: 'M13.2 10a1.3 1.3 0 0 1-1.3 1.3H5.4L2.8 13.6V4.1a1.3 1.3 0 0 1 1.3-1.3h7.8a1.3 1.3 0 0 1 1.3 1.3V10z',
    },
  ],
  pin: [
    { tag: 'path', d: 'M5.6 2.6h4.8l-.8 3.8 1.9 1.9v1.1H4.5V8.3l1.9-1.9-.8-3.8z' },
    { tag: 'line', x1: '8', y1: '9.4', x2: '8', y2: '13.8' },
  ],
  archive: [
    { tag: 'rect', x: '2.4', y: '3', width: '11.2', height: '2.8', rx: '0.8' },
    { tag: 'path', d: 'M3.5 5.8v6.2a1.1 1.1 0 0 0 1.1 1.1h6.8a1.1 1.1 0 0 0 1.1-1.1V5.8' },
    { tag: 'line', x1: '8', y1: '7.6', x2: '8', y2: '11' },
    { tag: 'path', d: 'M6.4 9.5L8 11.1l1.6-1.6' },
  ],
  'more-vertical': [
    { tag: 'circle', cx: '8', cy: '3.8', r: '1.05', fill: 'currentColor' },
    { tag: 'circle', cx: '8', cy: '8', r: '1.05', fill: 'currentColor' },
    { tag: 'circle', cx: '8', cy: '12.2', r: '1.05', fill: 'currentColor' },
  ],
  plus: [
    { tag: 'line', x1: '8', y1: '3.2', x2: '8', y2: '12.8' },
    { tag: 'line', x1: '3.2', y1: '8', x2: '12.8', y2: '8' },
  ],
  'folder-plus': [
    {
      tag: 'path',
      d: 'M2.2 4.4A1.2 1.2 0 0 1 3.4 3.2h3l1.3 1.5h4.9a1.2 1.2 0 0 1 1.2 1.2v5.9a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2V4.4z',
    },
    { tag: 'line', x1: '8', y1: '7', x2: '8', y2: '10.8' },
    { tag: 'line', x1: '6.1', y1: '8.9', x2: '9.9', y2: '8.9' },
  ],
  sliders: [
    { tag: 'line', x1: '2.6', y1: '4.5', x2: '13.4', y2: '4.5' },
    { tag: 'line', x1: '2.6', y1: '8', x2: '13.4', y2: '8' },
    { tag: 'line', x1: '2.6', y1: '11.5', x2: '13.4', y2: '11.5' },
    { tag: 'circle', cx: '5.5', cy: '4.5', r: '1.2', fill: 'currentColor' },
    { tag: 'circle', cx: '10.5', cy: '8', r: '1.2', fill: 'currentColor' },
    { tag: 'circle', cx: '6.8', cy: '11.5', r: '1.2', fill: 'currentColor' },
  ],
  share: [
    { tag: 'circle', cx: '11.6', cy: '3.8', r: '1.5' },
    { tag: 'circle', cx: '4.4', cy: '8', r: '1.5' },
    { tag: 'circle', cx: '11.6', cy: '12.2', r: '1.5' },
    { tag: 'line', x1: '5.8', y1: '7.2', x2: '10.2', y2: '4.6' },
    { tag: 'line', x1: '5.8', y1: '8.8', x2: '10.2', y2: '11.4' },
  ],
  'mark-unread': [
    {
      tag: 'path',
      d: 'M9.3 3H4a1.2 1.2 0 0 0-1.2 1.2v8.8l2.4-2h6.8a1.2 1.2 0 0 0 1.2-1.2V6.8',
    },
    { tag: 'circle', cx: '12.2', cy: '3.8', r: '1.5', fill: 'currentColor' },
  ],
  link: [
    { tag: 'path', d: 'M6.8 9.2l2.4-2.4' },
    {
      tag: 'path',
      d: 'M9 10.6l-1.4 1.4a2.4 2.4 0 0 1-3.4-3.4L5.6 7.2',
    },
    {
      tag: 'path',
      d: 'M7 5.4L8.4 4a2.4 2.4 0 0 1 3.4 3.4L10.4 8.8',
    },
  ],
  'external-link': [
    {
      tag: 'path',
      d: 'M12.6 8.8v3a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 11.8V4.6a1.2 1.2 0 0 1 1.2-1.2h3',
    },
    { tag: 'path', d: 'M9.6 3h3.4v3.4' },
    { tag: 'line', x1: '7.4', y1: '8.6', x2: '13', y2: '3' },
  ],
  notebook: [
    { tag: 'rect', x: '3.4', y: '2.5', width: '9.4', height: '11', rx: '1.2' },
    { tag: 'line', x1: '6.2', y1: '2.5', x2: '6.2', y2: '13.5' },
    { tag: 'line', x1: '8.3', y1: '5.8', x2: '10.8', y2: '5.8' },
    { tag: 'line', x1: '8.3', y1: '8.2', x2: '10.8', y2: '8.2' },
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
  clock: [
    { tag: 'circle', cx: '8', cy: '8', r: '5.8' },
    { tag: 'path', d: 'M8 4.8v3.4l2.3 1.4' },
  ],
  lock: [
    { tag: 'rect', x: '3.2', y: '7.2', width: '9.6', height: '6.6', rx: '1.5' },
    { tag: 'path', d: 'M5.4 7.2V5.3a2.6 2.6 0 0 1 5.2 0v1.9' },
  ],
  'square-pen': [
    { tag: 'path', d: 'M7.4 3H4a1.4 1.4 0 0 0-1.4 1.4V12A1.4 1.4 0 0 0 4 13.4h7.6A1.4 1.4 0 0 0 13 12V8.6' },
    { tag: 'path', d: 'M11.7 2.5a1.2 1.2 0 0 1 1.7 1.7L8.2 9.4l-2.3.6.6-2.3 5.2-5.2z' },
  ],
  settings: [
    { tag: 'circle', cx: '8', cy: '8', r: '2.2' },
    {
      tag: 'path',
      d: 'M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1',
    },
  ],
  list: [
    { tag: 'circle', cx: '3.2', cy: '4.5', r: '0.8', fill: 'currentColor' },
    { tag: 'circle', cx: '3.2', cy: '8', r: '0.8', fill: 'currentColor' },
    { tag: 'circle', cx: '3.2', cy: '11.5', r: '0.8', fill: 'currentColor' },
    { tag: 'line', x1: '5.8', y1: '4.5', x2: '13.2', y2: '4.5' },
    { tag: 'line', x1: '5.8', y1: '8', x2: '13.2', y2: '8' },
    { tag: 'line', x1: '5.8', y1: '11.5', x2: '13.2', y2: '11.5' },
  ],
  monitor: [
    { tag: 'rect', x: '2.2', y: '3', width: '11.6', height: '7.8', rx: '1.3' },
    { tag: 'line', x1: '5.6', y1: '13.2', x2: '10.4', y2: '13.2' },
    { tag: 'line', x1: '8', y1: '10.8', x2: '8', y2: '13.2' },
  ],
  'sidebar-panel': [
    { tag: 'rect', x: '2.2', y: '2.8', width: '11.6', height: '10.4', rx: '1.8' },
    { tag: 'line', x1: '6.2', y1: '2.8', x2: '6.2', y2: '13.2' },
  ],
  'arrow-up-down': [
    { tag: 'path', d: 'M5.4 12.6V3.4' },
    { tag: 'path', d: 'M3.2 5.6L5.4 3.4l2.2 2.2' },
    { tag: 'path', d: 'M10.6 3.4v9.2' },
    { tag: 'path', d: 'M8.4 10.4l2.2 2.2 2.2-2.2' },
  ],
  calendar: [
    { tag: 'rect', x: '2.4', y: '3.6', width: '11.2', height: '9.8', rx: '1.5' },
    { tag: 'line', x1: '5.4', y1: '2.2', x2: '5.4', y2: '4.6' },
    { tag: 'line', x1: '10.6', y1: '2.2', x2: '10.6', y2: '4.6' },
    { tag: 'line', x1: '2.4', y1: '6.8', x2: '13.6', y2: '6.8' },
  ],
  'grip-vertical': [
    { tag: 'circle', cx: '6', cy: '4', r: '0.9', fill: 'currentColor' },
    { tag: 'circle', cx: '10', cy: '4', r: '0.9', fill: 'currentColor' },
    { tag: 'circle', cx: '6', cy: '8', r: '0.9', fill: 'currentColor' },
    { tag: 'circle', cx: '10', cy: '8', r: '0.9', fill: 'currentColor' },
    { tag: 'circle', cx: '6', cy: '12', r: '0.9', fill: 'currentColor' },
    { tag: 'circle', cx: '10', cy: '12', r: '0.9', fill: 'currentColor' },
  ],
  x: [
    { tag: 'line', x1: '4', y1: '4', x2: '12', y2: '12' },
    { tag: 'line', x1: '12', y1: '4', x2: '4', y2: '12' },
  ],
  download: [
    { tag: 'path', d: 'M8 2.8v7.2' },
    { tag: 'path', d: 'M5.2 7.5L8 10.3l2.8-2.8' },
    { tag: 'path', d: 'M3 12.6h10' },
  ],
  'rotate-ccw': [
    { tag: 'path', d: 'M3.3 8.2a4.8 4.8 0 1 0 1.3-3.5L3 6.2' },
    { tag: 'path', d: 'M3 3.1v3.1h3.1' },
  ],
  'agent-reviewer': [
    { tag: 'circle', cx: '8', cy: '8', r: '4.8' },
    { tag: 'circle', cx: '8', cy: '8', r: '1.9', fill: 'currentColor' },
  ],
};

function isBlueprintIconName(name: WorkbenchIconName): name is BlueprintIconName {
  return name in BLUEPRINT_ICON_PATHS;
}

export function createWorkbenchIcon(name: WorkbenchIconName, className = 'wb-svg-icon'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);

  if (isBlueprintIconName(name)) {
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('stroke', 'none');
    svg.dataset.bpIcon = name.slice(3);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', BLUEPRINT_ICON_PATHS[name]);
    path.setAttribute('fill-rule', 'evenodd');
    svg.appendChild(path);
    return svg;
  }

  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name.startsWith('agent-') ? '1.6' : '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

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
      if (shape.fill) node.setAttribute('fill', shape.fill);
      if (shape.stroke) node.setAttribute('stroke', shape.stroke);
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

const GEMINI_LOADER_DOTS: ReadonlyArray<{ cx: string; cy: string; r: string }> = [
  { cx: '8', cy: '3.5', r: '1.5' },
  { cx: '12.5', cy: '8', r: '1.5' },
  { cx: '8', cy: '12.5', r: '1.5' },
  { cx: '3.5', cy: '8', r: '1.5' },
];

/**
 * Minimal 4-dot Gemini-inspired thinking loader built via `document.createElementNS` (zero `innerHTML`).
 */
export function createGeminiThinkingLoader(extraClass = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', ['wb-gemini-loader', extraClass].filter(Boolean).join(' '));
  svg.dataset.testid = 'wb-gemini-loader';

  for (const dot of GEMINI_LOADER_DOTS) {
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('cx', dot.cx);
    circle.setAttribute('cy', dot.cy);
    circle.setAttribute('r', dot.r);
    circle.setAttribute('class', 'wb-gemini-dot');
    svg.appendChild(circle);
  }

  return svg;
}
