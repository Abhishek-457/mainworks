import type { BrowserContext, Page } from '@playwright/test';

export interface QaWalkDefect { route: string; symptom: string; detail: string; screenshot: string }
/** Evaluated in the page: the loading line it shows, or null; with `settled` (true), whether it has its text and shows none. */
export function shownLoadingLine(settled?: boolean): string | null | boolean;
export function settle(tab: Page, timeout?: number, passes?: number): Promise<void>;
export function readOnly(target: Page | BrowserContext, refused: string[]): Promise<void>;
export function addDefect(defects: QaWalkDefect[], route: string, symptom: string, detail: string, screenshot: string): void;
export function explorePage(tab: Page, options: { url: string; page: string; address?: string; width: number; name: string; defects: QaWalkDefect[]; refused: string[] }): Promise<void>;
