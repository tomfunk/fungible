import { db } from './db.js';
import { calcN } from './calculator.js';
import {
  TRAILING_12MO_AVERAGES_SQL, getTrailing12moTotalsAsOf, getHealthBalanceHistory, getMonthsOfDataAsOf,
  type NetWorthGranularity,
} from './queries.js';
import { BASIS_LABEL, type MetricBasis } from './dateUtils.js';
import { LIQUID_SUBTYPES, RETIREMENT_SUBTYPES } from './account-class.js';

const inClause = (vals: readonly string[]) => vals.map((v) => `'${v}'`).join(', ');

export type HealthData = {
  avgMonthlyExpenses: number;
  monthlyIncome: number;
  monthlySavings: number;
  cash: number;
  liquid: number;       // cash + taxable brokerage
  retirement: number;   // 401k / IRA / Roth / HSA — restricted until ~59½
  totalDebt: number;    // credit cards
  loanDebt: number;     // mortgage / auto / student loans
  netWorth: number;
  basis: MetricBasis;   // which "12-month average" definition avgMonthlyExpenses/monthlyIncome/monthlySavings use
  basisLabel: string;
};

export type Trailing12moAverages = {
  avgExpenses: number;
  avgIncome: number;
  avgSavings: number;
  basis: MetricBasis;
  basisLabel: string;
};

/**
 * Trailing-365-day income/expense/savings averages (rolling `date('now','-12
 * months')` window, not aligned to calendar months), divided by the months of
 * data available when there are fewer than 12. Shared by loadHealthData
 * (TUI/GUI Health tab) and getFinancialHealth (agent), which must not drift
 * apart — see TRAILING_12MO_AVERAGES_SQL for the SQL itself.
 *
 * This is one of two "12-month average" definitions in the app (see issue
 * #178) — the other is the drift/scorecard's calendar-12mo baseline
 * (queries.ts sliceFor). Every consumer carries basis/basisLabel so surfaces
 * can say which one they're quoting instead of both being called the same
 * generic name.
 */
export async function getTrailing12moAverages(): Promise<Trailing12moAverages> {
  const result = await db.execute(TRAILING_12MO_AVERAGES_SQL);
  const row = result.rows[0] as unknown as { avg_expenses: number; avg_income: number; avg_savings: number };
  const basis: MetricBasis = 'trailing-365d';
  return {
    avgExpenses: Number(row.avg_expenses),
    avgIncome:   Number(row.avg_income),
    avgSavings:  Number(row.avg_savings),
    basis,
    basisLabel: BASIS_LABEL[basis],
  };
}

export async function loadHealthData(): Promise<HealthData> {
  const [avgs, cashRes, liquidRes, retirementRes, debtRes, loanRes, nwRes] = await Promise.all([
    getTrailing12moAverages(),
    db.execute(`
      SELECT COALESCE(SUM(bh.balance), 0) AS cash
      FROM accounts a
      JOIN balance_history bh ON bh.account_id = a.id
      WHERE a.type = 'depository'
        AND a.excluded = 0
        AND bh.date = (SELECT MAX(date) FROM balance_history WHERE account_id = a.id)
    `),
    db.execute(`
      SELECT COALESCE(SUM(bh.balance), 0) AS liquid
      FROM accounts a
      JOIN balance_history bh ON bh.account_id = a.id
      WHERE (
        a.type = 'depository'
        OR (a.type = 'investment' AND LOWER(COALESCE(a.subtype, ''))
            IN (${inClause(LIQUID_SUBTYPES)}))
      )
      AND a.excluded = 0
      AND bh.date = (SELECT MAX(date) FROM balance_history WHERE account_id = a.id)
    `),
    db.execute(`
      SELECT COALESCE(SUM(bh.balance), 0) AS retirement
      FROM accounts a
      JOIN balance_history bh ON bh.account_id = a.id
      WHERE a.type = 'investment'
        AND LOWER(COALESCE(a.subtype, '')) IN (
          ${inClause(RETIREMENT_SUBTYPES)}
        )
        AND a.excluded = 0
        AND bh.date = (SELECT MAX(date) FROM balance_history WHERE account_id = a.id)
    `),
    db.execute(`
      SELECT COALESCE(SUM(bh.balance), 0) AS total_debt
      FROM accounts a
      JOIN balance_history bh ON bh.account_id = a.id
      WHERE a.type = 'credit'
        AND a.excluded = 0
        AND bh.date = (SELECT MAX(date) FROM balance_history WHERE account_id = a.id)
    `),
    db.execute(`
      SELECT COALESCE(SUM(bh.balance), 0) AS loan_debt
      FROM accounts a
      JOIN balance_history bh ON bh.account_id = a.id
      WHERE a.type = 'loan'
        AND a.excluded = 0
        AND bh.date = (SELECT MAX(date) FROM balance_history WHERE account_id = a.id)
    `),
    db.execute(`
      SELECT
        COALESCE(SUM(CASE WHEN a.type IN ('depository','investment') OR (a.type = 'other' AND bh.balance > 0) THEN bh.balance ELSE 0 END), 0) -
        COALESCE(SUM(CASE WHEN a.type IN ('credit','loan') THEN bh.balance ELSE 0 END), 0) AS net_worth
      FROM accounts a
      JOIN balance_history bh ON bh.account_id = a.id
      WHERE a.excluded = 0
        AND bh.date = (SELECT MAX(date) FROM balance_history WHERE account_id = a.id)
    `),
  ]);

  const cashRow = cashRes.rows[0]       as unknown as { cash: number };
  const liqRow  = liquidRes.rows[0]     as unknown as { liquid: number };
  const retRow  = retirementRes.rows[0] as unknown as { retirement: number };
  const debtRow = debtRes.rows[0]       as unknown as { total_debt: number };
  const loanRow = loanRes.rows[0]       as unknown as { loan_debt: number };
  const nwRow   = nwRes.rows[0]         as unknown as { net_worth: number };

  return {
    avgMonthlyExpenses: avgs.avgExpenses,
    monthlyIncome:      avgs.avgIncome,
    monthlySavings:     avgs.avgSavings,
    cash:               Number(cashRow.cash),
    liquid:             Number(liqRow.liquid),
    retirement:         Number(retRow.retirement),
    totalDebt:          Number(debtRow.total_debt),
    loanDebt:           Number(loanRow.loan_debt),
    netWorth:           Number(nwRow.net_worth),
    basis:              avgs.basis,
    basisLabel:         avgs.basisLabel,
  };
}

