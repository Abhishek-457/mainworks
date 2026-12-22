import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAP_THEMES, keepsMapLook } from '../src/model/map-preferences.js';
import { mapTheme, mapThemes, mapThemeStyle, sceneColours } from '../web/pages/map-themes.js';

// GY-5118 AC-1: design/map/reference.html is the owner-approved mockup and its three themes are the
// Map's. The theme module carries each one's tokens — sky, light, ground, walls and windows, lot,
// roads, trees, a roof colour per district and the HUD — so the 3D scene, the 2D view and the page
// all draw from one place, and each is the reference's own.

const reference = readFileSync(new URL('../design/map/reference.html', import.meta.url), 'utf8');
/** One theme as the mockup states it, read from its THEMES line. */
function designOf(key: string) {
  const line = reference.split('\n').find(entry => entry.includes(`${key}:{name:`))!;
  const text = (name: string) => line.match(new RegExp(`\\b${name}:'([^']*)'`))![1]!;
  const list = (name: string) => line.match(new RegExp(`\\b${name}:\\[([^\\]]*)\\]`))![1]!.match(/'[^']*'/g)!.map(value => value.replace(/'/g, ''));
  const number = (name: string) => Number(line.match(new RegExp(`\\b${name}:([\\d.]+)`))![1]);
  return {
    name: text('name'), sky: text('sky'), sunFrom: line.match(/\bsp:\[([^\]]+)\]/)![1]!.split(',').map(Number),
    light: { hemisphere: { sky: text('hs'), ground: text('hg'), intensity: number('hi') }, sun: { colour: text('sun'), intensity: number('si') } },
    ground: text('g0'), groundBlotches: list('gb'), groundSpecks: list('gs'), groundDots: list('gd'),
    walls: list('walls'), windowFrame: text('wf'), windowGlass: text('wg'), windowTop: text('wt'), pad: text('pad'), spur: text('spur'), road: text('road'),
    roundTrees: /round:true/.test(line), pine: list('pine'), bush: list('bush'), districts: list('dc'),
    hud: { glass: text('glass'), edge: text('edge'), accent: text('accent') },
  };
}
const rgb = (hex: string) => { const n = Number.parseInt(hex.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255] as const; };
const apart = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0] - b[0]!, a[1] - b[1]!, a[2] - b[2]!);

