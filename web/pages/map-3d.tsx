import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Figure } from '../../src/architecture/overlays';
import {
  DOUBLE_CLICK_MS, FACTORY_ID, PHONE_WIDTH, WEBGL_ATTRIBUTES, hoverCard, isSelected as selected, labelWidth, navigationFor, placeLabels, roadShown, selectedKey, shapeTop, freeRegion, coversOf, statusCardOf,
  type Box, type MapSelection, type SceneProps, type TagLabel,
} from './map-town';
import { FactoryBoard, Hover } from './map-parts';
import { sceneColours, type MapThemeTokens } from './map-themes';

// GY-5118: the theme's tokens are read as design/map's own renderer reads them (three r128, which has no
// colour management): a material's or a light's colour is used as written, and only a texture marked sRGB is
// decoded, as both mark theirs. Left on, three decodes every colour as well, a warm light on a warm ground
// compounds, and each theme renders a third darker and more saturated than its PNG.
THREE.ColorManagement.enabled = false;

/**
 * GY-5117: the Map's 3D scene — the town the knowledge base gives, drawn with Three.js (a pinned
 * dependency the dashboard bundle carries, so nothing is asked of any other host). District lots on
 * the layout engine's spiral, one building per component sized by its lines and shaped by its role,
 * links as roads, the factory and its yard. It draws only when the camera or the page changes, or
 * (GY-5118) while the viewer lets the base move. The page keeps a record of every building — where it
 * stands on the screen — so a pointer, a test and a keyboard all reach the same building, and labels
 * are placed under the same rule as the 2D view. The base takes the room the side card, the minimap
 * and the status card (GY-5331) leave; no label is placed over the minimap or the status card.
 * GY-5332: on a phone (a scene up to PHONE_WIDTH wide) the camera looks from higher up, so the base keeps its plan's
 * shape instead of a squashed strip, and the whole base names its districts only.
 * GY-5118: every colour is the viewer's theme's (`theme`, from map-themes.ts); with `motion` on, smoke
 * rises from the chimneys, the beacons and the selection ring pulse, the factory's belt runs and the
 * bots bob, and a flight glides; with it off — Pause, or prefers-reduced-motion — the clock stands
 * still, nothing is drawn but on change, and a flight jumps to its end.
 */

/** The top of a district's pad, and of a road that runs over pads and ground alike. */
const PAD_TOP = 0.24;
/** The most builder bots the scene draws at once. */
const BOT_CAPACITY = 64;
const ROAD_TOP = 0.46;
const HALF_FOV = Math.tan(THREE.MathUtils.degToRad(16));
/** The camera's home direction: from the south-west, high enough to read roofs and walls. */
const HOME_DIRECTION = new THREE.Vector3(-0.06, 0.66, 0.75).normalize();
/** GY-5332: on a phone (a scene up to {@link PHONE_WIDTH} wide) the camera looks from higher up, so the base keeps its plan's shape instead of a flat strip. */
const PHONE_DIRECTION = new THREE.Vector3(-0.06, 0.9, 0.42).normalize();

/** Something a pointer can reach, in the town's units: `kind` is a building's shape, a block, the factory or the yard. */
interface Thing { id: string; kind: string; x: number; z: number; width: number; depth: number; height: number; top: number }
/** One unseen volume of a thing, in its own coordinates: where it stands on the base and how far it rises. */
interface Part { dx?: number; dz?: number; width: number; height: number; depth: number }

