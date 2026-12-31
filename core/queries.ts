import { db } from './db.js';
import { buildFilterClause, buildFilterConditions, type Filter } from './filters.js';
import { BASIS_LABEL, type MetricBasis, parseSearchDate, isSearchDateAnyYear, type ParsedSearchDate } from './dateUtils.js';
import { LIQUID_SUBTYPES, RETIREMENT_SUBTYPES, inClause } from './account-class.js';

type CategorySummary = { category: string; total: number };
export type MonthlySummary  = { income: number; expenses: number; net: number; byCategory: CategorySummary[] };
export type RecentTransaction = { id: string; date: string; name: string; merchant_name: string | null; amount: number; category: string };

export type MerchantSummaryRow = {
  merchant: string;
  total: number;
  count: number;
  pct: number;
};

// The catch-all category. Unlike a real category, it legitimately mixes income
// (e.g. an un-ruled paycheck) with spending, so we never net the two together —
// see summarizeBuckets.
export const UNCATEGORIZED = 'Uncategorized';

/**
 * Turn per-category {outflow, inflow} buckets into an income/expense/byCategory
 * summary. Real categories are NETTED (a refund reduces that category's spending);
 * `Uncategorized` is SPLIT by flow (its outflows are spending, its inflows income)
 * so a paycheck landing there can't erase the uncategorized spending total.
 */
function summarizeBuckets(rows: { category: string; outflow: number; inflow: number }[]): MonthlySummary {
  let income = 0, expenses = 0;
  const byCategory: CategorySummary[] = [];
  for (const r of rows) {
    const outflow = Number(r.outflow), inflow = Number(r.inflow);
    if (r.category === UNCATEGORIZED) {
      if (outflow > 0) { expenses += outflow; byCategory.push({ category: r.category, total: outflow }); }
      income += inflow;
    } else {
      const net = outflow - inflow;
      if (net > 0) { expenses += net; byCategory.push({ category: r.category, total: net }); }
      else income += -net;
    }
  }
  byCategory.sort((a, b) => b.total - a.total);
  return { income, expenses, net: income - expenses, byCategory };
}

/** The transactions the trailing-12mo averages are built from. */
const AVERAGED_TXNS_SQL = `pending = 0 AND ignored = 0
        AND category NOT IN (SELECT category FROM hidden_categories)
        AND category != 'Transfer'`;

/**
 * Months of transaction data behind `asOfExpr`: whole calendar months from the
 * earliest averaged transaction through asOf (inclusive), plus leftover days /
 * (365/12). 1 Jan..31 Jan is 1, 1 Jan..30 Jun is 6. NULL with no transactions.
 */
const rawDataMonthsSql = (asOfExpr: string) => `(
  SELECT
    (strftime('%Y', nxt) - strftime('%Y', first)) * 12
    + (strftime('%m', nxt) - strftime('%m', first))
    + (strftime('%d', nxt) - strftime('%d', first)) / (365.0 / 12)
  FROM (
    SELECT date(${asOfExpr}, '+1 day') AS nxt, MIN(date) AS first
    FROM transactions
    WHERE ${AVERAGED_TXNS_SQL}
  )
)`;

/**
 * The divisor for the trailing averages: rawDataMonthsSql clamped to [1, 12],
 * so a few days of data counts as 1. No transactions gives 12 (the sums are 0
 * anyway).
 */
const dataMonthsSql = (asOfExpr: string) =>
  `COALESCE(MIN(12.0, MAX(1.0, ${rawDataMonthsSql(asOfExpr)})), 12.0)`;

/** Unclamped months of transaction data as of a date; null with no transactions. */
export async function getMonthsOfDataAsOf(asOf: string): Promise<number | null> {
  const result = await db.execute({ sql: `SELECT ${rawDataMonthsSql('?1')} AS months`, args: [asOf] });
  const { months } = result.rows[0] as unknown as { months: number | null };
  return months === null ? null : Number(months);
}

/**
 * Trailing-12-month income / expense / savings averages, netted per category by
 * the same rule as summarizeBuckets: a reimbursement sitting inside an expense
 * category reduces that category's spend instead of inflating expenses AND
 * income at once. Summing raw outflows here would overstate avg_expenses, which
 * feeds runway, the FIRE number, and years-to-FIRE.
 *
 * With less than 12 months of history the sums are divided by the months of
 * data there actually are (dataMonthsSql), not by 12.
 *
 * Shared by loadHealthData (TUI/GUI Health tab) and getFinancialHealth (agent),
 * which must not drift apart.
 */
export const TRAILING_12MO_AVERAGES_SQL = `
  SELECT
    COALESCE(SUM(spend), 0) / ${dataMonthsSql(`date('now')`)}            AS avg_expenses,
    COALESCE(SUM(inc), 0) / ${dataMonthsSql(`date('now')`)}              AS avg_income,
    COALESCE(SUM(inc) - SUM(spend), 0) / ${dataMonthsSql(`date('now')`)} AS avg_savings
  FROM (
    SELECT
      CASE WHEN category = '${UNCATEGORIZED}' THEN outflow
           WHEN outflow > inflow THEN outflow - inflow ELSE 0 END AS spend,
      CASE WHEN category = '${UNCATEGORIZED}' THEN inflow
           WHEN inflow > outflow THEN inflow - outflow ELSE 0 END AS inc
    FROM (
      SELECT category,
        SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END)  AS outflow,
        SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END) AS inflow
      FROM transactions
      WHERE date >= date('now', '-12 months')
        AND ${AVERAGED_TXNS_SQL}
      GROUP BY category
    )
  )
`;

/**
 * Parameterized sibling of TRAILING_12MO_AVERAGES_SQL: same per-category
 * netting logic (see summarizeBuckets/TRAILING_12MO_AVERAGES_SQL doc above),
 * but bounded by an explicit `asOf` upper bound instead of `date('now', ...)`
 * with no upper bound, so callers can ask "what would the trailing-12mo
 * averages have been as of this past date". Used by getHealthHistory below,
 * once per period -- this is NOT decomposable into a single GROUP-BY-month
 * query, because the outflow>inflow netting is applied over the whole
 * 12-month window per category, not per month (flooring at 0 per month would
 * lose cross-month refund/reimbursement offsetting the whole-window version
 * captures). The divisor is the same dataMonthsSql rule as the live query.
 */
export async function getTrailing12moTotalsAsOf(
  asOf: string,
): Promise<{ avgExpenses: number; avgIncome: number; avgSavings: number }> {
  const result = await db.execute({
    sql: `
      SELECT
        COALESCE(SUM(spend), 0) / ${dataMonthsSql('?1')}            AS avg_expenses,
        COALESCE(SUM(inc), 0) / ${dataMonthsSql('?1')}              AS avg_income,
        COALESCE(SUM(inc) - SUM(spend), 0) / ${dataMonthsSql('?1')} AS avg_savings
      FROM (
        SELECT
          CASE WHEN category = '${UNCATEGORIZED}' THEN outflow
               WHEN outflow > inflow THEN outflow - inflow ELSE 0 END AS spend,
          CASE WHEN category = '${UNCATEGORIZED}' THEN inflow
               WHEN inflow > outflow THEN inflow - outflow ELSE 0 END AS inc
        FROM (
          SELECT category,
            SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END)  AS outflow,
            SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END) AS inflow
          FROM transactions
          WHERE date >= date(?1, '-12 months')
            AND date <= ?1
            AND ${AVERAGED_TXNS_SQL}
          GROUP BY category
        )
      )
    `,
    args: [asOf],
  });
  const row = result.rows[0] as unknown as { avg_expenses: number; avg_income: number; avg_savings: number };
  return {
    avgExpenses: Number(row.avg_expenses),
    avgIncome:   Number(row.avg_income),
    avgSavings:  Number(row.avg_savings),
  };
}

