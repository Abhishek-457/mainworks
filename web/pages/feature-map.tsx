import './feature-map.css';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Feature, FeatureMapDocument, FeatureStatus } from '../../src/model/feature-map';
import { age } from '../../src/model/format';
import type { Dashboard } from './dashboard';
import { EmptyState, PageHeader } from '../components/page-layout';

const statusLabel: Record<FeatureStatus, string> = { live: 'Live', building: 'Building', planned: 'Planned' };
type Filter = 'all' | FeatureStatus;
/** A Story Map column or Directory list shows its first five cards; the rest are one click away. */
const listRows = 5;
const toggle = (set: Set<string>, name: string) => { const next = new Set(set); if (!next.delete(name)) next.add(name); return next; };

/** Graph geometry: one column per depth, one row per leaf, so a parent sits mid-way along its children and no edge crosses another. */
const nodeWidth = 200, nodeHeight = 32, columnWidth = 260, rowHeight = 40, margin = 16, controlsBand = 52;
type GraphKind = 'product' | 'pillar' | 'feature' | 'capability' | 'more';
/** A 'more' node stands for the children of `parent` past the first five; pressing it shows them all, or folds them back. */
interface GraphNode { id: string; kind: GraphKind; label: string; feature?: Feature; count?: number; open?: boolean; parent?: string; children: GraphNode[]; x: number; y: number }
type View = { x: number; y: number; k: number };

/** Places a tree left to right: leaves stack down in order, and each parent centres on its first and last child. */
function layout(root: GraphNode) {
  let rows = 0, depth = 0;
  const place = (node: GraphNode, level: number) => {
    node.x = margin + level * columnWidth; depth = Math.max(depth, level);
    node.children.forEach(child => place(child, level + 1));
    node.y = node.children.length ? (node.children[0]!.y + node.children[node.children.length - 1]!.y) / 2 : margin + rows++ * rowHeight;
  };
  place(root, 0);
  const nodes: GraphNode[] = [], edges: string[] = [];
  const walk = (node: GraphNode) => {
    nodes.push(node);
    for (const child of node.children) {
      const x1 = node.x + nodeWidth, y1 = node.y + nodeHeight / 2, x2 = child.x, y2 = child.y + nodeHeight / 2, bend = (x2 - x1) / 2;
      edges.push(`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`);
      walk(child);
    }
  };
  walk(root);
  return { nodes, edges, width: 2 * margin + depth * columnWidth + nodeWidth, height: 2 * margin + rows * rowHeight - (rowHeight - nodeHeight) };
}

/**
 * GY-5393: the Feature Map at #features — what the product does, read from GET /api/feature-map. The
 * Story Map lays each pillar out as a column of one-line feature cards, five until asked for more; the
 * Directory lists every feature as a row, likewise five until asked for more. GY-5394: the Graph draws the same features as a
 * left-to-right tree to fold, zoom and pan. Status chips and search narrow all three, and a card opens the inspector on the right.
 */
