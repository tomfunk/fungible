// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../core/db.js', async () => {
  const { makeTestDb } = await import('../helpers/makeTestDb.js');
  return { db: await makeTestDb() };
});

import { db } from '../../core/db.js';
import { installBridge, renderScreen } from './helpers/renderGui.js';
import { Accounts } from '../../gui/renderer/src/screens/Accounts.js';
import { SyncStatusProvider } from '../../gui/renderer/src/hooks/useSyncStatus.js';
import { clearSyncFailures, getSyncFailures, onSyncStatus } from '../../core/sync-status.js';

// Integration layer: the real Accounts screen over the real registry and an
// in-memory DB. Only the network is faked: `fetch` serves the published sheet,
// so core/sheets.ts's validation, writes and error text all run for real.

const URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-abc/pub?gid=0&single=true&output=csv';
const URL2 = 'https://docs.google.com/spreadsheets/d/e/2PACX-xyz/pub?gid=0&single=true&output=csv';
const GOOD = 'ID,Date,Description,Amount\n1,2026-05-02,Babysitter,40\n2,2026-05-09,Babysitter,60\n';
const NO_DESCRIPTION = 'ID,Date,Amount\n1,2026-05-02,40\n';
const BAD_ROW = 'ID,Date,Description,Amount\n1,2026-05-02,Babysitter,40\n2,not a date,Babysitter,60\n';
const PRIVACY = 'Anyone with this link can read the sheet, so publish only the transactions you want fungible to import.';
const MISSING_DESCRIPTION =
  "The sheet's first row is missing Description. Add a header row with ID, Date, Description and Amount (Category is optional), then try again.";

let body = GOOD;
let contentType = 'text/csv';
const fetchMock = vi.fn(async () => new Response(body, { headers: { 'content-type': contentType } }));

beforeEach(async () => {
  for (const tbl of ['transaction_tags', 'tag_rule_suppressions', 'transactions', 'accounts', 'balance_history',
                     'sync_state', 'plaid_items', 'sheet_sources', 'household_members']) {
    await db.execute(`DELETE FROM ${tbl}`);
  }
  clearSyncFailures();
  body = GOOD;
  contentType = 'text/csv';
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  const bridge = installBridge();
  // What gui/main/sync-status-ipc.ts does in the app: push the shared store to
  // the renderer on every change, so a badge comes from the real store.
  unsubscribe = onSyncStatus(() => bridge.emit('sync-status', getSyncFailures()));
});

let unsubscribe = () => {};

afterEach(() => {
  unsubscribe();
  cleanup();
  vi.unstubAllGlobals();
});

const count = async (sql: string, args: (string | number)[] = []) =>
  Number((await db.execute({ sql, args })).rows[0].n);
const sheetUrlOf = async (id: string) =>
  (await db.execute({ sql: 'SELECT url FROM sheet_sources WHERE account_id = ?', args: [id] })).rows[0]?.url ?? null;

const rowOf = (name: string) => screen.getByText(name).closest('tr')!;

function renderAccounts() {
  renderScreen(<SyncStatusProvider><Accounts /></SyncStatusProvider>);
}

/** Add Data → Google Sheet → name → link, stopping on the link step. */
async function startAddFlow(name = 'Cash (Pat)') {
  renderAccounts();
  await userEvent.click(await screen.findByRole('button', { name: 'Add Data' }));
  await userEvent.click(screen.getByRole('button', { name: /Google Sheet/ }));
  await userEvent.type(screen.getByLabelText('Name'), name);
  await userEvent.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByText('Google Sheet — Published CSV link');
}

async function seedCsvAccount(id = 'csv-acct-1', name = 'Envelope') {
  await db.execute({ sql: "INSERT INTO accounts (id, name, type, subtype) VALUES (?, ?, 'other', NULL)", args: [id, name] });
}

