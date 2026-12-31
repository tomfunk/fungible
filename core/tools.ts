/**
 * Shared tool definitions and executor used by both the embedded agent (core/agent.ts)
 * and the MCP server (mcp/server.ts).
 *
 * executeTool returns a plain string — callers wrap it as needed (MCP content block,
 * tool_result message, etc.). Confirmation and navigation are NOT handled here; the
 * embedded agent handles those before calling executeTool.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { notifyChange } from './refresh.js';
import { DATA_DIR } from './paths.js';
import { getRangeSummary, getMonthlySummary, getTagSummary, getCategoryDriftData, getMerchantSummary, getNetWorthHistory, getLinkedAccounts, type NetWorthGranularity, type CategoryDrift } from './queries.js';
import { exportTransactionsCsv } from './export.js';
import { previewBalanceImport, commitBalanceImport, type BalanceImportOptions, type BalanceImportPreview } from './balance-import.js';
import type { Filter } from './filters.js';
import { solveTVM } from './calculator.js';
import { getDriftWindows, getPeriodStart, formatPeriodLabel, BASIS_LABEL } from './dateUtils.js';
import { bucketDrift, ratioLabel, isHighSeverityDrift } from './scorecard.js';
import { getBalances, getFinancialHealth, getSpendingTrends } from './agent-context.js';
import { getFinanceGuide, getFinanceTopicList, formatGuideSection, type GuideTopic } from './finance-guide.js';
import { applyCategoriesToAll } from './categorize.js';
import { deleteCategoryRule, saveTagRule, deleteTagRule } from './rules.js';
import type { TagMatchType } from './tag-rules.js';
import { rebuildDisplayNames } from './rename.js';
import { setTransactionCategory, clearTransactionOverride, setTransactionIgnored, setTransactionDate, clearTransactionDate, isValidIsoDate, addTransaction, normalizeAmount } from './transactions.js';
import { addTagToTransaction, removeTagFromTransaction, getOrCreateTag } from './tags.js';
import { fmt, fmtSigned, fmtSpan } from './fmt.js';
import { syncAll } from './sync.js';
import { db } from './db.js';
import { validateRegex } from './rule-utils.js';
import type { ToolDef } from './llm-provider.js';

import { appendHistory, searchHistory, getHistoryEntry, deleteHistoryEntry, resolveAndWriteCanvasSpec } from './canvas-history.js';
import type { CanvasSpec } from './canvas-spec.js';

// ─── Constants ────────────────────────────────────────────────────────────────

// Keep in sync with executeTool — any tool that mutates data must be listed here
// or TUI refresh and afterWrite callbacks will be silently skipped for that tool.
export const WRITE_TOOLS = new Set([
  'edit_transaction', 'clear_edit', 'ignore_transaction', 'add_transaction',
  'set_transaction_date', 'clear_transaction_date',
  'add_rule', 'delete_rule', 'add_name_rule', 'delete_name_rule',
  'tag_transaction', 'add_tag_rule', 'delete_tag_rule', 'toggle_hidden_category', 'sync', 'import_balance_history',
  'show_canvas', 'load_canvas', 'delete_canvas',
]);

// ─── Tool definitions (all except the agent-only `show` tool) ─────────────────

export const TOOL_DEFS: ToolDef[] = [
  // ── Data / read ────────────────────────────────────────────────────────────

  {
    name: 'spending_summary',
    description: 'Get income, expenses, net, and spending by category. Provide either (year + month) for a specific month, or (from + to) for a date range.',
    parameters: {
      type: 'object',
      properties: {
        year:  { type: 'integer', description: '4-digit year' },
        month: { type: 'integer', description: 'Month 1–12', minimum: 1, maximum: 12 },
        from:  { type: 'string',  description: 'Start date YYYY-MM-DD' },
        to:    { type: 'string',  description: 'End date YYYY-MM-DD' },
      },
    },
  },
  {
    name: 'merchant_summary',
    description: 'Get top merchants for a category in a date range, with total amount, transaction count, and share of category spend.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category name, e.g. "Food & Drink"' },
        year:     { type: 'integer', description: '4-digit year' },
        month:    { type: 'integer', description: 'Month 1–12', minimum: 1, maximum: 12 },
        from:     { type: 'string',  description: 'Start date YYYY-MM-DD' },
        to:       { type: 'string',  description: 'End date YYYY-MM-DD' },
      },
      required: ['category'],
    },
  },
  {
    name: 'list_transactions',
    description: 'List transactions with optional filters. Returns date, name, amount, category, account, and ID.',
    parameters: {
      type: 'object',
      properties: {
        category:        { type: 'string',  description: 'Filter by category name' },
        year:            { type: 'integer', description: '4-digit year (use with month)' },
        month:           { type: 'integer', description: 'Month 1–12 (use with year)', minimum: 1, maximum: 12 },
        from:            { type: 'string',  description: 'Start date YYYY-MM-DD' },
        to:              { type: 'string',  description: 'End date YYYY-MM-DD' },
        search:          { type: 'string',  description: 'Search within transaction name' },
        include_ignored: { type: 'boolean', description: 'Include ignored transactions (default false)' },
        limit:           { type: 'integer', description: 'Max results (default 50)', minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: 'export_transactions',
    description: 'Export transactions as CSV text for a date range, with optional filters. Hidden categories are excluded unless include_hidden is set. Only "csv" is implemented.',
    parameters: {
      type: 'object',
      properties: {
        from:            { type: 'string',  description: 'Start date YYYY-MM-DD' },
        to:              { type: 'string',  description: 'End date YYYY-MM-DD' },
        format:          { type: 'string',  enum: ['csv'], description: "Export format (default 'csv'; only csv is implemented)" },
        category:        { type: 'string',  description: 'Filter by category name' },
        account_id:      { type: 'string',  description: 'Filter to a specific account ID' },
        tag:             { type: 'string',  description: 'Filter to transactions carrying this tag' },
        search:          { type: 'string',  description: 'Search within transaction name/display name/amount/date' },
        include_hidden:  { type: 'boolean', description: 'Include hidden categories (default false)' },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'preview_balance_import',
    description: 'Dry-run a balance-history CSV import (no writes). CSV needs a header row date,account,balance with ISO YYYY-MM-DD dates; accounts are matched by name or nickname and are never created. Only history older than an account\'s current balance is importable. Credit and loan balances are the amount owed, entered as positive numbers. Always preview first, and ask the user how to handle any unmatched or ambiguous account names (re-run with account_map) before calling import_balance_history.',
    parameters: {
      type: 'object',
      properties: {
        csv:         { type: 'string', description: 'Inline CSV text with header: date,account,balance' },
        account_map: { type: 'object', description: 'Optional overrides: CSV account name -> account id (from list_accounts), or null to skip those rows', additionalProperties: { type: ['string', 'null'] } },
        today:       { type: 'string', description: 'Optional YYYY-MM-DD treated as today (rows after it are skipped)' },
      },
      required: ['csv'],
    },
  },
  {
    name: 'import_balance_history',
    description: 'Import balance history from inline CSV (header: date,account,balance) into existing accounts, in one atomic write. Existing balances on the same account and date are overwritten; rows not older than an account\'s current balance are skipped. Credit and loan balances are the amount owed, positive. Run preview_balance_import first and confirm unmatched names with the user.',
    parameters: {
      type: 'object',
      properties: {
        csv:         { type: 'string', description: 'Inline CSV text with header: date,account,balance' },
        account_map: { type: 'object', description: 'Optional overrides: CSV account name -> account id, or null to skip those rows', additionalProperties: { type: ['string', 'null'] } },
        today:       { type: 'string', description: 'Optional YYYY-MM-DD treated as today' },
      },
      required: ['csv'],
    },
  },
  {
    name: 'list_accounts',
    description: 'List all connected accounts (banks, credit cards, manual assets) with their account IDs.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_balances',
    description: 'Get current balances for all accounts, plus net worth, total cash, and total liquid assets.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_financial_health',
    description: 'Get financial health metrics: cash and liquid runway months, FIRE number, progress, and estimated years to retirement.',
    parameters: {
      type: 'object',
      properties: {
        withdrawal_rate: { type: 'number', description: 'Safe withdrawal rate % (default 4)', minimum: 0.5, maximum: 10 },
        growth_rate:     { type: 'number', description: 'Expected annual growth rate % (default 7)', minimum: 0, maximum: 20 },
      },
    },
  },
  {
    name: 'get_scorecard',
    description: 'Spending scorecard: which categories are significantly over or under the typical month (12-complete-period median baseline), with per-category deltas and a net verdict. Use for "how am I doing lately / where did my spending go wrong". Defaults to the trailing 30 days, which is fully populated even early in a calendar month.',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', enum: ['last30', 'month'], description: "Comparison window: 'last30' = trailing 30 days ending on the given date (default), 'month' = calendar month-to-date" },
        year:  { type: 'integer', description: '4-digit year (default: current year)' },
        month: { type: 'integer', description: 'Month 1–12 (default: current month)', minimum: 1, maximum: 12 },
        day:   { type: 'integer', description: 'Day the window ends on (last30) or compares through (month) — default: today', minimum: 1, maximum: 31 },
      },
    },
  },
  {
    name: 'get_trends',
    description: 'Month-by-month spending trends for the last N months. Optionally filter to a specific category.',
    parameters: {
      type: 'object',
      properties: {
        months:   { type: 'integer', description: 'Months to look back (default 12)', minimum: 1, maximum: 60 },
        category: { type: 'string',  description: 'Category name to track (omit for overall)' },
      },
    },
  },
  {
    name: 'list_rules',
    description: 'List all category rules.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list_name_rules',
    description: 'List all name rules (rules that rename transaction display names).',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list_hidden_categories',
    description: 'List categories hidden from totals and charts.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list_tags',
    description: 'List all tags with transaction counts.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'tag_summary',
    description: 'Get income, expenses, net, and category breakdown for all transactions with a given tag.',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'Tag name' },
      },
      required: ['tag'],
    },
  },
  {
    name: 'uncategorized_summary',
    description: 'Show the most common uncategorized transaction names, useful for writing new rules.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max results (default 30)', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'get_finance_guide',
    description: 'Get opinionated personal finance guidance. Omit topic for an overview; provide a topic for detailed advice.',
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description: 'Topic to retrieve',
          enum: ['priorities', 'emergency-fund', 'debt', 'employer-match', 'hsa', 'ira', '401k', 'investing', 'budgeting', 'fire', 'housing', 'car', 'insurance'],
        },
      },
    },
  },
  {
    name: 'get_net_worth_history',
    description: 'Net worth over time, grouped by day, week, month, quarter, or year. Returns assets, liabilities, and net worth for each period.',
    parameters: {
      type: 'object',
      properties: {
        granularity: {
          type: 'string',
          description: 'Time grouping: day, week, month (default), quarter, or year',
          enum: ['day', 'week', 'month', 'quarter', 'year'],
        },
      },
    },
  },
  {
    name: 'calculate_tvm',
    description: 'Time Value of Money solver. Provide any 4 of 5 variables (pv, fv, pmt, n, rate) and it solves for the missing one. Rate is the periodic rate (e.g. monthly rate = annual% / 1200). Sign convention: outflows negative, inflows positive.',
    parameters: {
      type: 'object',
      properties: {
        pv:   { type: 'number', description: 'Present value. Positive = cash received, negative = cash paid out.' },
        fv:   { type: 'number', description: 'Future value. Positive = cash received, negative = cash paid out.' },
        pmt:  { type: 'number', description: 'Periodic payment. Negative if you are paying, positive if receiving.' },
        n:    { type: 'number', description: 'Number of periods (e.g. months for a monthly-rate problem).' },
        rate: { type: 'number', description: 'Interest/growth rate per period (decimal, e.g. 0.005 for 0.5%/month = 6%/year).' },
      },
    },
  },

  // ── Write (require confirmation in the agent) ──────────────────────────────

  {
    name: 'edit_transaction',
    description: 'Manually set the category for a specific transaction (pins it — survives re-syncs). Use list_transactions to get the ID.',
    parameters: {
      type: 'object',
      properties: {
        id:       { type: 'string', description: 'Transaction ID' },
        category: { type: 'string', description: 'Category to assign' },
      },
      required: ['id', 'category'],
    },
  },
  {
    name: 'set_transaction_date',
    description: 'Reattribute a transaction to the period it belongs to (e.g. a paycheck that posted on the 1st but was earned the prior month, or a check cashed months after it was written). The bank\'s posting date is preserved and the change survives re-syncs.',
    parameters: {
      type: 'object',
      properties: {
        id:   { type: 'string', description: 'Transaction ID' },
        date: { type: 'string', description: 'Date to attribute the transaction to, YYYY-MM-DD' },
      },
      required: ['id', 'date'],
    },
  },
  {
    name: 'clear_transaction_date',
    description: 'Undo a date reattribution, restoring the bank\'s original posting date.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Transaction ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'clear_edit',
    description: 'Remove a manual category override from a transaction, reverting to rule-based categorization.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Transaction ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'ignore_transaction',
    description: 'Toggle the ignored flag on a transaction. Ignored transactions are hidden from totals and charts.',
    parameters: {
      type: 'object',
      properties: {
        id:     { type: 'string',  description: 'Transaction ID' },
        ignore: { type: 'boolean', description: 'true to ignore, false to un-ignore' },
      },
      required: ['id', 'ignore'],
    },
  },
  {
    name: 'add_transaction',
    description: 'Hand-enter a transaction Plaid never reported (a genuine sync gap, not one this app lost). Use list_accounts for the account ID.',
    parameters: {
      type: 'object',
      properties: {
        account_id:    { type: 'string', description: 'Account ID to add the transaction to (from list_accounts)' },
        date:          { type: 'string', description: 'Transaction date, YYYY-MM-DD' },
        name:          { type: 'string', description: 'Transaction name/description' },
        amount:        { type: 'number', description: 'Signed amount: positive for an outflow/expense, negative for an inflow/income' },
        category:      { type: 'string', description: 'Category to assign' },
        merchant_name: { type: 'string', description: 'Merchant name, if different from the transaction name (optional)' },
      },
      required: ['account_id', 'date', 'name', 'amount', 'category'],
    },
  },
  {
    name: 'add_rule',
    description: 'Add a category rule and immediately apply it to all transactions.',
    parameters: {
      type: 'object',
      properties: {
        pattern:    { type: 'string', description: 'Text to match against transaction name' },
        match_type: { type: 'string', description: '"name" for substring, "regex" for regex', enum: ['name', 'regex'] },
        category:   { type: 'string', description: 'Category to assign' },
        priority:   { type: 'integer', description: 'Higher priority runs first (default 10)' },
        min_amount: { type: 'number', description: 'Minimum transaction amount (optional)' },
        max_amount: { type: 'number', description: 'Maximum transaction amount (optional)' },
        account_id: { type: 'string', description: 'Optional account ID to scope the rule to a single account; omit for a global rule. Use list_accounts for IDs.' },
      },
      required: ['pattern', 'match_type', 'category'],
    },
  },
  {
    name: 'delete_rule',
    description: 'Delete a category rule by ID. Use list_rules to find the ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Rule ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'add_name_rule',
    description: 'Add a name rule that renames how transactions display.',
    parameters: {
      type: 'object',
      properties: {
        pattern:     { type: 'string', description: 'Text or regex to match' },
        match_type:  { type: 'string', description: '"name" for substring, "regex" for regex', enum: ['name', 'regex'] },
        replacement: { type: 'string', description: 'Display name to show instead' },
        min_amount:  { type: 'number', description: 'Minimum transaction amount (optional)' },
        max_amount:  { type: 'number', description: 'Maximum transaction amount (optional)' },
        account_id:  { type: 'string', description: 'Optional account ID to scope the rule to a single account; omit for a global rule. Use list_accounts for IDs.' },
      },
      required: ['pattern', 'match_type', 'replacement'],
    },
  },
  {
    name: 'delete_name_rule',
    description: 'Delete a name rule by ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Name rule ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'tag_transaction',
    description: 'Add or remove a tag on a transaction.',
    parameters: {
      type: 'object',
      properties: {
        id:  { type: 'string',  description: 'Transaction ID' },
        tag: { type: 'string',  description: 'Tag name' },
        add: { type: 'boolean', description: 'true to add, false to remove' },
      },
      required: ['id', 'tag', 'add'],
    },
  },
  {
    name: 'list_tag_rules',
    description: 'List all tag rules with their IDs, patterns, tags and account scope.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'add_tag_rule',
    description: 'Add a tag rule and immediately apply it to all transactions. Tags removed by hand stay removed. Creates the tag if it does not exist.',
    parameters: {
      type: 'object',
      properties: {
        match_type: { type: 'string', description: '"name" for substring, "regex" for regex, "all" to tag every transaction in scope', enum: ['name', 'regex', 'all'] },
        pattern:    { type: 'string', description: 'Text or regex matched against the transaction name and merchant name (required unless match_type is "all")' },
        tag:        { type: 'string', description: 'Tag name' },
        min_amount: { type: 'number', description: 'Minimum transaction amount (optional)' },
        max_amount: { type: 'number', description: 'Maximum transaction amount (optional)' },
        account_id: { type: 'string', description: 'Optional account ID to scope the rule to a single account; omit for a global rule. Use list_accounts for IDs.' },
      },
      required: ['match_type', 'tag'],
    },
  },
  {
    name: 'delete_tag_rule',
    description: 'Delete a tag rule by ID. Tags it already applied stay in place. Use list_tag_rules to find the ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Tag rule ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'toggle_hidden_category',
    description: 'Add or remove a category from the hidden list. Hidden categories are excluded from all totals.',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string',  description: 'Category name' },
        hide:     { type: 'boolean', description: 'true to hide, false to unhide' },
      },
      required: ['category', 'hide'],
    },
  },
  {
    name: 'sync',
    description: 'Sync latest transactions for all linked accounts (Plaid and Google Sheets). Transactions whose rows were removed from a sheet are deleted.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'show_canvas',
    description: 'Render a CanvasSpec in the app\'s Canvas screen (screen 9) and save it to history. The TUI auto-navigates to canvas. Always pass the original user prompt so the canvas is findable later.',
    parameters: {
      type: 'object',
      properties: {
        spec:   { type: 'string', description: 'JSON-encoded CanvasSpec (title + elements array)' },
        prompt: { type: 'string', description: 'The original user question that generated this canvas' },
      },
      required: ['spec', 'prompt'],
    },
  },
  {
    name: 'get_screen',
    description: 'Return the current text content of the TUI exactly as the user sees it. Use this to understand what screen the user is on and what is displayed before navigating or generating canvases.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list_canvases',
    description: 'List previously generated canvases from history. Optionally filter by title or prompt text.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Filter by title or prompt (optional)' },
      },
    },
  },
  {
    name: 'load_canvas',
    description: 'Load a previously generated canvas from history and display it on screen 9.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Canvas history ID from list_canvases' },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_canvas',
    description: 'Delete a canvas from history by ID.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Canvas history ID from list_canvases' },
      },
      required: ['id'],
    },
  },
];

// ─── Human-readable write tool descriptions (for confirmation prompts) ─────────

export function describeToolCall(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => String(input[k] ?? '');
  const n = (k: string) => Number(input[k] ?? 0);
  switch (name) {
    case 'edit_transaction':       return `Set transaction category to "${s('category')}" [id: ${s('id')}]`;
    case 'clear_edit':             return `Remove manual category override [id: ${s('id')}]`;
    case 'set_transaction_date':   return `Reattribute transaction to ${s('date')} [id: ${s('id')}]`;
    case 'clear_transaction_date': return `Restore original posting date [id: ${s('id')}]`;
    case 'ignore_transaction':     return `${input['ignore'] ? 'Ignore' : 'Un-ignore'} transaction [id: ${s('id')}]`;
    case 'add_transaction':        return `Add transaction "${s('name')}" ${s('amount')} on ${s('date')} → ${s('category')}`;
    case 'add_rule':               return `Add category rule: "${s('pattern')}" → ${s('category')}`;
    case 'delete_rule':            return `Delete category rule #${n('id')}`;
    case 'add_name_rule':          return `Add name rule: "${s('pattern')}" → "${s('replacement')}"`;
    case 'delete_name_rule':       return `Delete name rule #${n('id')}`;
    case 'tag_transaction':        return `${input['add'] ? 'Add' : 'Remove'} tag #${s('tag')} on transaction [id: ${s('id')}]`;
    case 'toggle_hidden_category': return `${input['hide'] ? 'Hide' : 'Unhide'} category "${s('category')}"`;
    case 'sync':                   return 'Sync linked accounts';
    case 'import_balance_history': return 'Import balance history from CSV';
    default:                       return name;
  }
}

function balanceImportSummary(p: BalanceImportPreview): string {
  const parts = [`${p.willInsert} new`, `${p.willOverwrite.count} replacing existing (${p.willOverwrite.changed} with a different value)`, `${p.skipped.length} skipped`];
  return parts.join(', ');
}

function balanceImportOpts(input: Record<string, unknown>): BalanceImportOptions {
  const map = input['account_map'];
  const opts: BalanceImportOptions = {};
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    opts.accountMap = {};
    for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
      opts.accountMap[k] = v === null ? null : String(v);
    }
  }
  if (typeof input['today'] === 'string' && input['today']) opts.today = input['today'];
  return opts;
}

/** Like describeToolCall, but may query the database (e.g. to state import preview counts). Used for confirmation prompts. */
export async function describeToolCallDetailed(name: string, input: Record<string, unknown>): Promise<string> {
  if (name === 'import_balance_history') {
    try {
      const p = await previewBalanceImport(String(input['csv'] ?? ''), balanceImportOpts(input));
      return `Import balance history: ${balanceImportSummary(p)}`;
    } catch (e) {
      return `Import balance history (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  if (name === 'sync') {
    // Sheet accounts mirror their sheet, so a sync can delete transactions; say so only when one exists.
    const sheets = await db.execute('SELECT COUNT(*) AS n FROM sheet_sources').then((r) => Number(r.rows[0]?.['n'] ?? 0), () => 0);
    if (sheets > 0) return `Sync linked accounts, including ${sheets} Google Sheet${sheets === 1 ? '' : 's'} (rows removed from a sheet delete their transactions)`;
  }
  return describeToolCall(name, input);
}

// ─── Pure tool executor ───────────────────────────────────────────────────────

/** Looks up a transaction's name by id, or null if no such transaction exists. */
async function requireTransactionName(id: string): Promise<string | null> {
  const txResult = await db.execute({ sql: 'SELECT name FROM transactions WHERE id = ?', args: [id] });
  const tx = txResult.rows[0] as unknown as { name: string } | undefined;
  return tx ? tx.name : null;
}

/**
 * Side-channel from executeToolImpl: set when a write tool failed or its target
 * was not found. Not a promise that nothing changed in the other direction --
 * a successful-looking no-op (e.g. removing a tag the transaction does not
 * have) still counts as a write and fires afterWrite.
 */
type ToolEffect = { noWrite?: boolean };

/**
 * Execute a tool by name and return a plain-text result string.
 * Does not handle `show` (agent-only), confirmation, or MCP wrapping.
 */
async function executeToolImpl(
  name: string,
  input: Record<string, unknown>,
  fx: ToolEffect = {},
): Promise<string> {
  // Failure/no-op paths return plain text rather than throwing, so they mark
  // themselves here; executeToolWithEffect then reports wrote=false for them.
  const noWrite = (text: string): string => { fx.noWrite = true; return text; };
  const str  = (k: string, def = '') => String(input[k] ?? def);
  const num  = (k: string, def = 0)  => Number(input[k] ?? def);
  const bool = (k: string)            => Boolean(input[k]);
  const opt  = (k: string)            => input[k] !== undefined ? Number(input[k]) : null;
  const optStr = (k: string)          => input[k] !== undefined && input[k] !== null ? String(input[k]) : null;

  switch (name) {

    // ── Read tools ────────────────────────────────────────────────────────────

    case 'spending_summary': {
      const from = str('from'); const to = str('to');
      const year = num('year'); const month = num('month');
      let summary; let label: string;
      if (from && to) {
        summary = await getRangeSummary(from, to);
        label = `${from} – ${to}`;
      } else if (year && month) {
        summary = await getMonthlySummary(year, month);
        label = `${new Date(year, month - 1).toLocaleString('en-US', { month: 'long' })} ${year}`;
      } else {
        return 'Provide either (year + month) or (from + to).';
      }
      return [
        `## ${label}`,
        `Income: $${summary.income.toFixed(2)}`,
        `Expenses: $${summary.expenses.toFixed(2)}`,
        `Net: ${summary.net >= 0 ? '+' : ''}$${summary.net.toFixed(2)}`,
        '',
        'By category:',
        ...summary.byCategory.map((c) => `  ${c.category}: $${c.total.toFixed(2)}`),
      ].join('\n');
    }

    case 'merchant_summary': {
      const category = str('category');
      if (!category) return "Provide 'category'.";

      const from = str('from'); const to = str('to');
      const year = num('year'); const month = num('month');
      const accountId = str('account_id') || undefined;
      const acctFilter = accountId ? { accounts: [accountId] } : undefined;

      const fmtRows = (rows: Awaited<ReturnType<typeof getMerchantSummary>>, label: string) => {
        if (!rows.length) return `No merchant spend found for "${category}" in ${label}.`;
        return [`## ${category} · ${label}`, ...rows.map((r) => `${r.merchant}  $${r.total.toFixed(2)}  ${r.count} txn${r.count === 1 ? '' : 's'}  ${(r.pct * 100).toFixed(1)}%`)].join('\n');
      };

      if (from && to) {
        return fmtRows(await getMerchantSummary(category, from, to, acctFilter), `${from} – ${to}`);
      }
      if (year && month) {
        const start = `${year}-${String(month).padStart(2, '0')}-01`;
        const end   = `${year}-${String(month).padStart(2, '0')}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
        return fmtRows(await getMerchantSummary(category, start, end, acctFilter), `${new Date(year, month - 1).toLocaleString('en-US', { month: 'long' })} ${year}`);
      }
      return "Provide either (year + month) or (from + to).";
    }

    case 'list_transactions': {
      const conditions: string[] = ['t.pending = 0'];
      const args: (string | number)[] = [];
      if (!bool('include_ignored')) conditions.push('t.ignored = 0');
      if (input['category']) { conditions.push('t.category = ?'); args.push(str('category')); }
      if (input['from'] && input['to']) {
        conditions.push('t.date >= ? AND t.date <= ?'); args.push(str('from'), str('to'));
      } else if (input['month'] && input['year']) {
        const yr = num('year'); const mo = num('month');
        const from = `${yr}-${String(mo).padStart(2, '0')}-01`;
        const lastDay = new Date(yr, mo, 0).getDate();
        const to = `${yr}-${String(mo).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
        conditions.push('t.date >= ? AND t.date <= ?');
        args.push(from, to);
      }
      if (input['search']) {
        conditions.push("(t.name LIKE ? ESCAPE '\\' OR t.display_name LIKE ? ESCAPE '\\')");
        const pat = `%${str('search').replace(/[\\%_]/g, '\\$&')}%`;
        args.push(pat, pat);
      }
      const where = 'WHERE ' + conditions.join(' AND ');
      const limit = input['limit'] ? num('limit') : 50;
      const result = await db.execute({
        sql: `
          SELECT t.id, t.date, COALESCE(t.display_name, t.name) as name, t.amount,
                 t.category, t.manual_category, t.ignored, COALESCE(a.nickname, a.name) as account
          FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id
          ${where} ORDER BY t.date DESC LIMIT ?
        `,
        args: [...args, limit],
      });
      const rows = result.rows as unknown as {
        id: string; date: string; name: string; amount: number;
        category: string; manual_category: string | null; ignored: number; account: string;
      }[];
      if (!rows.length) return 'No transactions found.';
      return rows.map((r) => {
        const sign  = r.amount < 0 ? '+' : '-';
        const flags = (r.manual_category ? '◆' : ' ') + (r.ignored ? '~' : ' ');
        return `${r.date}  ${flags}  ${r.name.slice(0, 36).padEnd(36)}  ${sign}$${Math.abs(Number(r.amount)).toFixed(2).padStart(9)}  ${r.category}  [${r.id}]`;
      }).join('\n');
    }

    case 'export_transactions': {
      const from = str('from'); const to = str('to');
      if (!from || !to) return "Provide 'from' and 'to' (YYYY-MM-DD).";
      const format = str('format', 'csv');
      if (format !== 'csv') return `Unsupported format '${format}' — only 'csv' is implemented.`;

      const filter: Filter = {};
      if (input['category']) filter.categories = [str('category')];
      if (input['account_id']) filter.accounts = [str('account_id')];
      if (input['tag']) filter.tags = [{ name: str('tag'), mode: 'has' }];

      return await exportTransactionsCsv({
        from, to,
        filter: Object.keys(filter).length ? filter : undefined,
        search: optStr('search') ?? undefined,
        includeHidden: bool('include_hidden'),
      });
    }

    case 'preview_balance_import': {
      let p: BalanceImportPreview;
      try { p = await previewBalanceImport(str('csv'), balanceImportOpts(input)); }
      catch (e) { return `Cannot preview import: ${e instanceof Error ? e.message : String(e)}`; }
      const lines = [
        `Balance import preview (no changes made): ${p.totalRows} rows, ${balanceImportSummary(p)}.`,
      ];
      if (p.duplicatesInFile) lines.push(`${p.duplicatesInFile} duplicate account/date rows in file (last wins).`);
      for (const r of p.resolved) lines.push(`  ${r.csvName} -> ${r.accountName} [${r.accountId}]: ${r.rows} rows, ${r.minDate} to ${r.maxDate}`);
      for (const u of p.unmatched) {
        const sug = u.suggestions.length ? ` Did you mean: ${u.suggestions.map((x) => `${x.name} [${x.id}]`).join('; ')}?` : '';
        lines.push(`Unmatched account "${u.name}" (${u.rows} rows).${sug}`);
      }
      for (const a of p.ambiguous) lines.push(`Ambiguous account "${a.name}": ${a.candidates.map((x) => `${x.name} [${x.id}]`).join('; ')}`);
      for (const o of p.overwriteSample) lines.push(`  Overwrite ${o.accountName} ${o.date}: ${fmt(o.oldBalance)} -> ${fmt(o.newBalance)}`);
      for (const w of p.warnings) lines.push(`Warning: ${w}`);
      for (const sk of p.skipped.slice(0, 20)) lines.push(`Skipped [${sk.reason}] ${sk.message}`);
      if (p.skipped.length > 20) lines.push(`... and ${p.skipped.length - 20} more skipped rows.`);
      return lines.join('\n');
    }

    case 'import_balance_history':
      return (await runBalanceImport(input)).text;

    case 'list_accounts': {
      const rows = await getLinkedAccounts();
      if (!rows.length) return 'No accounts connected.';
      return rows.map((a) =>
        // A just-linked institution has no accounts row yet — say so instead of
        // printing a row of placeholder nulls.
        a.awaitingFirstSync
          ? `${a.institution_name ?? 'New institution'} — linked, awaiting first sync`
          : `${a.nickname ?? a.name} (${a.subtype ?? a.type}) ···${a.mask ?? '?'} — ${a.institution_name ?? 'Unknown'}`
            + (a.excluded ? ' · excluded from net worth' : '')
            // Other tools take an account_id and point here for it.
            + `  [${a.id}]`
      ).join('\n');
    }

    case 'get_balances': {
      const b = await getBalances();
      if (!b.accounts.length && !b.excludedAccounts.length) return 'No balance data available. Sync accounts first.';
      return [
        'Assets:',
        ...b.accounts.filter((a) => a.isAsset).map((a) => `  ${a.name}: ${fmt(a.balance)} (${a.subtype ?? a.type})`),
        `  Total assets: ${fmt(b.totalAssets)}`,
        'Liabilities:',
        ...b.accounts.filter((a) => a.isLiability).map((a) => `  ${a.name}: ${fmt(a.balance)}`),
        `  Total liabilities: ${fmt(b.totalLiabilities)}`,
        `Net worth: ${fmt(b.netWorth)}`,
        `Cash (checking/savings): ${fmt(b.cash)}`,
        `Liquid (incl. brokerage): ${fmt(b.liquid)}`,
        ...(b.excludedAccounts.length ? [
          'Excluded (not in net worth):',
          ...b.excludedAccounts.map((a) => `  ${a.name}: ${fmt(a.balance)} (${a.subtype ?? a.type})`),
        ] : []),
      ].join('\n');
    }

    case 'get_financial_health': {
      const h = await getFinancialHealth(
        input['withdrawal_rate'] ? num('withdrawal_rate') : 4,
        input['growth_rate']     ? num('growth_rate')     : 7,
      );
      const fmtM = (n: number) => Number.isFinite(n) && n < 999 ? `${n.toFixed(1)} months` : '∞';
      const hasPretax = h.pretaxMonthly > 0;
      return [
        `Net worth: ${fmt(h.netWorth, 0)}`,
        `Cash runway: ${fmtM(h.cashRunwayMonths)} (${fmt(h.cash, 0)} in checking/savings)`,
        `Liquid runway: ${fmtM(h.liquidRunwayMonths)} (${fmt(h.liquid, 0)} incl. brokerage)`,
        `Avg monthly expenses (${h.basisLabel}): ${fmt(h.avgMonthlyExpenses, 0)}`,
        `Avg monthly income (${h.basisLabel}): ${fmt(h.avgMonthlyIncome, 0)} take-home${hasPretax ? ` · ${fmt(h.grossMonthlyIncome, 0)} gross (incl. ${fmt(h.pretaxMonthly, 0)}/mo pretax)` : ''}`,
        `Avg monthly savings (${h.basisLabel}): ${fmt(h.avgMonthlySavings, 0)} take-home${hasPretax ? ` · ${fmt(h.avgMonthlySavings + h.pretaxMonthly, 0)} gross (incl. pretax)` : ''}`,
        h.savingsRate !== null ? `Savings rate: ${h.savingsRate.toFixed(1)}%${hasPretax ? ` incl. pretax (${((h.avgMonthlySavings / h.grossMonthlyIncome) * 100).toFixed(1)}% take-home only)` : ''}` : null,
        `FIRE number: ${fmt(h.fireNumber, 0)}`,
        `FIRE progress: ${(h.fireProgress * 100).toFixed(1)}%`,
        `Years to FIRE: ${h.yearsToFire === null ? '100+' : h.yearsToFire === 0 ? 'Achieved!' : `~${Math.ceil(h.yearsToFire)}`}${hasPretax ? ' (pretax contributions included in savings rate)' : ''}`,
      ].filter(Boolean).join('\n');
    }

    case 'get_scorecard': {
      const today = new Date();
      const year  = input['year']  ? num('year')  : today.getFullYear();
      const month = input['month'] ? num('month') : today.getMonth() + 1;
      const day   = input['day']   ? num('day')   : today.getDate();
      const windowKind = input['window'] === 'month' ? 'month' as const : 'last30' as const;
      const asOf   = new Date(year, month - 1, day, 12);
      const anchor = windowKind === 'month' ? new Date(year, month - 1, 1, 12) : getPeriodStart('last30', asOf);
      const windows = getDriftWindows(windowKind, anchor, asOf);
      if (!windows) return 'Scorecard is not available for this range.';
      const { current, lastPeriod, lastYear, rolling12 } = windows;
      const rows = await getCategoryDriftData(current, lastPeriod, lastYear, rolling12);
      const label = windowKind === 'last30'
        ? `last 30 days (${formatPeriodLabel('last30', anchor)})`
        : `${year}-${String(month).padStart(2, '0')} through day ${day}`;
      if (!rows.length) return `No expense data for ${label}.`;

      const { over, typical, under, net } = bucketDrift(rows);
      const name = (c: string) => c.length > 24 ? c.slice(0, 23) + '…' : c.padEnd(24);
      const signedFmt = (n: number) => n === 0 ? '—' : fmtSigned(n, 0);
      const line = (r: CategoryDrift, mark: string) => {
        const ratio = ratioLabel(r.current, r.median12m);
        return `  ${name(r.category)} ${fmt(r.current, 0).padStart(9)}  ${signedFmt(r.medianDelta).padStart(8)} vs typical` +
          (ratio ? `  (${ratio})` : '') + ` ${mark}`;
      };
      const overMark = (r: CategoryDrift) =>
        isHighSeverityDrift(r.current, r.median12m) ? '🔴' : '🟡';

      const out: string[] = [`Scorecard — ${label} · vs typical month (${rows[0]?.basisLabel ?? BASIS_LABEL['calendar-12mo']})`];
      if (over.length) {
        out.push('', 'OVER');
        for (const r of over) out.push(line(r, overMark(r)));
      }
      if (under.length) {
        out.push('', 'UNDER');
        for (const r of under) out.push(line(r, '🟢'));
      }
      if (typical.length) {
        out.push('', 'TYPICAL (within normal range)');
        for (const r of typical) {
          out.push(`  ${name(r.category)} ${fmt(r.current, 0).padStart(9)}  ${signedFmt(r.medianDelta).padStart(8)}`);
        }
      }
      out.push('', `NET: ${signedFmt(net)} vs typical month`);
      return out.join('\n');
    }

    case 'get_trends': {
      const rows = await getSpendingTrends(input['months'] ? num('months') : 12, input['category'] ? str('category') : undefined);
      if (!rows.length) return 'No data.';
      const hasCat = Boolean(input['category']);
      const header = hasCat
        ? `Month         ${str('category').padStart(12)}  Expenses      Income        Net`
        : 'Month         Expenses      Income        Net';
      const dataLines = rows.map((r) => hasCat
        ? `${r.label.padEnd(14)}${fmt(r.categoryTotal ?? 0, 0).padStart(12)}  ${fmt(r.expenses, 0).padStart(12)}  ${fmt(r.income, 0).padStart(12)}  ${(r.net >= 0 ? '+' : '') + fmt(r.net, 0)}`
        : `${r.label.padEnd(14)}${fmt(r.expenses, 0).padStart(12)}  ${fmt(r.income, 0).padStart(12)}  ${(r.net >= 0 ? '+' : '') + fmt(r.net, 0)}`
      );
      return [header, '─'.repeat(header.length), ...dataLines].join('\n');
    }

    case 'list_rules': {
      const result = await db.execute(
        `SELECT cr.id, cr.priority, cr.match_type, cr.pattern, cr.category, cr.min_amount, cr.max_amount,
                cr.account_id, COALESCE(a.nickname, a.name) AS account_name
         FROM category_rules cr LEFT JOIN accounts a ON a.id = cr.account_id
         ORDER BY cr.priority DESC, (cr.account_id IS NULL) ASC, cr.id ASC`
      );
      const rules = result.rows as unknown as {
        id: number; priority: number; match_type: string; pattern: string;
        category: string; min_amount: number | null; max_amount: number | null;
        account_id: string | null; account_name: string | null;
      }[];
      if (!rules.length) return 'No rules defined.';
      return rules.map((r) => {
        const amt = r.min_amount != null && r.max_amount != null
          ? ` [$${r.min_amount}–$${r.max_amount}]`
          : r.min_amount != null ? ` [≥$${r.min_amount}]`
          : r.max_amount != null ? ` [≤$${r.max_amount}]` : '';
        const scope = r.account_id ? ` @${r.account_name ?? r.account_id}` : '';
        return `[${r.id}] pri=${r.priority} ${r.match_type.padEnd(5)} "${r.pattern}"${amt} → ${r.category}${scope}`;
      }).join('\n');
    }

    case 'list_name_rules': {
      const result = await db.execute(
        `SELECT nr.id, nr.match_type, nr.pattern, nr.replacement, nr.min_amount, nr.max_amount,
                nr.account_id, COALESCE(a.nickname, a.name) AS account_name
         FROM name_rules nr LEFT JOIN accounts a ON a.id = nr.account_id
         ORDER BY (nr.account_id IS NULL) ASC, nr.id ASC`
      );
      const rules = result.rows as unknown as {
        id: number; match_type: string; pattern: string;
        replacement: string; min_amount: number | null; max_amount: number | null;
        account_id: string | null; account_name: string | null;
      }[];
      if (!rules.length) return 'No name rules defined.';
      return rules.map((r) => {
        const amt = r.min_amount != null && r.max_amount != null
          ? ` [$${r.min_amount}–$${r.max_amount}]`
          : r.min_amount != null ? ` [≥$${r.min_amount}]`
          : r.max_amount != null ? ` [≤$${r.max_amount}]` : '';
        const scope = r.account_id ? ` @${r.account_name ?? r.account_id}` : '';
        return `[${r.id}] ${r.match_type.padEnd(5)} "${r.pattern}"${amt} → "${r.replacement}"${scope}`;
      }).join('\n');
    }

    case 'list_tag_rules': {
      const result = await db.execute(
        `SELECT tr.id, tr.match_type, tr.pattern, t.name AS tag_name, tr.min_amount, tr.max_amount,
                tr.account_id, COALESCE(a.nickname, a.name) AS account_name
         FROM tag_rules tr JOIN tags t ON t.id = tr.tag_id LEFT JOIN accounts a ON a.id = tr.account_id
         ORDER BY tr.priority DESC, (tr.account_id IS NULL) ASC, tr.id ASC`
      );
      const rules = result.rows as unknown as {
        id: number; match_type: string; pattern: string; tag_name: string;
        min_amount: number | null; max_amount: number | null;
        account_id: string | null; account_name: string | null;
      }[];
      if (!rules.length) return 'No tag rules defined.';
      return rules.map((r) => {
        const amt = r.min_amount != null && r.max_amount != null
          ? ` [$${r.min_amount}–$${r.max_amount}]`
          : r.min_amount != null ? ` [≥$${r.min_amount}]`
          : r.max_amount != null ? ` [≤$${r.max_amount}]` : '';
        const scope = r.account_id ? ` @${r.account_name ?? r.account_id}` : '';
        const what = r.match_type === 'all' ? 'all  ' : `${r.match_type.padEnd(5)} "${r.pattern}"`;
        return `[${r.id}] ${what}${amt} → #${r.tag_name}${scope}`;
      }).join('\n');
    }

    case 'list_hidden_categories': {
      const result = await db.execute('SELECT category FROM hidden_categories ORDER BY category');
      const rows = result.rows as unknown as { category: string }[];
      return rows.length ? rows.map((r) => r.category).join('\n') : 'No hidden categories.';
    }

    case 'list_tags': {
      const result = await db.execute(`
        SELECT t.name, COUNT(tt.transaction_id) as count,
          MIN(tx.date) as earliest, MAX(tx.date) as latest
        FROM tags t
        LEFT JOIN transaction_tags tt ON tt.tag_id = t.id
        LEFT JOIN transactions tx ON tx.id = tt.transaction_id
        GROUP BY t.id ORDER BY t.name
      `);
      const rows = result.rows as unknown as { name: string; count: number; earliest: string | null; latest: string | null }[];
      return rows.length
        ? rows.map((r) => `${r.name.padEnd(30)} ${String(r.count).padStart(4)} txn${r.count !== 1 ? 's' : ' '}  ${fmtSpan(r.earliest, r.latest)}`).join('\n')
        : 'No tags defined.';
    }

    case 'tag_summary': {
      const summary = await getTagSummary(str('tag'));
      return [
        `#${str('tag')}`,
        `Income: $${summary.income.toFixed(2)}  Expenses: $${summary.expenses.toFixed(2)}  Net: ${summary.net >= 0 ? '+' : ''}$${summary.net.toFixed(2)}`,
        '',
        'By category:',
        ...(summary.byCategory.length
          ? summary.byCategory.map((c) => `  ${c.category}: $${c.total.toFixed(2)}`)
          : ['  (none)']),
      ].join('\n');
    }

    case 'uncategorized_summary': {
      const limit = input['limit'] ? num('limit') : 30;
      const result = await db.execute({
        sql: `
          SELECT name, COUNT(*) as count FROM transactions
          WHERE category = 'Uncategorized' AND ignored = 0
          GROUP BY name ORDER BY count DESC LIMIT ?
        `,
        args: [limit],
      });
      const rows = result.rows as unknown as { name: string; count: number }[];
      return rows.length
        ? rows.map((r) => `${String(r.count).padStart(4)}x  ${r.name}`).join('\n')
        : 'No uncategorized transactions.';
    }

    case 'get_finance_guide': {
      if (!input['topic']) {
        const topics = getFinanceTopicList();
        return ['Topics:', ...topics.map((t) => `  ${t.topic.padEnd(18)} ${t.title}: ${t.summary}`)].join('\n');
      }
      const section = getFinanceGuide(str('topic') as GuideTopic);
      return Array.isArray(section) ? section.map(formatGuideSection).join('\n\n---\n\n') : formatGuideSection(section);
    }

    case 'get_net_worth_history': {
      const granularity = (input['granularity'] ?? 'month') as NetWorthGranularity;
      const rows = await getNetWorthHistory(granularity);
      if (!rows.length) return 'No balance history available. Sync accounts first.';
      const header = `${'Period'.padEnd(12)}  ${'Assets'.padStart(14)}  ${'Liabilities'.padStart(14)}  ${'Net Worth'.padStart(14)}`;
      const divider = '─'.repeat(header.length);
      const lines = rows.map((r) =>
        `${r.period.padEnd(12)}  ${fmt(r.assets, 0).padStart(14)}  ${fmt(r.liabilities, 0).padStart(14)}  ${fmt(r.net_worth, 0).padStart(14)}`
      );
      return [header, divider, ...lines].join('\n');
    }

    // ── Calculator tools ──────────────────────────────────────────────────────

    case 'calculate_tvm': {
      const tvmInput = {
        pv:   input['pv']   !== undefined ? num('pv')   : undefined,
        fv:   input['fv']   !== undefined ? num('fv')   : undefined,
        pmt:  input['pmt']  !== undefined ? num('pmt')  : undefined,
        n:    input['n']    !== undefined ? num('n')    : undefined,
        rate: input['rate'] !== undefined ? num('rate') : undefined,
      };
      try {
        const r = solveTVM(tvmInput);
        const fmtVal = (v: number | undefined) => v === undefined ? '?' : v % 1 === 0 ? v.toString() : v.toFixed(6);
        const pctRate = r.rate !== undefined ? `${(r.rate * 100).toFixed(4)}%/period` : '?';
        return [
          `TVM Result — solved for: ${r.solved.toUpperCase()} = ${fmtVal(r.value)}`,
          `  PV:   ${fmtVal(r.pv)}`,
          `  FV:   ${fmtVal(r.fv)}`,
          `  PMT:  ${fmtVal(r.pmt)}`,
          `  N:    ${fmtVal(r.n)}`,
          `  Rate: ${pctRate}`,
        ].join('\n');
      } catch (e) {
        return `Error: ${(e as Error).message}`;
      }
    }

    // ── Write tools ───────────────────────────────────────────────────────────

    case 'edit_transaction': {
      const txName = await requireTransactionName(str('id'));
      if (txName === null) return noWrite(`No transaction with id ${str('id')}.`);
      await setTransactionCategory(str('id'), str('category'));
      return `Set "${txName}" → ${str('category')} (pinned)`;
    }

    case 'set_transaction_date': {
      const txResult = await db.execute({ sql: 'SELECT name, date FROM transactions WHERE id = ?', args: [str('id')] });
      const tx = txResult.rows[0] as unknown as { name: string; date: string } | undefined;
      if (!tx) return noWrite(`No transaction with id ${str('id')}.`);
      const date = str('date');
      // Reject anything SQLite's date functions would silently treat as NULL —
      // a bad date here would quietly drop the row out of every range query.
      // setTransactionDate enforces this too; the early return gives the agent
      // a friendly message instead of a thrown error.
      if (!isValidIsoDate(date)) {
        return noWrite(`"${date}" is not a valid date. Use YYYY-MM-DD.`);
      }
      await setTransactionDate(str('id'), date);
      return `Reattributed "${tx.name}" from ${tx.date} → ${date} (posting date preserved)`;
    }

    case 'clear_transaction_date': {
      const txResult = await db.execute({ sql: 'SELECT name, original_date FROM transactions WHERE id = ?', args: [str('id')] });
      const tx = txResult.rows[0] as unknown as { name: string; original_date: string | null } | undefined;
      if (!tx) return noWrite(`No transaction with id ${str('id')}.`);
      if (!tx.original_date) return noWrite(`"${tx.name}" has no date override.`);
      await clearTransactionDate(str('id'));
      return `Restored "${tx.name}" to its posting date ${tx.original_date}`;
    }

    case 'clear_edit': {
      const txName = await requireTransactionName(str('id'));
      if (txName === null) return noWrite(`No transaction with id ${str('id')}.`);
      await clearTransactionOverride(str('id'));
      const revertedResult = await db.execute({ sql: 'SELECT category FROM transactions WHERE id = ?', args: [str('id')] });
      const reverted = (revertedResult.rows[0] as unknown as { category: string }).category;
      return `Cleared override on "${txName}" — reverted to ${reverted}`;
    }

    case 'ignore_transaction': {
      const txName = await requireTransactionName(str('id'));
      if (txName === null) return noWrite(`No transaction with id ${str('id')}.`);
      await setTransactionIgnored(str('id'), bool('ignore'));
      return `"${txName}" ${bool('ignore') ? 'ignored' : 'un-ignored'}`;
    }

    case 'add_transaction': {
      // Strict parse: num() would turn "", null, true, [] into 0 and "abc" into NaN.
      const rawAmount = input['amount'];
      let amount: number;
      if (typeof rawAmount === 'number') {
        amount = rawAmount;
      } else if (typeof rawAmount === 'string' && /^-?\d+(\.\d+)?$/.test(rawAmount.trim())) {
        amount = Number(rawAmount.trim());
      } else {
        return noWrite('Error: amount must be a number (e.g. 12.34) or a plain decimal string.');
      }
      try {
        const id = await addTransaction({
          accountId: str('account_id'),
          date: str('date'),
          name: str('name'),
          amount,
          category: str('category'),
          merchantName: optStr('merchant_name') ?? undefined,
        });
        return `Added "${str('name')}" ${normalizeAmount(amount)} on ${str('date')} → ${str('category')} [id: ${id}]`;
      } catch (e) {
        return noWrite(`Error: ${(e as Error).message}`);
      }
    }

    case 'add_rule': {
      if (str('match_type') === 'regex') validateRegex(str('pattern'));
      await db.execute({
        sql: 'INSERT INTO category_rules (priority, match_type, pattern, category, min_amount, max_amount, account_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        args: [input['priority'] ? num('priority') : 10, str('match_type'), str('pattern'), str('category'), opt('min_amount'), opt('max_amount'), optStr('account_id')],
      });
      const count = await applyCategoriesToAll();
      return `Rule added: "${str('pattern')}" → ${str('category')}\nRecategorized ${count} transactions.`;
    }

    case 'delete_rule': {
      const ruleResult = await db.execute({ sql: 'SELECT pattern, category FROM category_rules WHERE id = ?', args: [num('id')] });
      const rule = ruleResult.rows[0] as unknown as { pattern: string; category: string } | undefined;
      if (!rule) return noWrite(`No rule with id ${num('id')}.`);
      // deleteCategoryRule deletes the row AND re-evaluates affected transactions
      // (reverting orphans to Uncategorized / a lower-priority rule), matching the
      // TUI/GUI. Raw DELETE here would leave stale categorizations behind.
      const count = await deleteCategoryRule(num('id'));
      return `Deleted rule: "${rule.pattern}" → ${rule.category}\nRecategorized ${count} transactions.`;
    }

    case 'add_name_rule': {
      if (str('match_type') === 'regex') validateRegex(str('pattern'));
      await db.execute({
        sql: 'INSERT INTO name_rules (match_type, pattern, replacement, min_amount, max_amount, account_id) VALUES (?, ?, ?, ?, ?, ?)',
        args: [str('match_type'), str('pattern'), str('replacement'), opt('min_amount'), opt('max_amount'), optStr('account_id')],
      });
      const count = await rebuildDisplayNames();
      return `Name rule added: "${str('pattern')}" → "${str('replacement')}"\nUpdated ${count} transactions.`;
    }

    case 'delete_name_rule': {
      const ruleResult = await db.execute({ sql: 'SELECT pattern, replacement FROM name_rules WHERE id = ?', args: [num('id')] });
      const rule = ruleResult.rows[0] as unknown as { pattern: string; replacement: string } | undefined;
      if (!rule) return noWrite(`No name rule with id ${num('id')}.`);
      await db.execute({ sql: 'DELETE FROM name_rules WHERE id = ?', args: [num('id')] });
      return `Deleted name rule: "${rule.pattern}" → "${rule.replacement}"`;
    }

    case 'tag_transaction': {
      const txName = await requireTransactionName(str('id'));
      if (txName === null) return noWrite(`No transaction with id ${str('id')}.`);
      if (bool('add')) {
        const tagId = await getOrCreateTag(str('tag'));
        await addTagToTransaction(str('id'), tagId);
        return `Tagged "${txName}" with #${str('tag')}`;
      } else {
        const tagRowResult = await db.execute({ sql: 'SELECT id FROM tags WHERE name = ?', args: [str('tag')] });
        const tagRow = tagRowResult.rows[0] as unknown as { id: number } | undefined;
        if (tagRow) await removeTagFromTransaction(str('id'), tagRow.id);
        return `Removed #${str('tag')} from "${txName}"`;
      }
    }

    case 'add_tag_rule': {
      const matchType = str('match_type') as TagMatchType;
      const pattern = matchType === 'all' ? '' : str('pattern');
      // An empty substring matches every name, so a missing pattern would
      // silently behave like match_type "all".
      if (matchType !== 'all' && !pattern.trim()) return noWrite('Error: pattern is required unless match_type is "all".');
      if (!str('tag').trim()) return noWrite('Error: tag is required.');
      // Validated before getOrCreateTag so a bad regex does not leave a new, unused tag behind.
      if (matchType === 'regex') validateRegex(pattern);
      const tagId = await getOrCreateTag(str('tag'));
      const count = await saveTagRule({
        matchType, pattern, tagId,
        minAmount: opt('min_amount'), maxAmount: opt('max_amount'), accountId: optStr('account_id'),
      });
      return `Tag rule saved: ${matchType === 'all' ? 'all transactions' : `"${pattern}"`} → #${str('tag')}\nTagged ${count} transactions.`;
    }

    case 'delete_tag_rule': {
      const ruleResult = await db.execute({
        sql: 'SELECT tr.match_type, tr.pattern, t.name AS tag_name FROM tag_rules tr JOIN tags t ON t.id = tr.tag_id WHERE tr.id = ?',
        args: [num('id')],
      });
      const rule = ruleResult.rows[0] as unknown as { match_type: string; pattern: string; tag_name: string } | undefined;
      if (!rule) return noWrite(`No tag rule with id ${num('id')}.`);
      await deleteTagRule(num('id'));
      return `Deleted tag rule: ${rule.match_type === 'all' ? 'all transactions' : `"${rule.pattern}"`} → #${rule.tag_name}\nTags it already applied were left in place.`;
    }

    case 'toggle_hidden_category': {
      if (bool('hide')) {
        await db.execute({ sql: 'INSERT OR IGNORE INTO hidden_categories (category) VALUES (?)', args: [str('category')] });
        return `"${str('category')}" is now hidden from totals.`;
      } else {
        await db.execute({ sql: 'DELETE FROM hidden_categories WHERE category = ?', args: [str('category')] });
        return `"${str('category')}" is now visible.`;
      }
    }

    case 'sync': {
      const results = await syncAll();
      const total = results.reduce((s, r) => s + r.added, 0);
      // Debounced, failed, or empty syncs change nothing a refresh would show.
      if (!results.some((r) => !r.skipped && !r.error && r.added + r.modified + r.removed + r.dupes > 0)) fx.noWrite = true;
      return results.map((r) => r.error
        ? `${r.itemId}: FAILED — ${r.error}`
        : `${r.itemId}: +${r.added} added, ${r.modified} modified, ${r.removed} removed`).join('\n')
        + `\n\nTotal new transactions: ${total}`;
    }

    case 'get_screen': {
      const screenPath = join(DATA_DIR, 'screen.txt');
      try {
        return readFileSync(screenPath, 'utf-8');
      } catch {
        return 'Screen not available — TUI may not be running.';
      }
    }

    case 'show_canvas': {
      const specStr = str('spec');
      const spec = JSON.parse(specStr) as CanvasSpec;
      // History stores the unresolved spec (binding + its original stale default) —
      // bindings are re-resolved against live data on every load, never baked in.
      const entry = appendHistory({ title: spec.title ?? 'Untitled', prompt: str('prompt'), spec });
      await resolveAndWriteCanvasSpec(spec, entry.id);
      return `Canvas "${entry.title}" rendered on screen 9 (id: ${entry.id}).`;
    }

    case 'list_canvases': {
      const results = searchHistory(str('search') || undefined);
      if (!results.length) return 'No canvases found.';
      return results.map((e) =>
        `${e.id}  ${e.title}\n  prompt: ${e.prompt}\n  created: ${e.createdAt.slice(0, 10)}`
      ).join('\n\n');
    }

    case 'load_canvas': {
      const entry = getHistoryEntry(str('id'));
      if (!entry) return noWrite(`No canvas found with id "${str('id')}".`);
      // entry.spec is the unresolved spec from history — resolve fresh on every
      // reopen rather than trusting a previously-resolved snapshot.
      await resolveAndWriteCanvasSpec(entry.spec, entry.id);
      return `Canvas "${entry.title}" loaded on screen 9.`;
    }

    case 'delete_canvas': {
      const deleted = deleteHistoryEntry(str('id'));
      return deleted ? `Canvas deleted.` : noWrite(`No canvas found with id "${str('id')}".`);
    }

    default:
      return `Unknown tool: ${name}`;
  }
}

