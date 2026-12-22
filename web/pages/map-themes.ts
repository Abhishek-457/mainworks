import type { CSSProperties } from 'react';
import type { MapTheme } from '../../src/model/map-preferences';

/**
 * GY-5118: the Map's three themes — Frontier, Highlands and Colony — each as design/map/reference.html
 * states it, in one place: ground, sky, light, walls and windows, the lot, roads, trees, a roof colour
 * per district and the HUD. The 3D scene (map-3d.tsx) reads the tokens, the 2D view (map-2d.tsx) and
 * the HUD read them as the page's CSS variables ({@link mapThemeStyle}), and the town takes its
 * district roofs from here (map-town.ts), so each theme is the owner-approved one wherever it shows.
 */

export interface MapThemeTokens {
  /** What the switch reads. */
  name: string;
  sky: string;
  ground: string;
  /** The ground's texture: broad blotches, fine specks and the dots scattered over them. */
  groundBlotches: readonly string[];
  groundSpecks: readonly string[];
  groundDots: readonly string[];
  /** A district's lot, and (in the 2D view) the footprint a building leaves on it. */
  pad: string;
  footprint: string;
  /** Two wall tones, alternated from building to building. */
  walls: readonly [string, string];
  windowFrame: string;
  windowGlass: string;
  windowTop: string;
  /** A road carrying observed links, one carrying an inferred link, and the yard's spur. */
  road: string;
  roadInferred: string;
  spur: string;
  light: {
    hemisphere: { sky: string; ground: string; intensity: number };
    /** The sun stands in the design's direction, raised for the product's larger base. */
    sun: { colour: string; intensity: number; position: readonly [number, number, number] };
  };
  /** How thick the trees stand beside the base, and how they look. */
  trees: { density: number; round: boolean; pine: readonly string[]; bush: readonly string[] };
  /** One roof colour per district, in the layout engine's order: the design's seven first. */
  districts: readonly string[];
  /** The Mainworks line: the factory, the yard and their signs. */
  line: string;
  hud: { glass: string; edge: string; accent: string; onAccent: string; ink: string };
}

/** What every theme shares: metal, tanks, chimneys, crates, the tower glass, the bots' own colours. */
export const sceneColours = {
  metal: '#d9e0e3', dark: '#36414a', tank: '#f2f4f5', chimney: '#f2ede4', chimneyBand: '#e5675a',
  glass: '#8fd3ea', glassGlow: '#2a7c99', beacon: '#ff3a2a',
  crate: ['#c79a5d', '#9d7a4c', '#b58a52'], trunk: '#7a5a3c',
  bots: ['#ff8a4c', '#2fd6b4', '#a98bff', '#f2f4f6', '#4ea8ff', '#ffd166'],
} as const;

const hud = { ink: '#eef4f6' } as const;