async function seedSheetAccount(opts: { lastError?: string | null; lastSyncedAt?: number | null } = {}) {
  await db.execute({
    sql: "INSERT INTO accounts (id, name, type, subtype, excluded) VALUES ('csv-acct-s', 'Cash (Pat)', 'other', NULL, 1)",
    args: [],
  });
  await db.execute({
    sql: 'INSERT INTO sheet_sources (account_id, url, last_synced_at, last_error) VALUES (?, ?, ?, ?)',
    args: ['csv-acct-s', URL, opts.lastSyncedAt ?? null, opts.lastError ?? null],
  });
}

describe('GUI Accounts: add a Google Sheet account', () => {
  it('a sheet missing a header is refused with the reason, stays on the link, and adds once fixed', async () => {
    body = NO_DESCRIPTION;
    await startAddFlow();
    expect(screen.getByText(PRIVACY)).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Link'), URL);
    await userEvent.click(screen.getByRole('button', { name: 'Add account' }));

    await screen.findByText(MISSING_DESCRIPTION);
    expect(await count("SELECT COUNT(*) AS n FROM accounts WHERE name = 'Cash (Pat)'")).toBe(0);
    // Still on the link step with the link kept, ready to retry.
    expect((screen.getByLabelText('Link') as HTMLInputElement).value).toBe(URL);

    body = GOOD;
    await userEvent.click(screen.getByRole('button', { name: 'Add account' }));
    await screen.findByText('Account added');
    expect(screen.getByText(/syncs from its sheet with every sync\. It's excluded from net worth; its transactions still count as spending\./)).toBeTruthy();
    expect(screen.getByText('Synced — 2 new')).toBeTruthy();

    const acct = (await db.execute("SELECT id, excluded FROM accounts WHERE name = 'Cash (Pat)'")).rows[0];
    expect(Number(acct.excluded)).toBe(1);
    expect(await sheetUrlOf(String(acct.id))).toBe(URL);
    expect(await count('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?', [String(acct.id)])).toBe(2);

    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    const row = await waitFor(() => rowOf('Cash (Pat)'));
    expect(within(row).getByText('Google Sheet')).toBeTruthy();
    expect(within(row).getByText(/excl/)).toBeTruthy();
    expect(within(row).getByText(/synced/)).toBeTruthy();
  });

  it("a sheet's edit link is refused before anything is fetched", async () => {
    await startAddFlow();
    await userEvent.type(screen.getByLabelText('Link'), 'https://docs.google.com/spreadsheets/d/abc/edit#gid=0');
    await userEvent.click(screen.getByRole('button', { name: 'Add account' }));
    await screen.findByText(/^That's the sheet's edit link\. In Google Sheets use File → Share → Publish to web/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await count('SELECT COUNT(*) AS n FROM accounts')).toBe(0);
  });

  it('a first sync that skips a row adds the account but badges it with the reason', async () => {
    body = BAD_ROW;
    await startAddFlow();
    await userEvent.type(screen.getByLabelText('Link'), URL);
    await userEvent.click(screen.getByRole('button', { name: 'Add account' }));
    await screen.findByText('Account added');
    expect(screen.getByText('Skipped 1 row: row 3 (unreadable date)')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    const badge = await waitFor(() => within(rowOf('Cash (Pat)')).getByText('⚠ sync failed'));
    expect(badge.getAttribute('title')).toBe('Skipped 1 row: row 3 (unreadable date)');
  });
});

describe('GUI Accounts: sheet link in the edit panel', () => {
  it('links a CSV account to a sheet and syncs it', async () => {
    await seedCsvAccount();
    renderAccounts();
    await userEvent.click(await screen.findByText('Envelope'));
    const input = screen.getByLabelText('Sheet link') as HTMLInputElement;
    expect(input.value).toBe('');
    await userEvent.type(input, URL);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Envelope: synced — 2 new');
    expect(await sheetUrlOf('csv-acct-1')).toBe(URL);
    expect(await count("SELECT COUNT(*) AS n FROM transactions WHERE account_id = 'csv-acct-1'")).toBe(2);
  });

  it('a new link whose sheet fails the check keeps the panel open on the reason and saves nothing', async () => {
    await seedSheetAccount({ lastSyncedAt: Date.now() });
    body = NO_DESCRIPTION;
    renderAccounts();
    await userEvent.click(await screen.findByText('Cash (Pat)'));
    const input = screen.getByLabelText('Sheet link') as HTMLInputElement;
    expect(input.value).toBe(URL);
    await userEvent.clear(input);
    await userEvent.type(input, URL2);
    await userEvent.type(screen.getByPlaceholderText('none'), 'Cash'); // nickname
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(MISSING_DESCRIPTION);
    expect(screen.getByLabelText('Sheet link')).toBeTruthy(); // panel still open
    expect(await sheetUrlOf('csv-acct-s')).toBe(URL);
    // The rest of the edit waits on the link too: nothing is half-saved.
    expect((await db.execute("SELECT nickname FROM accounts WHERE id = 'csv-acct-s'")).rows[0].nickname).toBeNull();
  });

  it('Clear unlinks the sheet on save and keeps its transactions', async () => {
    await seedSheetAccount({ lastSyncedAt: Date.now() });
    await db.execute(`INSERT INTO transactions (id, account_id, date, name, amount, source, dedup_key)
                      VALUES ('sheet-csv-acct-s-1', 'csv-acct-s', '2026-05-02', 'Babysitter', 40, 'csv', 'sheet:1')`);
    renderAccounts();
    await userEvent.click(await screen.findByText('Cash (Pat)'));
    expect(screen.getByText(new RegExp(`The sheet becomes the source of truth for this account\\. ${PRIVACY.replace(/[.,]/g, '\\$&')}`))).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect((screen.getByLabelText('Sheet link') as HTMLInputElement).value).toBe('');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Updated Cash (Pat)');
    expect(await sheetUrlOf('csv-acct-s')).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM transactions WHERE account_id = 'csv-acct-s'")).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    await waitFor(() => expect(within(rowOf('Cash (Pat)')).queryByText('Google Sheet')).toBeNull());
  });

  it('bank-linked accounts and manual assets get no sheet link field', async () => {
    await db.execute("INSERT INTO accounts (id, name, type, subtype) VALUES ('manual-1', 'House', 'other', 'manual')");
    renderAccounts();
    await userEvent.click(await screen.findByText('House'));
    await screen.findByText('Nickname');
    expect(screen.queryByLabelText('Sheet link')).toBeNull();
  });
});

describe('GUI Accounts: a sheet account whose sync failed', () => {
  it('a force sync that gets a web page badges the row, and the edit panel says why', async () => {
    await seedSheetAccount({ lastSyncedAt: Date.now() });
    contentType = 'text/html';
    body = '<html>Sign in</html>';
    renderAccounts();
    await screen.findByText('Cash (Pat)');
    await userEvent.click(screen.getByRole('button', { name: 'Add Data' }));
    await userEvent.click(screen.getByRole('button', { name: /Force sync/ }));
    await screen.findByText(/^Sync failed: Cash \(Pat\): The link returned a web page, not CSV\./);

    await userEvent.click(screen.getByRole('button', { name: 'Accounts' }));
    const badge = await waitFor(() => within(rowOf('Cash (Pat)')).getByText('⚠ sync failed'));
    expect(badge.getAttribute('title')).toMatch(/^The link returned a web page, not CSV\./);
    await userEvent.click(badge);
    await screen.findByText(/^Last sync: The link returned a web page, not CSV\./);
  });

  it("an error saved by an earlier session shows as 'check its sheet' with the reason in the panel", async () => {
    await seedSheetAccount({ lastSyncedAt: Date.now(), lastError: 'The sheet link returned HTTP 404. Check that the sheet is still published to the web.' });
    renderAccounts();
    const flag = await waitFor(() => within(rowOf('Cash (Pat)')).getByText('⚠ check its sheet'));
    await userEvent.click(flag);
    await screen.findByText('Last sync: The sheet link returned HTTP 404. Check that the sheet is still published to the web.');
  });
});
