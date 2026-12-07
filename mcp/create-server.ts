import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { executeToolWithEffect } from '../core/tools.js';
import { buildCanvasContextSections } from '../core/canvas-history.js';

export function createMcpServer(opts: { afterWrite?: () => void } = {}): McpServer {
  async function run(name: string, input: Record<string, unknown>) {
    const { text, wrote } = await executeToolWithEffect(name, input);
    if (opts.afterWrite && wrote) opts.afterWrite();
    return { content: [{ type: 'text' as const, text }] };
  }
  const server = new McpServer({ name: 'fungible', version: '1.0.0' });

  // ── spending_summary ────────────────────────────────────────────────────────

  server.tool(
    'spending_summary',
    'Get income, expenses, net, and spending by category. Provide either (year + month) for a specific month, or (from + to) for an arbitrary date range.',
    {
      year:  z.number().int().optional().describe('4-digit year, e.g. 2026'),
      month: z.number().int().min(1).max(12).optional().describe('Month number 1–12'),
      from:  z.string().optional().describe('Start date YYYY-MM-DD (use with to)'),
      to:    z.string().optional().describe('End date YYYY-MM-DD (use with from)'),
    },
    (input) => run('spending_summary', input),
  );

  // ── merchant_summary ────────────────────────────────────────────────────────

  server.tool(
    'merchant_summary',
    'Get top merchants for a category in a date range, with total amount, transaction count, and share of category spend.',
    {
      category:   z.string().describe('Category name, e.g. "Food & Drink"'),
      year:       z.number().int().optional().describe('4-digit year (use with month)'),
      month:      z.number().int().min(1).max(12).optional().describe('Month 1–12 (use with year)'),
      from:       z.string().optional().describe('Start date YYYY-MM-DD (use with to)'),
      to:         z.string().optional().describe('End date YYYY-MM-DD (use with from)'),
      account_id: z.string().optional().describe('Filter to a specific account ID'),
    },
    (input) => run('merchant_summary', input),
  );

  // ── list_transactions ───────────────────────────────────────────────────────

  server.tool(
    'list_transactions',
    'List transactions with optional filters. Returns date, name, amount, category, account. Ignored transactions are marked.',
    {
      category:        z.string().optional().describe('Filter by category name'),
      month:           z.number().int().min(1).max(12).optional().describe('Month 1–12 (use with year)'),
      year:            z.number().int().optional().describe('4-digit year (use with month)'),
      from:            z.string().optional().describe('Start date YYYY-MM-DD (use with to)'),
      to:              z.string().optional().describe('End date YYYY-MM-DD (use with from)'),
      search:          z.string().optional().describe('Search within name or display name'),
      include_ignored: z.boolean().default(false).describe('Include ignored transactions (default false)'),
      limit:           z.number().int().min(1).max(500).default(50).describe('Max results (default 50)'),
    },
    (input) => run('list_transactions', input),
  );

  // ── export_transactions ─────────────────────────────────────────────────────

  server.tool(
    'export_transactions',
    'Export transactions as CSV text for a date range, with optional filters. Hidden categories are excluded unless include_hidden is set. Only "csv" is implemented.',
    {
      from:           z.string().describe('Start date YYYY-MM-DD'),
      to:             z.string().describe('End date YYYY-MM-DD'),
      format:         z.enum(['csv']).default('csv').describe("Export format (only 'csv' is implemented)"),
      category:       z.string().optional().describe('Filter by category name'),
      account_id:     z.string().optional().describe('Filter to a specific account ID'),
      tag:            z.string().optional().describe('Filter to transactions carrying this tag'),
      search:         z.string().optional().describe('Search within transaction name/display name/amount/date'),
      include_hidden: z.boolean().default(false).describe('Include hidden categories (default false)'),
    },
    (input) => run('export_transactions', input),
  );

  // ── preview_balance_import / import_balance_history ─────────────────────────

  const balanceImportShape = {
    csv:         z.string().describe('Inline CSV text with header row: date,account,balance (ISO YYYY-MM-DD dates)'),
    account_map: z.record(z.string(), z.string().nullable()).optional().describe('Overrides: CSV account name -> account id (from list_accounts), or null to skip those rows'),
    today:       z.string().optional().describe('Optional YYYY-MM-DD treated as today; rows after it are skipped'),
  };

  server.tool(
    'preview_balance_import',
    "Dry-run a balance-history CSV import (no writes). Accounts are matched by name or nickname and never created; only history older than an account's current balance is importable. Credit and loan balances are the amount owed, positive. Preview first and ask the user about unmatched names before importing.",
    balanceImportShape,
    (input) => run('preview_balance_import', input),
  );

  server.tool(
    'import_balance_history',
    "Import balance history from inline CSV (header: date,account,balance) into existing accounts in one atomic write. Existing balances on the same account and date are overwritten. Credit and loan balances are the amount owed, positive. Run preview_balance_import first.",
    balanceImportShape,
    (input) => run('import_balance_history', input),
  );

  // ── edit_transaction ────────────────────────────────────────────────────────

  server.tool(
    'edit_transaction',
    'Manually set the category for a specific transaction (pins it — survives syncs). Use list_transactions to get the ID.',
    {
      id:       z.string().describe('Transaction ID from list_transactions'),
      category: z.string().describe('Category to assign'),
    },
    (input) => run('edit_transaction', input),
  );

  // ── set_transaction_date ────────────────────────────────────────────────────

  server.tool(
    'set_transaction_date',
    'Reattribute a transaction to the period it belongs to (e.g. a paycheck that posted on the 1st but was earned the prior month, or a check cashed months after it was written). The bank\'s posting date is preserved and the change survives re-syncs.',
    {
      id:   z.string().describe('Transaction ID from list_transactions'),
      date: z.string().describe('Date to attribute the transaction to, YYYY-MM-DD'),
    },
    (input) => run('set_transaction_date', input),
  );

  // ── clear_transaction_date ──────────────────────────────────────────────────

  server.tool(
    'clear_transaction_date',
    'Undo a date reattribution, restoring the bank\'s original posting date.',
    {
      id: z.string().describe('Transaction ID from list_transactions'),
    },
    (input) => run('clear_transaction_date', input),
  );

  // ── clear_edit ──────────────────────────────────────────────────────────────

  server.tool(
    'clear_edit',
    'Remove a manual category override from a transaction, reverting it to rule-based categorization.',
    {
      id: z.string().describe('Transaction ID from list_transactions'),
    },
    (input) => run('clear_edit', input),
  );

  // ── ignore_transaction ──────────────────────────────────────────────────────

  server.tool(
    'ignore_transaction',
    'Toggle the ignored flag on a transaction. Ignored transactions are hidden from totals and charts.',
    {
      id:     z.string().describe('Transaction ID from list_transactions'),
      ignore: z.boolean().describe('true to ignore, false to un-ignore'),
    },
    (input) => run('ignore_transaction', input),
  );

  // ── add_transaction ─────────────────────────────────────────────────────────

  server.tool(
    'add_transaction',
    'Hand-enter a transaction Plaid never reported — a genuine gap in the bank sync, not something this app lost. Use list_accounts to get the account ID.',
    {
      account_id:    z.string().describe('Account ID to add the transaction to (from list_accounts)'),
      date:          z.string().describe('Transaction date, YYYY-MM-DD'),
      name:          z.string().describe('Transaction name/description'),
      amount:        z.number().describe('Signed amount: positive for an outflow/expense, negative for an inflow/income'),
      category:      z.string().describe('Category to assign'),
      merchant_name: z.string().optional().describe('Merchant name, if different from the transaction name'),
    },
    (input) => run('add_transaction', input),
  );

  // ── list_rules ──────────────────────────────────────────────────────────────

  server.tool(
    'list_rules',
    'List all category rules.',
    {},
    () => run('list_rules', {}),
  );

  // ── add_rule ────────────────────────────────────────────────────────────────

  server.tool(
    'add_rule',
    'Add a category rule and immediately apply it to all non-manually-categorized transactions.',
    {
      pattern:    z.string().describe('Text to match against transaction name'),
      match_type: z.enum(['name', 'regex']).describe('"name" for substring match, "regex" for regex'),
      category:   z.string().describe('Category to assign, e.g. "Food & Drink"'),
      priority:   z.number().int().default(10).describe('Higher priority rules run first (default 10)'),
      min_amount: z.number().optional().describe('Minimum transaction amount (optional)'),
      max_amount: z.number().optional().describe('Maximum transaction amount (optional)'),
      account_id: z.string().optional().describe('Scope the rule to a single account ID (from list_accounts); omit for a global rule'),
    },
    (input) => run('add_rule', input),
  );

  // ── delete_rule ─────────────────────────────────────────────────────────────

  server.tool(
    'delete_rule',
    'Delete a category rule by ID. Use list_rules to find the ID.',
    {
      id: z.number().int().describe('Rule ID from list_rules'),
    },
    (input) => run('delete_rule', input),
  );

  // ── list_name_rules ─────────────────────────────────────────────────────────

  server.tool(
    'list_name_rules',
    'List all name rules (rules that rename transaction display names).',
    {},
    () => run('list_name_rules', {}),
  );

  // ── add_name_rule ───────────────────────────────────────────────────────────

  server.tool(
    'add_name_rule',
    'Add a name rule that renames how transactions are displayed (does not affect rule matching).',
    {
      pattern:     z.string().describe('Text or regex to match against transaction name'),
      match_type:  z.enum(['name', 'regex']).describe('"name" for substring match, "regex" for regex'),
      replacement: z.string().describe('Display name to show instead'),
      min_amount:  z.number().optional().describe('Minimum transaction amount (optional)'),
      max_amount:  z.number().optional().describe('Maximum transaction amount (optional)'),
      account_id:  z.string().optional().describe('Scope the rule to a single account ID (from list_accounts); omit for a global rule'),
    },
    (input) => run('add_name_rule', input),
  );

  // ── delete_name_rule ────────────────────────────────────────────────────────

  server.tool(
    'delete_name_rule',
    'Delete a name rule by ID. Use list_name_rules to find the ID.',
    {
      id: z.number().int().describe('Name rule ID from list_name_rules'),
    },
    (input) => run('delete_name_rule', input),
  );

  // ── list_hidden_categories ──────────────────────────────────────────────────

  server.tool(
    'list_hidden_categories',
    'List categories hidden from totals and charts (e.g. Transfer, Loan Payment).',
    {},
    () => run('list_hidden_categories', {}),
  );

  // ── toggle_hidden_category ──────────────────────────────────────────────────

  server.tool(
    'toggle_hidden_category',
    'Add or remove a category from the hidden list. Hidden categories are excluded from expense totals and charts.',
    {
      category: z.string().describe('Category name, e.g. "Transfer"'),
      hide:     z.boolean().describe('true to hide, false to unhide'),
    },
    (input) => run('toggle_hidden_category', input),
  );

  // ── list_accounts ───────────────────────────────────────────────────────────

  server.tool(
    'list_accounts',
    'List all connected bank accounts with their account IDs.',
    {},
    () => run('list_accounts', {}),
  );

  // ── sync ────────────────────────────────────────────────────────────────────

  server.tool(
    'sync',
    'Sync latest transactions for all linked accounts (Plaid and Google Sheets). Transactions whose rows were removed from a sheet are deleted.',
    {},
    () => run('sync', {}),
  );

  // ── uncategorized_summary ───────────────────────────────────────────────────

  server.tool(
    'uncategorized_summary',
    'Show the most common uncategorized transaction names to help write new rules.',
    {
      limit: z.number().int().min(1).max(100).default(30),
    },
    (input) => run('uncategorized_summary', input),
  );

  // ── list_tags ───────────────────────────────────────────────────────────────

  server.tool(
    'list_tags',
    'List all tags with transaction counts.',
    {},
    () => run('list_tags', {}),
  );

  // ── tag_summary ─────────────────────────────────────────────────────────────

  server.tool(
    'tag_summary',
    'Get income, expenses, net, and spending by category for all transactions tagged with a given tag.',
    {
      tag: z.string().describe('Tag name'),
    },
    (input) => run('tag_summary', input),
  );

  // ── tag_transaction ─────────────────────────────────────────────────────────

  server.tool(
    'tag_transaction',
    'Add or remove a tag on a transaction. Creates the tag if it does not exist.',
    {
      id:  z.string().describe('Transaction ID from list_transactions'),
      tag: z.string().describe('Tag name'),
      add: z.boolean().describe('true to add the tag, false to remove it'),
    },
    (input) => run('tag_transaction', input),
  );

  // ── list_tag_rules ──────────────────────────────────────────────────────────

  server.tool(
    'list_tag_rules',
    'List all tag rules with their IDs, patterns, tags and account scope.',
    {},
    () => run('list_tag_rules', {}),
  );

  // ── add_tag_rule ────────────────────────────────────────────────────────────

  server.tool(
    'add_tag_rule',
    'Add a tag rule and apply it to all transactions now and on future imports. Tags removed by hand stay removed. Creates the tag if it does not exist.',
    {
      match_type: z.enum(['name', 'regex', 'all']).describe('"name" for substring match, "regex" for regex, "all" to tag every transaction in scope'),
      pattern:    z.string().optional().describe('Text or regex matched against the transaction name and merchant name (required unless match_type is "all")'),
      tag:        z.string().describe('Tag name'),
      min_amount: z.number().optional().describe('Minimum transaction amount (optional)'),
      max_amount: z.number().optional().describe('Maximum transaction amount (optional)'),
      account_id: z.string().optional().describe('Scope the rule to a single account ID (from list_accounts); omit for a global rule'),
    },
    (input) => run('add_tag_rule', input),
  );

  // ── delete_tag_rule ─────────────────────────────────────────────────────────

  server.tool(
    'delete_tag_rule',
    'Delete a tag rule by ID. Tags it already applied stay in place. Use list_tag_rules to find the ID.',
    {
      id: z.number().int().describe('Tag rule ID from list_tag_rules'),
    },
    (input) => run('delete_tag_rule', input),
  );

  // ── get_balances ────────────────────────────────────────────────────────────

  server.tool(
    'get_balances',
    'Get current balances for all accounts, plus net worth, total cash (depository), and total liquid (depository + brokerage) amounts.',
    {},
    () => run('get_balances', {}),
  );

  // ── get_financial_health ────────────────────────────────────────────────────

  server.tool(
    'get_financial_health',
    'Get financial health metrics: cash and liquid runway, FIRE number and progress, estimated years to retirement.',
    {
      withdrawal_rate: z.number().min(0.5).max(10).default(4).describe('Safe withdrawal rate % (default 4)'),
      growth_rate:     z.number().min(0).max(20).default(7).describe('Expected annual growth rate % (default 7)'),
    },
    (input) => run('get_financial_health', input),
  );

  // ── get_scorecard ───────────────────────────────────────────────────────────

  server.tool(
    'get_scorecard',
    'Spending scorecard: which categories are significantly over/under the typical month (12-month median baseline), with a net verdict. Defaults to the trailing 30 days.',
    {
      window: z.enum(['last30', 'month']).optional().describe("Comparison window: 'last30' = trailing 30 days ending on the given date (default), 'month' = calendar month-to-date"),
      year:  z.number().int().optional().describe('4-digit year (default: current year)'),
      month: z.number().int().min(1).max(12).optional().describe('Month 1–12 (default: current month)'),
      day:   z.number().int().min(1).max(31).optional().describe('Day the window ends on / compares through (default: today)'),
    },
    (input) => run('get_scorecard', input),
  );

  // ── get_trends ──────────────────────────────────────────────────────────────

  server.tool(
    'get_trends',
    'Get month-by-month spending trends for the last N months. Optionally filter to a specific category.',
    {
      months:   z.number().int().min(1).max(60).default(12).describe('Number of months to look back (default 12)'),
      category: z.string().optional().describe('Category name to track (optional; omit for overall)'),
    },
    (input) => run('get_trends', input),
  );

  // ── get_finance_guide ───────────────────────────────────────────────────────

  server.tool(
    'get_finance_guide',
    'Get opinionated personal finance guidance. Call without a topic for an overview of all topics; call with a topic for detailed advice on that area.',
    {
      topic: z.enum([
        'priorities', 'emergency-fund', 'debt', 'employer-match',
        'hsa', 'ira', '401k', 'investing', 'budgeting', 'fire',
        'housing', 'car', 'insurance',
      ]).optional().describe('Specific topic (omit for topic list overview)'),
    },
    (input) => run('get_finance_guide', input),
  );

  // ── get_net_worth_history ───────────────────────────────────────────────────

  server.tool(
    'get_net_worth_history',
    'Net worth over time grouped by day, week, month, quarter, or year.',
    {
      granularity: z.enum(['day', 'week', 'month', 'quarter', 'year']).default('month').describe('Time grouping (default: month)'),
    },
    (input) => run('get_net_worth_history', input),
  );

  // ── get_screen ──────────────────────────────────────────────────────────────

  server.tool(
    'get_screen',
    'Return the current text content of the TUI exactly as the user sees it.',
    {},
    () => run('get_screen', {}),
  );

  // ── show_canvas ─────────────────────────────────────────────────────────────

  server.tool(
    'show_canvas',
    'Render a CanvasSpec in the app\'s Canvas screen (screen 9) and save it to history. The TUI auto-navigates to canvas. Always pass the original user prompt so the canvas is findable later.',
    {
      spec:   z.string().describe('JSON-encoded CanvasSpec (title + elements array)'),
      prompt: z.string().describe('The original user question that generated this canvas'),
    },
    (input) => run('show_canvas', input),
  );

  server.tool(
    'list_canvases',
    'List previously generated canvases from history. Optionally filter by title or prompt text.',
    {
      search: z.string().optional().describe('Filter by title or prompt (optional)'),
    },
    (input) => run('list_canvases', input),
  );

  server.tool(
    'load_canvas',
    'Load a previously generated canvas from history and display it on screen 9.',
    {
      id: z.string().describe('Canvas history ID from list_canvases'),
    },
    (input) => run('load_canvas', input),
  );

  server.tool(
    'delete_canvas',
    'Delete a canvas from history by ID.',
    {
      id: z.string().describe('Canvas history ID from list_canvases'),
    },
    (input) => run('delete_canvas', input),
  );

  // ── generate_canvas ─────────────────────────────────────────────────────────

  server.tool(
    'generate_canvas',
    'Returns financial context, prior canvases on similar topics, and the render_canvas tool schema. Use the returned context to produce a CanvasSpec — building on an existing canvas if one covers the same type of problem.',
    {
      prompt: z.string().describe('Natural language question or scenario, e.g. "how long to pay off my mortgage?" or "what if I save $500 more per month?"'),
    },
    async ({ prompt }) => {
      const sections = await buildCanvasContextSections(prompt);
      const text = [
        ...sections,
        `Now generate the CanvasSpec JSON by calling render_canvas.`,
      ].filter(Boolean).join('\n\n');
      return { content: [{ type: 'text' as const, text }] };
    },
  );

  // ── calculate_tvm ───────────────────────────────────────────────────────────

  server.tool(
    'calculate_tvm',
    'Time Value of Money solver. Provide any 4 of the 5 variables (pv, fv, pmt, n, rate) and it solves for the missing one. Rate is the periodic rate in decimal (e.g. 0.005 for 0.5%/mo). Sign convention: outflows negative, inflows positive.',
    {
      pv:   z.number().optional().describe('Present value — positive if cash received, negative if paid out'),
      fv:   z.number().optional().describe('Future value — positive if cash received, negative if paid out'),
      pmt:  z.number().optional().describe('Periodic payment — negative if paying, positive if receiving'),
      n:    z.number().optional().describe('Number of periods'),
      rate: z.number().optional().describe('Rate per period in decimal (e.g. 0.005 = 0.5%/period)'),
    },
    (input) => run('calculate_tvm', input),
  );

  return server;
}
