import {
  getRangeSummary,
  getFlexSummary,
  getMerchantSummary,
  getUncategorizedCount,
  getDataBounds,
  getAccountRows,
  getOwnerRows,
  getFilterOptions,
  getCategoryDriftData,
  getFlexDriftData,
  getAccountDriftData,
  getSearchFilteredData,
  countSearchMatches,
  getTransactions,
  getAllCategories,
  getHiddenCategorySet,
  getNetWorthHistory,
  getAccountsWithBalances,
  getLinkedAccounts,
  getLinkedItems,
  getImportTargets,
  getAllTags,
  getTagSummary,
  getAllRules,
  getAllNameRules,
  getAllTagRules,
  getCategoryDetails,
  toggleHiddenCategory,
  getLastSyncedAt,
} from '../../core/queries.js';
import {
  setTransactionCategory,
  clearTransactionOverride,
  setTransactionDate,
  clearTransactionDate,
  setTransactionIgnored,
  setTransactionDisplayName,
  deleteTransaction,
  upsertCategoryRule,
  upsertNameRule,
  setTransactionCategoryBulk,
  clearOverridesBulk,
  setIgnoredBulk,
  addTransaction,
} from '../../core/transactions.js';
import { exportTransactionsCsv } from '../../core/export.js';
import { getTransactionDetail } from '../../core/transaction-detail.js';
import {
  getTagOptions,
  getTransactionTagIds,
  getOrCreateTag,
  addTagToTransaction,
  removeTagFromTransaction,
  addTagToTransactions,
  createTag,
  renameTag,
  deleteTag,
} from '../../core/tags.js';
import { countPatternMatches } from '../../core/rule-utils.js';
import { countTagRuleMatches } from '../../core/tag-rules.js';
import { getSheetSources, createSheetAccount, setSheetLink, clearSheetLink, syncSheets } from '../../core/sheets.js';
import {
  getUncategorizedCount as getTotalUncategorizedCount,
  deleteCategoryRule,
  deleteNameRule,
  saveCategoryRule,
  saveNameRule,
  saveTagRule,
  deleteTagRule,
  setCategoryFlexibility,
  createCategory,
  deleteCategory,
  renameCategory,
  suggestRuleForTransaction,
} from '../../core/rules.js';
import { loadHealthData, yearsToFire, coastYears, getHealthHistory } from '../../core/health.js';
import { getSetting, setSetting, PRETAX_MONTHLY_KEY, BACKUP_INCLUDE_KEY_KEY } from '../../core/settings.js';
import { checkKeyHealth } from '../../core/key-health.js';
import {
  buildTrendViews,
  getPeriodTotals,
  getSearchPeriodTotals,
  getSearchMatchingPeriods,
} from '../../core/trends.js';
import {
  updateAccountTypeSubtype,
  updateAccountNickname,
  updateAccountOwner,
  updateAccountApr,
  updateAccountExcluded,
  updateAccountValue,
  createManualAccount,
  createCsvAccount,
  deleteAccount,
  importCsvTransactions,
  deleteDuplicate,
  deleteAllDuplicates,
} from '../../core/accounts.js';
import {
  getImports, getImportsOfFile, getImportImpact, deleteImport, moveImport,
} from '../../core/imports.js';
import { previewBalanceImport, commitBalanceImport } from '../../core/balance-import.js';
import { getCsvPlaidDupeCandidates } from '../../core/dedup.js';
import { loadProfile, saveProfile, householdMembers } from '../../core/profile.js';
import {
  getSplitConfig, getSettleMonths, setupSplit, settleMonth, unsettleMonth, countTransactionsTagged,
  addRatio, updateRatio, deleteRatio, getReviewQueue, reviewTransaction, undoReview,
} from '../../core/split.js';
import { syncAll, deleteSyncCursor } from '../../core/sync.js';
import { setSyncResult, mergeSyncResult, getSyncFailures } from '../../core/sync-status.js';
import { withSyncProgress, isSyncInProgress } from './sync-progress.js';
import {
  loadHistory,
  deleteHistoryEntry,
  updateHistoryEntrySpec,
  resolveAndWriteCanvasSpec,
  CANVAS_SPEC_PATH,
} from '../../core/canvas-history.js';
import type { CanvasSpec } from '../../core/canvas-spec.js';
import { writeEnvFile, type EnvUpdates } from '../../core/env-file.js';
import { readFileSync } from 'node:fs';

