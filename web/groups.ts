/**
 * The dashboard's groups (GY-161) are the board's (GY-200): the classification lives in
 * src/model/board.ts, which the server serves at `GET /api/board` and the Work page renders, so a
 * page and the server cannot disagree. This module re-exports it for the pages that read one item's
 * group (the item page, a card).
 */
export { classify, groupLabel, groupWithin, isBoard, mergedAt, nextActor, releasedAt, shippedCounts, timedGroups } from '../src/model/board';
export type {  Board, BoardItem,  Group } from '../src/model/board';