/** A seeded generator, so a repository's trees stand where they stood last time. */
function seeded(seed: string): () => number {
  let state = 2166136261;
  for (let index = 0; index < seed.length; index++) state = Math.imul(state ^ seed.charCodeAt(index), 16777619);
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

function canvasTexture(width: number, height: number, draw: (context: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  draw(canvas.getContext('2d')!);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** A box whose side faces tile the window texture once per 3.2 by 3 units of wall. */
function facadeBox(width: number, height: number, depth: number): THREE.BoxGeometry {
  const geometry = new THREE.BoxGeometry(width, height, depth);
  const uv = geometry.attributes.uv as THREE.BufferAttribute;
  for (let face = 0; face < 6; face++) {
    const horizontal = face < 2 ? depth : face < 4 ? 1 : width, vertical = face < 2 || face >= 4 ? height : 1;
    for (let corner = 0; corner < 4; corner++) {
      const index = face * 4 + corner;
      uv.setXY(index, uv.getX(index) * Math.max(1, Math.round(horizontal / 3.2)), uv.getY(index) * Math.max(1, Math.round(vertical / 3)));
    }
  }
  return geometry;
}

/** What the scene keeps between the effects that build it, fly it and mark it. */
interface World {
  fly(thing: { x: number; z: number; top: number; size: number } | null): void;
  layout(): void;
  highlight(selection: MapSelection): void;
  drawPeople(people: readonly Figure[], waiting: number, stuck: Readonly<Record<string, string>>): void;
  /** The side card opened, closed or the window changed shape: keep the base clear of the card. */
  reframe(): void;
  /** The viewer paused or resumed the base, or their device's reduced-motion setting applies: whether anything may move from now on. */
  setMotion(on: boolean): void;
}

export default function MapScene3D({ town, knowledge, figures, stuck, zoom, selection, waiting, stations, lineTotal, sizeClasses, focus, cameraMark, minimap, motion, onNavigate, seed = '', insetRight = 0, theme, onUnavailable }: SceneProps & { seed?: string; insetRight?: number; theme: MapThemeTokens; onUnavailable?(): void }) {
  const host = useRef<HTMLDivElement>(null);
  const gl = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const pins = useRef(new Map<string, HTMLElement>());
  const tags = useRef(new Map<string, HTMLElement>());
  const world = useRef<World | null>(null);
  /** Every label's size on the page, read once while it shows. */
  const sizes = useRef(new Map<string, { width: number; height: number }>());

  const isSelected = (id: string) => selected(selection, id);
  const pick = (id: string) => { const next = navigationFor(town, id); onNavigate(next.zoom, next.selection); };
  /** Everything a pointer can reach, in the town's units: the buildings (as high as their role raises them), the blocks, the factory and the yard. */
  const things = useMemo<Thing[]>(() => [
    ...town.buildings.map(entry => ({ id: entry.id, kind: entry.shape, x: entry.x, z: entry.z, width: entry.size.width, depth: entry.size.depth, height: entry.size.height, top: PAD_TOP + shapeTop(entry.shape, entry.size) })),
    ...town.blocks.map(entry => ({ id: `block:${entry.district}`, kind: 'block', x: entry.x, z: entry.z, width: entry.size.width, depth: entry.size.depth, height: entry.size.height, top: entry.size.height * 1.5 + 1.5 })),
    { id: FACTORY_ID, kind: 'factory', x: town.factory.x, z: town.factory.z, width: town.factory.width, depth: town.factory.depth, height: town.factory.height, top: town.factory.height + 5.6 },
    { id: 'yard', kind: 'yard', x: town.yard.x, z: town.yard.z, width: town.yard.width, depth: town.yard.depth, height: 0, top: 2.5 },
  ], [town]);
  const thingOf = (id: string) => things.find(entry => entry.id === id);
  /** What the scene's own handlers need from the latest render. */
  const latest = useRef({ selection, zoom, hovered, insetRight, waiting, pick, cameraMark, minimap, motion });
  latest.current = { selection, zoom, hovered, insetRight, waiting, pick, cameraMark, minimap, motion };
  const ref = (map: Map<string, HTMLElement>, id: string) => (element: HTMLElement | null) => { if (element) map.set(id, element); else map.delete(id); };
  const pinRef = (id: string) => ref(pins.current, id);
  const tagRef = (id: string) => ref(tags.current, id);
  const colourOf = (district: string) => town.districts.find(lot => lot.id === district)!.colour;
  const style = (district: string): CSSProperties => ({ '--lot': colourOf(district) } as CSSProperties);
  const card = hovered ? hoverCard(town, knowledge, figures, waiting, lineTotal, hovered) : null;

  // The scene is built from the town, and built again only when the town changes.
  useEffect(() => {
    const surface = host.current!, container = gl.current!, layer = overlay.current!;
    sizes.current.clear();
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer(WEBGL_ATTRIBUTES); }
    catch { onUnavailable?.(); return; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    const canvas = renderer.domElement;
    canvas.setAttribute('aria-label', 'The base in 3D: drag to turn it, scroll to zoom, double-click a building to fly to it');
    container.appendChild(canvas);
    const disposables: { dispose(): void }[] = [];
    const track = <T extends { dispose(): void }>(value: T): T => { disposables.push(value); return value; };
    const material = (parameters: THREE.MeshStandardMaterialParameters) => track(new THREE.MeshStandardMaterial(Object.assign({ roughness: 0.8, metalness: 0.03 }, parameters)));
    const geometry = <T extends THREE.BufferGeometry>(value: T): T => track(value);
    const statics = new THREE.Group();
    const still = (mesh: THREE.Mesh) => { mesh.castShadow = mesh.receiveShadow = true; mesh.updateMatrix(); mesh.matrixAutoUpdate = false; statics.add(mesh); return mesh; };

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(theme.sky);
    const fog = new THREE.Fog(theme.sky, 400, 1000);
    scene.fog = fog;
    const camera = new THREE.PerspectiveCamera(32, 1, 0.5, 4000);
    const controls = new OrbitControls(camera, canvas);
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = 1.12;
    controls.screenSpacePanning = false;
    controls.minDistance = 8;
    const bounds = town.bounds, span = Math.max(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ);
    const lotOf = new Map(town.districts.map(lot => [lot.id, lot]));
    const reachable = new Map(things.map(thing => [thing.id, thing]));

    // Light, ground and trees. three's lights are physical since r155: the design's intensities were written for the legacy units, π times brighter, so they are scaled to light the base as design/map renders it.
    const LIGHT_UNITS = Math.PI;
    scene.add(new THREE.HemisphereLight(theme.light.hemisphere.sky, theme.light.hemisphere.ground, theme.light.hemisphere.intensity * LIGHT_UNITS));
    const sun = new THREE.DirectionalLight(theme.light.sun.colour, theme.light.sun.intensity * LIGHT_UNITS);
    sun.position.set(...theme.light.sun.position).multiplyScalar(span / 150);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const reach = span * 0.75 + 40;
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: span * 3 + 200 });
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.03;
    scene.add(sun);
    const random = seeded(seed);
    // The design's ground texture, its own detail: broad blotches, fine specks and the dots over them, about three texels to a unit.
    const ground = canvasTexture(1024, 600, (context) => {
      context.fillStyle = theme.ground; context.fillRect(0, 0, 1024, 600);
      for (let index = 0; index < 60; index++) { context.fillStyle = theme.groundBlotches[index % theme.groundBlotches.length]; context.beginPath(); context.ellipse(random() * 1024, random() * 600, random() * 90 + 30, random() * 40 + 14, random() * 3, 0, 7); context.fill(); }
      for (let index = 0; index < 6000; index++) { context.fillStyle = theme.groundSpecks[index % theme.groundSpecks.length]; context.beginPath(); context.ellipse(random() * 1024, random() * 600, random() * 10 + 1, random() * 3 + 1, random() * 3, 0, 7); context.fill(); }
      for (let index = 0; index < 500; index++) { context.fillStyle = theme.groundDots[index % theme.groundDots.length]; context.beginPath(); context.arc(random() * 1024, random() * 600, random() * 2 + 0.6, 0, 7); context.fill(); }
    });
    ground.wrapS = ground.wrapT = THREE.RepeatWrapping;
    const tiles = span * 9 / 300;
    ground.repeat.set(tiles, tiles);
    track(ground);
    const plain = new THREE.Mesh(geometry(new THREE.PlaneGeometry(span * 9, span * 9)), material({ map: ground, roughness: 1 }));
    plain.rotation.x = -Math.PI / 2;
    plain.receiveShadow = true;
    scene.add(plain);

    // Shared skins: walls tiled with windows, a roof per district colour, the rest of the palette.
    const roofs = new Map<string, THREE.MeshStandardMaterial>();
    const roof = (colour: string) => { if (!roofs.has(colour)) roofs.set(colour, material({ color: colour, roughness: 0.55 })); return roofs.get(colour)!; };
    const facade = canvasTexture(96, 96, (context) => {
      context.fillStyle = '#ffffff'; context.fillRect(0, 0, 96, 96);
      for (let row = 0; row < 2; row++) for (let column = 0; column < 3; column++) {
        const x = 10 + column * 29, y = 12 + row * 44;
        context.fillStyle = theme.windowFrame; context.fillRect(x - 2, y - 2, 22, 30);
        context.fillStyle = theme.windowGlass; context.fillRect(x, y, 18, 26);
        context.fillStyle = theme.windowTop; context.fillRect(x, y, 18, 5);
      }
    });
    facade.wrapS = facade.wrapT = THREE.RepeatWrapping;
    track(facade);
    const walls = theme.walls.map(colour => material({ color: colour, map: facade, roughness: 0.7 }));
    const dark = material({ color: sceneColours.dark }), metal = material({ color: sceneColours.metal, metalness: 0.5, roughness: 0.3 });
    const tank = material({ color: sceneColours.tank, metalness: 0.35, roughness: 0.3 }), chimney = material({ color: sceneColours.chimney });
    const glass = material({ color: sceneColours.glass, metalness: 0.35, roughness: 0.12, emissive: sceneColours.glassGlow, emissiveIntensity: 0.35 });
    const beacon = material({ color: '#ff5a4a', emissive: sceneColours.beacon, emissiveIntensity: 1.2 });
    const crate = sceneColours.crate.map(colour => material({ color: colour }));
    const pad = material({ color: theme.pad, roughness: 0.95 }), trunk = material({ color: sceneColours.trunk });
    const pine = material({ color: '#ffffff', roughness: 0.9, flatShading: true }), blob = material({ color: '#ffffff', roughness: 0.9, flatShading: true });
    // What moves when the viewer lets it (GY-5118): smoke from every chimney and the factory's belt. Both are posed by one clock below.
    const puff = track(canvasTexture(64, 64, (context) => {
      const glow = context.createRadialGradient(32, 32, 2, 32, 32, 30);
      glow.addColorStop(0, 'rgba(255,255,255,.95)'); glow.addColorStop(1, 'rgba(255,255,255,0)');
      context.fillStyle = glow; context.fillRect(0, 0, 64, 64);
    }));
    const smokes: { sprite: THREE.Sprite; x: number; y: number; z: number; phase: number }[] = [];
    const smoke = (x: number, y: number, z: number) => {
      for (let index = 0; index < 5; index++) {
        const sprite = new THREE.Sprite(track(new THREE.SpriteMaterial({ map: puff, transparent: true, depthWrite: false, color: '#f2f4f5', opacity: 0 })));
        scene.add(sprite);
        smokes.push({ sprite, x, y, z, phase: index / 5 });
      }
    };

    /** A box of walls tiled with windows under a roof in `colour`, standing on `y`. */
    const house = (width: number, height: number, depth: number, colour: string, x: number, y: number, z: number, tone = 0) => {
      const wall = walls[tone]!;
      const mesh = new THREE.Mesh(geometry(facadeBox(width, height, depth)), [wall, wall, roof(colour), roof(colour), wall, wall]);
      mesh.position.set(x, y + height / 2, z);
      still(mesh);
      const rim = new THREE.Mesh(geometry(new THREE.BoxGeometry(width + 0.3, 0.35, depth + 0.3)), roof(colour));
      rim.position.set(x, y + height, z);
      still(rim);
      return mesh;
    };
    const cylinder = (radius: number, radiusTop: number, height: number, skin: THREE.Material, x: number, y: number, z: number, segments = 24) => {
      const mesh = new THREE.Mesh(geometry(new THREE.CylinderGeometry(radius, radiusTop, height, segments)), skin);
      mesh.position.set(x, y + height / 2, z);
      return still(mesh);
    };
    const block = (width: number, height: number, depth: number, skin: THREE.Material | THREE.Material[], x: number, y: number, z: number) => {
      const mesh = new THREE.Mesh(geometry(new THREE.BoxGeometry(width, height, depth)), skin);
      mesh.position.set(x, y + height / 2, z);
      return still(mesh);
    };

    // District lots: a pad with a kerb in the district's colour.
    for (const lot of town.districts) {
      const width = lot.half * 2, depth = lot.halfDepth * 2;
      block(width, PAD_TOP, depth, pad, lot.x, 0, lot.z).castShadow = false;
      for (const [dx, dz, lw, ld] of [[0, -depth / 2, width + 0.5, 0.5], [0, depth / 2, width + 0.5, 0.5], [-width / 2, 0, 0.5, depth + 0.5], [width / 2, 0, 0.5, depth + 0.5]]) {
        block(lw!, 0.36, ld!, roof(lot.colour), lot.x + dx!, 0, lot.z + dz!).castShadow = false;
      }
    }

    // Buildings, each shaped by its role as design/map draws it.
    for (const entry of town.buildings) {
      const x = entry.x, z = entry.z, w = entry.size.width, d = entry.size.depth, h = entry.size.height, colour = lotOf.get(entry.district)!.colour;
      const y = PAD_TOP, tone = Math.abs(Math.round(x * 7 + z)) % 2;
      if (entry.shape === 'warehouse') {
        house(w, h * 0.6, d, colour, x, y, z, tone);
        for (let index = 0; index < 4; index++) {
          const tooth = cylinder(d * 0.12, d * 0.12, w * 0.94, roof(colour), x, y + h * 0.6 + d * 0.08, z - d * 0.36 + index * d * 0.24, 3);
          tooth.rotation.set(Math.PI / 6, 0, Math.PI / 2);
          tooth.updateMatrix();
        }
        for (let index = 0; index < 4; index++) block(w * 0.13, h * 0.32, 0.12, roof(colour), x - w * 0.36 + index * w * 0.24, y, z + d / 2 + 0.06);
        house(w * 0.28, h * 0.34, d * 0.4, colour, x + w * 0.64, y, z + d * 0.2, 1 - tone);
      } else if (entry.shape === 'tower') {
        house(w, h * 0.32, d, colour, x, y, z, tone);
        block(w * 0.42, h * 0.95, d * 0.48, glass, x, y + h * 0.32, z);
        block(w * 0.5, 0.5, d * 0.56, roof(colour), x, y + h * 1.27, z);
        const dish = new THREE.Mesh(geometry(new THREE.SphereGeometry(1.1, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2.4)), metal);
        dish.position.set(x - w * 0.12, y + h * 1.27 + 1.1, z);
        dish.rotation.x = Math.PI * 0.8;
        still(dish);
        cylinder(0.09, 0.12, 3.6, metal, x + w * 0.14, y + h * 1.27 + 0.5, z, 8);
        const blip = new THREE.Mesh(geometry(new THREE.SphereGeometry(0.34, 12, 8)), beacon);
        blip.position.set(x + w * 0.14, y + h * 1.27 + 4.3, z);
        still(blip);
      } else if (entry.shape === 'office') {
        house(w, h, d, colour, x, y, z, tone);
        block(w * 0.3, 0.8, d * 0.3, metal, x - w * 0.15, y + h, z - d * 0.1);
        cylinder(0.5, 0.5, 1, roof(colour), x + w * 0.25, y + h, z + d * 0.15, 12);
      } else if (entry.shape === 'tanks') {
        for (const [a, b] of [[-0.3, -0.22], [0.26, -0.26], [-0.08, 0.22], [0.36, 0.2]]) {
          const radius = w * 0.2;
          cylinder(radius, radius, h * 0.55, tank, x + a! * w, y, z + b! * w, 24);
          cylinder(radius + 0.03, radius + 0.03, 0.5, roof(colour), x + a! * w, y + h * 0.36, z + b! * w, 24);
          const dome = new THREE.Mesh(geometry(new THREE.SphereGeometry(radius, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2)), tank);
          dome.position.set(x + a! * w, y + h * 0.55, z + b! * w);
          still(dome);
        }
        block(w * 0.9, 0.35, 0.3, metal, x, y + 0.85, z);
      } else if (entry.shape === 'plant') {
        house(w, h * 0.5, d, colour, x, y, z, tone);
        for (let index = 0; index < 2; index++) {
          const cx = x - w * 0.22 + index * w * 0.42;
          cylinder(0.55, 0.75, h * 1.25, chimney, cx, y + h * 0.5, z - d * 0.15, 16);
          for (let band = 0; band < 2; band++) cylinder(0.6, 0.6, 0.45, roof(colour), cx, y + h * 0.5 + h * 1.25 - 1 - band * 1.1, z - d * 0.15, 16);
          smoke(cx, y + h * 1.75 + 0.2, z - d * 0.15);
        }
      } else if (entry.shape === 'depot') {
        for (let index = 0; index < 3; index++) {
          house(w * 0.3, h * 0.55, d, colour, x - w * 0.34 + index * w * 0.34, y, z, tone);
          block(w * 0.2, h * 0.3, 0.1, dark, x - w * 0.34 + index * w * 0.34, y, z + d / 2 + 0.05);
        }
        for (let index = 0; index < 5; index++) block(0.9, 0.9, 0.9, crate[index % 3]!, x - w * 0.45 + index * 1.15, y, z + d / 2 + 1.3);
      } else {
        house(w * 0.8, h * 0.55, d * 0.8, colour, x, y, z, tone);
        const peak = new THREE.Mesh(geometry(new THREE.ConeGeometry(w * 0.62, h * 0.5, 4)), roof(colour));
        peak.position.set(x, y + h * 0.8, z);
        peak.rotation.y = Math.PI / 4;
        peak.scale.z = 0.8;
        still(peak);
      }
    }
    // A district's overflow: one wide shed with a taller office on it, roof in the district's colour.
    for (const entry of town.blocks) {
      const colour = lotOf.get(entry.district)!.colour;
      house(entry.size.width, entry.size.height, entry.size.depth, colour, entry.x, PAD_TOP, entry.z);
      house(entry.size.width * 0.4, entry.size.height * 1.5, entry.size.depth * 0.5, colour, entry.x + entry.size.width * 0.2, PAD_TOP, entry.z - entry.size.depth * 0.1, 1);
    }
    // The factory: the Mainworks line under sawtooth roofs, a chimney and a belt; the yard beside it.
    const factory = town.factory, yard = town.yard, line = theme.line;
    house(factory.width, factory.height, factory.depth, line, factory.x, PAD_TOP, factory.z);
    for (let index = 0; index < 5; index++) {
      const tooth = cylinder(2.2, 2.2, 4, roof(line), factory.x - 8 + index * 4, factory.height + PAD_TOP, factory.z, 3);
      tooth.rotation.set(Math.PI / 2, 0, Math.PI / 2);
      tooth.updateMatrix();
      block(0.3, 1.6, factory.depth - 0.4, glass, factory.x - 7 + index * 4, factory.height + PAD_TOP - 0.3, factory.z).castShadow = false;
    }
    cylinder(0.8, 1.1, 10, chimney, factory.x + 8, PAD_TOP, factory.z - 3.4, 16);
    cylinder(0.85, 0.85, 0.9, roof(sceneColours.chimneyBand), factory.x + 8, 8.4 + PAD_TOP, factory.z - 3.4, 16);
    smoke(factory.x + 8, 10.6 + PAD_TOP, factory.z - 3.4);
    // The belt: crates ride it from one end of the factory to the other.
    const beltZ = factory.z + factory.depth / 2 + 1.2, beltFrom = factory.x - factory.width / 2 + 1, beltLength = factory.width - 2;
    block(factory.width + 1, 0.5, 1.6, dark, factory.x, 0, beltZ).castShadow = false;
    const belt: THREE.Mesh[] = [];
    for (let index = 0; index < 8; index++) {
      const riding = new THREE.Mesh(geometry(new THREE.BoxGeometry(0.9, 0.8, 0.9)), crate[index % 3]!);
      riding.position.set(beltFrom + index / 8 * beltLength, 0.9, beltZ);
      riding.castShadow = riding.receiveShadow = true;
      scene.add(riding);
      belt.push(riding);
    }
    block(yard.width + 1, PAD_TOP, yard.depth + 1, pad, yard.x, 0, yard.z).castShadow = false;
    block((yard.x - yard.width / 2) - (factory.x + factory.width / 2) + 2, 0.06, 1.6, material({ color: theme.spur, roughness: 0.9 }), (yard.x - yard.width / 2 + factory.x + factory.width / 2) / 2, ROAD_TOP, yard.z + 2).castShadow = false;
    scene.add(statics);
    // What a pointer can hit: unseen boxes the size of what each thing builds, so a tall building is reached by its wall, not only by its foot, and the air over a tower's or a plant's slender top is not taken from the lower building behind it.
    const unseen = material({ visible: false });
    const parts = (thing: Thing): Part[] => {
      const w = thing.width, d = thing.depth, h = thing.height;
      switch (thing.kind) {
        case 'tower': return [{ width: w, height: h * 0.32, depth: d }, { width: w * 0.5, height: h * 1.27 + 0.5, depth: d * 0.56 }];
        case 'plant': return [{ width: w, height: h * 0.5, depth: d }, ...[-0.22, 0.2].map(at => ({ dx: at * w, dz: -d * 0.15, width: 1.5, height: h * 1.75, depth: 1.5 }))];
        case 'block': return [{ width: w, height: h, depth: d }, { dx: w * 0.2, dz: -d * 0.1, width: w * 0.4, height: h * 1.5, depth: d * 0.5 }];
        case 'factory': return [{ width: w, height: h + 2.2, depth: d }, { dx: 8, dz: -3.4, width: 2.2, height: 10, depth: 2.2 }];
        default: return [{ width: w, height: thing.top - PAD_TOP, depth: d }];
      }
    };
    const pickables = [...reachable.values()].flatMap(thing => parts(thing).map(part => {
      const box = new THREE.Mesh(geometry(new THREE.BoxGeometry(part.width, part.height, part.depth)), unseen);
      box.position.set(thing.x + (part.dx ?? 0), PAD_TOP + part.height / 2, thing.z + (part.dz ?? 0));
      box.updateMatrixWorld(true);
      box.userData.id = thing.id;
      return box;
    }));

    // Roads: one strip per linked pair, as wide as it carries links.
    // GY-5390: a road stands only while one of its ends is hovered or selected, in the accent; the rest are folded flat (`paintRoads`).
    const roads = new THREE.InstancedMesh(geometry(new THREE.BoxGeometry(1, 0.06, 1)), material({ color: theme.hud.accent, roughness: 0.85 }), Math.max(1, town.roads.length));
    const matrix = new THREE.Matrix4(), quaternion = new THREE.Quaternion(), position = new THREE.Vector3(), scale = new THREE.Vector3(), colour = new THREE.Color(), up = new THREE.Vector3(0, 1, 0), tiltAxis = new THREE.Vector3(0, 0, 1);
    const paintRoads = (ends: readonly (string | null)[]) => {
      town.roads.forEach((road, index) => {
        const dx = road.x.to - road.x.from, dz = road.z.to - road.z.from, length = Math.hypot(dx, dz) || 1;
        // The strip lies along its own z, so it turns about y until that points from one end to the other.
        quaternion.setFromAxisAngle(up, Math.atan2(dx, dz));
        position.set((road.x.from + road.x.to) / 2, ROAD_TOP, (road.z.from + road.z.to) / 2);
        if (roadShown(road, ends)) scale.set(0.6 + 0.16 * Math.min(4, road.links), 1, length); else scale.set(0, 0, 0);
        matrix.compose(position, quaternion, scale);
        roads.setMatrixAt(index, matrix);
      });
      roads.instanceMatrix.needsUpdate = true;
    };
    paintRoads([]);
    roads.count = town.roads.length;
    scene.add(roads);

    // Trees: cones and rounds, never on a lot, the factory or the yard; as thick as the theme grows them.
    const overlaps = (x: number, z: number, thing: { x: number; z: number; width: number; depth: number }, margin: number) => Math.abs(x - thing.x) < thing.width / 2 + margin && Math.abs(z - thing.z) < thing.depth / 2 + margin;
    const spots: [number, number, number, boolean][] = [];
    const wanted = Math.min(900, Math.round(Math.min(420, 90 + span * span / 260) * theme.trees.density));
    for (let tries = 0; tries < 20000 && spots.length < wanted; tries++) {
      const x = (random() - 0.5) * span * 2.4, z = (random() - 0.5) * span * 2.4;
      if ([...lotOf.values()].some(lot => overlaps(x, z, { x: lot.x, z: lot.z, width: lot.half * 2, depth: lot.halfDepth * 2 }, 6)) || overlaps(x, z, { x: factory.x, z: factory.z, width: factory.width, depth: factory.depth }, 14) || overlaps(x, z, { x: yard.x, z: yard.z, width: yard.width, depth: yard.depth }, 10)) continue;
      spots.push([x, z, 0.75 + random() * 0.9, random() < 0.45]);
    }
    const place = (mesh: THREE.InstancedMesh, x: number, y: number, z: number, size: number, index: number, tint?: string, tilt = 0) => {
      position.set(x, y, z); scale.set(size, size, size); quaternion.setFromAxisAngle(tiltAxis, tilt);
      matrix.compose(position, quaternion, scale);
      mesh.setMatrixAt(index, matrix);
      if (tint) mesh.setColorAt(index, colour.set(tint));
    };
    const forest = (spots: [number, number, number, boolean][], shape: THREE.BufferGeometry, skin: THREE.MeshStandardMaterial, height: number, tints: readonly string[]) => {
      const mesh = new THREE.InstancedMesh(shape, skin, Math.max(1, spots.length));
      spots.forEach(([x, z, size], index) => place(mesh, x, height * size, z, size, index, tints.length ? tints[index % tints.length] : undefined));
      mesh.count = spots.length;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = true;
      scene.add(mesh);
      return mesh;
    };
    forest(spots.filter(spot => !spot[3]), geometry(new THREE.ConeGeometry(1.25, 3.2, 7)), pine, 2.6, theme.trees.pine);
    forest(spots.filter(spot => spot[3]), geometry(new THREE.IcosahedronGeometry(1.35, theme.trees.round ? 1 : 0)), blob, 2.3, theme.trees.bush);
    forest(spots, geometry(new THREE.CylinderGeometry(0.18, 0.24, 1.3, 6)), trunk, 0.65, []);

    // Builder bots at the buildings they change, in their account's colour; crates in the yard for what waits.
    // The bots' meshes hold up to BOT_CAPACITY: the builders arrive after the scene is built, so their number is not known here.
    const botBody = new THREE.InstancedMesh(geometry(new THREE.CapsuleGeometry(0.42, 0.5, 4, 12)), material({ color: '#ffffff', roughness: 0.4 }), BOT_CAPACITY);
    const botHead = new THREE.InstancedMesh(geometry(new THREE.SphereGeometry(0.46, 16, 12)), material({ color: '#f7f9fa', roughness: 0.3 }), BOT_CAPACITY);
    botBody.castShadow = botHead.castShadow = true;
    scene.add(botBody, botHead);
    const crateGeometry = geometry(new THREE.BoxGeometry(1.4, 1.2, 1.4));
    const crates = new THREE.Group();
    scene.add(crates);
    let crateCount = -1;
    /** Where each bot shown stands, so the clock can make it bob without knowing who it is. */
    let crowd: { x: number; y: number; z: number; tint: string; held: boolean }[] = [];
    // A frame is drawn only when something changed: the camera, the people, a ring or a highlight — or, with motion on, the clock.
    let dirty = true;
    const requestRender = () => { dirty = true; };
    // A stuck bot tilts and dims, as design/map draws it.
    const drawPeople = (people: readonly Figure[], waitingCount: number, stuckKeys: Readonly<Record<string, string>>) => {
      const shown = people.flatMap(figure => { const building = town.buildings.find(entry => entry.id === figure.at); return building ? [{ figure, building }] : []; }).slice(0, BOT_CAPACITY);
      crowd = shown.map(({ figure, building }, index) => {
        const at = reachable.get(building.id)!;
        const held = !!stuckKeys[figure.key];
        const tint = held ? '#6b6f72' : sceneColours.bots[[...figure.name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % sceneColours.bots.length]!;
        return { x: building.x + building.size.width / 2 + 1.6, y: PAD_TOP + Math.min(at.top * 0.7 + 2, 16) + (index % 2) * 1.9, z: building.z + ((index % 3) - 1) * 2.2, tint, held };
      });
      pose();
      botBody.count = botHead.count = crowd.length;
      for (const mesh of [botBody, botHead]) { mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true; }
      requestRender();
      if (crateCount === Math.min(12, waitingCount)) return;
      crateCount = Math.min(12, waitingCount);
      crates.clear();
      for (let index = 0; index < crateCount; index++) {
        const box = new THREE.Mesh(crateGeometry, crate[index % crate.length]);
        box.position.set(yard.x - 4 + (index % 6) * 1.7, PAD_TOP + 0.6, yard.z - 1 + Math.floor(index / 6) * 1.9);
        box.castShadow = false;
        box.receiveShadow = true;
        box.updateMatrix();
        box.matrixAutoUpdate = false;
        crates.add(box);
      }
    };

    // The rings that mark the selection and the hover, on the ground under the thing.
    const ring = (tint: string) => {
      const mesh = new THREE.Mesh(geometry(new THREE.TorusGeometry(1, 0.16, 10, 72)), material({ color: tint, roughness: 0.4, emissive: tint, emissiveIntensity: 0.6 }));
      mesh.rotation.x = Math.PI / 2;
      mesh.visible = false;
      scene.add(mesh);
      return mesh;
    };
    const selectedRing = ring(theme.hud.accent), hoveredRing = ring('#ffffff');
    const mark = (mesh: THREE.Mesh, thing: Thing | undefined) => {
      const radius = thing ? Math.max(thing.width, thing.depth) * 0.72 + 1 : 0;
      if (mesh.visible === Boolean(thing) && (!thing || (mesh.position.x === thing.x && mesh.position.z === thing.z && mesh.userData.radius === radius))) return;
      requestRender();
      mesh.visible = Boolean(thing);
      mesh.userData.radius = radius;
      if (!thing) return;
      mesh.position.set(thing.x, ROAD_TOP + 0.08, thing.z);
      mesh.scale.set(radius, radius, radius);
      mesh.updateMatrix();
    };

    // The clock (GY-5118): one time poses everything that moves — the smoke rising and thinning, the beacons' pulse, the belt's crates, the bots' bob and the selected ring's pulse.
    // Whatever else comes to move on the base (the train and the storm of the base reacting to the line) is posed here too, so it is stilled the same way.
    // With motion off it stands still wherever it is, so nothing more is drawn; under prefers-reduced-motion it never starts.
    let clockTime = 0, last = performance.now();
    const pose = () => {
      for (const { sprite, x, y, z, phase } of smokes) {
        const k = (clockTime * 0.22 + phase) % 1;
        sprite.position.set(x + k * 2.2, y + k * 6, z - k * 0.8);
        const size = 0.9 + k * 3.2;
        sprite.scale.set(size, size, 1);
        sprite.material.opacity = 0.7 * (1 - k);
      }
      beacon.emissiveIntensity = Math.sin(clockTime * 4) > 0 ? 2.4 : 0.2;
      belt.forEach((riding, index) => { riding.position.x = beltFrom + ((clockTime * 0.12 + index / 8) % 1) * beltLength; });
      // A stuck bot tilts and dims, as design/map draws it, and does not bob.
      crowd.forEach((bot, index) => {
        const bob = bot.held ? 0 : Math.sin(clockTime * 2 + index * 0.7) * 0.3, tilt = bot.held ? 0.35 : 0;
        place(botBody, bot.x, bot.y + bob, bot.z, 1.25, index, bot.tint, tilt);
        place(botHead, bot.x + (bot.held ? -0.3 : 0), bot.y + 0.9 + bob, bot.z, 1.25, index, undefined, tilt);
      });
      if (selectedRing.visible) { const pulse = (selectedRing.userData.radius as number) * (1 + 0.06 * Math.sin(clockTime * 4)); selectedRing.scale.set(pulse, pulse, pulse); }
    };
    pose();

    // The camera: home shows the whole base in the room the side card, the minimap and the status card leave; a fly brings one thing close.
    const direction = HOME_DIRECTION.clone();
    /** The room the base has, in the view's pixels; `reframe` measures it. Until then it is the whole view. */
    let room: Box = { left: 0, top: 0, width: Math.max(1, surface.clientWidth - latest.current.insetRight), height: Math.max(1, surface.clientHeight) };
    const homeDistance = () => {
      // The base fits the room's width and height: the same scale holds across the whole view.
      return Math.max((bounds.maxZ - bounds.minZ) * direction.y * 1.3 * surface.clientHeight / room.height, (bounds.maxX - bounds.minX) * 1.22 / (room.width / surface.clientHeight)) / (2 * HALF_FOV);
    };
    /** Once the camera is at a distance, nothing near it changes until it is told to. */
    let flight: { from: THREE.Vector3; fromTarget: THREE.Vector3; to: THREE.Vector3; toTarget: THREE.Vector3; started: number } | null = null;
    /** Whether anything may move now; `setMotion` is the one way it changes. */
    let moving = false;
    const goTo = (to: THREE.Vector3, toTarget: THREE.Vector3, animate: boolean) => {
      // Without motion a flight is a jump: the camera is at its end at once.
      if (!animate || !moving) { flight = null; camera.position.copy(to); controls.target.copy(toTarget); controls.update(); return; }
      flight = { from: camera.position.clone(), fromTarget: controls.target.clone(), to, toTarget, started: performance.now() };
    };
    // Whether the camera shows the whole base: a resize refits it then, and leaves a flown-to or orbited view alone.
    let atHome = true;
    const leaveHome = () => { atHome = false; };
    controls.addEventListener('start', leaveHome);
    const home = (animate: boolean) => {
      atHome = true;
      const fit = homeDistance();
      fog.near = fit * 1.3;
      fog.far = fit * 3;
      camera.near = Math.max(0.5, fit / 400);
      camera.far = fit * 6 + 400;
      camera.updateProjectionMatrix();
      controls.maxDistance = fit * 1.8;
      goTo(direction.clone().multiplyScalar(fit), new THREE.Vector3(0, 0, 0), animate);
    };
    const fly = (thing: { x: number; z: number; top: number; size: number } | null) => {
      if (!thing) return home(true);
      atHome = false;
      // The camera aims at the middle of the thing's height and stands far enough back that the whole thing, and the name over it, stay inside the room (AC-4).
      const toTarget = new THREE.Vector3(thing.x, thing.top / 2, thing.z);
      const offset = camera.position.clone().sub(controls.target).normalize();
      if (offset.y < direction.y * 0.7) offset.copy(direction);
      const back = Math.max(surface.clientHeight / room.height, surface.clientWidth / room.width);
      goTo(toTarget.clone().add(offset.multiplyScalar(Math.max(34, thing.size * 3.8, (thing.top * 1.8 + thing.size * 2.4) * back))), toTarget, true);
    };

    // The page's records of the scene: each thing's box on the screen, then the labels under their rule, then the hover's card.
    const corner = new THREE.Vector3();
    let boxes = new Map<string, Box>();
    const project = (x: number, y: number, z: number) => {
      corner.set(x, y, z).project(camera);
      return { x: (corner.x + 1) / 2 * surface.clientWidth, y: (1 - corner.y) / 2 * surface.clientHeight, behind: corner.z > 1 };
    };
    const layout = () => {
      const width = surface.clientWidth, height = surface.clientHeight;
      if (!width || !height || !layer.clientWidth) return;
      const { selection: current, hovered: currentHover } = latest.current;
      const near = camera.position.distanceTo(controls.target) < homeDistance() * 0.62;
      surface.dataset.near = near ? 'true' : 'false';
      surface.dataset.camera = `${controls.target.x.toFixed(1)},${controls.target.z.toFixed(1)}`;
      // The minimap's mark shows where the camera looks and how much it holds.
      const pointer = latest.current.cameraMark?.current;
      if (pointer) {
        const [dot, ring] = pointer.children as unknown as [SVGCircleElement | undefined, SVGCircleElement | undefined];
        pointer.setAttribute('transform', `translate(${controls.target.x.toFixed(1)},${controls.target.z.toFixed(1)})`);
        ring?.setAttribute('r', (camera.position.distanceTo(controls.target) * 0.5).toFixed(1));
        dot?.setAttribute('r', Math.max(camera.position.distanceTo(controls.target) / 60, 1.5).toFixed(1));
      }
      const selectedId = current?.kind === 'building' ? current.id : current?.kind === 'block' ? `block:${current.id}` : null;
      const labels: TagLabel[] = [];
      const next = new Map<string, Box>();
      const record = (id: string, thing: Thing) => {
        const element = pins.current.get(id);
        if (!element) return;
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, behind = false;
        for (const [dx, dz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) for (const y of [PAD_TOP, thing.top]) {
          const point = project(thing.x + dx! * thing.width / 2, y, thing.z + dz! * thing.depth / 2);
          behind = behind || point.behind;
          left = Math.min(left, point.x); right = Math.max(right, point.x); top = Math.min(top, point.y); bottom = Math.max(bottom, point.y);
        }
        const hidden = behind || right < -40 || left > width + 40 || bottom < -40 || top > height + 40;
        element.style.display = hidden ? 'none' : '';
        element.classList.toggle('selected', id === selectedId || current?.kind === 'factory' && id === FACTORY_ID || current?.kind === 'yard' && id === 'yard');
        if (hidden) return;
        left = Math.max(-400, left); top = Math.max(-400, top);
        element.style.transform = `translate(${left.toFixed(1)}px,${top.toFixed(1)}px)`;
        element.style.width = `${(right - left).toFixed(1)}px`;
        element.style.height = `${(bottom - top).toFixed(1)}px`;
        next.set(id, { left, top, width: right - left, height: bottom - top });
        const anchor = project(thing.x, thing.top + 0.6, thing.z);
        if (!anchor.behind && anchor.x > -40 && anchor.x < width + 40 && anchor.y > -40 && anchor.y < height + 40) labels.push({ id, kind: 'building', tag: 'building', x: anchor.x, y: anchor.y, width: 0, height: 0, order: 0 });
      };
      for (const thing of reachable.values()) record(thing.id, thing);
      // A label's size is read while it shows, and kept; one that has just shown at another size than was guessed for it is placed again next frame.
      let resized = false;
      for (const [id, element] of tags.current) {
        if (!element.offsetWidth) continue;
        const measured = { width: element.offsetWidth, height: element.offsetHeight }, known = sizes.current.get(id);
        if (!known || known.width !== measured.width || known.height !== measured.height) { sizes.current.set(id, measured); resized = true; }
      }
      const size = (id: string, fallback: string) => sizes.current.get(id) ?? { width: labelWidth(fallback), height: 24 };
      for (const lot of town.districts) {
        const id = `district:${lot.id}`, anchor = project(lot.x, PAD_TOP, lot.z + lot.halfDepth + 2.4);
        if (anchor.behind || anchor.x < -40 || anchor.x > width + 40 || anchor.y < -40 || anchor.y > height + 40) continue;
        const box = size(id, lot.label);
        labels.push({ id, kind: 'district', tag: 'district', x: anchor.x, y: anchor.y, width: box.width, height: box.height, order: lot.index });
      }
      // A thing's name shows when it is selected or hovered; a block's, the factory's and the yard's always; a district's largest buildings' always; the rest once the camera is near.
      const showing: TagLabel[] = [];
      for (const label of labels) {
        // A district's sign keeps its kind, its order and its measured size: it is placed first and always.
        if (label.kind === 'district') { showing.push(label); continue; }
        const isBuilding = town.buildings.some(entry => entry.id === label.id);
        if (label.id === selectedId) label.kind = 'selected';
        else if (label.id === currentHover) label.kind = 'hovered';
        else if (label.id === 'yard') { if (!latest.current.waiting) continue; label.kind = 'block'; }
        else if (!isBuilding) label.kind = 'block';
        // GY-5330: the largest buildings of each district are named on the whole base too; GY-5332: not on a phone, where the base has no room for them.
        else if (near || (width > PHONE_WIDTH && town.buildings.some(entry => entry.id === label.id && entry.main))) label.kind = 'building';
        else continue;
        Object.assign(label, size(label.id, isBuilding ? town.buildings.find(entry => entry.id === label.id)!.label : 'more'));
        label.order = Math.round((label.x - room.left - room.width / 2) ** 2 + (label.y - room.top - room.height / 2) ** 2);
        showing.push(label);
      }
      // No label is placed over the minimap, in the corner bottom left, or the status card, top left.
      const placed = placeLabels(showing, { width, height }, coversOf(surface, latest.current.minimap?.current));
      for (const [id, element] of tags.current) {
        const spot = placed.get(id);
        element.style.display = spot ? '' : 'none';
        if (spot) element.style.transform = `translate(${spot.left.toFixed(1)}px,${spot.top.toFixed(1)}px)`;
        element.classList.toggle('selected', id === selectedId);
      }
      if (resized) requestRender();
      mark(hoveredRing, currentHover ? reachable.get(currentHover) : undefined);
      const card = tip.current, box = currentHover ? next.get(currentHover) : undefined;
      // The card stands beside the thing, inside the room the side card and the minimap leave.
      if (card && box) {
        card.style.transform = `translate(${Math.max(room.left + 4, Math.min(room.left + room.width - card.offsetWidth - 4, box.left + box.width + 10)).toFixed(1)}px,${Math.max(4, Math.min(height - card.offsetHeight - 4, box.top)).toFixed(1)}px)`;
      }
      boxes = next;
    };

    // A selection lights the roads of what is selected, and its ring; a hovered building shows and lights its own roads too.
    const highlight = (current: MapSelection) => {
      const key = selectedKey(current, latest.current.zoom);
      mark(selectedRing, key ? reachable.get(key) : current?.kind === 'factory' ? reachable.get(FACTORY_ID) : current?.kind === 'yard' ? reachable.get('yard') : undefined);
      paintRoads([key, latest.current.hovered]);
      requestRender();
    };

    // The pointer reaches a thing by its volume, else by its record on the page, else by a label: a district's sign, a name, a block, the board.
    const raycaster = new THREE.Raycaster(), pointer = new THREE.Vector2();
    const under = (clientX: number, clientY: number) => {
      const rect = surface.getBoundingClientRect(), x = clientX - rect.left, y = clientY - rect.top;
      // The ray through the pointer meets the nearest thing's volume; a thing the ray misses (seen edge-on) still has its record on the page.
      pointer.set(x / rect.width * 2 - 1, -(y / rect.height) * 2 + 1);
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects(pickables, false)[0];
      if (hit) return hit.object.userData.id as string;
      const record = [...boxes].filter(([, box]) => x >= box.left && x <= box.left + box.width && y >= box.top && y <= box.top + box.height).sort((a, b) => a[1].width * a[1].height - b[1].width * b[1].height)[0];
      if (record) return record[0];
      // Then a label: a district's sign, a building's name, a block's, the factory's board, the yard's.
      for (const [id, element] of tags.current) {
        if (!element.offsetWidth) continue;
        const box = element.getBoundingClientRect();
        if (clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom) return id;
      }
      return null;
    };
    // A click selects and flies at once; a second click at the same spot within DOUBLE_CLICK_MS (a double-click) is ignored so the camera's jump does not pick what moved under the pointer.
    let pressed: { x: number; y: number; id: string | null } | null = null;
    let lastPicked: { x: number; y: number; at: number } | null = null;
    const onMove = (event: PointerEvent) => {
      if (event.buttons) return;
      const id = under(event.clientX, event.clientY);
      setHovered(current => current === id ? current : id);
      canvas.style.cursor = id ? 'pointer' : 'grab';
    };
    const onDown = (event: PointerEvent) => {
      if (lastPicked && performance.now() - lastPicked.at < DOUBLE_CLICK_MS && Math.hypot(event.clientX - lastPicked.x, event.clientY - lastPicked.y) <= 5) {
        pressed = null;
        return;
      }
      pressed = { x: event.clientX, y: event.clientY, id: under(event.clientX, event.clientY) };
    };
    const onUp = (event: PointerEvent) => {
      const start = pressed;
      pressed = null;
      if (!start?.id || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
      lastPicked = { x: start.x, y: start.y, at: performance.now() };
      latest.current.pick(start.id);
    };
    const onLeave = () => { setHovered(null); pressed = null; };
    const onLost = (event: Event) => { event.preventDefault(); onUnavailable?.(); };
    const removals: (() => void)[] = [];
    const listen = (type: string, listener: (event: never) => void) => {
      canvas.addEventListener(type, listener as EventListener);
      removals.push(() => canvas.removeEventListener(type, listener as EventListener));
    };
    listen('pointermove', onMove);
    listen('pointerdown', onDown);
    listen('pointerup', onUp);
    listen('pointerleave', onLeave);
    listen('contextmenu', (event: Event) => event.preventDefault());
    listen('webglcontextlost', onLost);

    // Drawing only when something moved; the records follow every drawing.
    let frame = 0, placed = false;
    controls.addEventListener('change', requestRender);
    // The side card covers the scene's right side, the minimap its corner bottom left and the status card its top left: the base takes the largest room they leave, and a view of the whole base is fitted again.
    const reframe = () => {
      const width = Math.max(1, surface.clientWidth), height = Math.max(1, surface.clientHeight);
      const { insetRight: card, minimap: map } = latest.current;
      // The camera looks down at a slant, so the base stands shallower on the screen than on the ground: the room is chosen for the base as it is seen, by the same factors the home view fits it with.
      const seen = direction.y * 1.3 / 1.22;
      room = freeRegion({ ...bounds, minZ: bounds.minZ * seen, maxZ: bounds.maxZ * seen }, { width, height }, card, coversOf(surface, map?.current));
      // The base's centre (the camera's target at home, and whatever it flew to) stands in the middle of the room.
      camera.setViewOffset(width + card, height, (width + card) / 2 - (room.left + room.width / 2), height / 2 - (room.top + room.height / 2), width, height);
      if (placed && atHome) home(false);
      requestRender();
    };
    const resize = () => {
      renderer.setSize(Math.max(1, surface.clientWidth), Math.max(1, surface.clientHeight), false);
      camera.aspect = surface.clientWidth / Math.max(1, surface.clientHeight);
      // GY-5332: a phone's scene is looked at from higher up; the base keeps its plan's shape there.
      direction.copy(surface.clientWidth <= PHONE_WIDTH ? PHONE_DIRECTION : HOME_DIRECTION);
      reframe();
      if (!placed) { placed = true; home(false); }
      requestRender();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(surface);
    // The status card grows as what needs the owner loads: the base is fitted to the room it leaves.
    const statusCard = statusCardOf(surface);
    if (statusCard) observer.observe(statusCard);
    resize();
    // GY-5585: the page's records of the scene — where the camera looks, each thing's box, the labels — are placed as soon as the
    // scene stands, before a frame is drawn. Drawing the first frame compiles the scene's shaders, which holds the page for
    // seconds where WebGL runs in software (a loaded machine, a browser without a GPU), and nothing on the page waits for it.
    camera.updateMatrixWorld();
    layout();
    const tick = () => {
      frame = requestAnimationFrame(tick);
      const now = performance.now();
      if (flight) {
        const t = Math.min(1, (now - flight.started) / 900), eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        camera.position.lerpVectors(flight.from, flight.to, eased);
        controls.target.lerpVectors(flight.fromTarget, flight.toTarget, eased);
        if (t >= 1) flight = null;
      }
      if (moving) {
        // The clock runs on real time, a frame at most a twentieth of a second so a stalled tab does not leap.
        clockTime += Math.min((now - last) / 1000, 0.05);
        last = now;
        pose();
        surface.dataset.motionClock = clockTime.toFixed(2);
        dirty = true;
      }
      const moved = controls.update();
      if (dirty || moved) { dirty = false; renderer.render(scene, camera); layout(); }
    };
    /** Whether anything may move from now on: the base's clock and its pulses stop where they are, a drag no longer glides on, and a flight jumps. */
    const setMotion = (on: boolean) => {
      moving = on;
      last = performance.now();
      controls.enableDamping = on;
      surface.dataset.motion = on ? 'on' : 'off';
      if (flight && !on) { camera.position.copy(flight.to); controls.target.copy(flight.toTarget); flight = null; controls.update(); }
      requestRender();
    };
    setMotion(latest.current.motion);
    drawPeople(figures, waiting, stuck);
    highlight(latest.current.selection);
    // GY-5585: the first frame is drawn in its own animation frame, after the page has placed the scene's records.
    frame = requestAnimationFrame(tick);

    world.current = { fly, layout, highlight, drawPeople, reframe, setMotion };
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      controls.removeEventListener('change', requestRender);
      controls.removeEventListener('start', leaveHome);
      for (const remove of removals) remove();
      controls.dispose();
      world.current = null;
      for (const item of disposables) item.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    };
  }, [town, seed, theme]); // eslint-disable-line react-hooks/exhaustive-deps
  // Pause and Resume, and the device's reduced-motion setting, reach the scene as `motion`: nothing rebuilds.
  useEffect(() => { world.current?.setMotion(motion); }, [motion, town]);

  // Bots and crates follow who is working and what waits, without rebuilding the town.
  useEffect(() => { world.current?.drawPeople(figures, waiting, stuck); }, [figures, waiting, stuck, town]); // eslint-disable-line react-hooks/exhaustive-deps
  // A selection's ring and roads.
  useEffect(() => { world.current?.highlight(selection); }, [selection, zoom, hovered, town]); // eslint-disable-line react-hooks/exhaustive-deps
  // The side card covers the scene's right side on a wide screen: the base is kept clear of it.
  useEffect(() => { world.current?.reframe(); }, [insetRight]);
  // A click, a link or the Whole base button: the camera flies to the whole base, the selected thing, or the district's lot.
  useEffect(() => {
    const scene = world.current;
    if (!scene) return;
    const thing = selection?.kind === 'building' ? thingOf(selection.id) : selection?.kind === 'block' ? thingOf(`block:${selection.id}`) : undefined;
    if (zoom.kind === 'campus') return scene.fly(null);
    if (thing) return scene.fly({ x: thing.x, z: thing.z, top: thing.top, size: Math.max(thing.width, thing.depth) });
    const lot = town.districts.find(entry => entry.id === zoom.id);
    scene.fly(lot ? { x: lot.x, z: lot.z, top: PAD_TOP, size: Math.max(lot.half, lot.halfDepth) * 2 * 0.75 } : null);
  }, [focus, theme]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { world.current?.layout(); }, [hovered, selection, town, waiting, stations, lineTotal]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={host} className="map-canvas" data-map-canvas data-view="3d" data-zoom={zoom.kind} data-near="false" data-camera="" data-motion={motion ? 'on' : 'off'}>
    <div ref={gl} className="map-gl"/>
    <div ref={overlay} className="map-overlay">
      {town.buildings.map(entry => <button key={entry.id} type="button" className="map-pin" ref={pinRef(entry.id)} data-building={entry.id} data-name={entry.name} data-district={entry.district} data-main={entry.main}
        data-shape={entry.shape} data-lines={entry.lines} data-width={entry.size.width} data-depth={entry.size.depth} data-height={entry.size.height} data-x={entry.x} data-z={entry.z} data-size-class={sizeClasses[entry.id]}
        aria-label={`${entry.name}: ${entry.lines.toLocaleString('en-US')} lines`} aria-pressed={isSelected(entry.id)}
        onFocus={() => setHovered(entry.id)} onBlur={() => setHovered(null)} onClick={() => pick(entry.id)}>
        <span className="map-sr">{entry.name}</span>
        {figures.filter(figure => figure.at === entry.id).map(figure => <span key={`${figure.key}-${figure.role}`} className="map-sr" data-figure={figure.key}>{`${figure.role} ${figure.name}`}</span>)}
        {figures.filter(figure => figure.at === entry.id && stuck[figure.key]).map(figure => <span key={`stuck-${figure.key}-${figure.role}`} className="map-stuck map-stuck-pin" data-stuck={figure.key}>{figure.key} · {stuck[figure.key]}</span>)}
        {figures.filter(figure => figure.at !== entry.id && figure.counts.some(count => count.building === entry.id)).map(figure => <span key={`${figure.key}-${figure.role}`} className="map-sr" data-marker={figure.key}>{`${figure.role} ${figure.name}`}</span>)}
      </button>)}
      {town.blocks.map(entry => <button key={entry.district} type="button" className="map-pin" ref={pinRef(`block:${entry.district}`)} data-block={entry.district} data-count={entry.count} data-x={entry.x} data-z={entry.z}
        aria-label={`${entry.count} more buildings in ${town.districts.find(lot => lot.id === entry.district)!.label}`} aria-pressed={isSelected(`block:${entry.district}`)}
        onFocus={() => setHovered(`block:${entry.district}`)} onBlur={() => setHovered(null)} onClick={() => pick(`block:${entry.district}`)}>
        <span className="map-sr">{entry.count} more</span>
        {entry.ids.map(id => <span key={id} className="map-sr" data-block-member={id}>{knowledge.components.find(component => component.id === id)?.name ?? id}</span>)}
      </button>)}
      <button type="button" className="map-pin" ref={pinRef(FACTORY_ID)} aria-label="The Mainworks line" aria-pressed={isSelected(FACTORY_ID)} onFocus={() => setHovered(FACTORY_ID)} onBlur={() => setHovered(null)} onClick={() => pick(FACTORY_ID)}>
        <span className="map-sr">{lineTotal} items on the line</span>
      </button>
      <button type="button" className="map-pin" ref={pinRef('yard')} data-yard="true" data-count={waiting} aria-label="The waiting yard" aria-pressed={isSelected('yard')}
        onFocus={() => setHovered('yard')} onBlur={() => setHovered(null)} onClick={() => pick('yard')}>
        <span className="map-sr">{waiting} waiting</span>
      </button>
      {town.districts.map(lot => <button key={lot.id} type="button" className="map-tag map-sign" ref={tagRef(`district:${lot.id}`)} data-tag="district" data-tag-id={lot.id} data-district={lot.id}
        style={style(lot.id)} aria-label={`${lot.label} district`} onClick={() => pick(`district:${lot.id}`)}>{lot.label}</button>)}
      {town.buildings.map(entry => <button key={entry.id} type="button" className="map-tag map-building-label" ref={tagRef(entry.id)} data-tag="building" data-tag-id={entry.id} tabIndex={-1}
        style={style(entry.district)} onClick={() => pick(entry.id)}>{entry.label}</button>)}
      {town.blocks.map(entry => <button key={entry.district} type="button" className="map-tag map-sign" ref={tagRef(`block:${entry.district}`)} data-tag="block" data-tag-id={entry.district} tabIndex={-1}
        style={style(entry.district)} onClick={() => pick(`block:${entry.district}`)}>{`${entry.count} more`}</button>)}
      <FactoryBoard ref={tagRef(FACTORY_ID)} lineTotal={lineTotal} stations={stations} aria-pressed={isSelected(FACTORY_ID)} data-x={town.factory.x} data-z={town.factory.z} onClick={() => pick(FACTORY_ID)}/>
      {waiting > 0 && <button type="button" className="map-tag map-sign" ref={tagRef('yard')} data-tag="yard" data-tag-id="yard" tabIndex={-1} style={{ '--lot': town.line } as CSSProperties} onClick={() => pick('yard')}>{`Waiting · ${Math.min(waiting, 99)}`}</button>}
      <span className="map-sr" aria-hidden="true">{town.roads.map(road => <span key={`${road.from}->${road.to}`} data-road={`${road.from}->${road.to}`} data-links={road.links} data-confidence={road.confidence} data-shown={roadShown(road, [selectedKey(selection, zoom), hovered])}/>)}</span>
      {card && <div ref={tip} className="map-tip" data-map-tooltip data-map-hover-card={card.id} role="tooltip"><Hover card={card}/></div>}
    </div>
  </div>;
}
