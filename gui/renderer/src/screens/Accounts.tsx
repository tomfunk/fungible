import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { useQuery } from '../hooks/useQuery.js';
import { useStatus } from '../hooks/useStatus.js';
import { useSyncStatus } from '../hooks/useSyncStatus.js';
import { useSyncProgress } from '../hooks/useSyncProgress.js';
import { useKeyStatus } from '../hooks/useKeyStatus.js';
import { Modal } from '../components/Modal.js';
import { BalanceHistoryImportModal } from '../components/BalanceHistoryImportModal.js';
import type { LinkedAccount, ImportTarget, LinkedItem } from '../../../../core/queries.js';
import type { ImportRow } from '../../../../core/imports.js';
import type { SheetSource } from '../../../../core/sheets.js';
import type { SyncItemResult } from '../../../../core/sync.js';
import { SUBTYPE_DISPLAY, ACCOUNT_TYPES, SUBTYPES, MONTHS } from '../constants.js';
import { useScreenKeys } from '../hooks/useScreenKeys.js';
import { KeyHints } from '../components/KeyHints.js';
import { SyncControl } from '../components/SyncControl.js';
import { fmtTimeAgo, fmtSyncedAt, fmtBalanceAge } from '../../../../core/fmt.js';
import {
  describeRefreshProgress, describeRefreshResult, POLL_DELAYS_MS,
  type RefreshProgress, type RefreshResult,
} from '../../../../core/transactions-refresh-format.js';
import { resolveCsvAmount } from '../../../../core/csv-amount.js';
import { parseDate } from '../../../../core/csv-date.js';
import { previewCsvSkips, summarizeCsvSkips, CSV_SKIP_COPY, type CsvSkippedRow } from '../../../../core/csv-import-copy.js';
import styles from './Accounts.module.css';

type Tab = 'accounts' | 'links' | 'add-data' | 'dupes';

const TAB_LABELS: Record<Tab, string> = {
  accounts: 'Accounts', links: 'Links', 'add-data': 'Add Data', dupes: 'Dupes',
};

const TARGET_GROUP: Record<ImportTarget['kind'], string> = {
  plaid: 'Linked accounts', csv: 'CSV accounts', manual: 'Manual assets',
};

/** "CSV" if every listed row is a CSV import, "manual" if all hand-entered, '' for a mix. */
function dupeGroupLabel(dupes: { csvSource: 'csv' | 'manual' }[]): string {
  if (dupes.every((p) => p.csvSource === 'csv')) return 'CSV';
  if (dupes.every((p) => p.csvSource === 'manual')) return 'manual';
  return '';
}

/** A sheet account can be anything but bank-linked or a manual asset (see core/sheets.ts setSheetLink). */
const canLinkSheet = (acct: LinkedAccount) => acct.item_id === null && !acct.id.startsWith('manual-');

/** "12 new" or "3 new, 1 updated, 2 removed". */
function describeSheetSync(r: SyncItemResult): string {
  return [`${r.added} new`, ...(r.modified ? [`${r.modified} updated`] : []), ...(r.removed ? [`${r.removed} removed`] : [])].join(', ');
}

const SHEET_PRIVACY = 'Anyone with this link can read the sheet, so publish only the transactions you want fungible to import.';

function fmtDate(d: string | null): string {
  if (!d) return 'never';
  const dt = new Date(d + 'T12:00:00');
  return `${MONTHS[dt.getMonth()]} ${dt.getDate()}`;
}