function FeatureGraph({ root, picked, onPick, onFold, onMore }: { root: GraphNode; picked: string | null; onPick: (name: string) => void; onFold: (node: GraphNode) => void; onMore: (parent: string) => void }) {
  const tree = useMemo(() => layout(root), [root]);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const anchor = useRef<GraphNode | null>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const fit = () => {
    // The zoom controls keep a band at the bottom of the frame, so a fitted node never sits under them.
    const box = frame.current!.getBoundingClientRect(), height = box.height - controlsBand;
    const k = Math.min(1, box.width / tree.width, height / tree.height);
    setView({ k, x: (box.width - tree.width * k) / 2, y: (height - tree.height * k) / 2 });
  };
  // Opening the graph fits it; later folds and live updates keep the place the reader chose.
  useLayoutEffect(fit, []);
  // A node opened or folded (or a '+N more' pressed) stays where it was on screen while its children arrive or leave.
  useLayoutEffect(() => {
    const before = anchor.current, after = before && tree.nodes.find(node => node.id === before.id);
    anchor.current = null;
    if (after) setView(view => ({ ...view, x: view.x + (before.x - after.x) * view.k, y: view.y + (before.y - after.y) * view.k }));
  }, [tree]);
  const zoom = (by: number) => {
    const box = frame.current!.getBoundingClientRect(), cx = box.width / 2, cy = box.height / 2;
    setView(({ x, y, k }) => { const next = Math.min(2, Math.max(0.1, k * by)); return { k: next, x: cx - (cx - x) * next / k, y: cy - (cy - y) * next / k }; });
  };
  return <section className="fm-graph" aria-label="Feature graph" ref={frame}
    onPointerDown={event => { if ((event.target as Element).closest('button')) return; drag.current = { x: event.clientX, y: event.clientY }; event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={event => { const from = drag.current; if (!from) return; drag.current = { x: event.clientX, y: event.clientY };
      setView(view => ({ ...view, x: view.x + event.clientX - from.x, y: view.y + event.clientY - from.y })); }}
    onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
    <div className="fm-graph-canvas" data-graph-canvas style={{ width: tree.width, height: tree.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
      <svg width={tree.width} height={tree.height} aria-hidden="true">{tree.edges.map(d => <path key={d} d={d}/>)}</svg>
      {tree.nodes.map(node => <div key={node.id} data-graph-node={node.kind} className={`fm-node ${node.kind}${node.feature && picked === node.feature.name ? ' picked' : ''}`}
        style={{ left: node.x, top: node.y, width: nodeWidth, height: nodeHeight }}>
        {node.kind === 'more' ? <button type="button" className="fm-node-open fm-node-more" aria-label={node.label === 'Show fewer' ? node.label : `Show ${node.label.slice(1)}`}
          onClick={() => { anchor.current = { ...node }; onMore(node.parent!); }}>{node.label}</button>
        : node.feature ? <button type="button" className="fm-node-open" onClick={() => onPick(node.feature!.name)} aria-label={`${node.label}, ${statusLabel[node.feature.status]}`} title={node.feature.name}>
          <span className={`fm-dot ${node.feature.status}`} aria-hidden="true"/><span className="fm-node-name">{node.label}</span>
        </button> : <span className="fm-node-name" title={node.label}>{node.label}</span>}
        {node.count !== undefined && <span className="count">{node.count}</span>}
        {node.open !== undefined && <button type="button" className="fm-node-fold" aria-expanded={node.open} aria-label={`${node.open ? 'Collapse' : 'Expand'} ${node.label}`} onClick={() => { anchor.current = { ...node }; onFold(node); }}>{node.open ? '−' : '+'}</button>}
      </div>)}
    </div>
    <div className="fm-graph-controls" role="group" aria-label="Zoom">
      <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
      <button type="button" aria-label="Zoom out" onClick={() => zoom(0.8)}>−</button>
      <button type="button" onClick={fit}>Fit view</button>
    </div>
  </section>;
}

export default function FeatureMapPage({ api, work, status, setSelected, setCreating }: Dashboard) {
  const [map, setMap] = useState<FeatureMapDocument | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<'story' | 'graph' | 'directory'>('story');
  // An opened Graph node shows its first five children and a '+N more' node, as a Story Map column does; `graphLong` holds the ones shown whole.
  const [graphLong, setGraphLong] = useState<Set<string>>(new Set());
  // The Graph opens on the product and its pillars; a pillar's + opens its features, a feature's + its capabilities (shared with the Story Map).
  const [branches, setBranches] = useState<Set<string>>(new Set(['product']));
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<string | null>(null);
  const [long, setLong] = useState<Set<string>>(new Set());
  const [directoryAll, setDirectoryAll] = useState(false);
  // Read again when the work changes, so a live update lands while the page is open; the last map stays meanwhile.
  const changes = useMemo(() => work.map(item => `${item.key}:${item.stage}:${item.updatedAt}`).join(), [work]);
  useEffect(() => {
    let active = true;
    void api('feature-map').then((body: FeatureMapDocument) => { if (active) { setMap(body); setError(''); } },
      (failure: Error) => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [api, changes, attempt]);

  const features = useMemo(() => (map?.pillars ?? []).flatMap(pillar => pillar.features.map(feature => ({ pillar: pillar.name, feature }))), [map]);
  const words = query.trim().toLowerCase();
  const shows = (feature: Feature) => (filter === 'all' || feature.status === filter)
    && (!words || `${feature.name} ${feature.summary} ${feature.capabilities.map(capability => capability.label).join(' ')}`.toLowerCase().includes(words));
  const selected = features.find(entry => entry.feature.name === picked) ?? null;
  const count = (value: Filter) => value === 'all' ? features.length : features.filter(entry => entry.feature.status === value).length;
  const now = Date.now();

  const fact = !map && !error ? 'Reading features…'
    : !map ? 'Feature map unavailable'
    : `${features.length} features${map.omittedFeatures ? ` · ${map.omittedFeatures} more not shown` : ''}`;
  const card = (pillar: string, feature: Feature) => {
    const expanded = open.has(feature.name);
    return <li key={feature.name}>
      <div className={`fm-card${picked === feature.name ? ' picked' : ''}`} data-feature-card={feature.name}>
        <button type="button" className="fm-card-open" onClick={() => setPicked(feature.name)} aria-label={`${feature.name}, ${statusLabel[feature.status]}`}>
          <span className={`fm-dot ${feature.status}`} aria-hidden="true"/>
          <span className="fm-card-name">{feature.name}</span>
          {view === 'directory' && <span className="fm-card-pillar">{pillar}</span>}
          {view === 'directory' && <span className="fm-card-status">{statusLabel[feature.status]}</span>}
        </button>
        {view === 'story' && feature.capabilities.length > 0 && <button type="button" className="fm-card-more" aria-expanded={expanded} aria-label={`${expanded ? 'Hide' : 'Show'} capabilities of ${feature.name}`}
          onClick={() => setOpen(toggle(open, feature.name))}>{expanded ? '▾' : '▸'} {feature.capabilities.length}</button>}
      </div>
      {view === 'story' && expanded && <ul className="fm-capabilities" data-capabilities={feature.name}>
        {feature.capabilities.map(capability => <li key={capability.key ?? capability.label}>{capability.label}</li>)}
      </ul>}
    </li>;
  };

  let body;
  if (!map && error) body = <EmptyState title={`Could not read the feature map: ${error}`} action={<button type="button" onClick={() => setAttempt(n => n + 1)}>Try again</button>}/>;
  else if (!map) body = null;
  else if (!features.length) body = <EmptyState title="No features yet">A goal becomes a feature once its first work item is filed.</EmptyState>;
  else if (!features.some(entry => shows(entry.feature))) body = <EmptyState title="No features match" action={<button type="button" onClick={() => { setFilter('all'); setQuery(''); }}>Clear filters</button>}/>;
  else if (view === 'story') body = <div className="fm-board">
    {map.pillars.map(pillar => {
      const shown = pillar.features.filter(shows), whole = long.has(pillar.name);
      return shown.length > 0 && <section key={pillar.name} className="fm-pillar" aria-label={pillar.name}>
        <h2>{pillar.name} <span className="count">{shown.length}</span></h2>
        <ul className="fm-list">{(whole ? shown : shown.slice(0, listRows)).map(feature => card(pillar.name, feature))}</ul>
        {shown.length > listRows && <button type="button" className="text-button fm-more" onClick={() => setLong(toggle(long, pillar.name))}>
          {whole ? 'Show fewer' : `Show ${shown.length - listRows} more`}</button>}
      </section>;
    })}
  </div>;
  else if (view === 'graph') {
    const product = branches.has('product');
    const few = (parent: string, children: GraphNode[]): GraphNode[] => children.length <= listRows ? children : graphLong.has(parent)
      ? [...children, { id: `more:${parent}`, kind: 'more', label: 'Show fewer', parent, children: [], x: 0, y: 0 }]
      : [...children.slice(0, listRows), { id: `more:${parent}`, kind: 'more', label: `+${children.length - listRows} more`, parent, children: [], x: 0, y: 0 }];
    const root: GraphNode = { id: 'product', kind: 'product', label: 'All features', open: product, x: 0, y: 0,
      children: !product ? [] : few('product', map.pillars.flatMap(pillar => {
        const shown = pillar.features.filter(shows), opened = branches.has(`pillar:${pillar.name}`);
        return shown.length ? [{ id: `pillar:${pillar.name}`, kind: 'pillar' as const, label: pillar.name, count: shown.length, open: opened, x: 0, y: 0,
          children: !opened ? [] : few(`pillar:${pillar.name}`, shown.map(feature => ({ id: `feature:${feature.name}`, kind: 'feature' as const, label: feature.name, feature, x: 0, y: 0,
            open: feature.capabilities.length ? open.has(feature.name) : undefined,
            children: !open.has(feature.name) ? [] : few(`feature:${feature.name}`, feature.capabilities.map(capability => ({ id: `capability:${feature.name}:${capability.key ?? capability.label}`, kind: 'capability' as const, label: capability.label, children: [], x: 0, y: 0 }))) })))
        }] : [];
      })) };
    body = <FeatureGraph root={root} picked={picked} onPick={setPicked} onMore={parent => setGraphLong(toggle(graphLong, parent))}
      onFold={node => node.feature ? setOpen(toggle(open, node.feature.name)) : setBranches(toggle(branches, node.id))}/>;
  }
  else {
    const shown = features.filter(entry => shows(entry.feature));
    body = <section className="fm-directory" aria-label="Feature directory">
      <ul className="fm-list">{(directoryAll ? shown : shown.slice(0, listRows)).map(entry => card(entry.pillar, entry.feature))}</ul>
      {shown.length > listRows && <button type="button" className="text-button fm-more" onClick={() => setDirectoryAll(all => !all)}>
        {directoryAll ? 'Show fewer' : `Show ${shown.length - listRows} more`}</button>}
    </section>;
  }

  return <div className="feature-map">
    <PageHeader title="Features" fact={fact}/>
    {map && features.length > 0 && <div className="fm-toolbar">
      <div className="fm-toggle" role="group" aria-label="View">
        <button type="button" className="chip" aria-pressed={view === 'story'} onClick={() => setView('story')}>Story Map</button>
        <button type="button" className="chip" aria-pressed={view === 'graph'} onClick={() => setView('graph')}>Graph</button>
        <button type="button" className="chip" aria-pressed={view === 'directory'} onClick={() => setView('directory')}>Directory</button>
      </div>
      <input type="search" aria-label="Search features" placeholder="Search features" value={query} onChange={event => setQuery(event.currentTarget.value)}/>
      <div className="fm-chips" role="group" aria-label="Status">
        {(['all', 'live', 'building', 'planned'] as const).filter(value => value === 'all' || count(value) > 0).map(value => <button key={value} type="button" className="chip" aria-pressed={filter === value} onClick={() => setFilter(value)}>
          {value === 'all' ? 'All' : statusLabel[value]} {count(value)}</button>)}
      </div>
    </div>}
    {map && error && <p className="notice">Showing the last map read; the latest read failed: {error}</p>}
    {body}
    {selected && <aside className="fm-inspector" aria-label="Feature details">
      <button type="button" className="close" aria-label="Close" onClick={() => setPicked(null)}>×</button>
      <h2>{selected.feature.name}</h2>
      <p className="fm-meta"><span className={`fm-dot ${selected.feature.status}`} aria-hidden="true"/>{statusLabel[selected.feature.status]} · {selected.pillar}{selected.feature.updatedAt && ` · updated ${age(selected.feature.updatedAt, now)} ago`}</p>
      {selected.feature.summary && <p>{selected.feature.summary}</p>}
      {status?.actor?.role === 'admin' && <button type="button" onClick={() => setCreating(true, selected.feature.goal)}>+ File work here</button>}
      {selected.feature.capabilities.length > 0 && <><h3>Capabilities</h3><ul className="fm-rows">
        {selected.feature.capabilities.map(capability => {
          const changed = selected.feature.recentChanges.find(change => change.key === capability.key);
          return <li key={capability.key ?? capability.label}>
            {capability.key ? <a href={`#${capability.key}`} onClick={event => { const id = work.find(item => item.key === capability.key)?.id; if (id) { event.preventDefault(); setSelected(id); } }}>{capability.label}</a> : <span>{capability.label}</span>}
            {(changed || capability.e2e) && <small>{[changed && `${age(changed.at, now)} ago`, capability.e2e && `proved by ${capability.e2e}`].filter(Boolean).join(' · ')}</small>}
          </li>;
        })}
      </ul></>}
    </aside>}
  </div>;
}