export async function getMonthlySummary(year: number, month: number): Promise<MonthlySummary> {
  const from = `${year}-${String(month).padStart(2, '0')}-01`;
  const to   = `${year}-${String(month).padStart(2, '0')}-31`;
  return getRangeSummary(from, to);
}

export async function getRangeSummary(from: string, to: string, filter?: Filter): Promise<MonthlySummary> {
  const f = buildFilterClause(filter, 'transactions');
  const result = await db.execute({
    sql: `SELECT category,
            SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) as outflow,
            SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END) as inflow
          FROM transactions
          WHERE date >= ? AND date <= ? AND pending = 0 AND ignored = 0${f.clause}
            AND category NOT IN (SELECT category FROM hidden_categories)
          GROUP BY category`,
    args: [from, to, ...f.args],
  });
  return summarizeBuckets(result.rows as unknown as { category: string; outflow: number; inflow: number }[]);
}

export async function getTagSummary(tagName: string): Promise<MonthlySummary> {
  const result = await db.execute({
    sql: `SELECT t.category,
            SUM(CASE WHEN t.amount > 0 THEN t.amount ELSE 0 END) as outflow,
            SUM(CASE WHEN t.amount < 0 THEN -t.amount ELSE 0 END) as inflow
          FROM transactions t
          JOIN transaction_tags tt ON tt.transaction_id = t.id
          JOIN tags tg ON tg.id = tt.tag_id
          WHERE tg.name = ? AND t.ignored = 0
            AND t.category NOT IN (SELECT category FROM hidden_categories)
          GROUP BY t.category`,
    args: [tagName],
  });
  return summarizeBuckets(result.rows as unknown as { category: string; outflow: number; inflow: number }[]);
}

export async function getMerchantSummary(
  category: string,
  from: string,
  to: string,
  filter?: Filter,
): Promise<MerchantSummaryRow[]> {
  const f = buildFilterClause(filter, 'transactions');

  const result = await db.execute({
    sql: `SELECT COALESCE(display_name, merchant_name, name) as merchant, SUM(amount) as total, COUNT(*) as count
          FROM transactions
          WHERE date >= ? AND date <= ? AND category = ?
            AND pending = 0 AND ignored = 0
            AND category NOT IN (SELECT category FROM hidden_categories)${f.clause}
          GROUP BY merchant
          HAVING SUM(amount) > 0
          ORDER BY total DESC, count DESC, merchant ASC`,
    args: [from, to, category, ...f.args],
  });
  const rows = result.rows as unknown as { merchant: string; total: number; count: number }[];

  // Denominator uses only net-positive merchants — same set as the list. Merchants with more
  // refunds than charges are excluded from both, so pct = share of the positive-net spend shown.
  const categoryTotal = rows.reduce((sum, r) => sum + Number(r.total), 0);
  if (!categoryTotal) return [];

  return rows.map((r) => ({
    merchant: r.merchant,
    total: Number(r.total),
    count: Number(r.count),
    pct: Number(r.total) / categoryTotal,
  }));
}

export type FlexSummary = { fixed: number; flexible: number; discretionary: number; untagged: number };

export async function getFlexSummary(from: string, to: string, filter?: Filter): Promise<FlexSummary> {
  return queryFlexTotals(from, to, filter);
}

export async function getRecentTransactions(limit = 10): Promise<RecentTransaction[]> {
  const result = await db.execute({
    sql: 'SELECT id, date, name, merchant_name, amount, category FROM transactions WHERE pending = 0 ORDER BY date DESC LIMIT ?',
    args: [limit],
  });
  return result.rows as unknown as RecentTransaction[];
}

export async function hasAccounts(): Promise<boolean> {
  const result = await db.execute('SELECT COUNT(*) as count FROM plaid_items');
  return Number((result.rows[0] as unknown as { count: number }).count) > 0;
}

export async function getLastSyncedAt(): Promise<number | null> {
  const res = await db.execute('SELECT MAX(last_synced_at) AS ts FROM plaid_items');
  const row = res.rows[0] as unknown as { ts: number | null };
  return row?.ts ?? null;
}

export async function getUncategorizedCount(from: string, to: string, filter?: Filter): Promise<number> {
  const f = buildFilterClause(filter, 'transactions');
  const result = await db.execute({
    sql: `SELECT COUNT(*) as c FROM transactions
          WHERE category = 'Uncategorized' AND pending = 0 AND ignored = 0
            AND date >= ? AND date <= ?${f.clause}`,
    args: [from, to, ...f.args],
  });
  return Number((result.rows[0] as unknown as { c: number }).c);
}

export async function getDataBounds(): Promise<{ minDate: string; maxDate: string }> {
  const result = await db.execute(
    'SELECT MIN(date) as minDate, MAX(date) as maxDate FROM transactions WHERE pending = 0 AND ignored = 0'
  );
  const row = result.rows[0] as unknown as { minDate: string | null; maxDate: string | null } | undefined;
  return { minDate: row?.minDate ?? '2000-01-01', maxDate: row?.maxDate ?? '2099-12-31' };
}

export type AccountRow = { id: string; name: string; nickname: string | null; subtype: string | null; spending: number; income: number };

// Per-account spending/income. Honors the shared filter's other dimensions
// (categories/owners/tags) but ignores its own accounts dimension — the view
// groups by account and doubles as the account picker, so every account keeps
// its row. Filter conditions live in the LEFT JOIN ON clause so accounts with
// no matching transactions still appear with zero totals.
export async function getAccountRows(from: string, to: string, filter?: Filter): Promise<AccountRow[]> {
  const f = buildFilterClause({ ...filter, accounts: undefined }, 't');
  const result = await db.execute({
    sql: `SELECT a.id, a.name, a.nickname, a.subtype,
            COALESCE(SUM(CASE WHEN t.amount > 0 AND t.date >= ? AND t.date <= ?
                              AND t.pending = 0 AND t.ignored = 0
                              AND t.category != 'Transfer' THEN t.amount ELSE 0 END), 0) as spending,
            COALESCE(-SUM(CASE WHEN t.amount < 0 AND t.date >= ? AND t.date <= ?
                               AND t.pending = 0 AND t.ignored = 0
                               AND t.category != 'Transfer' THEN t.amount ELSE 0 END), 0) as income
          FROM accounts a
          LEFT JOIN transactions t ON t.account_id = a.id${f.clause}
          GROUP BY a.id, a.name, a.nickname, a.subtype
          ORDER BY CASE a.type WHEN 'depository' THEN 0 WHEN 'investment' THEN 1 ELSE 2 END, spending DESC`,
    args: [from, to, from, to, ...f.args],
  });
  return result.rows as unknown as AccountRow[];
}

export type OwnerRow = { owner: string; spending: number };