export function Accounts() {
  const { showStatus, statusEl } = useStatus();
  const [tab, setTab] = useState<Tab>('accounts');
  const [reloadKey, setReloadKey] = useState(0);
  const reload = () => setReloadKey((k) => k + 1);

  const accounts = useQuery(() => api.queries.getLinkedAccounts(), [reloadKey]) ?? [];
  const dupes = useQuery(() => api.accounts.getCsvPlaidDupeCandidates(), [reloadKey]) ?? [];
  const manualDupeCount = dupes.filter((p) => p.csvSource === 'manual').length;
  const members = useQuery(() => api.profile.getHouseholdMembers(), [reloadKey]) ?? [];
  const lastSynced = useQuery(() => api.sync.getLastSyncedAt(), [reloadKey]);
  // One row per Plaid connection — the Links tab manages items, not accounts.
  const items = useQuery(() => api.queries.getLinkedItems(), [reloadKey]) ?? [];
  const imports = useQuery(() => api.imports.getImports(), [reloadKey]) ?? [];
  // Linked sheets by account id, for the rows and the edit panel's sheet link.
  const sheetList = useQuery(() => api.sheets.getSheetSources(), [reloadKey]);
  const sheetSources = new Map((sheetList ?? []).map((s) => [s.accountId, s]));

  const [editAcct, setEditAcct] = useState<LinkedAccount | null>(null);
  const [valueAcct, setValueAcct] = useState<LinkedAccount | null>(null);
  const [deleteAcct, setDeleteAcct] = useState<LinkedAccount | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);
  const [balanceImportOpen, setBalanceImportOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  // The connection whose credentials are being updated, if any. Distinct from
  // linkOpen: that adds a new item, this re-authorizes an existing one.
  const [updateItem, setUpdateItem] = useState<LinkedItem | null>(null);
  // The connection whose sync cursor is about to be deleted, if any.
  const [cursorItem, setCursorItem] = useState<LinkedItem | null>(null);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  // The import being undone / re-pointed, if any.
  const [undoImp, setUndoImp] = useState<ImportRow | null>(null);
  const [moveImp, setMoveImp] = useState<ImportRow | null>(null);
  // The connection whose refresh modal is open. Stays set through the poll so its
  // live progress and Stop button remain on screen — mirroring the TUI, where
  // refresh reports through the status line and Esc aborts it.
  const [refreshItem, setRefreshItem] = useState<LinkedItem | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshProgress, setRefreshProgress] = useState<RefreshProgress | null>(null);
  // A 'waiting' step carries a deadline; a 1s tick re-renders it into a live
  // countdown, the same trick the TUI uses.
  const [, setRefreshTick] = useState(0);
  const refreshTickRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  // The item whose poll is in flight, held in a ref so the unmount cleanup can
  // read it without re-subscribing on every refresh.
  const refreshingItemIdRef = useRef<string | null>(null);
  const [localSyncing, setLocalSyncing] = useState(false);
  // Also true while ANY sync is running, including the startup sync or a
  // click on FilterBar's sync button on another screen — so this screen's
  // own disabled-state/label stay accurate regardless of what triggered it.
  const globalSyncing = useSyncProgress();
  const syncing = localSyncing || globalSyncing;
  const plaidConfigured = useQuery(() => api.plaid.isConfigured(), []) ?? false;
  // Item ids that failed the most recent sync (from either the startup or the
  // user-triggered path), pushed from main — used to badge account rows.
  const { failures, failingItems } = useSyncStatus();
  const failureOf = (id: string) => failures.find((f) => f.itemId === id)?.error;
  // Whether the on-disk encryption key can still decrypt this database's Plaid
  // tokens — a lost or swapped key silently breaks every connection (#179).
  // Checked once on mount; persistent state, so it's a banner, not a toast.
  const keyHealth = useKeyStatus();

  async function forceSync() {
    if (syncing) return;
    setLocalSyncing(true);
    try {
      const results = await api.sync.syncAll(true);
      const failed = results.filter((r) => r.error);
      if (failed.length > 0) {
        // Row badges + global banner update from the sync-status push; here we
        // just surface a transient toast naming the account(s) and the reason.
        const desc = failed.map((r) => {
          // A sheet's result is keyed by its account id, a Plaid item's by item id.
          const names = accounts.filter((a) => a.item_id === r.itemId || a.id === r.itemId).map((a) => a.nickname ?? a.name);
          return `${names.join(', ') || r.itemId}: ${r.error}`;
        }).join('  ·  ');
        showStatus(`Sync failed: ${desc}`, 8000);
      } else {
        const added = results.reduce((s, r) => s + r.added, 0);
        showStatus(`Sync done — ${added} new transaction${added === 1 ? '' : 's'}`, 4000);
      }
      reload();
    } catch {
      showStatus('Sync failed', 3000);
    } finally {
      setLocalSyncing(false);
    }
  }

  /** Syncs a just-linked sheet now rather than on the next sync. Main records
   *  the outcome, so a failure badges its row. */
  async function syncSheetNow(accountId: string): Promise<SyncItemResult> {
    const [result] = await api.sheets.syncSheets(true, [accountId]);
    if (!result) throw new Error('No sheet is linked to this account');
    reload();
    return result;
  }

  /** Sync only the just-linked institution(s). Scoped, so another institution's
   *  failure badge survives it; awaited and followed by a reload, so the
   *  placeholder row turns into real accounts on its own — otherwise the tab
   *  sits at "◷ awaiting first sync" until the user presses [s] or navigates
   *  away and back, and a failed first sync says nothing at all. */
  async function syncNewInstitutions() {
    if (syncing) return;
    const accts = await api.queries.getLinkedAccounts();
    const itemIds = [...new Set(accts.filter((a) => a.awaitingFirstSync).map((a) => a.item_id!))];
    if (itemIds.length === 0) return;
    setLocalSyncing(true);
    try {
      const results = await api.sync.syncAll(true, itemIds);
      const failed = results.filter((r) => r.error);
      if (failed.length > 0) {
        showStatus(`Sync failed: ${failed.map((r) => r.error).join('  ·  ')}`, 8000);
      } else {
        const added = results.reduce((s, r) => s + r.added, 0);
        showStatus(`Sync done — ${added} new transaction${added === 1 ? '' : 's'}`, 4000);
      }
      reload();
    } catch {
      showStatus('Sync failed', 3000);
    } finally {
      setLocalSyncing(false);
    }
  }

  /** Delete one connection's sync cursor, then resync it so Plaid resends
   *  everything it holds. Both steps run in main so they can't be interleaved
   *  with another sync. */
  async function deleteCursorAndResync(item: LinkedItem) {
    if (syncing) return;
    const label = item.institution_name ?? 'connection';
    setCursorItem(null);
    setLocalSyncing(true);
    try {
      const result = await api.sync.deleteCursorAndResync(item.item_id);
      if (result?.error) {
        showStatus(`Resync failed: ${label} — ${result.error}`, 8000);
      } else {
        // `added` counts everything the replayed feed returned, existing rows
        // included — re-downloaded, not new.
        const n = result?.added ?? 0;
        showStatus(`${label} — re-downloaded ${n.toLocaleString()} transaction${n === 1 ? '' : 's'}`, 6000);
      }
      reload();
    } catch {
      showStatus(`Resync failed: ${label}`, 3000);
    } finally {
      setLocalSyncing(false);
    }
  }

  async function startRefresh(item: LinkedItem) {
    refreshingItemIdRef.current = item.item_id;
    setRefreshing(true);
    setRefreshProgress({ phase: 'requesting' });
    try {
      const result = await window.__bridge.invoke('sync:refresh', item.item_id) as RefreshResult;
      reload();
      if (result.error) showStatus(`Refresh failed: ${result.error}`, 8000);
      else showStatus(describeRefreshResult(result), 10000);
    } catch (err) {
      showStatus(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`, 3000);
    } finally {
      refreshingItemIdRef.current = null;
      setRefreshing(false);
      setRefreshProgress(null);
      setRefreshItem(null);
    }
  }

  // Abort the poll main-side; the awaited call above then resolves with whatever
  // the checks that ran turned up (describeRefreshResult names the cancel case).
  function stopRefresh(item: LinkedItem) {
    void window.__bridge.invoke('sync:refresh-cancel', item.item_id);
  }

  // Navigating away aborts the poll rather than leaving it to run its full
  // budget main-side, the same cleanup the TUI does on unmount.
  useEffect(() => () => {
    const itemId = refreshingItemIdRef.current;
    if (itemId) void window.__bridge.invoke('sync:refresh-cancel', itemId);
  }, []);

  // Main pushes a progress step for every phase of the poll.
  useEffect(() =>
    window.__bridge.on('sync:refresh-progress', (...args: unknown[]) =>
      setRefreshProgress(args[0] as RefreshProgress),
    ), []);

  useEffect(() => {
    if (refreshProgress?.phase !== 'waiting') return;
    refreshTickRef.current = setInterval(() => setRefreshTick((n) => n + 1), 1000);
    return () => clearInterval(refreshTickRef.current);
  }, [refreshProgress?.phase]);

  const TABS: Tab[] = ['accounts', 'links', 'add-data', 'dupes'];
  useScreenKeys({
    Tab: () => setTab((t) => TABS[(TABS.indexOf(t) + 1) % TABS.length]),
    s: () => void forceSync(),
  });

  return (
    <div className={styles.screen}>
      <KeyHints hints="[1-9·0] screens   [tab] view   [s] sync" />
      {!keyHealth.ok && (
        <div className={styles.keyBanner}>
          ⚠{' '}
          {keyHealth.reason === 'missing_key'
            ? `Encryption key missing — ${keyHealth.linkedAccountCount} linked account${keyHealth.linkedAccountCount === 1 ? '' : 's'} can't sync until it's restored.`
            : `Encryption key doesn't match this database — ${keyHealth.linkedAccountCount} linked account${keyHealth.linkedAccountCount === 1 ? '' : 's'} may need re-linking.`}
        </div>
      )}
      <div className={styles.topBar}>
        <h1 className={styles.title}>Accounts</h1>
        <div className="tabGroup">
          {TABS.map((t) => (
            <button key={t} aria-pressed={t === tab} className={t === tab ? 'tabActive' : 'tab'} onClick={() => setTab(t)}>
              {TAB_LABELS[t]}
              {t === 'dupes' && dupes.length > 0 ? ` (${dupes.length})` : ''}
              {t === 'links' && failingItems.size > 0 ? <span className="neg"> ⚠</span> : ''}
            </button>
          ))}
        </div>
        <div className={styles.syncRow}>
          <SyncControl
            syncing={syncing}
            lastSynced={lastSynced}
            onSync={() => void forceSync()}
            statusClassName={styles.synced}
          />
        </div>
      </div>

      {tab === 'accounts' && (
        <section className={styles.panel}>
          {accounts.length === 0 ? (
            <p className="dim">No accounts yet — use Add Data to link a bank or import a CSV.</p>
          ) : (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th className={styles.th}>Name</th>
                  <th className={styles.th}>Mask</th>
                  <th className={styles.th}>Type</th>
                  <th className={styles.th}>Institution</th>
                  <th className={styles.th}>Synced</th>
                  <th className={styles.th}>Owner</th>
                  <th className={styles.th} />
                </tr>
              </thead>
              <tbody>
                {accounts.map((acct) => {
                  const raw = acct.subtype ?? acct.type;
                  // A freshly linked institution has no accounts row yet, so it has
                  // nothing to edit or delete and no mask/type to show.
                  const awaiting = acct.awaitingFirstSync;
                  const sheet = sheetSources.get(acct.id);
                  const failure = failureOf(acct.item_id ?? acct.id);
                  return (
                    <tr key={acct.id} className={styles.row} onClick={awaiting ? undefined : () => setEditAcct(acct)}>
                      <td className={styles.tdName}>
                        {acct.nickname ?? acct.name}
                        {acct.nickname && <span className="manual" title={`Nickname for ${acct.name}`}> ✎</span>}
                        {acct.excluded && <span className="dim" title="Excluded from net worth"> ⊘ excl</span>}
                      </td>
                      <td className="num dim">{!awaiting && acct.mask ? `···${acct.mask}` : ''}</td>
                      <td className="dim">{awaiting ? '' : (SUBTYPE_DISPLAY[raw] ?? raw)}</td>
                      <td className="dim">{acct.institution_name ?? (sheet ? 'Google Sheet' : '')}</td>
                      <td>
                        {/* A sheet's failure badge is keyed by its account id, and its
                            last error outlives this session's badge; clicking the row
                            opens the edit panel, which shows the reason. */}
                        {failure !== undefined ? (
                          <span className="neg" title={failure}>⚠ sync failed</span>
                        ) : awaiting ? (
                          <span className="warn">◷ awaiting first sync</span>
                        ) : sheet?.lastError ? (
                          <span className="warn" title={sheet.lastError}>⚠ check its sheet</span>
                        ) : sheet ? (
                          sheet.lastSyncedAt !== null
                            ? <span className="dim">synced <span className="pos">{fmtSyncedAt(sheet.lastSyncedAt)}</span></span>
                            : <span className="warn">not synced</span>
                        ) : acct.balance_age ? (
                          <span className={acct.balance_age.isStale ? 'warn' : 'dim'}>
                            {fmtBalanceAge(acct.balance_age)}
                          </span>
                        ) : acct.item_last_synced_at !== null ? (
                          <span className="dim">synced <span className="pos">{fmtSyncedAt(acct.item_last_synced_at)}</span></span>
                        ) : acct.last_synced ? (
                          <span className="dim">synced <span className="pos">{fmtDate(acct.last_synced)}</span></span>
                        ) : (
                          <span className="warn">not synced</span>
                        )}
                      </td>
                      <td className="manual">{acct.owner ?? ''}</td>
                      <td className={styles.tdActions}>
                        {!awaiting && acct.id.startsWith('manual-') && (
                          <button
                            className={styles.rowBtn}
                            onClick={(e) => {
                              e.stopPropagation();
                              setValueAcct(acct);
                            }}
                          >
                            value
                          </button>
                        )}
                        {!awaiting && (
                          <button
                            className={styles.rowBtn}
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditAcct(acct);
                            }}
                          >
                            edit
                          </button>
                        )}
                        {!awaiting && (
                          <button
                            className={`${styles.rowBtn} ${styles.rowBtnDanger}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setDeleteAcct(acct);
                            }}
                          >
                            delete
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      )}

      {tab === 'links' && (
        <section className={styles.panel}>
          {items.length === 0 ? (
            <p className="dim">No bank connections yet — use Add Data to link one.</p>
          ) : (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th className={styles.th}>Institution</th>
                  <th className={styles.th}>Accounts</th>
                  <th className={styles.th}>History window</th>
                  <th className={styles.th}>Status</th>
                  <th className={styles.th} />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.item_id} className={styles.row}>
                    <td className={styles.tdName}>
                      {item.institution_name ?? '(unknown institution)'}
                      {!item.hasCursor && !item.awaitingFirstSync && (
                        <span className="dim" title="No sync cursor stored — the next sync re-downloads this connection's full history"> · sync cursor cleared</span>
                      )}
                    </td>
                    <td className="num dim">{item.account_count}</td>
                    {/* Locked at link time; Plaid rejects a wider window on an
                        item that already has Transactions. */}
                    <td className="dim" title="Fixed when the connection was created — only a new connection can change it">
                      {item.days_requested ? `${item.days_requested} days` : '90 days (default)'}
                    </td>
                    <td>
                      {failingItems.has(item.item_id) ? (
                        <span className="neg">⚠ sync failed</span>
                      ) : item.awaitingFirstSync ? (
                        <span className="warn">◷ awaiting first sync</span>
                      ) : item.last_synced_at !== null ? (
                        <span className="dim">synced <span className="pos">{fmtSyncedAt(item.last_synced_at)}</span></span>
                      ) : (
                        <span className="warn">never synced</span>
                      )}
                    </td>
                    <td className={styles.tdActions}>
                      <button
                        className={styles.rowBtn}
                        title="Ask this bank for new transactions now (Plaid charges per refresh)"
                        onClick={() => setRefreshItem(item)}
                        disabled={refreshing || item.awaitingFirstSync}
                      >
                        refresh
                      </button>
                      <button
                        className={styles.rowBtn}
                        title="Update creds for link, keeping its accounts and transactions"
                        onClick={() => setUpdateItem(item)}
                      >
                        update link
                      </button>
                      {/* Hidden until the first sync lands: that sync starts from
                          scratch already, so there is no cursor to delete. */}
                      {!item.awaitingFirstSync && (
                        <button
                          className={styles.rowBtn}
                          disabled={syncing}
                          title="Re-download this connection's full history from Plaid (free)"
                          onClick={() => setCursorItem(item)}
                        >
                          delete sync cursor
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {tab === 'add-data' && (
        <div className={styles.addGrid}>
          {plaidConfigured ? (
            <button className={styles.addCard} onClick={() => setLinkOpen(true)}>
              <div className={styles.addTitle}>Link a bank</div>
              <div className="dim">Opens Plaid in your browser to connect an account</div>
            </button>
          ) : (
            <div className={`${styles.addCard} ${styles.addCardDisabled}`}>
              <div className={styles.addTitle}>Link a bank</div>
              <div className="dim">Plaid not configured — set PLAID_CLIENT_ID and PLAID_SECRET in ~/.fungible/.env</div>
            </div>
          )}
          <button className={styles.addCard} onClick={() => setCsvOpen(true)}>
            <div className={styles.addTitle}>Import CSV</div>
            <div className="dim">Upload a statement export and map its columns</div>
          </button>
          <button className={styles.addCard} onClick={() => setBalanceImportOpen(true)}>
            <div className={styles.addTitle}>Import balance history</div>
            <div className="dim">Past balances from a date,account,balance file</div>
          </button>
          <button className={styles.addCard} onClick={() => setManualOpen(true)}>
            <div className={styles.addTitle}>Manual asset</div>
            <div className="dim">House, car, or other asset tracked by value</div>
          </button>
          <button className={styles.addCard} onClick={() => setSheetOpen(true)}>
            <div className={styles.addTitle}>Google Sheet</div>
            <div className="dim">An account whose transactions come from a sheet, like cash</div>
          </button>
          <button className={styles.addCard} onClick={() => void forceSync()} disabled={syncing}>
            <div className={styles.addTitle}>{syncing ? 'Syncing…' : 'Force sync'}</div>
            <div className="dim">Re-sync all linked accounts from Plaid and sheets now</div>
          </button>
        </div>
      )}

      {tab === 'add-data' && (
        <section className={styles.panel}>
          <h3 className={`sectionLabel ${styles.blockLabel}`}>Import history</h3>
          {imports.length === 0 ? (
            <p className="dim">No CSV files imported yet.</p>
          ) : (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th className={styles.th}>File</th><th className={styles.th}>Account</th><th className={styles.th}>Imported</th>
                  <th className={`${styles.th} ${styles.numCol}`}>Rows</th><th className={styles.th}>Covering</th><th className={styles.th} />
                </tr>
              </thead>
              <tbody>
                {imports.map((imp) => (
                  <tr key={imp.id} className={styles.importRow}>
                    <td>{imp.file_name}</td>
                    <td>{imp.account_name || <span className="dim">(account deleted)</span>}</td>
                    <td>{fmtTimeAgo(imp.imported_at)}</td>
                    <td className={`num ${styles.numCol}`}>
                      {imp.present}
                      {/* Sync folds CSV rows into their Plaid counterparts, so
                          "present" drifts below "imported" over time. Showing
                          both is more honest than showing either alone. */}
                      {imp.present !== imp.imported && (
                        <span className="dim"> of {imp.imported}</span>
                      )}
                    </td>
                    <td className="dim">
                      {imp.min_date && imp.max_date ? `${imp.min_date} → ${imp.max_date}` : '—'}
                    </td>
                    <td className={styles.rowActions}>
                      <button className={styles.rowBtn} onClick={() => setMoveImp(imp)}>move…</button>
                      <button
                        className={`${styles.rowBtn} ${styles.rowBtnDanger}`}
                        onClick={() => setUndoImp(imp)}
                      >
                        undo
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {tab === 'dupes' && (
        <section className={styles.panel}>
          {dupes.length === 0 ? (
            <p className="pos">No duplicate candidates found.</p>
          ) : (
            <>
              <div className={styles.dupeBar}>
                <span className="dim">{[dupes.length, dupeGroupLabel(dupes), `transaction${dupes.length === 1 ? '' : 's'}`].filter(Boolean).join(' ')} that look like Plaid duplicates</span>
                <button
                  className={styles.rowBtnDangerSolid}
                  onClick={() => setConfirmDeleteAll(true)}
                >
                  {['Delete all', dupeGroupLabel(dupes), 'copies'].filter(Boolean).join(' ')}
                </button>
              </div>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th className={styles.th}>Account</th>
                    <th className={styles.th}>Source</th>
                    <th className={styles.th}>Date</th>
                    <th className={styles.th}>Description</th>
                    <th className={styles.th}>Amount</th>
                    <th className={styles.th} />
                  </tr>
                </thead>
                <tbody>
                  {dupes.map((pair) => (
                    <React.Fragment key={pair.csvId}>
                      <tr className={styles.dupeCsvRow}>
                        <td className="dim">{pair.accountName}</td>
                        <td className="warn">{pair.csvSource === 'manual' ? 'Manual' : 'CSV'}</td>
                        <td className="num dim">{pair.csvDate}</td>
                        <td>{pair.csvName}</td>
                        <td className="num neg">${Math.abs(pair.csvAmount).toFixed(2)}</td>
                        <td className={styles.tdActions}>
                          <button
                            className={`${styles.rowBtn} ${styles.rowBtnDanger}`}
                            onClick={async () => {
                              await api.accounts.deleteDuplicate(pair.csvId);
                              showStatus(pair.csvSource === 'manual' ? 'Manual copy deleted' : 'CSV copy deleted');
                              reload();
                            }}
                          >
                            delete {pair.csvSource === 'manual' ? 'manual' : 'CSV'} copy
                          </button>
                        </td>
                      </tr>
                      <tr className={styles.dupePlaidRow}>
                        <td />
                        <td className="pos">Plaid</td>
                        <td className="num dim">{pair.plaidDate}</td>
                        <td className="dim">{pair.plaidName}</td>
                        <td />
                        <td />
                      </tr>
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>
      )}

      {editAcct && (
        <EditAccountModal
          acct={editAcct}
          members={members}
          sheet={sheetSources.get(editAcct.id) ?? null}
          syncFailure={failureOf(editAcct.item_id ?? editAcct.id) ?? null}
          onClose={() => setEditAcct(null)}
          onSaved={(name, { sheetLinked }) => {
            const id = editAcct.id;
            setEditAcct(null);
            reload();
            if (!sheetLinked) {
              showStatus(`Updated ${name}`);
              return;
            }
            showStatus(`Updated ${name} — syncing its sheet…`, 8000);
            void syncSheetNow(id)
              .then((r) => showStatus(r.error ? `${name}: ${r.error}` : `${name}: synced — ${describeSheetSync(r)}`, r.error ? 8000 : 4000))
              .catch((err) => showStatus(`${name}: ${err instanceof Error ? err.message : String(err)}`, 8000));
          }}
        />
      )}

      {valueAcct && (
        <ValueModal
          acct={valueAcct}
          onClose={() => setValueAcct(null)}
          onSaved={() => {
            setValueAcct(null);
            showStatus(`Updated value for ${valueAcct.name}`);
            reload();
          }}
        />
      )}

      {deleteAcct && (
        <Modal title="Delete account — this cannot be undone" onClose={() => setDeleteAcct(null)} accent="var(--negative)">
          <p>
            <span className="accent">{deleteAcct.nickname ?? deleteAcct.name}</span>{' '}
            {deleteAcct.mask ? <span className="dim">···{deleteAcct.mask}</span> : null}
          </p>
          <p className="dim">
            {deleteAcct.id.startsWith('manual-')
              ? 'Removes this asset and its balance history.'
              : 'Removes this account, all its transactions, and balance history.'}
          </p>
          <div className="modalActions">
            <button className="btnSecondary" onClick={() => setDeleteAcct(null)}>
              Cancel
            </button>
            <button
              className={styles.btnDanger}
              onClick={async () => {
                try {
                  await api.accounts.deleteAccount(deleteAcct.id);
                  showStatus(`Deleted ${deleteAcct.nickname ?? deleteAcct.name}`);
                } catch {
                  showStatus(`Failed to delete ${deleteAcct.nickname ?? deleteAcct.name}`, 3000);
                }
                setDeleteAcct(null);
                reload();
              }}
            >
              Delete
            </button>
          </div>
        </Modal>
      )}

      {manualOpen && (
        <ManualAssetModal
          onClose={() => setManualOpen(false)}
          onSaved={(name) => {
            setManualOpen(false);
            showStatus(`${name} added`);
            reload();
            setTab('accounts');
          }}
        />
      )}

      {sheetOpen && (
        <SheetAccountModal
          syncNow={syncSheetNow}
          onClose={() => {
            setSheetOpen(false);
            reload();
          }}
          onDone={() => {
            setSheetOpen(false);
            reload();
            setTab('accounts');
          }}
        />
      )}

      {csvOpen && (
        <CsvImportModal
          onClose={() => setCsvOpen(false)}
          onDone={({ imported, skipped, skippedRows }) => {
            setCsvOpen(false);
            showStatus(csvDoneMessage(imported, skipped, skippedRows), skipped > 0 ? 12000 : 4000);
            reload();
            setTab('accounts');
          }}
        />
      )}

      {balanceImportOpen && (
        <BalanceHistoryImportModal
          onClose={() => setBalanceImportOpen(false)}
          onDone={(r) => {
            setBalanceImportOpen(false);
            showStatus(`Net worth history updated. Added ${r.inserted}, replaced ${r.overwritten}, skipped ${r.skipped}.`, 4000);
            reload();
          }}
        />
      )}

      {linkOpen && (
        <LinkBankModal
          onClose={() => setLinkOpen(false)}
          onLinked={(institution) => {
            setLinkOpen(false);
            showStatus(`Connected ${institution ?? 'bank'} — syncing…`, 4000);
            reload();
            setTab('accounts');
            void syncNewInstitutions();
          }}
        />
      )}

      {confirmDeleteAll && (
        <Modal title="Delete all listed copies" onClose={() => setConfirmDeleteAll(false)} accent="var(--negative)">
          <p>
            Delete all {dupes.length} listed {dupes.length === 1 ? 'copy' : 'copies'}? This cannot be undone.
          </p>
          <p className="dim">Keeps the Plaid transactions; edits and tags move across.</p>
          {manualDupeCount > 0 && (
            <p className="warn">
              Includes {manualDupeCount} manually entered transaction{manualDupeCount === 1 ? '' : 's'}.
            </p>
          )}
          <div className="modalActions">
            <button className="btnSecondary" onClick={() => setConfirmDeleteAll(false)}>
              Cancel
            </button>
            <button
              className="btnPrimary"
              onClick={async () => {
                const ids = dupes.map((p) => p.csvId);
                setConfirmDeleteAll(false);
                await api.accounts.deleteAllDuplicates(ids);
                showStatus(`Deleted ${ids.length} duplicate${ids.length === 1 ? '' : 's'}`, 2500);
                reload();
              }}
            >
              Yes, delete all
            </button>
          </div>
        </Modal>
      )}

      {cursorItem && (
        <Modal title="Delete sync cursor and resync" onClose={() => setCursorItem(null)} accent="var(--warning)">
          <p>
            <span className="accent">{cursorItem.institution_name ?? '(unknown institution)'}</span>{' '}
            <span className="dim">
              — all {cursorItem.account_count} account{cursorItem.account_count === 1 ? '' : 's'} on this connection
            </span>
          </p>
          <p className="dim">
            Forgets how far we've read Plaid's change feed, so the next sync re-downloads every
            transaction Plaid currently holds. Free — it costs only the time to resync.
          </p>
          <p className="dim">
            Existing rows are updated in place, not duplicated, and your categories and tags are kept.{' '}
            {/* deleteTransaction leaves no tombstone, so the replayed feed resurrects
                deliberate deletions. The one destructive thing this does. */}
            <strong>Transactions you deleted by hand will come back.</strong>{' '}
            Transactions Plaid no longer has will not.
          </p>
          <div className="modalActions">
            <button className="btnSecondary" onClick={() => setCursorItem(null)}>
              Cancel
            </button>
            <button
              className="btnPrimary"
              disabled={syncing}
              onClick={() => void deleteCursorAndResync(cursorItem)}
            >
              Delete cursor and resync
            </button>
          </div>
        </Modal>
      )}

      {undoImp && (
        <UndoImportModal
          imp={undoImp}
          onClose={() => setUndoImp(null)}
          onDone={(removed) => {
            setUndoImp(null);
            showStatus(`Undid ${undoImp.file_name} — ${removed} transaction${removed === 1 ? '' : 's'} removed`, 4000);
            reload();
          }}
        />
      )}

      {moveImp && (
        <MoveImportModal
          imp={moveImp}
          onClose={() => setMoveImp(null)}
          onDone={(result, toName) => {
            setMoveImp(null);
            const tail = result.displaced > 0
              ? `, ${result.displaced} already there`
              : '';
            showStatus(`Moved ${result.moved} transaction${result.moved === 1 ? '' : 's'} to ${toName}${tail}`, 5000);
            reload();
          }}
        />
      )}

      {updateItem && (
        <LinkBankModal
          updateItem={updateItem}
          onClose={() => setUpdateItem(null)}
          onLinked={(institution) => {
            setUpdateItem(null);
            // Syncing here is what clears the ⚠ badge: the item's last recorded
            // sync is the failure that prompted the update, and nothing else
            // refreshes that state.
            showStatus(`Updated ${institution ?? 'link'} — syncing…`, 4000);
            reload();
            void forceSync();
          }}
        />
      )}

      {refreshItem && (
        // While refreshing, onClose is a no-op so the poll's progress stays on
        // screen — Stop is the only way out mid-run, mirroring the TUI's Esc.
        <Modal
          title="Refresh transactions — Plaid charges for each refresh"
          onClose={() => { if (!refreshing) setRefreshItem(null); }}
          accent="var(--warning)"
        >
          <p>
            <span className="accent">{refreshItem.institution_name ?? '(unknown institution)'}</span>{' '}
            <span className="dim">— all {refreshItem.account_count} account{refreshItem.account_count !== 1 ? 's' : ''} on this connection</span>
          </p>
          <p className="dim">Asks your bank to go look for new transactions right now.</p>
          <div className="dim">
            <p>Only worth it if you're missing <strong>recent</strong> transactions and want the bank re-checked.</p>
            {/* Fixed at item creation; update mode can't widen it — name it so the
                limit isn't left abstract. */}
            <p>It can't reach past this connection's {refreshItem.days_requested ? `${refreshItem.days_requested}-day` : '90-day'} history window.</p>
            <p>Then checks for new transactions {POLL_DELAYS_MS.length} times over about {Math.round(POLL_DELAYS_MS.reduce((a, b) => a + b, 0) / 60000)} minutes.</p>
          </div>
          {refreshProgress && (
            <p className="warn" style={{ marginTop: '1em' }}>{describeRefreshProgress(refreshProgress)}</p>
          )}
          <div className="modalActions">
            {refreshing ? (
              <button className="btnSecondary" onClick={() => stopRefresh(refreshItem)}>
                Stop checking
              </button>
            ) : (
              <>
                <button className="btnSecondary" onClick={() => setRefreshItem(null)}>
                  Cancel
                </button>
                <button className="btnPrimary" onClick={() => void startRefresh(refreshItem)}>
                  Yes, refresh
                </button>
              </>
            )}
          </div>
        </Modal>
      )}

      {statusEl}
    </div>
  );
}

// ── Plaid link modal ────────────────────────────────────────────────────────

function LinkBankModal({
  onClose,
  onLinked,
  updateItem,
}: {
  onClose: () => void;
  onLinked: (institution: string | null) => void;
  /** Set to update an existing connection's credentials instead of adding one.
   *  Update mode keeps the item's accounts and transactions, and cannot change
   *  the history window — so the days field is not offered. */
  updateItem?: LinkedItem;
}) {
  const [days, setDays] = useState('');
  const [defaultDays, setDefaultDays] = useState(730);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    void api.plaid.getDefaultDaysRequested().then((d) => {
      setDefaultDays(d);
      setDays(String(d));
    });
  }, []);

  /** Closing while the browser flow is open abandons it, so tell main to tear it
   *  down — otherwise it holds the single link slot until it times out and the
   *  user can't start another link, or update a broken one, until then. */
  function close() {
    if (running) void api.plaid.cancelLink();
    onClose();
  }

  async function start() {
    let n: number | undefined;
    if (!updateItem) {
      n = parseInt(days, 10);
      if (isNaN(n) || n < 30 || n > 730) {
        setError('Enter a whole number from 30 to 730');
        return;
      }
    }
    setError('');
    setRunning(true);
    try {
      const { institutionName } = await api.plaid.linkBank(n, updateItem?.item_id);
      onLinked(institutionName ?? updateItem?.institution_name ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : updateItem ? 'Update failed' : 'Link failed');
      setRunning(false);
    }
  }

  return (
    <Modal title={updateItem ? 'Update link' : 'Link a bank'} onClose={close}>
      {running ? (
        <div>
          <p className="accent">⟳ Complete the Plaid flow in your browser, then return here.</p>
          <p className="dim">
            {updateItem
              ? 'Sign in with the same bank. Your existing accounts and transactions are kept.'
              : 'This window updates automatically once the bank is connected.'}
          </p>
          {error && <p className="neg">{error}</p>}
        </div>
      ) : updateItem ? (
        <>
          <p>
            Update creds for <strong>{updateItem.institution_name ?? 'this link'}</strong>, keeping its accounts and
            transactions.
          </p>
          <p className="dim">
            Plaid reopens this connection so you can sign in again. Nothing is re-downloaded and no new accounts are
            created — the history window stays at {updateItem.days_requested ? `${updateItem.days_requested} days` : 'its default'}.
          </p>
          {error && <p className="neg">{error}</p>}
          <div className="modalActions">
            <button className="btnSecondary" onClick={onClose}>
              Cancel
            </button>
            <button className="btnPrimary" onClick={() => void start()}>
              Open Plaid in browser
            </button>
          </div>
        </>
      ) : (
        <>
          <div className={styles.formGrid}>
            <label>History (days)</label>
            <input
              value={days}
              onChange={(e) => {
                setDays(e.target.value.replace(/\D/g, '').slice(0, 3));
                setError('');
              }}
            />
          </div>
          <p className="dim">
            How many days of transactions Plaid backfills (30–730, default {defaultDays}). Locked in when the bank is
            linked.
          </p>
          {error && <p className="neg">{error}</p>}
          <div className="modalActions">
            <button className="btnSecondary" onClick={onClose}>
              Cancel
            </button>
            <button className="btnPrimary" onClick={() => void start()}>
              Open Plaid in browser
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

// ── Edit account modal ──────────────────────────────────────────────────────

function EditAccountModal({
  acct,
  members,
  sheet,
  syncFailure,
  onClose,
  onSaved,
}: {
  acct: LinkedAccount;
  members: string[];
  /** The account's sheet link, if it has one. */
  sheet: SheetSource | null;
  /** This session's sync failure for the account, if any. */
  syncFailure: string | null;
  onClose: () => void;
  /** `sheetLinked`: a new sheet link was saved, so the caller syncs it now. */
  onSaved: (name: string, opts: { sheetLinked: boolean }) => void;
}) {
  const [nickname, setNickname] = useState(acct.nickname ?? '');
  const [owner, setOwner] = useState(acct.owner ?? '');
  const initialSubtypes = SUBTYPES[acct.type] ?? [];
  const [type, setType] = useState(acct.type);
  const [subtype, setSubtype] = useState(
    initialSubtypes.includes(acct.subtype ?? '') ? (acct.subtype ?? '') : (initialSubtypes[0] ?? ''),
  );
  // Only write type/subtype when the user changed them: the select's seeded value
  // can differ from the stored one (unknown or NULL subtype) and must not be persisted.
  const [typeTouched, setTypeTouched] = useState(false);
  const [apr, setApr] = useState(acct.apr !== null && acct.apr !== undefined ? String(acct.apr) : '');
  const [excluded, setExcluded] = useState(acct.excluded);
  const sheetCapable = canLinkSheet(acct);
  const [sheetUrl, setSheetUrl] = useState(sheet?.url ?? '');
  // Kept in the panel rather than a toast: it says what to fix in the sheet.
  const [sheetError, setSheetError] = useState('');
  // Saving a new sheet link fetches the sheet first.
  const [saving, setSaving] = useState(false);

  const isDebt = type === 'credit' || type === 'loan';
  const subtypes = SUBTYPES[type] ?? [];

  async function save() {
    if (saving) return;
    const aprVal = apr.trim() ? parseFloat(apr) : null;
    // The sheet link goes first: linking checks the sheet, and when that fails
    // the panel stays open on the reason so the sheet can be fixed.
    const sheetAfter = sheetUrl.trim();
    const relinking = sheetCapable && sheetAfter !== (sheet?.url ?? '');
    if (relinking) {
      setSaving(true);
      setSheetError('');
      try {
        if (sheetAfter) await api.sheets.setSheetLink(acct.id, sheetAfter);
        else await api.sheets.clearSheetLink(acct.id);
      } catch (err) {
        setSheetError(err instanceof Error ? err.message : String(err));
        return;
      } finally {
        setSaving(false);
      }
    }
    if (typeTouched) await api.accounts.updateAccountTypeSubtype(acct.id, type, subtype.trim() || null);
    await api.accounts.updateAccountNickname(acct.id, nickname.trim() || null);
    await api.accounts.updateAccountOwner(acct.id, owner.trim() || null);
    if (isDebt) await api.accounts.updateAccountApr(acct.id, aprVal !== null && !isNaN(aprVal) ? aprVal : null);
    await api.accounts.updateAccountExcluded(acct.id, excluded);
    onSaved(nickname.trim() || acct.name, { sheetLinked: relinking && sheetAfter !== '' });
  }

  return (
    <Modal
      title={
        <>
          Edit <span className="dim">{acct.name}{acct.mask ? ` ···${acct.mask}` : ''}</span>
        </>
      }
      onClose={onClose}
    >
      <div className={styles.formGrid}>
        <label>Nickname</label>
        <input value={nickname} onChange={(e) => setNickname(e.target.value)} placeholder="none" autoFocus />
        <label>Owner</label>
        {members.length > 0 ? (
          <select value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Unassigned</option>
            {members.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : (
          <span className="dim">Add household members in Settings</span>
        )}
        <label>Type</label>
        <select
          value={type}
          onChange={(e) => {
            setTypeTouched(true);
            setType(e.target.value);
            setSubtype(SUBTYPES[e.target.value]?.[0] ?? '');
          }}
        >
          {ACCOUNT_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <label>Subtype</label>
        {subtypes.length > 0 ? (
          <select value={subtype} onChange={(e) => {
              setTypeTouched(true);
              setSubtype(e.target.value);
            }}>
            {subtypes.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        ) : (
          <span className="dim">—</span>
        )}
        {isDebt && (
          <>
            <label>APR %</label>
            <input value={apr} onChange={(e) => setApr(e.target.value.replace(/[^\d.]/g, ''))} placeholder="0.0" />
          </>
        )}
        <label>Net worth</label>
        <label className={styles.checkboxRow}>
          <input type="checkbox" checked={excluded} onChange={(e) => setExcluded(e.target.checked)} />
          <span>Exclude from net worth</span>
        </label>
        {sheetCapable && (
          <>
            <label htmlFor="sheet-link">Sheet link</label>
            <div className={styles.inlineRow}>
              <input
                id="sheet-link"
                value={sheetUrl}
                onChange={(e) => {
                  setSheetUrl(e.target.value);
                  setSheetError('');
                }}
                placeholder="published CSV link"
              />
              {sheetUrl && (
                <button
                  className="btnSecondary"
                  onClick={() => {
                    setSheetUrl('');
                    setSheetError('');
                  }}
                >
                  Clear
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {sheetCapable && (
        saving ? (
          <p className="warn">Checking the sheet…</p>
        ) : sheetError ? (
          <p className="neg">{sheetError}</p>
        ) : (
          <>
            {(syncFailure ?? sheet?.lastError) && (
              <p className="warn">Last sync: {syncFailure ?? sheet?.lastError}</p>
            )}
            <p className="dim">
              The sheet becomes the source of truth for this account. {SHEET_PRIVACY} Clear removes the link, which
              unlinks it on save and keeps its transactions.
            </p>
          </>
        )
      )}
      <div className="modalActions">
        <button className="btnSecondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btnPrimary" onClick={() => void save()} disabled={saving}>
          Save
        </button>
      </div>
    </Modal>
  );
}

// ── Manual value update ─────────────────────────────────────────────────────

function ValueModal({ acct, onClose, onSaved }: { acct: LinkedAccount; onClose: () => void; onSaved: () => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');

  async function save() {
    const v = parseFloat(value.replace(/[$,]/g, ''));
    if (isNaN(v) || v < 0) {
      setError('Enter a valid positive number');
      return;
    }
    await api.accounts.updateAccountValue(acct.id, v);
    onSaved();
  }

  return (
    <Modal title={`Update value · ${acct.name}`} onClose={onClose} accent="var(--warning)">
      <div className={styles.formGrid}>
        <label>New value $</label>
        <input
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
          autoFocus
        />
      </div>
      {error && <p className="neg">{error}</p>}
      <div className="modalActions">
        <button className="btnSecondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btnPrimary" onClick={() => void save()}>
          Save
        </button>
      </div>
    </Modal>
  );
}

// ── Manual asset creation ───────────────────────────────────────────────────

function ManualAssetModal({ onClose, onSaved }: { onClose: () => void; onSaved: (name: string) => void }) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');

  async function save() {
    if (!name.trim()) {
      setError('Enter a name');
      return;
    }
    const v = parseFloat(value.replace(/[$,]/g, ''));
    if (isNaN(v) || v < 0) {
      setError('Enter a valid positive value');
      return;
    }
    await api.accounts.createManualAccount(name.trim(), v);
    onSaved(name.trim());
  }

  return (
    <Modal title="Manual asset" onClose={onClose}>
      <div className={styles.formGrid}>
        <label>Name</label>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder='e.g. "House", "Car"' autoFocus />
        <label>Value $</label>
        <input
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
        />
      </div>
      {error && <p className="neg">{error}</p>}
      <div className="modalActions">
        <button className="btnSecondary" onClick={onClose}>
          Cancel
        </button>
        <button className="btnPrimary" onClick={() => void save()}>
          Add asset
        </button>
      </div>
    </Modal>
  );
}

// ── Google Sheet account ────────────────────────────────────────────────────

function SheetAccountModal({
  syncNow,
  onClose,
  onDone,
}: {
  syncNow: (accountId: string) => Promise<SyncItemResult>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [step, setStep] = useState<'name' | 'link' | 'done'>('name');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SyncItemResult | null>(null);

  async function save() {
    if (busy || !url.trim()) return;
    setBusy(true);
    setError('');
    let id: string;
    try {
      id = await api.sheets.createSheetAccount(name, url);
    } catch (err) {
      // Nothing was created; stay on the link so the sheet can be fixed and retried.
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      return;
    }
    try {
      setResult(await syncNow(id));
    } catch (err) {
      setResult({ itemId: id, added: 0, modified: 0, removed: 0, dupes: 0, skipped: false, error: err instanceof Error ? err.message : String(err) });
    }
    setBusy(false);
    setStep('done');
  }

  if (step === 'done' && result) {
    return (
      <Modal title="Account added" onClose={onDone} accent="var(--positive)">
        <p>
          <span className="accent">{name.trim()}</span> syncs from its sheet with every sync. It&apos;s excluded from net
          worth; its transactions still count as spending.
        </p>
        {result.added + result.modified + result.removed > 0 && <p>Synced — {describeSheetSync(result)}</p>}
        {result.error ? (
          <p className="warn">{result.error}</p>
        ) : (
          result.added === 0 && <p className="dim">The sheet has no rows yet.</p>
        )}
        <p className="dim">
          Next: set its owner by clicking the account on the Accounts tab. To tag every row, add a tag rule scoped to
          this account on the Rules screen.
        </p>
        <div className="modalActions">
          <button className="btnPrimary" onClick={onDone} autoFocus>
            Done
          </button>
        </div>
      </Modal>
    );
  }

  if (step === 'name') {
    const next = () => {
      if (!name.trim()) return;
      setError('');
      setStep('link');
    };
    return (
      <Modal title="Google Sheet — Account name" onClose={onClose}>
        <p className="dim">A sheet you keep becomes the source of truth for this account&apos;s transactions (e.g. &quot;Cash (Pat)&quot;)</p>
        <div className={styles.formGrid}>
          <label htmlFor="sheet-name">Name</label>
          <input
            id="sheet-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') next();
            }}
            autoFocus
          />
        </div>
        <div className="modalActions">
          <button className="btnSecondary" onClick={onClose}>
            Cancel
          </button>
          <button className="btnPrimary" onClick={next} disabled={!name.trim()}>
            Next
          </button>
        </div>
      </Modal>
    );
  }

  return (
    // While the sheet is being checked, closing would leave the account half-made
    // in the user's mind; the check is bounded by core's fetch timeout.
    <Modal title="Google Sheet — Published CSV link" onClose={() => { if (!busy) onClose(); }}>
      <p className="dim">
        Account: <span className="accent">{name.trim()}</span>
      </p>
      <p className="dim">
        In Google Sheets: File → Share → Publish to web, pick the tab and &quot;Comma-separated values (.csv)&quot;,
        publish, and copy the link.
      </p>
      <p className="dim">
        First row: <strong>ID, Date, Description, Amount</strong>, and optionally <strong>Category</strong>. Give each
        row its own ID (1, 2, 3…). Amount is positive for money spent.
      </p>
      <p className="dim">{SHEET_PRIVACY}</p>
      <div className={styles.formGrid}>
        <label htmlFor="sheet-url">Link</label>
        <input
          id="sheet-url"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setError('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
          disabled={busy}
          autoFocus
        />
      </div>
      {busy ? <p className="warn">Checking the sheet…</p> : error && <p className="neg">{error}</p>}
      <div className="modalActions">
        <button className="btnSecondary" onClick={() => setStep('name')} disabled={busy}>
          Back
        </button>
        <button className="btnPrimary" onClick={() => void save()} disabled={busy || !url.trim()}>
          Add account
        </button>
      </div>
    </Modal>
  );
}

// ── Import history actions ──────────────────────────────────────────────────

/**
 * Undo is destructive in a way the row counts don't show: a category the user
 * set by hand, a rename, or a tag is theirs, not the file's, and deleting the
 * row takes it. The impact query exists so this dialog can say so specifically
 * rather than warning in the abstract.
 */
function UndoImportModal({ imp, onClose, onDone }: {
  imp: ImportRow; onClose: () => void; onDone: (removed: number) => void;
}) {
  const impact = useQuery(() => api.imports.getImportImpact(imp.id), [imp.id]);
  const [busy, setBusy] = useState(false);

  const authored = impact
    ? [
        impact.manualCategories > 0 && `${impact.manualCategories} with a category you set`,
        impact.renamed > 0 && `${impact.renamed} renamed`,
        impact.tagged > 0 && `${impact.tagged} tagged`,
      ].filter(Boolean) as string[]
    : [];

  return (
    <Modal title="Undo import" onClose={onClose} accent="var(--warning)">
      <p>
        <span className="accent">{imp.file_name}</span>{' '}
        <span className="dim">→ {imp.account_name || '(account deleted)'}</span>
      </p>
      <p className="dim">
        Removes the {impact?.present ?? imp.present} transaction
        {(impact?.present ?? imp.present) === 1 ? '' : 's'} still in the database from this import, and the
        record of it. Rows already matched to Plaid transactions are gone already and are not affected.
      </p>
      {authored.length > 0 && (
        <p className="neg">
          <strong>This throws away your own edits:</strong> {authored.join(', ')}.
        </p>
      )}
      <div className="modalActions">
        <button className="btnSecondary" onClick={onClose}>Cancel</button>
        <button
          className="btnPrimary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try { onDone(await api.imports.deleteImport(imp.id)); }
            finally { setBusy(false); }
          }}
        >
          Undo import
        </button>
      </div>
    </Modal>
  );
}

/** Re-points an import at a different account — the fix for importing a
 *  statement into the wrong one. */
function MoveImportModal({ imp, onClose, onDone }: {
  imp: ImportRow;
  onClose: () => void;
  onDone: (result: { moved: number; displaced: number }, toName: string) => void;
}) {
  const targets = useQuery(() => api.queries.getImportTargets(), []) ?? [];
  const options = targets.filter((t) => t.id !== imp.account_id);
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const target = options.find((t) => t.id === to);

  return (
    <Modal title="Move import" onClose={onClose}>
      <p>
        <span className="accent">{imp.file_name}</span>{' '}
        <span className="dim">
          — {imp.present} transaction{imp.present === 1 ? '' : 's'}, currently in{' '}
          {imp.account_name || '(account deleted)'}
        </span>
      </p>
      <div className={styles.formGrid}>
        <label>Move to</label>
        <select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">— pick an account —</option>
          {(['plaid', 'csv', 'manual'] as const).map((kind) => {
            const group = options.filter((t) => t.kind === kind);
            if (group.length === 0) return null;
            return (
              <optgroup key={kind} label={TARGET_GROUP[kind]}>
                {group.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.nickname ?? t.name}{t.mask ? ` ···${t.mask}` : ''}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </select>
      </div>
      <p className="dim">
        Categories are left as they are. Account-scoped rules may match differently in the new account —
        re-apply rules afterwards if you want them re-evaluated.
      </p>
      <p className="dim">
        Any row the destination already holds is dropped rather than moved, keeping the copy that is
        already there along with its categories and tags.
      </p>
      <div className="modalActions">
        <button className="btnSecondary" onClick={onClose}>Cancel</button>
        <button
          className="btnPrimary"
          disabled={!target || busy}
          onClick={async () => {
            if (!target) return;
            setBusy(true);
            try { onDone(await api.imports.moveImport(imp.id, target.id), target.nickname ?? target.name); }
            finally { setBusy(false); }
          }}
        >
          Move
        </button>
      </div>
    </Modal>
  );
}

// ── CSV import wizard (single-form, unlike the TUI's step flow) ─────────────

/** Done message for a CSV import. Uses the true source line core reports;
 *  rowIndex + 2 is only a fallback (it ignores blank lines and embedded newlines). */
function csvDoneMessage(imported: number, skipped: number, skippedRows: CsvSkippedRow[]): string {
  let msg = `Imported ${imported} · skipped ${skipped}`;
  if (skippedRows.length === 0) return msg;
  const { summary, shown, hiddenCount } = previewCsvSkips(skippedRows);
  msg += ` (${summary})`;
  const lines = shown.map((r) => `line ${r.line ?? r.rowIndex + 2}: ${CSV_SKIP_COPY[r.reason]}`);
  return `${msg}. ${lines.join('; ')}${hiddenCount > 0 ? `; …and ${hiddenCount} more` : ''}`;
}

type CsvData = { path: string; headers: string[]; rows: string[][]; lines: number[]; fileName: string; fileHash: string };

function PreviewDate({ raw }: { raw: string }) {
  const iso = parseDate(raw);
  return iso === null
    ? <td className="num warn" data-date-state="invalid" title={`Unreadable date: ${raw}`}>invalid date</td>
    : <td className="num dim" data-date-state="ok">{iso}</td>;
}

function PreviewAmount({ result }: { result: ReturnType<typeof resolveCsvAmount> | null }) {
  if (result === null) return <td className="num warn" data-amount-state="pending">—</td>;
  if (!result.ok) {
    return result.reason === 'empty_amount'
      ? <td className="num warn" data-amount-state="blank">blank</td>
      : <td className="num warn" data-amount-state="invalid">invalid</td>;
  }
  return <td className="num warn" data-amount-state="ok">${Math.abs(result.amount).toFixed(2)}</td>;
}

function CsvImportModal({ onClose, onDone }: { onClose: () => void; onDone: (result: { imported: number; skipped: number; skippedRows: CsvSkippedRow[] }) => void }) {
  const [csv, setCsv] = useState<CsvData | null>(null);
  const [dateCol, setDateCol] = useState<number>(-1);
  const [nameCol, setNameCol] = useState<number>(-1);
  const [amountMode, setAmountMode] = useState<'single' | 'split'>('single');
  const [amountCol, setAmountCol] = useState<number>(-1);
  const [debitCol, setDebitCol] = useState<number>(-1);
  const [creditCol, setCreditCol] = useState<number>(-1);
  const [positiveIsInflow, setPositiveIsInflow] = useState(false);
  const [targets, setTargets] = useState<ImportTarget[]>([]);
  const [accountId, setAccountId] = useState('');
  // Prior imports of the exact same bytes, looked up by hash the moment a file
  // is chosen — the cheapest guard against importing a statement twice.
  const [priorImports, setPriorImports] = useState<ImportRow[]>([]);
  const [creatingAcct, setCreatingAcct] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState('credit');
  const [newSubtype, setNewSubtype] = useState('credit card');
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');

  async function pick() {
    let result: Awaited<ReturnType<typeof api.files.pickCsv>>;
    try {
      result = await api.files.pickCsv();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not read that file');
      return;
    }
    if (!result) return;
    if (result.headers.length === 0) {
      setError('No columns found in that file');
      return;
    }
    setError('');
    setCsv(result);
    const h = result.headers.map((x) => x.toLowerCase());
    setDateCol(h.findIndex((x) => x.includes('date') || x.includes('posted')));
    setNameCol(h.findIndex((x) => x.includes('desc') || x.includes('name') || x.includes('merchant')));
    const accts = await api.queries.getImportTargets();
    setTargets(accts);
    if (accts.length > 0) setAccountId(accts[0].id);
    setPriorImports(await api.imports.getImportsOfFile(result.fileHash));
  }

  useEffect(() => {
    void pick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function createAccount() {
    if (!newName.trim()) return;
    await api.accounts.createCsvAccount(newName.trim(), newType, newSubtype.trim() || null);
    const accts = await api.queries.getImportTargets();
    setTargets(accts);
    const created = accts.find((a) => a.name === newName.trim());
    if (created) setAccountId(created.id);
    setCreatingAcct(false);
    setNewName('');
  }

  const selectedTarget = targets.find((t) => t.id === accountId);

  const valid =
    !!csv &&
    dateCol >= 0 &&
    nameCol >= 0 &&
    accountId !== '' &&
    (amountMode === 'single' ? amountCol >= 0 : debitCol >= 0 && creditCol >= 0);

  const columnsChosen = amountMode === 'single' ? amountCol >= 0 : debitCol >= 0 && creditCol >= 0;

  function amountOf(row: string[]) {
    return resolveCsvAmount(row, {
      amountMode,
      amountCol: amountCol >= 0 ? amountCol : null,
      debitCol: debitCol >= 0 ? debitCol : null,
      creditCol: creditCol >= 0 ? creditCol : null,
      positiveIsInflow,
    });
  }

  // Same checks, same order, as core importCsvTransactions, so the preview
  // cannot promise a row that the import will then skip.
  function skipReason(row: string[]): CsvSkippedRow['reason'] | null {
    if (!(row[nameCol] ?? '').trim()) return 'missing_name';
    if (parseDate(row[dateCol] ?? '') === null) return 'bad_date';
    const amount = amountOf(row);
    return amount.ok ? null : amount.reason;
  }

  const willSkip: CsvSkippedRow[] = valid
    ? csv!.rows.flatMap((row, rowIndex) => {
        const reason = skipReason(row);
        return reason ? [{ rowIndex, reason }] : [];
      })
    : [];

  async function doImport() {
    if (!csv || !valid || importing) return;
    setImporting(true);
    try {
      const result = await api.accounts.importCsvTransactions(csv.rows, accountId, {
        amountMode,
        dateCol,
        nameCol,
        amountCol: amountMode === 'single' ? amountCol : null,
        debitCol: amountMode === 'split' ? debitCol : null,
        creditCol: amountMode === 'split' ? creditCol : null,
        positiveIsInflow,
      }, { name: csv.fileName, hash: csv.fileHash }, csv.lines);
      onDone({ imported: result.imported, skipped: result.skipped, skippedRows: result.skippedRows });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import failed');
      setImporting(false);
    }
  }

  function colSelect(value: number, set: (n: number) => void) {
    return (
      <select value={value} onChange={(e) => set(Number(e.target.value))}>
        <option value={-1}>— pick column —</option>
        {(csv?.headers ?? []).map((h, i) => (
          <option key={`${h}-${i}`} value={i}>
            {h}
          </option>
        ))}
      </select>
    );
  }

  return (
    <Modal title="Import CSV" onClose={onClose}>
      {!csv ? (
        <div>
          <p className="dim">Choose a CSV file to import.</p>
          {error && <p className="neg">{error}</p>}
          <div className="modalActions">
            <button className="btnSecondary" onClick={onClose}>
              Cancel
            </button>
            <button className="btnPrimary" onClick={() => void pick()}>
              Choose file…
            </button>
          </div>
        </div>
      ) : (
        <div>
          <p className="dim">
            {csv.path.split('/').pop()} · {csv.rows.length} rows
          </p>
          <div className={styles.formGrid}>
            <label>Date column</label>
            {colSelect(dateCol, setDateCol)}
            <label>Description</label>
            {colSelect(nameCol, setNameCol)}
            <label>Amount</label>
            <div className={styles.inlineRow}>
              <select value={amountMode} onChange={(e) => setAmountMode(e.target.value as 'single' | 'split')}>
                <option value="single">single column</option>
                <option value="split">debit / credit columns</option>
              </select>
            </div>
            {amountMode === 'single' ? (
              <>
                <label>Amount column</label>
                {colSelect(amountCol, setAmountCol)}
                <label>Positive means</label>
                <select value={positiveIsInflow ? 'in' : 'out'} onChange={(e) => setPositiveIsInflow(e.target.value === 'in')}>
                  <option value="out">money out (outflow)</option>
                  <option value="in">money in (inflow)</option>
                </select>
              </>
            ) : (
              <>
                <label>Debit column</label>
                {colSelect(debitCol, setDebitCol)}
                <label>Credit column</label>
                {colSelect(creditCol, setCreditCol)}
              </>
            )}
            <label>Account</label>
            {creatingAcct ? (
              <div className={styles.newAcctForm}>
                <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Account name" autoFocus />
                <select
                  value={newType}
                  onChange={(e) => {
                    setNewType(e.target.value);
                    setNewSubtype(SUBTYPES[e.target.value]?.[0] ?? '');
                  }}
                >
                  {ACCOUNT_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                {(SUBTYPES[newType] ?? []).length > 0 && (
                  <select value={newSubtype} onChange={(e) => setNewSubtype(e.target.value)}>
                    {(SUBTYPES[newType] ?? []).map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                )}
                <div className={styles.inlineRow}>
                  <button className="btnSecondary" onClick={() => setCreatingAcct(false)}>
                    Back
                  </button>
                  <button className="btnPrimary" onClick={() => void createAccount()} disabled={!newName.trim()}>
                    Create
                  </button>
                </div>
              </div>
            ) : (
              <div className={styles.inlineRow}>
                <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                  {targets.length === 0 && <option value="">— none yet —</option>}
                  {(['plaid', 'csv', 'manual'] as const).map((kind) => {
                    const group = targets.filter((t) => t.kind === kind);
                    if (group.length === 0) return null;
                    return (
                      <optgroup key={kind} label={TARGET_GROUP[kind]}>
                        {group.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.nickname ?? a.name}
                            {a.mask ? ` ···${a.mask}` : ''}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
                </select>
                <button className="btnSecondary" onClick={() => setCreatingAcct(true)}>
                  + New
                </button>
              </div>
            )}
          </div>

          {/* Backfilling a linked account is legitimate, but it should be a
              choice rather than something you discover afterwards. */}
          {selectedTarget?.kind === 'plaid' && (
            <p className={styles.targetNote}>
              Backfilling a linked account. {selectedTarget.institution_name ?? 'This connection'} holds{' '}
              {selectedTarget.days_requested ?? 90} days of history
              {selectedTarget.earliest_date ? `, back to ${selectedTarget.earliest_date}` : ''}. Rows on or
              after that date will be matched against what Plaid already returned, and duplicates removed.
            </p>
          )}
          {selectedTarget?.kind === 'manual' && (
            <p className={styles.targetNote}>
              This is a manual asset, tracked by value rather than by transactions.
            </p>
          )}
          {priorImports.length > 0 && (
            <p className={styles.targetWarn}>
              You already imported this exact file
              {priorImports[0].account_name ? ` into ${priorImports[0].account_name}` : ''} on{' '}
              {new Date(priorImports[0].imported_at).toLocaleDateString()} — {priorImports[0].imported} row
              {priorImports[0].imported === 1 ? '' : 's'}. Importing it again will add nothing.
            </p>
          )}

          {valid && (
            <div className={styles.preview}>
              <table className={styles.previewTable}>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Description</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {csv.rows.slice(0, 5).map((row, i) => (
                    <tr key={i}>
                      <PreviewDate raw={row[dateCol] ?? ''} />
                      <td>{row[nameCol] ?? ''}</td>
                      <PreviewAmount result={columnsChosen ? amountOf(row) : null} />
                    </tr>
                  ))}
                </tbody>
              </table>
              {willSkip.length > 0 && (
                <p className="warn" data-testid="csv-skip-footer">
                  {willSkip.length} {willSkip.length === 1 ? 'row' : 'rows'} will be skipped: {summarizeCsvSkips(willSkip)}
                </p>
              )}
            </div>
          )}

          {error && <p className="neg">{error}</p>}
          <div className="modalActions">
            <button className="btnSecondary" onClick={onClose}>
              Cancel
            </button>
            <button className="btnPrimary" onClick={() => void doImport()} disabled={!valid || importing}>
              {importing ? 'Importing…' : `Import ${csv.rows.length} rows`}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
