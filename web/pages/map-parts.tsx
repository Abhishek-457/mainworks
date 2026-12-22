import { useState, type ButtonHTMLAttributes, type CSSProperties, type Ref } from 'react';
import { FACTORY_ID, LINE_STATIONS, type HoverCard, type StationCounts } from './map-town';
import type { MergeTrain } from './map-live';

/**
 * What the 3D scene and the 2D view both draw on the page: the factory's board and the hover card.
 */

/** The factory's board: the line's name and total, and the count at each of its stations (GY-5459: and Held, only while a reverted dependency holds something back). The page lays the six out, so they never pile up whatever the zoom; both views place it under the Map's one rule for labels (AC-4). */
export function FactoryBoard({ lineTotal, stations, ref, ...rest }: { lineTotal: number; stations: StationCounts; ref?: Ref<HTMLButtonElement> } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" {...rest} ref={ref} className="map-tag map-board" data-tag="factory" data-tag-id={FACTORY_ID} data-factory="true" data-building={FACTORY_ID} aria-label="The Mainworks line">
    <strong>Mainworks line · {lineTotal}</strong>
    <span className="map-stations">{LINE_STATIONS.map(station => <span key={station} data-station-count={station}>{station} {stations[station]}</span>)}
      {stations.Held > 0 && <span data-station-count="Held">Held {stations.Held}</span>}</span>
  </button>;
}

/**
 * What hovering says (GY-5112, GY-5117): the name in its district's colour, what it is for and its size,
 * what a building depends on and what depends on it, who is changing it and what changed lately.
 */
export function Hover({ card }: { card: HoverCard }) {
  return <>
    <strong className="map-tip-name" data-hover-name style={{ color: card.colour }}>{card.name}</strong>
    <p data-hover-purpose>{card.purpose}</p>
    <small>{card.detail}</small>
    {card.links && <p className="map-tip-links" data-hover-links>{card.links}</p>}
    {card.working.length > 0 && <div className="map-tip-section" data-hover-working>
      <div className="map-tip-label">Working here</div>
      <ul className="map-tip-list">{card.working.map(figure => <li key={`${figure.key}-${figure.role}`} data-hover-worker={figure.key}>{figure.role} {figure.name} on {figure.key} · {figure.title}</li>)}</ul>
    </div>}
    {card.recent.length > 0 && <div className="map-tip-section" data-hover-recent>
      <div className="map-tip-label">Recent changes</div>
      <ul className="map-tip-list">{card.recent.map(item => <li key={item.key} data-hover-recent-item={item.key}>{item.key} · {item.title}</li>)}</ul>
    </div>}
  </>;
}

/** GY-5119: why main is red, over the base. */
export const GateAlarm = ({ alarm }: { alarm: string }) => <p className="map-alarm" data-map-gate-alarm role="alert">{alarm}</p>;

/**
 * GY-5119: what the line does to the base, over either view. A merge plays the train along the railway
 * to the Production depot at the end of the line, with a banner naming the item; while main is red a
 * storm hangs over the base and the gate alarm says why; at night the base darkens. Under reduced
 * motion, or while the viewer paused the base (GY-5118: `motion` off), the train is already at the depot and the storm and alarm stand still.
 * GY-5331: on a wide screen the page stacks the alarm over the status card in the top left corner (`alarmElsewhere`), so neither hides the other.
 */
export function LiveLayer({ train, alarm, night, motion, insetRight, alarmElsewhere = false }: { train: MergeTrain | null; alarm: string | null; night: boolean; motion: boolean; insetRight: number; alarmElsewhere?: boolean }) {
  const [arrived, setArrived] = useState<string | null>(null);
  return <div className="map-live" data-motion={motion ? 'on' : 'off'} style={{ '--map-inset': `${insetRight}px` } as CSSProperties}>
    {night && <div className="map-night" data-map-night aria-hidden="true"/>}
    {alarm && <div className="map-storm" data-map-storm aria-hidden="true"/>}
    {alarm && !alarmElsewhere && <GateAlarm alarm={alarm}/>}
    {train && <p className="map-banner" data-map-banner={train.key} role="status">{train.key} merged · {train.title}</p>}
    <div className="map-rail" data-map-rail>
      {train && <span key={train.key} className="map-train" data-map-train={train.key} data-arrived={!motion || arrived === train.key ? 'true' : 'false'}
        onAnimationEnd={() => setArrived(train.key)} aria-hidden="true"/>}
      <span className="map-depot" data-map-depot>Production</span>
    </div>
  </div>;
}
