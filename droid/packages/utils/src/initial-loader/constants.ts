import { DESKTOP_AUTH_CALLBACK_PATH } from '@factory/common/workos';

import type { DraftGlyph, DraftPoint, LoaderTip } from './types.ts';
import type {
  GitHubConnectOutcome,
  IntegrationFlowLoadingStage,
  IntegrationType,
} from '@factory/common/integrations';

export const LOADER_TIP_MOD_KEY = 'Mod';

/** Mod key labels, by platform. */
export const LOADER_TIP_MOD_LABELS = { mac: '⌘', other: 'Ctrl' } as const;

/* The composer's shortcuts, as listed in the keyboard shortcuts modal. One per
   glyph: each tip shows while its glyph draws. */
export const LOADER_TIPS: readonly LoaderTip[] = [
  { id: 'specMode', keys: ['Shift', 'Tab'] },
  { id: 'commandPalette', keys: [LOADER_TIP_MOD_KEY, 'K'] },
  { id: 'stop', keys: ['Esc'] },
  { id: 'reasoning', keys: ['Tab'] },
  { id: 'model', keys: ['Ctrl', 'N'] },
  { id: 'autonomy', keys: [LOADER_TIP_MOD_KEY, 'L'] },
];

const hexagon = (cx: number, cy: number): DraftPoint[] => {
  const rx = 77.27;
  const ry = 89.22;
  return [
    [cx - rx, cy - ry / 2],
    [cx, cy - ry],
    [cx + rx, cy - ry / 2],
    [cx + rx, cy + ry / 2],
    [cx, cy + ry],
    [cx - rx, cy + ry / 2],
  ];
};

export const DRAFT_GLYPHS: readonly DraftGlyph[] = [
  {
    id: 'code',
    shapes: [
      { kind: 'rect', x: 10, y: 179, w: 178, h: 178 },
      {
        kind: 'circle',
        cx: 156,
        cy: 198,
        r: 90,
        startAngle: 180,
        occludes: true,
      },
      {
        kind: 'poly',
        points: [
          [259, 8],
          [367, 186],
          [151, 186],
        ],
        closed: true,
        occludes: true,
      },
    ],
  },
  {
    id: 'documentation',
    shapes: [
      { kind: 'rect', x: 118, y: 18, w: 230, h: 230 },
      { kind: 'rect', x: 68, y: 68, w: 230, h: 230, occludes: true },
      { kind: 'rect', x: 18, y: 118, w: 230, h: 230, occludes: true },
    ],
  },
  {
    id: 'knowledge',
    shapes: [
      { kind: 'circle', cx: 124, cy: 124, r: 119, startAngle: 180 },
      { kind: 'circle', cx: 248, cy: 124, r: 119, startAngle: 270 },
      { kind: 'circle', cx: 248, cy: 248, r: 119, startAngle: 0 },
      { kind: 'circle', cx: 124, cy: 248, r: 119, startAngle: 90 },
    ],
  },
  {
    id: 'project',
    shapes: [
      { kind: 'circle', cx: 186, cy: 92, r: 80, startAngle: 90 },
      {
        kind: 'poly',
        points: [
          [186, 172],
          [186, 258],
        ],
      },
      {
        kind: 'poly',
        points: [
          [146, 161],
          [73, 226],
        ],
      },
      {
        kind: 'poly',
        points: [
          [226, 161],
          [299, 226],
        ],
      },
      { kind: 'circle', cx: 50, cy: 264, r: 46, startAngle: 315 },
      { kind: 'circle', cx: 186, cy: 304, r: 46, startAngle: 270 },
      { kind: 'circle', cx: 322, cy: 264, r: 46, startAngle: 225 },
    ],
  },
  {
    id: 'review',
    shapes: [
      {
        kind: 'poly',
        points: [
          [24, 20],
          [348, 20],
          [24, 126],
          [348, 126],
          [24, 232],
          [348, 232],
          [24, 338],
          [348, 338],
        ],
      },
    ],
  },
  {
    id: 'test',
    shapes: [
      { kind: 'poly', points: hexagon(184.88, 106.27), closed: true },
      { kind: 'poly', points: hexagon(94.31, 264.7), closed: true },
      { kind: 'poly', points: hexagon(275.36, 264.7), closed: true },
    ],
  },
];

/* The glyph is 80px, centered on a 120px canvas that leaves room for the
   centerlines to reach past it. */
export const DRAFT_CANVAS_PX = 120;
export const DRAFT_GLYPH_PX = 80;
export const DRAFT_VIEW_BOX = `0 0 ${DRAFT_CANVAS_PX} ${DRAFT_CANVAS_PX}`;

/* Glyph-local timeline in seconds, compressed by k from the full-size
   drafting sequence. */
const K = 0.82;
export const DRAFT_TIMING = {
  k: K,
  frame: { start: 0.5 * K, duration: 0.9 * K },
  trace: { start: 1.0 * K, stagger: 0.22 * K, duration: 0.9 * K },
  bounds: { start: 0.7 * K, duration: 0.8 * K },
  ink: { start: 2.3 * K, duration: 1.9 * K },
  settle: { start: 4.2 * K, duration: 0.6 * K },
  /* Once inked and cleared, the icon holds alone for 1s before fading. */
  fade: { start: (4.2 + 0.6) * K + 1.0, duration: 0.6 * K },
  tipFade: 1.0,
} as const;

export const DRAFT_GLYPH_MS = Math.round(
  (DRAFT_TIMING.fade.start + DRAFT_TIMING.fade.duration) * 1000
);
export const DRAFT_CYCLE_MS = DRAFT_GLYPH_MS * DRAFT_GLYPHS.length;

/**
 * The sessionStorage key the app sets before the desktop app reloads to
 * finish a sign-in. fillInitialLoader injects it into the static loader, which
 * reads it to keep saying "Signing in".
 */
export const SIGN_IN_RELOAD_STORAGE_KEY = 'factory:signInReload';

/**
 * Which URLs are a step of an integration connect, and the loading stage each
 * shows. The app resolves stages from it (@factory/utils/integrations), and
 * fillInitialLoader injects it as JSON into the static loader, which cannot
 * import modules. Plain strings only: Vite loads this file while reading its
 * config, where TypeScript enums cannot run.
 */
export const INTEGRATION_FLOW_LOADING_ROUTES = {
  closePath: '/close',
  oauthParam: 'oauth',
  handoffPath: '/integrations/handoff',
  /** The sign-in relay that opens the desktop app; not a connect step. */
  desktopCallbackPath: DESKTOP_AUTH_CALLBACK_PATH,
  /** Matches /settings/integrations/<integration>/<start|callback>. */
  flowPathPattern: '^/settings/integrations/([^/]+)/(start|callback)/?$',
  githubIntegrations: [
    'github',
    'github-personal',
  ] satisfies `${IntegrationType}`[],
  outcomeParam: 'githubConnect',
  repositoriesUpdatedParam: 'githubRepositoriesUpdated',
  outcomeStages: {
    connected: 'githubConnected',
    'install-requested': 'githubInstallRequested',
    'org-install-required': 'githubOrgInstallRequired',
  } satisfies Record<
    `${GitHubConnectOutcome}`,
    `${IntegrationFlowLoadingStage}`
  >,
} as const;