export const mapThemes: Record<MapTheme, MapThemeTokens> = {
  frontier: {
    name: 'Frontier',
    sky: '#d2ad7c', ground: '#b8925c',
    groundBlotches: ['rgba(120,86,50,.35)', 'rgba(214,180,124,.35)', 'rgba(96,70,44,.3)'],
    groundSpecks: ['#c29c64', '#ad8752', '#caa76f', '#9e7a4a', '#d4b47e'], groundDots: ['#6b5a3a', '#7c6b45'],
    pad: '#7c7466', footprint: '#5f5a50',
    walls: ['#8d9294', '#7f8689'], windowFrame: '#5c6266', windowGlass: '#1d2a31', windowTop: '#4f7486',
    road: '#2c2e31', roadInferred: '#7d8186', spur: '#2f3134',
    light: {
      hemisphere: { sky: '#ffe6c2', ground: '#6b4a2a', intensity: 0.62 },
      sun: { colour: '#ffc98f', intensity: 1.6, position: [-85, 88, 58] },
    },
    trees: { density: 1, round: false, pine: ['#4d5a34', '#5b6338', '#43502f'], bush: ['#8a8170', '#77705f', '#6f6a55', '#7b8048', '#9a8c6c'] },
    districts: ['#3f63d8', '#d6402f', '#e8a020', '#8a8f2c', '#c9572b', '#2f9c8a', '#d4874a', '#7a4fb0', '#2f6fb0', '#a03a6e', '#5a8a2a', '#8a6a3a'],
    line: '#d4874a',
    hud: { glass: 'linear-gradient(180deg,rgba(46,49,52,.92),rgba(20,22,24,.92))', edge: '#6b6f72', accent: '#ffb648', onAccent: '#1b1407', ...hud },
  },
  highlands: {
    name: 'Highlands',
    sky: '#9ec3f0', ground: '#4f8a35',
    groundBlotches: ['rgba(40,90,30,.4)', 'rgba(120,170,70,.35)', 'rgba(90,120,40,.3)'],
    groundSpecks: ['#5a9a3c', '#478030', '#66a845', '#3f732a', '#72b04c'], groundDots: ['#f2d34f', '#e98ab0'],
    pad: '#9a917f', footprint: '#6f6858',
    walls: ['#cdbf9f', '#bfae8a'], windowFrame: '#5a3b22', windowGlass: '#2b2234', windowTop: '#7a6a9a',
    road: '#6e5233', roadInferred: '#9a7d55', spur: '#7a5c3a',
    light: {
      hemisphere: { sky: '#e2ecff', ground: '#3f6a2a', intensity: 0.72 },
      sun: { colour: '#ffd98f', intensity: 1.45, position: [-60, 88, 50] },
    },
    trees: { density: 2.2, round: true, pine: ['#1f5a35', '#26693c', '#17482b'], bush: ['#3f9a3a', '#5cb041', '#2f8a3c', '#e0902a', '#c9542e'] },
    districts: ['#2f5fd8', '#c0392b', '#e2a52a', '#8e44ad', '#16a085', '#d35400', '#a0522d', '#e05a9a', '#2f9fd0', '#7a8a1f', '#5a3a8a', '#8a6a3a'],
    line: '#a0522d',
    hud: { glass: 'linear-gradient(180deg,rgba(52,36,22,.93),rgba(24,16,10,.93))', edge: '#b8913f', accent: '#f2c14e', onAccent: '#1b1407', ...hud },
  },
  colony: {
    name: 'Colony',
    sky: '#221a3a', ground: '#3a3346',
    groundBlotches: ['rgba(90,60,130,.35)', 'rgba(30,70,90,.35)', 'rgba(20,16,30,.4)'],
    groundSpecks: ['#433b52', '#352e42', '#4b4160', '#2f2a3c', '#51476a'], groundDots: ['#43e6ff', '#c06bff'],
    pad: '#2a2f38', footprint: '#1c2027',
    walls: ['#4a5563', '#3d4652'], windowFrame: '#262c35', windowGlass: '#06141c', windowTop: '#1a6f86',
    road: '#111419', roadInferred: '#3d4450', spur: '#14171c',
    light: {
      hemisphere: { sky: '#8f7fe0', ground: '#140f20', intensity: 0.6 },
      sun: { colour: '#c6b8ff', intensity: 1.05, position: [-50, 88, 40] },
    },
    trees: { density: 0.9, round: false, pine: ['#62e4ff', '#b37bff', '#46d1c1'], bush: ['#4a4458', '#3b3648', '#524a63'] },
    districts: ['#1fc8e8', '#28e0b0', '#ffb02e', '#d14bff', '#ff4d5e', '#9be33a', '#ff8a3d', '#5a8cff', '#ff6ad5', '#f0f070', '#8a7bff', '#ff4fa0'],
    line: '#ff8a3d',
    hud: { glass: 'linear-gradient(180deg,rgba(16,26,40,.92),rgba(6,10,18,.93))', edge: '#2fa8c9', accent: '#4fe3ff', onAccent: '#062520', ...hud },
  },
};

export const mapTheme = (key: MapTheme): MapThemeTokens => mapThemes[key];

/** The theme as the page's CSS custom properties: the 2D view's palette, the stage's sky and the HUD's glass, edge and accent. */
export function mapThemeStyle(key: MapTheme): CSSProperties {
  const theme = mapTheme(key);
  return {
    '--map-sky': theme.sky, '--map-ground': theme.ground, '--map-pad': theme.pad,
    '--map-wall': theme.walls[0], '--map-wall-side': theme.walls[1], '--map-footprint': theme.footprint, '--map-crate': sceneColours.crate[0], '--map-line': theme.line,
    '--map-glass': theme.hud.glass, '--map-edge': theme.hud.edge, '--map-accent': theme.hud.accent, '--map-on-accent': theme.hud.onAccent, '--map-ink': theme.hud.ink,
  } as CSSProperties;
}