async function runBalanceImport(input: Record<string, unknown>): Promise<{ text: string; wrote: boolean }> {
  try {
    const r = await commitBalanceImport(typeof input.csv === 'string' ? input.csv : '', balanceImportOpts(input));
    return {
      text: `Imported balance history: ${r.inserted} new, ${r.overwritten} overwritten, ${r.skipped} skipped, across ${r.accountsTouched} account${r.accountsTouched === 1 ? '' : 's'}.`,
      wrote: r.inserted + r.overwritten > 0,
    };
  } catch (e) {
    return { text: `Import failed, nothing was written: ${e instanceof Error ? e.message : String(e)}`, wrote: false };
  }
}

/**
 * Like executeTool, but also reports whether the write tool succeeded, so
 * callers (MCP afterWrite) can skip refresh hooks after a failed write or one
 * whose target was not found (see ToolEffect; some harmless no-ops still fire). Fires notifyChange itself only when data changed.
 */
export async function executeToolWithEffect(name: string, input: Record<string, unknown>): Promise<{ text: string; wrote: boolean }> {
  if (name === 'import_balance_history') {
    // commitBalanceImport already notifies when it writes; no generic notify.
    return runBalanceImport(input);
  }
  const fx: ToolEffect = {};
  const text = await executeToolImpl(name, input, fx);
  const wrote = WRITE_TOOLS.has(name) && !fx.noWrite;
  if (wrote) notifyChange();
  return { text, wrote };
}

export async function executeTool(name: string, input: Record<string, unknown>): Promise<string> {
  return (await executeToolWithEffect(name, input)).text;
}