export type HealthHistoryPeriod = {
  period: string;
  asOf: string;
  cash: number;
  liquid: number;
  retirement: number;
  totalDebt: number;
  loanDebt: number;
  netWorth: number;
  avgMonthlyExpenses: number;
  monthlyIncome: number;
  monthlySavings: number;
  basis: MetricBasis;
  basisLabel: string;
};

const HISTORY_MIN_MONTHS = 6;

/**
 * HealthData's fields, tracked over time. Field names deliberately mirror
 * HealthData (avgMonthlyExpenses/monthlyIncome/monthlySavings, not
 * avgExpenses/avgIncome/avgSavings) so the live-snapshot and history types
 * can't drift apart.
 *
 * No FIRE/runway/severity derivation here -- withdrawal rate, growth rate,
 * and the spend/savings dial overrides are UI-local state (see tui/Health.tsx
 * and gui's Health.tsx), not persisted settings, so gui/tui re-run the pure
 * functions in health-metrics.ts per period with their own live dial values.
 *
 * History starts once there are HISTORY_MIN_MONTHS of transaction data behind
 * a period; earlier ones are omitted (before the `periods` slice), so it is
 * empty with no transactions or less data than that. From there to 12 months,
 * averages are over the months that exist. The live snapshot has no minimum.
 *
 * One windowed query for the balance fields (getHealthBalanceHistory), plus
 * one getTrailing12moTotalsAsOf call per period for the trailing-12mo
 * averages -- see that function's doc comment for why the latter can't be
 * folded into a single query the way the former is.
 */
export async function getHealthHistory(
  granularity: NetWorthGranularity = 'month',
  periods?: number,
): Promise<HealthHistoryPeriod[]> {
  const balanceRows = await getHealthBalanceHistory(granularity);
  const months = await Promise.all(balanceRows.map((row) => getMonthsOfDataAsOf(row.asOf)));
  const eligible = balanceRows.filter((_, i) => (months[i] ?? 0) >= HISTORY_MIN_MONTHS);
  const limited = periods !== undefined && periods > 0 ? eligible.slice(-periods) : eligible;
  const basis: MetricBasis = 'trailing-365d';
  const basisLabel = BASIS_LABEL[basis];
  return Promise.all(limited.map(async (row) => {
    const avgs = await getTrailing12moTotalsAsOf(row.asOf);
    return {
      period:             row.period,
      asOf:               row.asOf,
      cash:               row.cash,
      liquid:             row.liquid,
      retirement:         row.retirement,
      totalDebt:          row.totalDebt,
      loanDebt:           row.loanDebt,
      netWorth:           row.netWorth,
      avgMonthlyExpenses: avgs.avgExpenses,
      monthlyIncome:      avgs.avgIncome,
      monthlySavings:     avgs.avgSavings,
      basis,
      basisLabel,
    };
  }));
}

export function yearsToFire(
  netWorth: number,
  monthlySavings: number,
  target: number,
  annualGrowthPct: number,
): number | null {
  if (target <= 0) return 0;
  if (netWorth >= target) return 0;
  const r = Math.pow(1 + annualGrowthPct / 100, 1 / 12) - 1;
  try {
    const months = calcN(-netWorth, target, -monthlySavings, r);
    return isFinite(months) && months > 0 && months <= 1200 ? months / 12 : null;
  } catch {
    return null;
  }
}

export function coastYears(
  netWorth: number,
  fireNumber: number,
  growthPct: number,
): number | null {
  if (netWorth <= 0 || fireNumber <= 0) return null;
  if (netWorth >= fireNumber) return 0;
  try {
    const yr = calcN(-netWorth, fireNumber, 0, growthPct / 100);
    return isFinite(yr) && yr > 0 && yr <= 200 ? yr : null;
  } catch {
    return null;
  }
}

export { computeSavingsRate } from './savings-rate.js';

// FIRE/runway/debt-payoff math and severity bands live in health-metrics.ts
// (DB-free, so the gui renderer bundle can import them without pulling in
// db.ts) -- re-exported here so existing `from './health.js'` imports (tui)
// keep working unchanged.
export {
  computeFireRunwayMetrics,
  savingsRateSeverity,
  runwaySeverity,
  debtPayoffSeverity,
} from './health-metrics.js';