// Total expenses grouped by account owner, for splitting shared spending. Accounts
// with no owner fall under 'Unassigned'. Uses the same expense definition as the
// dashboard's headline Expenses (getRangeSummary): excludes hidden categories,
// pending, and ignored transactions. Honors the shared filter's other dimensions
// (categories/accounts/tags) but ignores its own owners dimension, since it
// groups by owner. Filters live in the LEFT JOIN ON clause (not WHERE) so every
// owned account still yields a row even with zero spend this period — callers
// rely on that to detect whether any owner has been assigned.
export async function getOwnerRows(from: string, to: string, filter?: Filter): Promise<OwnerRow[]> {
  const f = buildFilterClause({ ...filter, owners: undefined }, 't');
  const result = await db.execute({
    sql: `SELECT COALESCE(NULLIF(TRIM(a.owner), ''), 'Unassigned') as owner,
            COALESCE(SUM(t.amount), 0) as spending
          FROM accounts a
          LEFT JOIN transactions t
            ON t.account_id = a.id
            AND t.amount > 0
            AND t.date >= ? AND t.date <= ?
            AND t.pending = 0 AND t.ignored = 0
            AND t.category NOT IN (SELECT category FROM hidden_categories)${f.clause}
          GROUP BY COALESCE(NULLIF(TRIM(a.owner), ''), 'Unassigned')
          ORDER BY spending DESC, owner`,
    args: [from, to, ...f.args],
  });
  return result.rows as unknown as OwnerRow[];
}

// ── Drift ──────────────────────────────────────────────────────────────────────

export type DriftSlice    = {
  current: number; lastPeriodDelta: number; lastYearDelta: number;
  avg12mDelta: number; avg12m: number;
  // Median of the rolling windows — robust to one-off spikes (a single $7K
  // medical month shouldn't inflate the "typical" baseline the way a mean does).
  median12m: number; medianDelta: number;
  // The rolling windows are 12 complete calendar periods (not the trailing-365d
  // window health/runway metrics use — see issue #178 / core/dateUtils.ts).
  basis: MetricBasis; basisLabel: string;
};
export type CategoryDrift = { category: string } & DriftSlice;
export type FlexDriftData = Record<keyof FlexSummary, DriftSlice>;
export type AccountDrift  = { id: string; name: string; subtype: string | null } & DriftSlice;
type Window = { from: string; to: string };

async function queryCategoryTotals(from: string, to: string, filter?: Filter): Promise<Map<string, number>> {
  const f = buildFilterClause(filter, 'transactions');
  // Per-category spending using the same rule as getRangeSummary (net real
  // categories, split Uncategorized) so delta mode reconciles with the breakdown.
  const result = await db.execute({
    sql: `SELECT category,
            SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) as outflow,
            SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END) as inflow
          FROM transactions
          WHERE date >= ? AND date <= ? AND pending = 0 AND ignored = 0
            AND category NOT IN (SELECT category FROM hidden_categories)${f.clause}
          GROUP BY category`,
    args: [from, to, ...f.args],
  });
  const { byCategory } = summarizeBuckets(result.rows as unknown as { category: string; outflow: number; inflow: number }[]);
  return new Map(byCategory.map((c) => [c.category, c.total]));
}

async function queryFlexTotals(from: string, to: string, filter?: Filter): Promise<FlexSummary> {
  const f = buildFilterClause(filter, 't');
  // Per-category outflow/inflow + its flex tier; spending is netted for real
  // categories and outflow-only for Uncategorized (same rule as summarizeBuckets),
  // then summed into tiers. Uncategorized has no flexibility, so it lands in 'untagged'.
  const result = await db.execute({
    sql: `SELECT t.category, COALESCE(c.flexibility, 'untagged') as tier,
            SUM(CASE WHEN t.amount > 0 THEN t.amount ELSE 0 END) as outflow,
            SUM(CASE WHEN t.amount < 0 THEN -t.amount ELSE 0 END) as inflow
          FROM transactions t
          LEFT JOIN categories c ON c.name = t.category
          WHERE t.date >= ? AND t.date <= ?
            AND t.pending = 0 AND t.ignored = 0
            AND t.category NOT IN (SELECT category FROM hidden_categories)${f.clause}
          GROUP BY t.category, c.flexibility`,
    args: [from, to, ...f.args],
  });
  const rows = result.rows as unknown as { category: string; tier: string; outflow: number; inflow: number }[];
  const out: FlexSummary = { fixed: 0, flexible: 0, discretionary: 0, untagged: 0 };
  for (const r of rows) {
    const outflow = Number(r.outflow), inflow = Number(r.inflow);
    const spend = r.category === UNCATEGORIZED ? outflow : outflow - inflow;
    if (spend <= 0) continue;
    const tier = r.tier as keyof FlexSummary;
    if (tier in out) out[tier] += spend;
  }
  return out;
}

async function queryAccountSpending(from: string, to: string): Promise<Map<string, number>> {
  const result = await db.execute({
    sql: `SELECT a.id,
            COALESCE(SUM(CASE WHEN t.amount > 0 AND t.category != 'Transfer'
                              AND t.pending = 0 AND t.ignored = 0 THEN t.amount ELSE 0 END), 0) as spending
          FROM accounts a
          LEFT JOIN transactions t ON t.account_id = a.id
            AND t.date >= ? AND t.date <= ?
          GROUP BY a.id`,
    args: [from, to],
  });
  const rows = result.rows as unknown as { id: string; spending: number }[];
  return new Map(rows.map((r) => [r.id, Number(r.spending)]));
}