test('unit:map-themes — the Map\'s three themes are design/map/reference.html\'s own: sky, light, ground, walls and windows, lot, roads, trees, district roofs and HUD', () => {
  assert.deepEqual([...MAP_THEMES], ['frontier', 'highlands', 'colony'], 'the switch offers the owner\'s three themes, in the reference\'s order');
  assert.deepEqual(Object.keys(mapThemes), [...MAP_THEMES], 'each has its tokens');
  for (const key of MAP_THEMES) {
    const theme = mapTheme(key), design = designOf(key);
    assert.equal(theme.name, design.name, `${key}: its name`);
    for (const field of ['sky', 'ground', 'windowFrame', 'windowGlass', 'windowTop', 'pad', 'spur', 'road'] as const) assert.equal(theme[field], design[field], `${key}: ${field}`);
    // The light is the reference's, and the sun stands in the reference's corner of the sky, raised for the product's larger base.
    assert.deepEqual({ hemisphere: theme.light.hemisphere, sun: { colour: theme.light.sun.colour, intensity: theme.light.sun.intensity } }, design.light, `${key}: the light`);
    assert.deepEqual([Math.sign(theme.light.sun.position[0]), Math.sign(theme.light.sun.position[2])], [Math.sign(design.sunFrom[0]!), Math.sign(design.sunFrom[2]!)], `${key}: the sun's corner of the sky`);
    assert.ok(theme.light.sun.position[1] > design.sunFrom[1]!, `${key}: the sun is raised for the larger base`);
    assert.deepEqual([theme.groundBlotches, theme.groundSpecks, theme.groundDots], [design.groundBlotches, design.groundSpecks, design.groundDots], `${key}: the ground's own texture`);
    assert.deepEqual(theme.walls, design.walls.slice(0, 2), `${key}: two wall tones from the reference's`);
    assert.deepEqual([theme.trees.round, theme.trees.pine, theme.trees.bush], [design.roundTrees, design.pine, design.bush], `${key}: the trees`);
    // A roof colour per district in the layout engine's order: the reference's seven first, then more of the theme's own for a repository with more districts, none twice; the seventh is the Mainworks line's.
    assert.deepEqual(theme.districts.slice(0, 7), design.districts, `${key}: the reference's district roofs`);
    assert.ok(theme.districts.length >= 12, `${key}: every district the layout engine can place has a roof colour`);
    assert.equal(new Set(theme.districts).size, theme.districts.length, `${key}: no two districts share a roof colour`);
    assert.equal(theme.line, design.districts[6], `${key}: the line wears its district's colour`);
    assert.deepEqual([theme.hud.glass, theme.hud.edge, theme.hud.accent], [design.hud.glass, design.hud.edge, design.hud.accent], `${key}: the HUD's glass, edge and accent`);
    assert.match(theme.hud.ink, /^#[0-9a-f]{6}$/);
    assert.match(theme.hud.onAccent, /^#[0-9a-f]{6}$/);
    for (const colour of [theme.roadInferred, theme.footprint]) assert.match(colour, /^#[0-9a-f]{6}$/, `${key}: ${colour}`);
  }
  // The three palettes are apart where the designs differ: no two themes share a sky, a ground, a lot colour or an accent.
  for (const field of ['sky', 'ground', 'pad'] as const) for (const [a, b] of [['frontier', 'highlands'], ['frontier', 'colony'], ['highlands', 'colony']] as const) {
    assert.ok(apart(rgb(mapTheme(a)[field]), rgb(mapTheme(b)[field])) > 40, `${a} and ${b} differ in ${field}`);
  }
  // Each HUD is edged and lit in its own colours: Frontier and Highlands share the design's amber family and differ in their edge; Colony is cyan.
  for (const [a, b] of [['frontier', 'highlands'], ['frontier', 'colony'], ['highlands', 'colony']] as const) assert.notEqual(mapTheme(a).hud.accent, mapTheme(b).hud.accent, `${a} and ${b} differ in accent`);
  for (const key of ['frontier', 'highlands'] as const) assert.ok(apart(rgb(mapTheme(key).hud.accent), rgb(mapTheme('colony').hud.accent)) > 100, `${key} and colony differ in accent`);
  for (const [a, b] of [['frontier', 'highlands'], ['frontier', 'colony'], ['highlands', 'colony']] as const) assert.ok(apart(rgb(mapTheme(a).hud.edge), rgb(mapTheme(b).hud.edge)) > 40, `${a} and ${b} edge their HUD in different colours`);
  // Highlands is the meadow with round trees; the other two keep pointed ones.
  assert.deepEqual(MAP_THEMES.map(key => mapTheme(key).trees.round), [false, true, false]);
});

test('unit:map-themes — every theme answers each variable the Map\'s stylesheet draws with, and the scene\'s shared colours are complete', () => {
  const sheet = readFileSync(new URL('../web/pages/map.css', import.meta.url), 'utf8');
  // --map-inset is the side card's width, which the live layer sets itself (GY-5119); every other variable is the theme's.
  const used = [...new Set([...sheet.matchAll(/var\((--map-[a-z-]+)/g)].map(match => match[1]!))].filter(name => name !== '--map-inset').sort();
  assert.ok(used.includes('--map-accent') && used.includes('--map-sky'), 'the sheet reads the theme\'s variables');
  for (const key of MAP_THEMES) {
    const style = mapThemeStyle(key) as Record<string, string>;
    for (const name of used) assert.equal(typeof style[name], 'string', `${key}: ${name} is answered`);
    for (const [name, value] of Object.entries(style)) assert.ok(name.startsWith('--map-') && value.trim() === value && value.length > 0, `${key}: ${name} is a trimmed, non-empty value`);
    assert.equal(style['--map-sky'], mapTheme(key).sky);
    assert.equal(style['--map-accent'], mapTheme(key).hud.accent);
  }
  assert.deepEqual([sceneColours.crate.length, sceneColours.bots.length], [3, 6]);
  for (const colour of [sceneColours.metal, sceneColours.dark, sceneColours.tank, sceneColours.chimney, sceneColours.trunk, sceneColours.glass, sceneColours.beacon, ...sceneColours.crate, ...sceneColours.bots]) assert.match(colour, /^#[0-9a-f]{6}$/, colour);
});

// GY-5349: a browser on this machine or the owner's tailnet holds no token and is the owner, so its Map look is
// kept like a signed-in session's; a viewer's lasts the visit only, as before.
test('unit:map-look-kept — a tokenless owner keeps a Map look for the next visit like a signed-in session; a viewer keeps it for the visit only', () => {
  assert.equal(keepsMapLook('', 'admin'), true, 'the tokenless owner');
  assert.equal(keepsMapLook('gyh_session', 'admin'), true, 'a signed-in owner');
  assert.equal(keepsMapLook('typed-token', 'reader'), true, 'a signed-in viewer, as before');
  assert.equal(keepsMapLook('', 'reader'), false, 'a tokenless viewer');
  assert.equal(keepsMapLook('', undefined), false, 'before the server has said who this is');
});
