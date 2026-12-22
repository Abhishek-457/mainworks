import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { board, dashboard } from './helpers/dashboard-fixture.js';
import WorkPage from '../web/pages/work.js';
import WorkDetails from '../web/pages/work-details.js';
import HomePage from '../web/pages/home.js';
import HumanRequestsPage from '../web/pages/human-requests.js';
import { ShippedToast } from '../web/fun.js';

const keyButton = (key: string) => new RegExp(`<button[^>]*data-task-key="${key}"[^>]*>${key}</button>`);

test('unit:task-key-shown-and-copied — Work rows, task header, notifications and toast show the task key beside the title with one-click copy', async () => {
  const work = board();
  const state = dashboard({ work });
  const item = work.find(entry => entry.key === 'GY-16')!;
  const parked = work.find(entry => entry.key === 'GY-20')!;

  // 1. Every Work table row renders a copyable key button before its title link, and a parked item is one of those rows.
  const workHtml = renderToStaticMarkup(createElement(WorkPage, state));
  const rowMatches = [...workHtml.matchAll(/<tr\b[^>]*data-row="([^"]+)"[^>]*>([\s\S]*?)<\/tr>/g)];
  assert.ok(rowMatches.length > 0, 'WorkPage renders task rows');
  for (const [, key, rowHtml] of rowMatches) {
    const taskCell = /<td data-col="task">([\s\S]*?)<\/td>/.exec(rowHtml)?.[1] ?? '';
    assert.match(taskCell, keyButton(key), `Work row ${key} renders a copyable key button in the task cell`);
    const keyIndex = taskCell.search(keyButton(key));
    const linkIndex = taskCell.indexOf('class="card-open"');
    assert.ok(keyIndex >= 0 && linkIndex > keyIndex, `Work row ${key} shows its key before the title link`);
  }
  // GY-4955: the parked item is its own Work row, key first like every other row; Human requests opens the inbox.
  assert.ok(rowMatches.some(([, key]) => key === parked.key), `WorkPage lists ${parked.key} as a row`);

  // 2. The task page header renders the copyable key button before the title heading.
  const detailsHtml = renderToStaticMarkup(createElement(WorkDetails, { ...state, item }));
  const headerHtml = /<div class="task-header">([\s\S]*?)<section\b/.exec(detailsHtml)?.[1] ?? '';
  assert.match(headerHtml, keyButton(item.key), `Task header renders copyable key ${item.key}`);
  const headerKeyIndex = headerHtml.search(keyButton(item.key));
  const headerTitleIndex = headerHtml.indexOf('<h1 data-title="true"');
  assert.ok(headerKeyIndex >= 0 && headerTitleIndex > headerKeyIndex, `Task header shows ${item.key} before the title`);

  // 3. Notifications about a task on Home and Needs-you show the copyable key beside the title.
  const homeHtml = renderToStaticMarkup(createElement(HomePage, state));
  assert.doesNotMatch(homeHtml, keyButton(parked.key), `Overview keeps task keys in the task details`);
  assert.match(homeHtml, /aria-label="Human decisions"/, "Overview opens decisions without primary-view internal keys");
  const requestsHtml = renderToStaticMarkup(createElement(HumanRequestsPage, state));
  assert.match(requestsHtml, keyButton(parked.key), `Needs-you request card shows copyable key ${parked.key}`);

  // 4. The shipped toast renders the copyable key button beside the title.
  const toastHtml = renderToStaticMarkup(createElement(ShippedToast, { item, onClose: () => {} }));
  assert.match(toastHtml, new RegExp(`data-toast="${item.key}"`), `ShippedToast renders for ${item.key}`);
  assert.match(toastHtml, keyButton(item.key), `ShippedToast renders copyable key ${item.key}`);
  assert.ok(toastHtml.search(keyButton(item.key)) < toastHtml.indexOf(item.title), `ShippedToast shows ${item.key} before the title`);

  // 5. Clicking the key copies it to the clipboard, stops propagation, briefly sets Copied, and ignores failed writes.
  const { handleTaskKeyClick } = await import('../web/components/task-key.js');
  const copied: string[] = [];
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setClipboard = (writeText: (value: string) => Promise<void>) => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  };
  try {
    setClipboard(async value => { copied.push(value); });
    let prevented = false, stopped = false;
    const states: boolean[] = [];
    const timer = { current: null as ReturnType<typeof setTimeout> | null };
    await handleTaskKeyClick(
      { preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; } },
      item.key,
      value => states.push(value),
      timer,
      20,
    );
    assert.equal(prevented, true, 'clicking key prevents default navigation');
    assert.equal(stopped, true, 'clicking key stops propagation to row or toast click handler');
    assert.deepEqual(copied, [item.key], 'clicking key writes the exact key to the clipboard');
    assert.deepEqual(states, [true], 'clicking key immediately shows Copied');
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(states, [true, false], 'Copied resets back to the key after the brief delay');

    // Clipboard failure does not falsely show Copied.
    setClipboard(async () => { throw new Error('clipboard denied'); });
    const failedStates: boolean[] = [];
    await handleTaskKeyClick(
      { preventDefault: () => {}, stopPropagation: () => {} },
      item.key,
      value => failedStates.push(value),
      timer,
      20,
    );
    assert.deepEqual(failedStates, [], 'failed clipboard write does not falsely show Copied');
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});