function sliceFor(current: number, last: number, year: number, rolling: number[]): DriftSlice {
  const avg12m = rolling.length > 0 ? rolling.reduce((s, v) => s + v, 0) / rolling.length : 0;
  let median12m = 0;
  if (rolling.length > 0) {
    const sorted = [...rolling].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    median12m = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return {
    current, lastPeriodDelta: current - last, lastYearDelta: current - year,
    avg12mDelta: current - avg12m, avg12m,
    median12m, medianDelta: current - median12m,
    basis: 'calendar-12mo', basisLabel: BASIS_LABEL['calendar-12mo'],
  };
}

// Rolling windows from before the first transaction contribute phantom zeros
// that drag baselines down (e.g. 3 months of history averaged over 12 windows).
async function clampToHistory(windows: Window[]): Promise<Window[]> {
  const { minDate } = await getDataBounds();
  return windows.filter((w) => w.to >= minDate);
}

export async function getCategoryDriftData(
  currentWin: Window, lastPeriodWin: Window, lastYearWin: Window, rolling12: Window[], filter?: Filter,
): Promise<CategoryDrift[]> {
  const rolling = await clampToHistory(rolling12);
  const [cur, last, yr, ...rolls] = await Promise.all([
    queryCategoryTotals(currentWin.from, currentWin.to, filter),
    queryCategoryTotals(lastPeriodWin.from, lastPeriodWin.to, filter),
    queryCategoryTotals(lastYearWin.from, lastYearWin.to, filter),
    ...rolling.map((w) => queryCategoryTotals(w.from, w.to, filter)),
  ]);
  return [...cur.entries()]
    .map(([category, currentAmt]) => ({
      category,
      ...sliceFor(currentAmt, last.get(category) ?? 0, yr.get(category) ?? 0, rolls.map((m) => m.get(category) ?? 0)),
    }))
    .sort((a, b) => b.current - a.current);
}

export async function getFlexDriftData(
  currentWin: Window, lastPeriodWin: Window, lastYearWin: Window, rolling12: Window[], filter?: Filter,
): Promise<FlexDriftData> {
  const rolling = await clampToHistory(rolling12);
  const [cur, last, yr, ...rolls] = await Promise.all([
    queryFlexTotals(currentWin.from, currentWin.to, filter),
    queryFlexTotals(lastPeriodWin.from, lastPeriodWin.to, filter),
    queryFlexTotals(lastYearWin.from, lastYearWin.to, filter),
    ...rolling.map((w) => queryFlexTotals(w.from, w.to, filter)),
  ]);
  const tiers: (keyof FlexSummary)[] = ['fixed', 'flexible', 'discretionary', 'untagged'];
  return Object.fromEntries(
    tiers.map((tier) => [tier, sliceFor(cur[tier], last[tier], yr[tier], rolls.map((r) => r[tier]))]),
  ) as FlexDriftData;
}

export async function getAccountDriftData(
  currentWin: Window, lastPeriodWin: Window, lastYearWin: Window, rolling12: Window[],
): Promise<AccountDrift[]> {
  const acctRes = await db.execute(
    `SELECT id, name, subtype FROM accounts
     ORDER BY CASE type WHEN 'depository' THEN 0 WHEN 'investment' THEN 1 ELSE 2 END, name`
  );
  const accounts = acctRes.rows as unknown as { id: string; name: string; subtype: string | null }[];

  const rolling = await clampToHistory(rolling12);
  const [cur, last, yr, ...rolls] = await Promise.all([
    queryAccountSpending(currentWin.from, currentWin.to),
    queryAccountSpending(lastPeriodWin.from, lastPeriodWin.to),
    queryAccountSpending(lastYearWin.from, lastYearWin.to),
    ...rolling.map((w) => queryAccountSpending(w.from, w.to)),
  ]);

  return accounts.map((acct) => ({
    ...acct,
    ...sliceFor(cur.get(acct.id) ?? 0, last.get(acct.id) ?? 0, yr.get(acct.id) ?? 0, rolls.map((m) => m.get(acct.id) ?? 0)),
  }));
}

export async function getSearchFilteredData(
  from: string, to: string, search: string, filter?: Filter,
): Promise<{ summary: MonthlySummary; flexData: FlexSummary }> {
  const f = buildFilterClause(filter, 't');
  const result = await db.execute({
    sql: `SELECT COALESCE(t.display_name, t.merchant_name, t.name) as display, t.amount, t.date, t.category,
            COALESCE(c.flexibility, 'untagged') as flex
          FROM transactions t
          LEFT JOIN categories c ON c.name = t.category
          WHERE t.date >= ? AND t.date <= ?
            AND t.pending = 0 AND t.ignored = 0
            AND t.category NOT IN (SELECT category FROM hidden_categories)${f.clause}`,
    args: [from, to, ...f.args],
  });
  const rows = result.rows as unknown as { display: string; amount: number; date: string; category: string; flex: string }[];

  const matcher = buildSearchMatcher(search);
  const matches = rows.filter((r) => matcher.test([r.display], Number(r.amount), r.date));

  // Accumulate per-category outflow/inflow, then apply the hybrid rule: real
  // categories net (refunds reduce them), Uncategorized splits by flow (outflow =
  // spending, inflow = income). Mirrors summarizeBuckets / queryFlexTotals.
  const catMap = new Map<string, { outflow: number; inflow: number; flex: string }>();
  for (const r of matches) {
    const amt = Number(r.amount);
    const e = catMap.get(r.category) ?? { outflow: 0, inflow: 0, flex: r.flex };
    if (amt > 0) e.outflow += amt;
    else if (amt < 0) e.inflow += -amt;
    catMap.set(r.category, e);
  }

  let income = 0, expenses = 0;
  const byCategory: { category: string; total: number }[] = [];
  const flexData: FlexSummary = { fixed: 0, flexible: 0, discretionary: 0, untagged: 0 };
  for (const [category, { outflow, inflow, flex }] of catMap) {
    let spend: number;
    if (category === UNCATEGORIZED) { spend = outflow; income += inflow; }
    else {
      const net = outflow - inflow;
      if (net < 0) { income += -net; continue; }
      spend = net;
    }
    if (spend <= 0) continue;
    expenses += spend;
    byCategory.push({ category, total: spend });
    if (flex === 'fixed') flexData.fixed += spend;
    else if (flex === 'flexible') flexData.flexible += spend;
    else if (flex === 'discretionary') flexData.discretionary += spend;
    else flexData.untagged += spend;
  }

  byCategory.sort((a, b) => b.total - a.total);
  return { summary: { income, expenses, net: income - expenses, byCategory }, flexData };
}

export type Rule = { id: number; priority: number; match_type: string; pattern: string; category: string; min_amount: number | null; max_amount: number | null; account_id: string | null };
export type NameRule = { id: number; match_type: string; pattern: string; replacement: string; min_amount: number | null; max_amount: number | null; account_id: string | null };
export type TagRuleRow = { id: number; priority: number; match_type: string; pattern: string; tag_id: number; tag_name: string; min_amount: number | null; max_amount: number | null; account_id: string | null };
export type CategoryDetail = { name: string; flexibility: 'fixed' | 'flexible' | 'discretionary' | null };

export async function getAllRules(): Promise<Rule[]> {
  const result = await db.execute('SELECT id, priority, match_type, pattern, category, min_amount, max_amount, account_id FROM category_rules ORDER BY priority DESC, (account_id IS NULL) ASC, id ASC');
  return result.rows as unknown as Rule[];
}

export async function getAllNameRules(): Promise<NameRule[]> {
  const result = await db.execute('SELECT id, match_type, pattern, replacement, min_amount, max_amount, account_id FROM name_rules ORDER BY (account_id IS NULL) ASC, id ASC');
  return result.rows as unknown as NameRule[];
}

export async function getAllTagRules(): Promise<TagRuleRow[]> {
  const result = await db.execute(
    `SELECT tr.id, tr.priority, tr.match_type, tr.pattern, tr.tag_id, t.name AS tag_name,
            tr.min_amount, tr.max_amount, tr.account_id
     FROM tag_rules tr JOIN tags t ON t.id = tr.tag_id
     ORDER BY tr.priority DESC, (tr.account_id IS NULL) ASC, tr.id ASC`
  );
  return result.rows as unknown as TagRuleRow[];
}

export async function getAllCategories(): Promise<string[]> {
  const result = await db.execute('SELECT name FROM categories ORDER BY name');
  return (result.rows as unknown as { name: string }[]).map((r) => r.name);
}

// Option universes for the shared filter panel: every category, account
// (id/name/owner), distinct owner bucket ('Unassigned' for accounts with no
// owner), and tag name. The panel selects from these and serializes a Filter.
export type FilterOptionAccount = { id: string; name: string; owner: string };
export type FilterOptions = {
  categories: string[];
  accounts: FilterOptionAccount[];
  owners: string[];
  tags: string[];
};

export async function getFilterOptions(): Promise<FilterOptions> {
  const [cats, accts, tags] = await Promise.all([
    db.execute('SELECT name FROM categories ORDER BY name'),
    db.execute(
      `SELECT id, name, COALESCE(NULLIF(TRIM(owner), ''), 'Unassigned') as owner
       FROM accounts ORDER BY name`,
    ),
    db.execute('SELECT name FROM tags ORDER BY name'),
  ]);
  const accounts = (accts.rows as unknown as FilterOptionAccount[]).map((r) => ({
    id: r.id, name: r.name, owner: r.owner,
  }));
  const owners = [...new Set(accounts.map((a) => a.owner))].sort();
  return {
    categories: (cats.rows as unknown as { name: string }[]).map((r) => r.name),
    accounts,
    owners,
    tags: (tags.rows as unknown as { name: string }[]).map((r) => r.name),
  };
}

export async function getCategoryDetails(): Promise<CategoryDetail[]> {
  const result = await db.execute('SELECT name, flexibility FROM categories ORDER BY name');
  return result.rows as unknown as CategoryDetail[];
}

export async function getHiddenCategorySet(): Promise<Set<string>> {
  const result = await db.execute('SELECT category FROM hidden_categories');
  return new Set((result.rows as unknown as { category: string }[]).map((r) => r.category));
}

export async function toggleHiddenCategory(category: string, hidden: Set<string>): Promise<void> {
  if (hidden.has(category)) {
    await db.execute({ sql: 'DELETE FROM hidden_categories WHERE category = ?', args: [category] });
  } else {
    await db.execute({ sql: 'INSERT OR IGNORE INTO hidden_categories (category) VALUES (?)', args: [category] });
  }
}

export type Tag = {
  id: number; name: string; count: number; inflow: number; outflow: number;
  earliest: string | null; latest: string | null;
};

export async function getAllTags(): Promise<Tag[]> {
  // Financial totals (inflow/outflow/earliest/latest) apply the same
  // ignored/hidden-category filtering as getTagSummary/getRangeSummary, so
  // the tag list and the tag detail panel agree on dollar amounts. The
  // filter lives in the transactions JOIN's ON clause, not a WHERE clause,
  // for two reasons: (1) a WHERE clause would drop tags with zero
  // transactions entirely (this LEFT JOIN exists specifically so they still
  // show up as a 0-count row), and (2) it must not touch `count`, which
  // stays COUNT(tt.transaction_id) against the tags↔transaction_tags join —
  // deliberately inclusive of ignored/hidden transactions, since it answers
  // "how many transactions carry this tag" (a tag-management question, e.g.
  // "can I safely delete/rename this tag"), not "how much visible spending
  // does this tag represent" (what inflow/outflow answer). A transaction you
  // ignored or whose category you hid is still tagged; excluding it from
  // count would make an existing tag assignment silently disappear from the
  // count on that basis alone.
  const result = await db.execute(`
    SELECT t.id, t.name, COUNT(tt.transaction_id) as count,
      COALESCE(SUM(CASE WHEN tx.amount < 0 THEN ABS(tx.amount) ELSE 0 END), 0) as inflow,
      COALESCE(SUM(CASE WHEN tx.amount > 0 THEN tx.amount ELSE 0 END), 0) as outflow,
      MIN(tx.date) as earliest, MAX(tx.date) as latest
    FROM tags t
    LEFT JOIN transaction_tags tt ON tt.tag_id = t.id
    LEFT JOIN transactions tx ON tx.id = tt.transaction_id
      AND tx.ignored = 0
      AND tx.category NOT IN (SELECT category FROM hidden_categories)
    GROUP BY t.id ORDER BY t.name
  `);
  return (result.rows as unknown as Tag[]).map((r) => ({
    id: Number(r.id), name: r.name, count: Number(r.count), inflow: Number(r.inflow), outflow: Number(r.outflow),
    earliest: r.earliest, latest: r.latest,
  }));
}

export type SortMode = 'date-desc' | 'date-asc' | 'amount-desc' | 'amount-asc' | 'name-asc' | 'name-desc' | 'category-asc' | 'category-desc';
const SORT_ORDER_BY: Record<SortMode, string> = {
  'date-desc':     't.date DESC, t.id DESC',
  'date-asc':      't.date ASC, t.id ASC',
  'amount-desc':   't.amount DESC',
  'amount-asc':    't.amount ASC',
  'name-asc':      'COALESCE(t.display_name, t.merchant_name, t.name) ASC',
  'name-desc':     'COALESCE(t.display_name, t.merchant_name, t.name) DESC',
  'category-asc':  't.category ASC, t.date DESC',
  'category-desc': 't.category DESC, t.date DESC',
};

export type TxRow = {
  id: string; date: string; name: string; display_name: string | null; merchant_name: string | null;
  amount: number; category: string; manual_category: string | null; ignored: number; tag_names: string | null;
  // Gates the delete affordance: a Plaid-owned row comes back on the next sync,
  // so offering to delete it would be a lie. csv and manual rows are freely
  // deletable — manual because Thomas typed it, csv because a re-import is
  // the user's to redo. NULL only for rows written before the column existed,
  // which initDb backfills on the next launch.
  source: 'plaid' | 'csv' | 'manual' | null;
  // The bank's posting date, retained by setTransactionDate when a transaction
  // is reattributed to another period; NULL unless `date` has been overridden.
  // UI uses it to show "reattributed from X" and offer restore-to-posting-date.
  original_date: string | null;
  // 1 while the bank still reports the transaction as pending. Every summary
  // total (dashboard, trends, health) leaves pending rows out, but this list
  // shows them, so the UI marks them to explain why the two can disagree.
  pending: number;
};

function buildSearchRe(search: string): RegExp {
  try { return new RegExp(search, 'i'); }
  catch { return new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
}

// Parses "$42.50", "-42.5", "+42", "42" etc. Deliberately strict ("parses
// cleanly") so free text like "42 Main St" or "4/2" never gets treated as an
// amount search. Kept separate from the date grammar so "4/2" (a date) can
// never also look like an amount.
const AMOUNT_TOKEN = /^([+-])?\$?(\d+(?:\.\d{1,2})?)$/;
type ParsedSearchAmount = { value: number; sign: 1 | -1 | null };

function parseSearchAmount(search: string): ParsedSearchAmount | null {
  const m = AMOUNT_TOKEN.exec(search.trim());
  if (!m) return null;
  return { value: Number(m[2]), sign: m[1] === '-' ? -1 : m[1] === '+' ? 1 : null };
}

// To-the-cent equality, in integer cents, to dodge float noise (42.1 - 42 etc).
const toCents = (n: number) => Math.round(n * 100);

// amount is stored in the Plaid sign convention (positive = outflow); fmtTxAmount
// (fmt.ts) displays -amount so spending reads as "-$X" and income as "+$X". A
// signed search term ("-42.50") is matched against that displayed, signed value
// so the user never needs to know the storage convention. An unsigned term
// ("42.50") matches either direction -- magnitude alone, sign ignored -- since
// fmtTxAmount's *magnitude* is just Math.abs(amount) regardless of stored sign.
function amountMatches(parsed: ParsedSearchAmount, amount: number): boolean {
  if (parsed.sign === null) return toCents(Math.abs(amount)) === toCents(parsed.value);
  const displayed = -amount;
  return toCents(displayed) === toCents(parsed.sign * parsed.value);
}

function dateMatches(parsed: ParsedSearchDate, date: string): boolean {
  if (isSearchDateAnyYear(parsed)) {
    const month = Number(date.slice(5, 7));
    const day = Number(date.slice(8, 10));
    return month === parsed.month && day === parsed.day;
  }
  return date >= parsed.from && date <= parsed.to;
}

// Shared search predicate for getTransactions/countSearchMatches/
// getSearchFilteredData (here) and getSearchPeriodTotals/getSearchMatchingPeriods
// (trends.ts). Precedence: a search string that parses cleanly as an amount or
// a date is matched ONLY on that (not OR'd with name text — "42" should not
// also match a transaction merely named "42nd Street Deli"); anything else
// falls back to the existing case-insensitive name/merchant regex, unchanged.
// `candidates` lets each call site keep its own text-fallback nuance (e.g.
// getTransactions also tries the raw `name` when display_name is absent)
// instead of forcing one shape on every row.
export type SearchMatcher = {
  test(candidates: (string | null)[], amount: number, date: string): boolean;
};

export function buildSearchMatcher(search: string): SearchMatcher {
  const amountToken = parseSearchAmount(search);
  if (amountToken) return { test: (_candidates, amount) => amountMatches(amountToken, amount) };

  const dateToken = parseSearchDate(search);
  if (dateToken) return { test: (_candidates, _amount, date) => dateMatches(dateToken, date) };

  const re = buildSearchRe(search);
  return { test: (candidates) => candidates.some((c) => c !== null && re.test(c)) };
}

export async function getTransactions(filters: {
  filter?: Filter; from?: string | null; to?: string | null;
  search?: string; sort?: SortMode;
  txType?: 'income' | 'expenses' | null;
  flex?: 'fixed' | 'flexible' | 'discretionary' | null;
}): Promise<TxRow[]> {
  const { filter, from, to, search, sort = 'date-desc', txType, flex } = filters;
  const conditions: string[] = [];
  const args: (string | number | null)[] = [];

  if (from && to) { conditions.push('t.date >= ? AND t.date <= ?'); args.push(from, to); }
  const fc = buildFilterConditions(filter, 't');
  conditions.push(...fc.conditions);
  args.push(...fc.args);
  if (txType === 'income') { conditions.push('t.amount < 0'); conditions.push('t.category NOT IN (SELECT category FROM hidden_categories)'); }
  if (txType === 'expenses') { conditions.push('t.amount > 0'); conditions.push('t.category NOT IN (SELECT category FROM hidden_categories)'); }
  if (flex) { conditions.push('EXISTS (SELECT 1 FROM categories c WHERE c.name = t.category AND c.flexibility = ?)'); args.push(flex); }

  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const result = await db.execute({
    sql: `SELECT t.id, t.date, t.original_date, t.name, t.display_name, t.merchant_name, t.amount, t.category, t.manual_category, t.ignored, t.pending, t.source,
            (SELECT GROUP_CONCAT(tg2.name, ', ') FROM transaction_tags tt2 JOIN tags tg2 ON tg2.id = tt2.tag_id WHERE tt2.transaction_id = t.id) as tag_names
          FROM transactions t ${where}
          ORDER BY ${SORT_ORDER_BY[sort]}
          LIMIT 5000`,
    args,
  });
  const rows = result.rows as unknown as TxRow[];
  if (!search) return rows.slice(0, 200);
  const matcher = buildSearchMatcher(search);
  return rows.filter((r) =>
    matcher.test(
      [r.display_name ?? r.merchant_name ?? r.name, !r.display_name && r.merchant_name !== null ? r.name : null],
      Number(r.amount),
      r.date,
    ),
  ).slice(0, 200);
}

export async function countSearchMatches(
  from: string, to: string, search: string, filter?: Filter,
): Promise<{ count: number; expenses: number }> {
  if (!search) return { count: 0, expenses: 0 };
  const f = buildFilterClause(filter, 'transactions');
  const result = await db.execute({
    sql: `SELECT COALESCE(display_name, merchant_name, name) as display, amount, date
          FROM transactions WHERE date >= ? AND date <= ?${f.clause} AND pending = 0 AND ignored = 0`,
    args: [from, to, ...f.args],
  });
  const rows = result.rows as unknown as { display: string; amount: number; date: string }[];
  const matcher = buildSearchMatcher(search);
  const matches = rows.filter((r) => matcher.test([r.display], Number(r.amount), r.date));
  return { count: matches.length, expenses: matches.filter((r) => Number(r.amount) > 0).reduce((s, r) => s + Number(r.amount), 0) };
}

export type LinkedAccount = {
  id: string; name: string; nickname: string | null; owner: string | null; type: string;
  subtype: string | null; institution_name: string | null; mask: string | null; item_id: string | null;
  // MAX(balance_history.date) — when this account's balance was last snapshotted.
  // The only sync signal a manual/CSV account has, since those have no Plaid item.
  last_synced: string | null;
  apr: number | null; excluded: boolean;
  // A freshly linked Plaid item with no accounts rows yet: it exists in plaid_items
  // but its first sync hasn't run, so there is nothing real to render. Named
  // awaitingFirstSync, not `pending` — `pending` means "Plaid pending transaction"
  // everywhere else in this file.
  awaitingFirstSync: boolean;
  // plaid_items.last_synced_at (epoch ms) — when we last successfully talked to
  // this institution. NULL for CSV/manual accounts, which have no item.
  item_last_synced_at: number | null;
  // Display-only age of the latest balance for manual/CSV accounts; null for
  // Plaid-linked accounts and placeholders. See getBalanceAge.
  balance_age: BalanceAge | null;
};

export type BalanceAge = { days: number; isStale: boolean };

const STALE_DAYS_DEFAULT = 45;   // depository/credit and any CSV account
const STALE_DAYS_SLOW    = 120;  // manual investment/retirement and manual 'other' assets

/**
 * Days since an account's balance was last recorded, and whether that is
 * stale. Plaid-linked accounts return null (they refresh themselves).
 * `now` is injectable for tests; dates are compared as UTC calendar days.
 */
/** True for accounts created by the manual-asset flow (id prefix `manual-`). */
export function isManualAccountId(id: string): boolean {
  return id.startsWith('manual-');
}

export function getBalanceAge(
  account: { id: string; type: string; item_id: string | null },
  latestBalanceDate: string | null,
  now: Date = new Date(),
): BalanceAge | null {
  if (account.item_id !== null) return null;
  if (!latestBalanceDate) return null;
  const then = Date.parse(latestBalanceDate.slice(0, 10) + 'T00:00:00Z');
  if (Number.isNaN(then)) return null;
  // balance_history dates are written as UTC calendar dates, so compare in UTC.
  const today = Date.parse(now.toISOString().slice(0, 10) + 'T00:00:00Z');
  const days = Math.max(0, Math.round((today - then) / 86_400_000));
  const isManual = isManualAccountId(account.id);
  const slow = isManual && (account.type === 'investment' || account.type === 'other');
  return { days, isStale: days > (slow ? STALE_DAYS_SLOW : STALE_DAYS_DEFAULT) };
}

export async function getLinkedAccounts(now: Date = new Date()): Promise<LinkedAccount[]> {
  // Two queries rather than a UNION ALL: the shapes barely overlap and this
  // function already maps rows, so concatenating in TS reads clearer.
  const [result, bare] = await Promise.all([
    db.execute(`
      SELECT a.id, a.name, a.nickname, a.owner, a.type, a.subtype, a.mask, a.item_id, a.apr, a.excluded,
        -- accounts.institution_name is only ever written by CSV import and the
        -- demo seeder; the Plaid path records the name on plaid_items and never
        -- copies it down, leaving every linked account's institution blank.
        -- Reading through the join fixes that for existing rows with no
        -- migration and no backfill, and CSV/manual accounts (no item) keep
        -- their own value.
        COALESCE(a.institution_name, pi.institution_name) as institution_name,
        (SELECT MAX(date) FROM balance_history WHERE account_id = a.id) as last_synced,
        pi.last_synced_at as item_last_synced_at
      FROM accounts a
      LEFT JOIN plaid_items pi ON pi.item_id = a.item_id
      ORDER BY CASE a.type WHEN 'depository' THEN 0 WHEN 'investment' THEN 1 WHEN 'credit' THEN 2 ELSE 3 END, a.name
    `),
    // Items that have never completed a sync AND have no visible row. Both
    // clauses are load-bearing:
    //   last_synced_at IS NULL — written last in syncTransactions, so it means
    //     "no sync ever finished". Without it, an item whose sync succeeded but
    //     whose accountsGet returned zero accounts would read "awaiting first
    //     sync" forever, and deleteAccount (which leaves plaid_items behind)
    //     would resurrect a deleted item as a placeholder.
    //   NOT EXISTS — self-clears the moment the first accountsGet upsert lands,
    //     so no cleanup path is needed. It also keeps real rows from being
    //     duplicated when accountsGet succeeded but the transaction upsert threw.
    db.execute(`
      SELECT pi.item_id, pi.institution_name
      FROM plaid_items pi
      WHERE pi.last_synced_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.item_id = pi.item_id)
      ORDER BY pi.institution_name
    `),
  ]);

  const accounts = (result.rows as unknown as (Omit<LinkedAccount, 'excluded' | 'awaitingFirstSync' | 'item_last_synced_at' | 'balance_age'> & { excluded: number; item_last_synced_at: number | null })[]).map((r) => ({
    ...r,
    excluded: toBool(r.excluded),
    item_last_synced_at: r.item_last_synced_at === null ? null : Number(r.item_last_synced_at),
    awaitingFirstSync: false,
    balance_age: getBalanceAge(r, r.last_synced, now),
  }));

  // Placeholders sort first — there are at most one or two and their whole
  // purpose is to be noticed right after a link.
  const placeholders: LinkedAccount[] = (bare.rows as unknown as { item_id: string; institution_name: string | null }[])
    .map((r) => ({
      id: r.item_id,   // distinct namespace from Plaid account_id; safe as a React key
      name: r.institution_name ?? 'New institution',
      nickname: null,
      owner: null,
      type: 'other',
      subtype: null,
      institution_name: r.institution_name,
      mask: null,
      item_id: r.item_id,
      last_synced: null,
      apr: null,
      excluded: false,
      awaitingFirstSync: true,
      item_last_synced_at: null,
      balance_age: null,
    }));

  return [...placeholders, ...accounts];
}

/**
 * One row per Plaid connection, for the Links view.
 *
 * Deliberately item-shaped rather than account-shaped: the things this view
 * exists to manage — the sync cursor, the history window, updating credentials,
 * replacing a connection — are all properties of the item, not of the accounts
 * hanging off it. getLinkedAccounts answers a different question and flattens
 * the item away.
 */
export type LinkedItem = {
  item_id: string;
  institution_name: string | null;
  // Epoch ms of the last sync that ran to completion, written last in
  // syncTransactions. NULL means no sync has ever finished for this item.
  last_synced_at: number | null;
  // Locked in at link time and unchangeable afterwards — Plaid rejects a wider
  // window on an item that already has Transactions. NULL predates the column,
  // in which case Plaid's 90-day default applied.
  days_requested: number | null;
  account_count: number;
  // Linked, but the first sync has not landed. Same two-clause rule as
  // getLinkedAccounts uses for its placeholder rows, and load-bearing for the
  // same reasons: last_synced_at alone would mislabel an item whose sync
  // succeeded but returned no accounts, and the count alone would resurrect an
  // item whose accounts were deleted (deleteAccount leaves plaid_items behind).
  awaitingFirstSync: boolean;
  // Whether a /transactions/sync cursor is stored. No cursor means the next
  // sync replays the item's full history from the start.
  hasCursor: boolean;
};

export async function getLinkedItems(): Promise<LinkedItem[]> {
  const result = await db.execute(`
    SELECT pi.item_id, pi.institution_name, pi.last_synced_at, pi.days_requested,
           (SELECT COUNT(*) FROM accounts a WHERE a.item_id = pi.item_id) as account_count,
           (SELECT COUNT(*) FROM sync_state s WHERE s.account_id = pi.item_id) as cursor_count
    FROM plaid_items pi
    ORDER BY pi.institution_name, pi.item_id
  `);
  return (result.rows as unknown as {
    item_id: string; institution_name: string | null; last_synced_at: number | null;
    days_requested: number | null; account_count: number; cursor_count: number;
  }[]).map((r) => ({
    item_id: r.item_id,
    institution_name: r.institution_name,
    last_synced_at: r.last_synced_at === null ? null : Number(r.last_synced_at),
    days_requested: r.days_requested === null ? null : Number(r.days_requested),
    account_count: Number(r.account_count),
    awaitingFirstSync: r.last_synced_at === null && Number(r.account_count) === 0,
    hasCursor: Number(r.cursor_count) > 0,
  }));
}

/**
 * An account a CSV file can be imported into. The name is deliberate: the query
 * this replaced was called getCsvAccounts but selected every account with no
 * filter, so the picker has always offered Plaid-linked accounts — silently, and
 * labelled as though they were CSV ones. Backfilling a linked account is a
 * legitimate thing to want; doing it without knowing you have is not.
 */
export type ImportTarget = {
  id: string;
  name: string;
  nickname: string | null;
  mask: string | null;
  kind: 'plaid' | 'csv' | 'manual';
  institution_name: string | null;
  /**
   * Plaid targets: the history window locked in when the item was created. NULL
   * predates the column, in which case Plaid's 90-day default applied. Together
   * with earliest_date it says how far back this account's own history reaches,
   * which is what a backfill is trying to extend.
   */
  days_requested: number | null;
  /** Earliest transaction currently held, or null when the account has none. */
  earliest_date: string | null;
};

export async function getImportTargets(): Promise<ImportTarget[]> {
  const result = await db.execute(`
    SELECT a.id, a.name, a.nickname, a.mask, a.item_id,
           COALESCE(a.institution_name, pi.institution_name) as institution_name,
           pi.days_requested,
           (SELECT MIN(t.date) FROM transactions t WHERE t.account_id = a.id) as earliest_date
    FROM accounts a
    LEFT JOIN plaid_items pi ON pi.item_id = a.item_id
    ORDER BY a.name
  `);
  return (result.rows as unknown as {
    id: string; name: string; nickname: string | null; mask: string | null; item_id: string | null;
    institution_name: string | null; days_requested: number | null; earliest_date: string | null;
  }[]).map((r) => ({
    id: r.id,
    name: r.name,
    nickname: r.nickname,
    mask: r.mask,
    // item_id is the real signal for a Plaid account. Manual assets have no such
    // marker, so their creation-time id prefix is all there is to go on — the
    // same namespace createManualAccount writes.
    kind: r.item_id !== null ? 'plaid' : isManualAccountId(r.id) ? 'manual' : 'csv',
    institution_name: r.institution_name,
    days_requested: r.days_requested === null ? null : Number(r.days_requested),
    earliest_date: r.earliest_date,
  }));
}

export type AccountBalance    = { id: string; name: string; nickname: string | null; type: string; subtype: string | null; balance: number; excluded: boolean };

// Pure account-grouping helpers (TypeBalance, groupAccountsByType,
// buildTypeToAccountIds) live in account-rollup.ts (DB-free, so the gui
// renderer bundle can import them without pulling in db.ts) -- re-exported
// here so existing `from './queries.js'` imports (tui) keep working
// unchanged.
export { type TypeBalance, groupAccountsByType, buildTypeToAccountIds } from './account-rollup.js';

// SQLite has no boolean type — integer 0/1 columns are coerced here.
const toBool = (v: unknown): boolean => Number(v) === 1;
export type HistoryRow        = { date: string; assets: number; liabilities: number; net: number };
export type NetWorthPeriod    = { period: string; assets: number; liabilities: number; net_worth: number };
export type NetWorthGranularity = 'day' | 'week' | 'month' | 'quarter' | 'year';

export async function getNetWorthHistory(granularity: NetWorthGranularity = 'month', accountIds?: string[]): Promise<NetWorthPeriod[]> {
  if (accountIds !== undefined && accountIds.length === 0) return [];
  const periodExpr: Record<NetWorthGranularity, string> = {
    day:     `strftime('%Y-%m-%d', date)`,
    week:    `strftime('%Y-W%W', date)`,
    month:   `strftime('%Y-%m', date)`,
    quarter: `strftime('%Y', date) || '-Q' || ((CAST(strftime('%m', date) AS INTEGER) + 2) / 3)`,
    year:    `strftime('%Y', date)`,
  };
  const expr = periodExpr[granularity];
  const filterArgs = accountIds ?? [];
  const filterClause = filterArgs.length > 0
    ? ` AND a.id IN (${filterArgs.map(() => '?').join(',')})`
    : '';
  const result = await db.execute({
    sql: `
    WITH period_last AS (
      SELECT
        ${expr} AS period,
        account_id,
        balance,
        ROW_NUMBER() OVER (PARTITION BY ${expr}, account_id ORDER BY date DESC) AS rn
      FROM balance_history
    )
    SELECT
      pl.period,
      SUM(CASE
        WHEN a.type IN ('depository', 'investment') THEN pl.balance
        WHEN a.type = 'other' AND pl.balance > 0 THEN pl.balance
        ELSE 0
      END) AS assets,
      SUM(CASE WHEN a.type IN ('credit', 'loan') THEN pl.balance ELSE 0 END) AS liabilities,
      SUM(CASE
        WHEN a.type IN ('depository', 'investment') THEN pl.balance
        WHEN a.type = 'other' AND pl.balance > 0 THEN pl.balance
        WHEN a.type IN ('credit', 'loan') THEN -pl.balance
        ELSE 0
      END) AS net_worth
    FROM period_last pl
    JOIN accounts a ON a.id = pl.account_id
    WHERE pl.rn = 1 AND a.excluded = 0${filterClause}
    GROUP BY pl.period
    ORDER BY pl.period ASC
  `,
    args: filterArgs,
  });
  return (result.rows as unknown as { period: string; assets: number; liabilities: number; net_worth: number }[]).map((r) => ({
    period:      r.period,
    assets:      Number(r.assets),
    liabilities: Number(r.liabilities),
    net_worth:   Number(r.net_worth),
  }));
}

export type HealthBalancePeriod = {
  period: string;
  asOf: string; // latest balance_history date actually present in this period bucket
  cash: number;
  liquid: number;
  retirement: number;
  totalDebt: number;
  loanDebt: number;
  netWorth: number;
};

/**
 * Per-period cash/liquid/retirement/debt/net-worth snapshot, one windowed
 * query for every period -- same ROW_NUMBER()-partitioned-CTE shape as
 * getNetWorthHistory (each period takes each account's latest balance dated
 * on or before the end of that period), just broken out into the finer
 * buckets loadHealthData's current-snapshot queries use. Unlike the
 * trailing-12mo averages, this IS a simple point-in-time read per period, so
 * it costs one query total regardless of period count -- see
 * getTrailing12moTotalsAsOf for why that one can't be folded in here too.
 */
export async function getHealthBalanceHistory(
  granularity: NetWorthGranularity = 'month',
): Promise<HealthBalancePeriod[]> {
  const periodExpr: Record<NetWorthGranularity, string> = {
    day:     `strftime('%Y-%m-%d', date)`,
    week:    `strftime('%Y-W%W', date)`,
    month:   `strftime('%Y-%m', date)`,
    quarter: `strftime('%Y', date) || '-Q' || ((CAST(strftime('%m', date) AS INTEGER) + 2) / 3)`,
    year:    `strftime('%Y', date)`,
  };
  const expr = periodExpr[granularity];
  const liquidSubtypes     = inClause(LIQUID_SUBTYPES);
  const retirementSubtypes = inClause(RETIREMENT_SUBTYPES);
  const result = await db.execute(`
    WITH period_last AS (
      SELECT
        ${expr} AS period,
        account_id,
        date,
        balance,
        ROW_NUMBER() OVER (PARTITION BY ${expr}, account_id ORDER BY date DESC) AS rn
      FROM balance_history
    )
    SELECT
      pl.period,
      MAX(pl.date) AS as_of,
      SUM(CASE WHEN a.type = 'depository' THEN pl.balance ELSE 0 END) AS cash,
      SUM(CASE
        WHEN a.type = 'depository'
          OR (a.type = 'investment' AND LOWER(COALESCE(a.subtype, '')) IN (${liquidSubtypes}))
        THEN pl.balance ELSE 0
      END) AS liquid,
      SUM(CASE
        WHEN a.type = 'investment' AND LOWER(COALESCE(a.subtype, '')) IN (${retirementSubtypes})
        THEN pl.balance ELSE 0
      END) AS retirement,
      SUM(CASE WHEN a.type = 'credit' THEN pl.balance ELSE 0 END) AS total_debt,
      SUM(CASE WHEN a.type = 'loan' THEN pl.balance ELSE 0 END) AS loan_debt,
      SUM(CASE
        WHEN a.type IN ('depository', 'investment') THEN pl.balance
        WHEN a.type = 'other' AND pl.balance > 0 THEN pl.balance
        WHEN a.type IN ('credit', 'loan') THEN -pl.balance
        ELSE 0
      END) AS net_worth
    FROM period_last pl
    JOIN accounts a ON a.id = pl.account_id
    WHERE pl.rn = 1 AND a.excluded = 0
    GROUP BY pl.period
    ORDER BY pl.period ASC
  `);
  return (result.rows as unknown as {
    period: string; as_of: string; cash: number; liquid: number; retirement: number;
    total_debt: number; loan_debt: number; net_worth: number;
  }[]).map((r) => ({
    period:     r.period,
    asOf:       r.as_of,
    cash:       Number(r.cash),
    liquid:     Number(r.liquid),
    retirement: Number(r.retirement),
    totalDebt:  Number(r.total_debt),
    loanDebt:   Number(r.loan_debt),
    netWorth:   Number(r.net_worth),
  }));
}

export async function getAccountsWithBalances(): Promise<{ accounts: AccountBalance[]; history: HistoryRow[] }> {
  const [acctResult, histResult] = await Promise.all([
    db.execute(`
      SELECT a.id, a.name, a.nickname, a.type, a.subtype, a.excluded, bh.balance
      FROM accounts a
      JOIN balance_history bh ON bh.account_id = a.id
      WHERE bh.date = (SELECT MAX(date) FROM balance_history WHERE account_id = a.id)
      ORDER BY CASE a.type WHEN 'depository' THEN 0 WHEN 'investment' THEN 1 ELSE 2 END, bh.balance DESC
    `),
    db.execute(`
      SELECT bh.date,
        SUM(CASE WHEN a.type IN ('depository','investment') OR (a.type = 'other' AND bh.balance > 0) THEN bh.balance ELSE 0 END) as assets,
        SUM(CASE WHEN a.type IN ('credit','loan') THEN bh.balance ELSE 0 END) as liabilities
      FROM balance_history bh
      JOIN accounts a ON a.id = bh.account_id
      WHERE a.excluded = 0
      GROUP BY bh.date ORDER BY bh.date
    `),
  ]);
  const accounts = (acctResult.rows as unknown as (Omit<AccountBalance, 'excluded'> & { excluded: number })[]).map((r) => ({
    ...r, excluded: toBool(r.excluded),
  }));
  const history = (histResult.rows as unknown as { date: string; assets: number; liabilities: number }[]).map((r) => ({
    ...r, assets: Number(r.assets), liabilities: Number(r.liabilities), net: Number(r.assets) - Number(r.liabilities),
  }));
  return { accounts, history };
}