// Explicit picks (no module spreads): keeps the IPC surface intentional and
// excludes non-structured-cloneable exports like buildSearchRe.
// Electron-free on purpose — tests import this without an electron runtime.
export const registry = {
  queries: {
    getRangeSummary,
    getFlexSummary,
    getMerchantSummary,
    getUncategorizedCount,
    getDataBounds,
    getAccountRows,
    getOwnerRows,
    getFilterOptions,
    getCategoryDriftData,
    getFlexDriftData,
    getAccountDriftData,
    getSearchFilteredData,
    countSearchMatches,
    getTransactions,
    getAllCategories,
    getHiddenCategorySet,
    getNetWorthHistory,
    getAccountsWithBalances,
    getLinkedAccounts,
    getLinkedItems,
    getImportTargets,
    getAllTags,
    getTagSummary,
    getTransactionDetail,
  },
  transactions: {
    setTransactionCategory,
    clearTransactionOverride,
    setTransactionDate,
    clearTransactionDate,
    setTransactionIgnored,
    setTransactionDisplayName,
    deleteTransaction,
    upsertCategoryRule,
    upsertNameRule,
    setTransactionCategoryBulk,
    clearOverridesBulk,
    setIgnoredBulk,
    addTransaction,
    // Named to match the TUI's core import 1:1 (gui-bridge-parity.test.ts
    // matches on literal identifier name, not just presence in the registry).
    exportTransactionsCsv,
  },
  tags: {
    getTagOptions,
    getTransactionTagIds,
    getOrCreateTag,
    addTagToTransaction,
    removeTagFromTransaction,
    addTagToTransactions,
    createTag,
    renameTag,
    deleteTag,
  },
  rules: {
    countPatternMatches,
    countTagRuleMatches,
    getAllRules,
    getAllNameRules,
    getAllTagRules,
    getCategoryDetails,
    toggleHiddenCategory,
    getTotalUncategorizedCount,
    deleteCategoryRule,
    deleteNameRule,
    saveCategoryRule,
    saveNameRule,
    saveTagRule,
    deleteTagRule,
    setCategoryFlexibility,
    createCategory,
    deleteCategory,
    renameCategory,
    suggestRuleForTransaction,
  },
  health: {
    loadHealthData,
    yearsToFire,
    coastYears,
    getHealthHistory,
  },
  trends: {
    buildTrendViews,
    getPeriodTotals,
    getSearchPeriodTotals,
    getSearchMatchingPeriods,
  },
  accounts: {
    updateAccountTypeSubtype,
    updateAccountNickname,
    updateAccountOwner,
    updateAccountApr,
    updateAccountExcluded,
    updateAccountValue,
    createManualAccount,
    createCsvAccount,
    deleteAccount,
    importCsvTransactions,
    deleteDuplicate,
    deleteAllDuplicates,
    getCsvPlaidDupeCandidates,
    checkKeyHealth,
  },
  imports: {
    getImports,
    getImportsOfFile,
    getImportImpact,
    deleteImport,
    moveImport,
  },
  balanceImport: {
    previewBalanceImport,
    commitBalanceImport,
  },
  // Wrapped so the fetch these take for tests isn't part of the IPC surface.
  sheets: {
    getSheetSources,
    createSheetAccount: (name: string, url: string) => createSheetAccount(name, url),
    setSheetLink: (accountId: string, url: string) => setSheetLink(accountId, url),
    clearSheetLink,
    // A scoped run (a just-linked sheet) records its outcome like any scoped
    // sync, so a failure badges that account's row and a success clears it.
    syncSheets: async (force?: boolean, accountIds?: string[]) => {
      const results = await syncSheets(force, accountIds);
      if (accountIds && accountIds.length > 0) mergeSyncResult(results, accountIds);
      return results;
    },
  },
  profile: {
    loadProfile,
    saveProfile,
    getHouseholdMembers: async (): Promise<string[]> => householdMembers(await loadProfile()),
  },
  // Expense split / settle up (#310). Bridged for parity with the TUI; no GUI screen yet.
  split: {
    getSplitConfig,
    getSettleMonths,
    setupSplit,
    settleMonth,
    unsettleMonth,
    countTransactionsTagged,
    addRatio,
    updateRatio,
    deleteRatio,
    getReviewQueue,
    reviewTransaction,
    undoReview,
  },
  canvas: {
    loadHistory,
    deleteHistoryEntry,
    loadCurrentSpec: async (): Promise<(CanvasSpec & { _historyId?: string; _writtenAt?: number }) | null> => {
      try {
        return JSON.parse(readFileSync(CANVAS_SPEC_PATH, 'utf-8'));
      } catch {
        return null;
      }
    },
    // Persists an in-place row edit (add/remove/edit) to a list element — the one
    // canvas mutation the GUI itself originates, as opposed to the agent regenerating
    // a whole spec. Mirrors the show_canvas/load_canvas pattern in core/tools.ts:
    // rewrite the history entry's spec, then re-resolve bindings and rewrite
    // CANVAS_SPEC_PATH so the on-screen canvas (and a reload) reflect the edit. A
    // historyId that no longer matches any entry (e.g. deleted mid-edit) is a no-op.
    updateSpec: async (historyId: string, spec: CanvasSpec): Promise<void> => {
      const updated = updateHistoryEntrySpec(historyId, spec);
      if (!updated) return;
      await resolveAndWriteCanvasSpec(updated.spec, historyId);
    },
  },
  sync: {
    // Wrap so every user-triggered sync records its outcome in the shared store,
    // which drives the renderer banner + row badges via the sync-status push.
    // Also wrapped in withSyncProgress so every call here — whichever screen or
    // button triggered it — is reflected by the global sync-progress push too.
    syncAll: async (force?: boolean, itemIds?: string[]) => withSyncProgress(async () => {
      const results = await syncAll(force, itemIds);
      // A scoped run only speaks for the items it attempted — merge, so an
      // institution this run never touched keeps its failure badge. Only a
      // whole-DB sync has earned the right to clear everything. An empty list
      // syncs nothing in core, so it leaves the store alone.
      if (!itemIds) setSyncResult(results);
      else if (itemIds.length > 0) mergeSyncResult(results, itemIds);
      return results;
    }),
    // Delete one item's cursor and resync it, so Plaid resends its full history.
    // Composed here rather than in the renderer so the two steps can't be
    // interleaved with another sync, and merged rather than set so the other
    // institutions keep their failure badges.
    deleteCursorAndResync: async (itemId: string) => withSyncProgress(async () => {
      await deleteSyncCursor(itemId);
      const results = await syncAll(true, [itemId]);
      // syncAll returns [] for an item that does not exist; surface that rather
      // than resolving undefined and merging [] (which would clear its badge).
      if (results.length === 0) throw new Error(`Unknown connection: ${itemId}`);
      mergeSyncResult(results, [itemId]);
      return results[0];
    }),
    // Initial hydration for a renderer that mounts after a background sync failed.
    getStatus: async () => getSyncFailures(),
    getLastSyncedAt,
    // Initial hydration for the sync-progress hook: covers a sync (e.g. the
    // startup one) that was already running before a provider subscribed.
    isSyncing: async () => isSyncInProgress(),
  },
  config: {
    writeEnv: async (updates: EnvUpdates): Promise<{ written: string[] }> => {
      const { written } = writeEnvFile(updates);
      return { written };
    },
  },
  settings: {
    getPretaxMonthly: () => getSetting(PRETAX_MONTHLY_KEY),
    setPretaxMonthly: (v: string) => setSetting(PRETAX_MONTHLY_KEY, v),
    getBackupIncludeKey: () => getSetting(BACKUP_INCLUDE_KEY_KEY),
    setBackupIncludeKey: (v: string) => setSetting(BACKUP_INCLUDE_KEY_KEY, v),
  },
} as const;
