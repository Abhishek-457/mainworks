// Concern: GY-5267 — one QA walk: the goal review's browser walk opens the deployed pages of the live
// dashboard read-only and lists what it sees; a model run checks the deployed items' criteria on its
// screenshots. GY-5483: the findings are filed once per fault key, so a symptom with one cause across
// pages is one item listing every page; a finding whose key matches an open item adds its pages to
// that item with this deploy's sha.
import type { Work } from './model/work.js';
import { fileLoopFault } from './daemon/control-plane.js';
import { defectGroups, pagePaths, parseQaJudgeAnswer, qaDefectItem, qaJudgePrompt, qaRepeatNote, type QaDefect } from './model/qa-walk.js';

/** `items`: the deployed items whose criteria the walk checks; `work`: the board, read for the open item of each key; `url`: a project's served app, walked instead of the dashboard (GY-5787). */
export interface QaWalkInput { sha: string; pages: string[]; url?: string | null; items: Pick<Work, 'key' | 'title' | 'criteria'>[]; work: Work[] }
export interface QaCapture { shots: { name: string; path: string }[]; defects: QaDefect[]; refused: string[] }
export interface QaWalkPorts {
  url: string;
  capture: (pages: string[]) => Promise<QaCapture>;
  /** One model run over the prompt; answers its whole output. */
  judge: (prompt: string) => Promise<string>;
  createWork: (body: ReturnType<typeof qaDefectItem>, requestId: string) => Promise<{ key: string }>;
  note: (item: Pick<Work, 'id' | 'key'>, text: string, requestId: string) => Promise<unknown>;
  now: () => number;
}

export async function runQaWalk(input: QaWalkInput, ports: QaWalkPorts) {
  const captured = await ports.capture(input.pages);
  if (!captured.shots.length) throw new Error('no page of the live dashboard was captured');
  const judged = input.items.length ? parseQaJudgeAnswer(await ports.judge(qaJudgePrompt({ url: ports.url, sha: input.sha, items: input.items, shots: captured.shots, defects: captured.defects })), captured.shots.map(shot => shot.name)) : [];
  const groups = defectGroups([...captured.defects, ...judged]), paths = pagePaths(input.pages), filed: string[] = [], noted: string[] = [];
  for (const defects of groups) {
    const item = qaDefectItem(defects, input.sha, ports.url, paths);
    const result = await fileLoopFault({ work: input.work, now: ports.now(), note: ports.note, createWork: ports.createWork }, item, qaRepeatNote(defects, input.sha, paths), `${item.faultKey}:${input.sha}`, true);
    if (result.action === 'noted') noted.push(result.item);
    if (result.action === 'filed' && result.item) filed.push(result.item);
  }
  return { defects: groups.flat(), filed, noted, refused: captured.refused };
}
