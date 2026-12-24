/*
 * Loan payoff planner – projects an Indian reducing-balance loan from
 * today's outstanding balance and compares payoff strategies.
 *
 * Copyright (C) 2026  Arjun Krishna Babu
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

'use strict';

/* ==========================================================================
   PART 1 – CALCULATION ENGINE

   Pure functions, no DOM access. Everything here can be driven from the
   browser console for testing.

   All money is held as integer paise. Rates are given as an annual
   percentage and converted with the Indian lending convention: the monthly
   rate is the nominal annual rate divided by 12 (9% p.a. -> 0.75%/month),
   never the twelfth root of the effective rate.
   ========================================================================== */

const MAX_MONTHS = 1200; // 100 years; a runaway simulation trips this

function toPaise(rupees) {
  return Math.round(Number(rupees) * 100);
}

function toRupees(paise) {
  return paise / 100;
}

/**
 * Instalments are whole rupees, rounded to the nearest – the figure a lender
 * quotes and every other calculator shows. Rounding leaves the schedule a
 * little short or long by the end. The final instalment covers the
 * difference; see `target` in buildSchedule.
 */
function roundToRupee(paise) {
  return Math.round(paise / 100) * 100;
}

function monthlyRate(annualPercent) {
  return annualPercent / 12 / 100;
}

/**
 * The instalment that amortises `balance` over exactly `months` at `r`.
 * EMI = P.r.(1+r)^n / ((1+r)^n - 1)
 */
function emiFor(balance, r, months) {
  if (months <= 0 || balance <= 0) return 0;
  if (r === 0) return roundToRupee(balance / months);
  const factor = Math.pow(1 + r, months);
  return roundToRupee((balance * r * factor) / (factor - 1));
}

/**
 * How many instalments of `emi` clear `balance` at `r`.
 * n = -ln(1 - B.r/EMI) / ln(1+r)
 * Returns Infinity when the instalment never covers the interest.
 */
function monthsFor(balance, r, emi) {
  if (balance <= 0) return 0;
  if (emi <= 0) return Infinity;
  if (r === 0) return Math.ceil(balance / emi);
  if (emi <= balance * r) return Infinity;
  const n = -Math.log(1 - (balance * r) / emi) / Math.log(1 + r);
  return Math.ceil(n - 1e-9);
}

/**
 * What is still owed after `months` instalments of `emi`. Negative when they
 * pay more than the balance needs.
 * B.(1+r)^n - EMI.((1+r)^n - 1) / r
 */
function balanceAfter(balance, r, emi, months) {
  if (r === 0) return balance - emi * months;
  const factor = Math.pow(1 + r, months);
  return balance * factor - (emi * (factor - 1)) / r;
}

/**
 * Unroll scenario rules into a flat list of month-keyed events, so the
 * simulator never needs a notion of recurrence.
 *
 * Rule shapes (amounts in paise, like everything else in the engine):
 *   { kind: 'recurring', amount, everyK, startMonth, endType, endValue }
 *       endType: 'forever' | 'count' | 'until'
 *   { kind: 'oneoff', month, amount, mode }     mode: 'tenure' | 'emi'
 *   { kind: 'rate', month, rate, mode }         mode: 'keep' | 'recompute'
 *
 * Months are relative to the as-of point (1 = the first projected month);
 * `offset` shifts them onto the schedule's absolute month numbering.
 */
function expandRules(rules, offset, horizon) {
  offset = offset || 0;
  horizon = horizon || MAX_MONTHS;
  const events = [];

  rules.forEach(function (rule) {
    if (rule.kind === 'recurring') {
      const every = Math.max(1, Math.round(rule.everyK || 1));
      let month = Math.max(1, Math.round(rule.startMonth || 1));
      let fired = 0;
      while (month <= horizon) {
        if (rule.endType === 'count' && fired >= rule.endValue) break;
        if (rule.endType === 'until' && month > rule.endValue) break;
        events.push({
          month: month + offset,
          type: 'prepay',
          amount: rule.amount,
          // An "extra payment" that lowers the EMI defeats its own purpose,
          // so recurring extras are always tenure-reducing.
          mode: 'tenure',
          source: rule.id
        });
        month += every;
        fired += 1;
      }
    } else if (rule.kind === 'oneoff') {
      events.push({
        month: Math.max(1, Math.round(rule.month)) + offset,
        type: 'prepay',
        amount: rule.amount,
        mode: rule.mode || 'tenure',
        source: rule.id
      });
    } else if (rule.kind === 'rate') {
      events.push({
        month: Math.max(1, Math.round(rule.month)) + offset,
        type: 'rate',
        rate: rule.rate,
        mode: rule.mode || 'keep',
        source: rule.id
      });
    }
  });

  return events;
}

/**
 * The single simulation primitive. Takes a starting balance and an
 * instalment, so it serves every curve in the app: the original trajectory
 * runs from the sanctioned amount at startMonth 0, each scenario runs from
 * today's outstanding at startMonth k.
 *
 * Returns { rows, totalInterest, totalPaid, totalExtra, months, lastMonth,
 *           finalEmi, error }.
 */
function buildSchedule(opts) {
  let balance = opts.balance;
  let r = monthlyRate(opts.annualRate);
  let emi = opts.emi;
  const startMonth = opts.startMonth || 0;
  const events = opts.events || [];

  const byMonth = {};
  events.forEach(function (ev) {
    (byMonth[ev.month] = byMonth[ev.month] || []).push(ev);
  });

  const rows = [];
  let totalInterest = 0;
  let totalPaid = 0;
  let totalExtra = 0;
  let month = startMonth;

  if (balance <= 0) {
    return { rows: rows, totalInterest: 0, totalPaid: 0, totalExtra: 0,
             months: 0, lastMonth: startMonth, finalEmi: emi, error: null };
  }

  /**
   * The month the loan must be cleared by.
   *
   * A whole-rupee EMI almost never divides the balance exactly. Round ₹50L at
   * 8.5% over 240 months to the nearest rupee and the real term becomes
   * 240.0023 months, so paying that instalment every month would leave about
   * ₹100 trailing into a 241st month. A 240-month loan runs 240 months, so
   * when the tenure is known (`termMonths`) the instalment in that month
   * covers whatever is left. A lender does the same.
   *
   * With no tenure given, the term is whatever the closed form works out to.
   *
   * Either way it holds until an event moves it. Only a rate change that keeps
   * the EMI can push it back.
   */
  let target = startMonth + (opts.termMonths != null ? opts.termMonths : monthsFor(balance, r, emi));
  // Instalments still to come after month `from`. The formula rounds up, so on
  // its own it can count one more than the loan has left.
  const monthsLeft = function (from) {
    return Math.min(target - from, monthsFor(balance, r, emi));
  };

  while (balance > 0) {
    if (rows.length >= MAX_MONTHS) {
      return { rows: rows, error: 'This loan does not close within 100 years. Check the EMI and rate.' };
    }
    month += 1;
    const due = byMonth[month] || [];

    // 1. Rate resets take effect at the start of the month.
    for (let i = 0; i < due.length; i++) {
      if (due[i].type !== 'rate') continue;
      const newR = monthlyRate(due[i].rate);
      if (newR === r) continue;
      if (due[i].mode === 'recompute') {
        // Keep the payoff date implied by the old rate; move the EMI instead.
        const left = monthsLeft(month - 1);
        if (left !== Infinity) {
          emi = emiFor(balance, newR, left);
          target = month - 1 + left;
        }
        r = newR;
      } else {
        // Keep the EMI; the payoff date moves to wherever the new rate puts it.
        r = newR;
        target = month - 1 + monthsFor(balance, r, emi);
      }
    }

    // 2. The instalment.
    const interest = Math.round(balance * r);
    if (emi <= interest) {
      return {
        rows: rows,
        error: 'An EMI of ' + formatINR(toRupees(emi)) + ' does not cover the ' +
               formatINR(toRupees(interest)) + ' of interest due in month ' + month +
               '. The balance would grow forever.'
      };
    }

    const opening = balance;
    const payoff = balance + interest;
    let paid, principal;
    if (emi >= payoff || month >= target) {
      // Final instalment. It clears whatever is left, so it can be a little
      // smaller or a little larger than the rest, depending on which way the
      // EMI was rounded.
      paid = payoff;
      principal = balance;
    } else {
      paid = emi;
      principal = emi - interest;
    }
    balance -= principal;

    // 3. Prepayments land at the end of the month.
    let prepaid = 0;
    for (let j = 0; j < due.length; j++) {
      if (due[j].type !== 'prepay' || balance <= 0) continue;
      // The last occurrence of a recurring rule routinely overshoots; clamp
      // it to the payoff amount rather than treating it as an error.
      const amount = Math.min(due[j].amount, balance);
      if (amount <= 0) continue;
      const left = monthsLeft(month);
      balance -= amount;
      prepaid += amount;
      if (due[j].mode === 'emi' && balance > 0) {
        // Hold the payoff date, lower the instalment.
        emi = emiFor(balance, r, left);
        target = month + left;
      } else {
        // Paying early can bring the payoff date forward, never push it back.
        target = month + monthsLeft(month);
      }
    }

    totalInterest += interest;
    totalPaid += paid + prepaid;
    totalExtra += prepaid;

    rows.push({
      month: month,
      openingBalance: opening,
      emi: paid,
      interest: interest,
      principal: principal,
      prepayment: prepaid,
      closingBalance: balance
    });
  }

  return {
    rows: rows,
    totalInterest: totalInterest,
    totalPaid: totalPaid,
    totalExtra: totalExtra,
    months: rows.length,
    lastMonth: month,
    finalEmi: emi,
    error: null
  };
}

/** Closing balance at absolute month k, for the scheduled-vs-actual gap. */
function balanceAtMonth(rows, k) {
  if (!rows.length) return 0;
  if (k < rows[0].month) return rows[0].openingBalance;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].month === k) return rows[i].closingBalance;
  }
  return 0; // past the payoff
}

/** Scenario measured against the do-nothing baseline. */
function compare(scenario, baseline) {
  const extra = scenario.totalExtra - baseline.totalExtra;
  const saved = baseline.totalInterest - scenario.totalInterest;
  return {
    monthsSaved: baseline.months - scenario.months,
    interestSaved: saved,
    extraPaid: extra,
    // What each extra rupee buys back in interest. Makes a 5k plan and a
    // 15k plan comparable instead of "more is obviously better".
    savedPerRupee: extra > 0 ? saved / extra : null
  };
}

/* ==========================================================================
   PART 2 – DOM LAYER
   ========================================================================== */

const rupeeFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0
});

function formatINR(rupees) {
  if (!isFinite(rupees)) return '–';
  return rupeeFormatter.format(rupees);
}

/** An amount for display. null means there is no figure to show. */
function formatPaise(paise) {
  return paise == null ? '–' : formatINR(toRupees(paise));
}

function formatMonths(n) {
  if (!isFinite(n)) return '–';
  const sign = n < 0 ? '-' : '';
  n = Math.abs(n);
  const y = Math.floor(n / 12);
  const m = n % 12;
  if (y && m) return sign + y + 'y ' + m + 'm';
  if (y) return sign + y + 'y';
  return sign + m + 'm';
}

function $(id) {
  return document.getElementById(id);
}

function parseNum(value, fallback) {
  const n = parseFloat(value);
  return isFinite(n) ? n : fallback;
}

/* ---- rupee fields with live grouping ---------------------------------- */

// Amount fields are type="text" rather than type="number" so they can carry
// commas as you type: a number input rejects them outright, and rupee figures
// in lakhs are close to unreadable without the Indian 2-2-3 grouping.

const MAX_AMOUNT_DIGITS = 12;

/**
 * The number in an amount field, without its commas: '₹42,13,456.78' ->
 * '4213456.78'. Bank statements quote paise, so the decimal point has to be
 * kept: dropping it would make the amount a hundred times too big. A point
 * before any digit is not a decimal point, as in 'Rs. 500'.
 */
function plainAmount(value) {
  const parts = String(value).replace(/[^\d.]/g, '').replace(/^\.+/, '').split('.');
  const rupees = parts[0].slice(0, MAX_AMOUNT_DIGITS).replace(/^0+(?=\d)/, '');
  return parts.length > 1 ? rupees + '.' + parts[1].slice(0, 2) : rupees;
}

/** '4200000.5' -> '42,00,000.5' */
function groupIndian(amount) {
  if (amount === '') return '';
  const parts = amount.split('.');
  return Number(parts[0]).toLocaleString('en-IN') + (parts.length > 1 ? '.' + parts[1] : '');
}

/** Value of an amount field in rupees; null when the field is empty. */
function parseAmount(value) {
  const amount = plainAmount(value);
  return amount === '' ? null : Number(amount);
}

/**
 * Regroup the field in place, keeping the caret against the same digit rather
 * than letting inserted commas push it around.
 */
function formatAmountField(el) {
  const caret = el.selectionStart;
  const typedBeforeCaret = plainAmount(String(el.value).slice(0, caret)).length;
  const formatted = groupIndian(plainAmount(el.value));
  if (formatted === el.value) return;
  el.value = formatted;

  let pos = 0, seen = 0;
  while (pos < formatted.length && seen < typedBeforeCaret) {
    if (/[\d.]/.test(formatted.charAt(pos))) seen++;
    pos++;
  }
  try { el.setSelectionRange(pos, pos); } catch (e) { /* field not focused */ }
}

/* ---- dates ------------------------------------------------------------- */

// A date input orders the date by the browser's language, not the page's:
// the same box shows 06/01/2021 to one person and 01/06/2021 to another.
// The picker is still the best way to enter a date, so it stays. The text
// beside it spells the date out so it reads the same for everyone.

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                     'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2021-06-01' -> '1 Jun 2021'; '' for anything unparseable. */
function formatLongDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso == null ? '' : iso));
  if (!m) return '';
  const month = Number(m[2]);
  if (month < 1 || month > 12) return '';
  return Number(m[3]) + ' ' + MONTH_NAMES[month - 1] + ' ' + m[1];
}

/* ---- state ---------------------------------------------------------- */

let nextId = 1;
function makeId() {
  return 'i' + nextId++;
}

const state = {
  original: {
    principal: 5000000,
    rate: 8.5,
    years: 20,
    months: 0,
    startDate: todayISO(),
    emiPaid: null // null = use the contractual EMI
  },
  current: {
    isFresh: false,
    asOfDate: todayISO(),
    outstanding: null, // blank = track the scheduled balance; see buildModel
    rate: null,        // blank = follow the original loan's rate

    emi: null // null = carry the original EMI forward
  },
  // Loan-level, not scenario-level – see buildModel.
  rateChanges: [],
  scenarios: [
    { id: 'baseline', name: 'Do nothing', rules: [] }
  ],
  scheduleScenario: 'baseline',
  scheduleView: 'yearly'
};

function todayISO() {
  const d = new Date();
  return d.getFullYear() + '-' +
         String(d.getMonth() + 1).padStart(2, '0') + '-' +
         String(d.getDate()).padStart(2, '0');
}

/* ---- derived model --------------------------------------------------- */

function monthsBetween(fromISO, toISO) {
  const a = new Date(fromISO + 'T00:00:00');
  const b = new Date(toISO + 'T00:00:00');
  if (isNaN(a) || isNaN(b)) return 0;
  const n = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
  return Math.max(0, n);
}

/** The first day of the month `monthNumber` months after a date. */
function monthAfter(startISO, monthNumber) {
  const d = new Date(startISO + 'T00:00:00');
  // Go to the 1st before moving. Otherwise a month after 31 January is
  // 31 February, which JavaScript turns into 3 March.
  d.setDate(1);
  d.setMonth(d.getMonth() + monthNumber);
  return d;
}

function monthLabel(startISO, monthNumber) {
  const d = monthAfter(startISO, monthNumber);
  if (isNaN(d)) return 'Month ' + monthNumber;
  // Not toLocaleDateString: en-IN spells September "Sept", while the date
  // text beside each picker uses MONTH_NAMES.
  return MONTH_NAMES[d.getMonth()] + ' ' + d.getFullYear();
}

/** The UI holds rule amounts in rupees; the engine wants paise. */
function rulesToPaise(rules) {
  return rules.map(function (rule) {
    if (rule.kind === 'rate') return rule;
    const copy = Object.assign({}, rule);
    copy.amount = toPaise(rule.amount);
    return copy;
  });
}

/**
 * Everything the renderers need, computed from state in one place.
 */
function buildModel() {
  const o = state.original;
  const c = state.current;

  const principal = toPaise(o.principal);
  const tenure = Math.round(o.years * 12 + o.months);
  const r = monthlyRate(o.rate);

  const contractualEmi = emiFor(principal, r, tenure);
  const paidEmi = o.emiPaid == null ? contractualEmi : toPaise(o.emiPaid);

  const contractual = buildSchedule({
    balance: principal, annualRate: o.rate, emi: contractualEmi, startMonth: 0,
    termMonths: tenure
  });
  const original = buildSchedule({
    balance: principal, annualRate: o.rate, emi: paidEmi, startMonth: 0,
    // Pay more than the contractual EMI and the loan ends early by itself. Pay
    // less and it really does take longer. So hold the loan to its stated
    // tenure only when the instalment covers the contractual one. Otherwise
    // the shortfall turns into a balloon payment that never happened.
    termMonths: paidEmi >= contractualEmi ? tenure : null
  });

  const asOfMonth = c.isFresh ? 0 : monthsBetween(o.startDate, c.asOfDate);

  // Without a workable original loan there is no schedule, so no scheduled
  // balance either. It has to be null: a balance of 0 means the loan is paid
  // off, which is the opposite of what went wrong.
  const loanError = principal <= 0 ? 'Enter the sanctioned amount of the original loan.'
                : tenure <= 0 ? 'Enter a tenure for the original loan.'
                : original.error;
  const scheduledBalance = loanError ? null : balanceAtMonth(original.rows, asOfMonth);

  // Left blank, the outstanding follows the scheduled balance. The page then
  // opens on a loan that is exactly on schedule, and changing the sanctioned
  // amount moves the outstanding with it. Otherwise a figure from the old loan
  // would stay behind and claim you are far behind schedule.
  const outstandingIsAuto = !c.isFresh && c.outstanding == null;
  const outstanding = c.isFresh ? principal
                  : outstandingIsAuto ? scheduledBalance
                  : toPaise(c.outstanding);

  // Left blank, the current rate follows the original rate. Changing the
  // original then moves both, instead of leaving a stale figure here. The EMI
  // works the same way. A brand-new loan ignores both boxes, which are greyed
  // out but can still hold a figure typed earlier.
  const currentRate = (c.isFresh || c.rate == null) ? o.rate : c.rate;
  const currentEmi = (c.isFresh || c.emi == null) ? paidEmi : toPaise(c.emi);
  const aheadBy = loanError ? null : scheduledBalance - outstanding;

  // The plans can still run from an outstanding balance you typed yourself.
  const blockedBy = c.isFresh || outstandingIsAuto ? loanError : null;

  // Rate resets belong to the loan, not to a payoff plan: they happen whatever
  // you do. So every scenario gets them. That keeps the comparison fair, and
  // saves you repeating the same rule on each card.
  const rateEvents = expandRules(state.rateChanges.map(function (rc) {
    return { kind: 'rate', id: rc.id, month: rc.month, rate: rc.rate, mode: rc.mode };
  }), asOfMonth, MAX_MONTHS);

  // The loan above closes on its stated end date, so the projections must
  // too. Otherwise the same loan shows two different end dates.
  //
  // Rounding pulls them apart. A whole-rupee EMI leaves about ₹100 unpaid,
  // which is enough to need a 241st month on a 240-month loan. Capping the
  // term ends the loan on time and lets the last instalment cover the rest,
  // the way a bank does.
  //
  // Only cap a loan that was going to finish on time anyway. When the balance
  // is behind schedule or the EMI is too small, the loan really does need
  // longer, and capping it would hide the shortfall in the last instalment.
  //
  // The size of what is left at the end tells the two apart. Rounding an EMI
  // to the rupee leaves it at most half a rupee short each month, so whatever
  // that adds up to over the loan is rounding, and anything more is a real
  // shortfall. A balance within a rupee counts as on schedule, as it does in
  // the headline.
  //
  // A rate change can still move the end date from there; buildSchedule does
  // that in the month the change happens.
  const remainingTerm = tenure - asOfMonth;
  const currentR = monthlyRate(currentRate);
  const leftAtEnd = balanceAfter(outstanding - toPaise(1), currentR, currentEmi, remainingTerm);
  const mostRounding = -balanceAfter(0, currentR, toPaise(0.5), tenure);
  const cappedTerm = remainingTerm > 0 && leftAtEnd <= mostRounding ? remainingTerm : null;

  const results = state.scenarios.map(function (sc) {
    if (blockedBy) return { scenario: sc, run: { rows: [], error: blockedBy } };
    const events = expandRules(rulesToPaise(sc.rules), asOfMonth, MAX_MONTHS).concat(rateEvents);
    const run = buildSchedule({
      balance: outstanding,
      annualRate: currentRate,
      emi: currentEmi,
      startMonth: asOfMonth,
      termMonths: cappedTerm,
      events: events
    });
    return { scenario: sc, run: run };
  });

  const baseline = results[0].run;
  results.forEach(function (res) {
    res.delta = res.run.error || baseline.error ? null : compare(res.run, baseline);
  });

  return {
    principal: principal,
    tenure: tenure,
    contractualEmi: contractualEmi,
    paidEmi: paidEmi,
    contractual: contractual,
    original: original,
    loanError: loanError,
    asOfMonth: asOfMonth,
    outstanding: outstanding,
    currentRate: currentRate,
    currentEmi: currentEmi,
    // Held to the stated tenure like the plans, so the two always agree.
    remainingAtCurrentEmi: blockedBy ? null
      : Math.min(monthsFor(outstanding, currentR, currentEmi),
                 cappedTerm == null ? Infinity : cappedTerm),
    scheduledBalance: scheduledBalance,
    outstandingIsAuto: outstandingIsAuto,
    exceedsPrincipal: outstanding > principal,
    aheadBy: aheadBy,
    results: results,
    startDate: o.startDate
  };
}

/* ---- input panels ---------------------------------------------------- */

// Fields holding rupee amounts, which get live comma grouping.
const AMOUNT_FIELDS = ['orig-principal', 'orig-emi', 'cur-outstanding', 'cur-emi'];

// The inputs inside #panel-current .fields, switched off for a brand-new loan.
// The rate changes below them sit outside .fields and stay live.
const CURRENT_FIELDS = ['cur-date', 'cur-outstanding', 'cur-rate', 'cur-emi'];

// A number input turns anything that is not a valid number into an empty
// string: "5 ", " 5", "5." and "5a" all read back as "". Treating that as 0
// would quietly recalculate the loan at 0% a year, or at a zero tenure. So on
// these fields a blank reading means "keep the last good value". So does a
// number outside the field's min and max, such as a typed -5% (see inRange).
// Amount fields are excluded: there, blank really does mean "use the default".
const KEEP_ON_BLANK = ['orig-rate', 'orig-years', 'orig-months', 'cur-rate',
                     'orig-start', 'cur-date'];

function bindInputs() {
  // [ id, apply, onCleared? ]. onCleared runs when a KEEP_ON_BLANK field is
  // left empty. Leaving the field is the only way to tell a deliberate clear
  // from the half-typed values a number input reports as "".
  const map = [
    ['orig-principal', function (v) { state.original.principal = parseAmount(v) || 0; }],
    ['orig-rate', function (v) { state.original.rate = parseNum(v, 0); }],
    ['orig-years', function (v) { state.original.years = parseNum(v, 0); }],
    ['orig-months', function (v) { state.original.months = parseNum(v, 0); }],
    ['orig-start', function (v) { state.original.startDate = v; }],
    ['orig-emi', function (v) { state.original.emiPaid = parseAmount(v); }],
    ['cur-date', function (v) { state.current.asOfDate = v; }],
    ['cur-outstanding', function (v) { state.current.outstanding = parseAmount(v); }],
    ['cur-rate', function (v) { state.current.rate = parseNum(v, 0); },
                 function () { state.current.rate = null; }],
    ['cur-emi', function (v) { state.current.emi = parseAmount(v); }]
  ];

  map.forEach(function (entry) {
    const el = $(entry[0]);
    const apply = entry[1];
    const onCleared = entry[2];
    const isAmount = AMOUNT_FIELDS.indexOf(entry[0]) !== -1;
    const keepOnBlank = KEEP_ON_BLANK.indexOf(entry[0]) !== -1;

    el.addEventListener('input', function () {
      if (isAmount) formatAmountField(el);
      if (keepOnBlank && needsRestore(el)) return; // see inRange
      apply(el.value);
      render();
    });

    // Leaving a field mid-edit shouldn't strand a blank or out-of-range box
    // over a live value. Only a blank one counts as a deliberate clear.
    if (keepOnBlank) {
      el.addEventListener('blur', function () {
        if (!needsRestore(el)) return;
        if (el.value === '' && onCleared) onCleared();
        fillInputs();
        render();
      });
    }
  });

  $('is-fresh').addEventListener('change', function () {
    state.current.isFresh = this.checked;
    render();
  });

  $('schedule-scenario').addEventListener('change', function () {
    state.scheduleScenario = this.value;
    render();
  });

  Array.prototype.forEach.call(document.querySelectorAll('input[name="schedule-view"]'), function (el) {
    el.addEventListener('change', function () {
      state.scheduleView = this.value;
      render();
    });
  });

  $('add-scenario').addEventListener('click', function () {
    state.scenarios.push({
      id: makeId(),
      name: newScenarioName(),
      rules: [defaultRule('recurring')]
    });
    renderAll();
  });
}

function fillInputs() {
  const o = state.original, c = state.current;
  $('orig-principal').value = groupIndian(String(o.principal));
  $('orig-rate').value = o.rate;
  $('orig-years').value = o.years;
  $('orig-months').value = o.months;
  $('orig-start').value = o.startDate;
  $('orig-emi').value = o.emiPaid == null ? '' : groupIndian(String(o.emiPaid));
  $('cur-date').value = c.asOfDate;
  $('cur-outstanding').value = c.outstanding == null ? '' : groupIndian(String(c.outstanding));
  $('cur-rate').value = c.rate == null ? '' : c.rate;
  $('cur-emi').value = c.emi == null ? '' : groupIndian(String(c.emi));
  $('is-fresh').checked = c.isFresh;
}

/* ---- scenario editor -------------------------------------------------- */

function defaultRateChange() {
  return { id: makeId(), month: 12, rate: buildModel().currentRate + 0.5, mode: 'keep' };
}

function defaultRule(kind) {
  if (kind === 'oneoff') {
    return { id: makeId(), kind: 'oneoff', month: 1, amount: 100000, mode: 'tenure' };
  }
  return {
    id: makeId(), kind: 'recurring', amount: 5000, everyK: 1,
    startMonth: 1, endType: 'forever', endValue: 12
  };
}

function nameTaken(name) {
  return state.scenarios.some(function (sc) { return sc.name === name; });
}

/** 'Scenario 3', or the next number not already in use. */
function newScenarioName() {
  let n = state.scenarios.length;
  while (nameTaken('Scenario ' + n)) n += 1;
  return 'Scenario ' + n;
}

/** 'Bonus' -> 'Bonus (copy)', then 'Bonus (copy 2)' and so on. */
function copyName(name) {
  const base = name.replace(/ \(copy(?: \d+)?\)$/, '');
  let copy = base + ' (copy)';
  for (let n = 2; nameTaken(copy); n += 1) copy = base + ' (copy ' + n + ')';
  return copy;
}

function findScenario(id) {
  for (let i = 0; i < state.scenarios.length; i++) {
    if (state.scenarios[i].id === id) return state.scenarios[i];
  }
  return null;
}

function findRule(scenario, id) {
  for (let i = 0; i < scenario.rules.length; i++) {
    if (scenario.rules[i].id === id) return scenario.rules[i];
  }
  return null;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (ch) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

// Rule rows read as a sentence – "Pay an extra [5,000] every [1] month(s)" –
// so the controls have no visible label of their own. Each one carries an
// aria-label instead, or a screen reader announces three anonymous fields.

// Months count from 1, your next EMI, so month fields start at 1.
const MONTH_LIMITS = { min: 1, step: 1 };
const RATE_LIMITS = { min: 0, max: 100, step: 0.05 };

function num(value, field, label, limits) {
  return '<input class="num" type="number" data-field="' + field +
         '" aria-label="' + escapeHtml(label) + '"' +
         ' min="' + limits.min + '"' +
         (limits.max == null ? '' : ' max="' + limits.max + '"') +
         ' step="' + limits.step + '"' +
         ' value="' + escapeHtml(value) + '">';
}

// min and max stop the arrows going out of range, but not typing. A typed -3
// would otherwise show in the box while the engine quietly used 1. So an
// out-of-range value is ignored like a blank one, and leaving the field puts
// the last good value back.
function inRange(el) {
  if (el.value === '') return false;
  const n = Number(el.value);
  if (!isFinite(n)) return false;
  if (el.min !== '' && n < Number(el.min)) return false;
  if (el.max !== '' && n > Number(el.max)) return false;
  return true;
}

/** True when a field was left blank or out of range, so needs its value back. */
function needsRestore(el) {
  return el.type === 'number' ? !inRange(el) : el.value === '';
}

/** Rupee input inside a rule row – text, so it can carry commas as you type. */
function money(value, field, label) {
  return '<input class="num wide money" type="text" inputmode="decimal" autocomplete="off"' +
         ' data-field="' + field + '" aria-label="' + escapeHtml(label) + '"' +
         ' value="' + escapeHtml(groupIndian(String(value))) + '">';
}

function select(value, field, label, options) {
  let html = '<select data-field="' + field + '" aria-label="' + escapeHtml(label) + '">';
  options.forEach(function (opt) {
    html += '<option value="' + opt[0] + '"' + (opt[0] === value ? ' selected' : '') +
            '>' + escapeHtml(opt[1]) + '</option>';
  });
  return html + '</select>';
}

/**
 * The × button. Its name has to be the aria-label: for a button the content
 * wins over `title`, so the glyph alone would announce as "times". The glyph
 * is hidden from the accessibility tree and `title` stays for the mouse.
 */
function removeButton(action, label) {
  return '<button class="icon" data-action="' + action + '"' +
         ' aria-label="' + escapeHtml(label) + '" title="' + escapeHtml(label) + '">' +
         '<span aria-hidden="true">&times;</span></button>';
}

function ruleHtml(rule, index) {
  let body = '';
  let kind;

  if (rule.kind === 'recurring') {
    kind = 'Recurring extra payment';
    body =
      'Pay an extra ' + money(rule.amount, 'amount', 'Extra amount in rupees') +
      ' every ' + num(rule.everyK, 'everyK', 'Pay every how many months', MONTH_LIMITS) + ' month(s),' +
      ' starting month ' + num(rule.startMonth, 'startMonth', 'Starting month', MONTH_LIMITS) + ', ' +
      select(rule.endType, 'endType', 'When the extra payments stop', [
        ['forever', 'until the loan closes'],
        ['count', 'for a number of payments'],
        ['until', 'until a given month']
      ]);
    if (rule.endType === 'count') {
      body += ' ' + num(rule.endValue, 'endValue', 'Number of payments', MONTH_LIMITS) + ' payment(s)';
    } else if (rule.endType === 'until') {
      body += ' month ' + num(rule.endValue, 'endValue', 'Last month', MONTH_LIMITS);
    }
  } else {
    kind = 'One-off prepayment';
    body =
      'Prepay ' + money(rule.amount, 'amount', 'Prepayment amount in rupees') +
      ' in month ' + num(rule.month, 'month', 'Month of the prepayment', MONTH_LIMITS) + ', ' +
      select(rule.mode, 'mode', 'What the prepayment reduces', [
        ['tenure', 'shortening the tenure'],
        ['emi', 'lowering the EMI']
      ]);
  }

  // A scenario can hold several rules, so the field names repeat. Grouping each
  // row under its kind is what tells them apart.
  return '<li class="rule" data-rid="' + rule.id + '" role="group"' +
    ' aria-label="' + escapeHtml(kind + ' ' + (index + 1)) + '">' +
    '<div class="rule-body">' + body + '</div>' +
    removeButton('remove-rule', 'Remove this ' + kind.toLowerCase()) +
    '</li>';
}

function rateChangeHtml(rc, index) {
  return '<li class="rule" data-rid="' + rc.id + '" role="group"' +
    ' aria-label="Rate change ' + (index + 1) + '">' +
    '<div class="rule-body">' +
      'Rate changes to ' + num(rc.rate, 'rate', 'New rate, percent a year', RATE_LIMITS) +
      '% p.a. in month ' +
      num(rc.month, 'month', 'Month the rate changes', MONTH_LIMITS) + ', ' +
      select(rc.mode, 'mode', 'How the rate change is applied', [
        ['keep', 'keeping the EMI (tenure moves)'],
        ['recompute', 'recomputing the EMI (tenure holds)']
      ]) +
    '</div>' +
    removeButton('remove-rate', 'Remove this rate change') +
  '</li>';
}

function renderRateChanges(model) {
  $('rate-change-list').innerHTML = state.rateChanges.map(rateChangeHtml).join('');
  $('rate-change-note').textContent = state.rateChanges.length
    ? 'Applied to every scenario, so the comparison stays like-for-like.'
    : 'None. Add one to model a floating-rate reset – it applies to every scenario.';
}

function bindRateChanges() {
  const list = $('rate-change-list');

  $('add-rate-change').addEventListener('click', function () {
    state.rateChanges.push(defaultRateChange());
    renderAll();
  });

  list.addEventListener('click', function (ev) {
    const button = ev.target.closest('button[data-action="remove-rate"]');
    if (!button) return;
    const rid = button.closest('.rule').dataset.rid;
    state.rateChanges = state.rateChanges.filter(function (rc) { return rc.id !== rid; });
    renderAll();
  });

  const apply = function (el) {
    const field = el.dataset.field;
    if (!field) return false;
    const rid = el.closest('.rule').dataset.rid;
    const rc = state.rateChanges.filter(function (x) { return x.id === rid; })[0];
    if (!rc) return false;
    if (el.tagName !== 'SELECT' && !inRange(el)) return false; // see inRange
    rc[field] = el.tagName === 'SELECT' ? el.value : parseNum(el.value, 0);
    return true;
  };

  // Neither field changes which controls are shown, so a results-only
  // re-render is enough and the field being edited keeps focus.
  list.addEventListener('input', function (ev) {
    if (apply(ev.target)) render();
  });
  list.addEventListener('change', function (ev) {
    if (ev.target.tagName === 'SELECT' && apply(ev.target)) render();
  });

  list.addEventListener('focusout', function (ev) {
    const el = ev.target;
    if (!el.dataset || !el.dataset.field || !needsRestore(el)) return;
    const ruleEl = el.closest('.rule');
    if (!ruleEl) return;
    const rc = state.rateChanges.filter(function (x) { return x.id === ruleEl.dataset.rid; })[0];
    if (rc) restoreFieldValue(el, rc[el.dataset.field]);
  });
}

/** The one-line result on a scenario card. */
function scenarioSummaryHtml(model, res) {
  if (res.run.error) return '<span class="bad">' + escapeHtml(res.run.error) + '</span>';
  let html = 'Closes ' + monthLabel(model.startDate, res.run.lastMonth) +
             ' · ' + formatPaise(res.run.totalInterest) + ' interest from here';
  if (res.delta && res.delta.monthsSaved > 0) {
    html += ' · <span class="good">' + formatMonths(res.delta.monthsSaved) + ' sooner</span>';
  }
  return html;
}

function scenarioHtml(sc, model, index) {
  const isBaseline = sc.id === 'baseline';

  const rules = sc.rules.length
    ? '<ul class="rules" aria-label="Extra payments in ' + escapeHtml(sc.name) + '">' +
      sc.rules.map(ruleHtml).join('') + '</ul>'
    : '<p class="muted">No extra payments – the loan carrying on exactly as it is. ' +
      'Every other scenario is measured against this one.</p>';

  // The baseline defines what "saved" means, so it must not take extra
  // payments: adding one would silently re-baseline every other row. A rate
  // reset is not a choice you make, so it stays available here.
  const addRule = isBaseline ? '' : '<div class="add-rule">' +
    '<button data-action="add-recurring">+ Recurring extra</button>' +
    '<button data-action="add-oneoff">+ One-off prepayment</button>' +
  '</div>';

  // tabindex lets keepFocus land on a card; it does not add a tab stop.
  return '<article class="scenario" tabindex="-1" data-sid="' + sc.id + '"' +
    ' aria-label="' + escapeHtml(sc.name) + '">' +
    '<header>' +
      '<span class="swatch" aria-hidden="true" style="background:' + colorFor(index) + '"></span>' +
      (isBaseline
        ? '<strong>' + escapeHtml(sc.name) + '</strong>'
        : '<input class="scenario-name" data-field="name" aria-label="Scenario name"' +
          ' value="' + escapeHtml(sc.name) + '">') +
      '<span class="spacer"></span>' +
      '<button data-action="duplicate">Duplicate</button>' +
      (isBaseline ? '' : '<button data-action="remove-scenario">Remove</button>') +
    '</header>' +
    '<p class="scenario-summary">' + scenarioSummaryHtml(model, model.results[index]) + '</p>' +
    rules +
    addRule +
  '</article>';
}

function renderScenarios(model) {
  $('scenario-list').innerHTML = state.scenarios.map(function (sc, i) {
    return scenarioHtml(sc, model, i);
  }).join('');
}

function bindScenarioList() {
  const list = $('scenario-list');

  // Structural changes rebuild the list; value edits only re-render results,
  // so typing does not steal focus from the field being typed into.
  list.addEventListener('click', function (ev) {
    const button = ev.target.closest('button');
    if (!button) return;
    const action = button.dataset.action;
    if (!action) return;

    const scEl = button.closest('.scenario');
    const sc = findScenario(scEl.dataset.sid);
    if (!sc) return;

    const isBaseline = sc.id === 'baseline';
    if (action === 'add-recurring' && !isBaseline) sc.rules.push(defaultRule('recurring'));
    else if (action === 'add-oneoff' && !isBaseline) sc.rules.push(defaultRule('oneoff'));
    else if (action === 'remove-rule') {
      const rid = button.closest('.rule').dataset.rid;
      sc.rules = sc.rules.filter(function (r) { return r.id !== rid; });
    } else if (action === 'remove-scenario') {
      state.scenarios = state.scenarios.filter(function (s) { return s.id !== sc.id; });
      if (state.scheduleScenario === sc.id) state.scheduleScenario = 'baseline';
    } else if (action === 'duplicate') {
      const copy = {
        id: makeId(),
        name: isBaseline ? newScenarioName() : copyName(sc.name),
        rules: sc.rules.map(function (r) {
          const clone = Object.assign({}, r);
          clone.id = makeId();
          return clone;
        })
      };
      if (!copy.rules.length) copy.rules.push(defaultRule('recurring'));
      state.scenarios.push(copy);
    }
    renderAll();
  });

  list.addEventListener('input', function (ev) {
    if (!applyFieldEdit(ev.target)) return;
    render();
  });

  // Selects change which inputs are relevant, so they need a rebuild.
  list.addEventListener('change', function (ev) {
    if (ev.target.tagName !== 'SELECT') return;
    if (!applyFieldEdit(ev.target)) return;
    renderAll();
  });

  list.addEventListener('focusout', function (ev) {
    const el = ev.target;
    if (!el.dataset || !el.dataset.field || !needsRestore(el)) return;
    const scEl = el.closest('.scenario');
    const ruleEl = el.closest('.rule');
    if (!scEl || !ruleEl) return;
    const sc = findScenario(scEl.dataset.sid);
    const rule = sc && findRule(sc, ruleEl.dataset.rid);
    if (rule) restoreFieldValue(el, rule[el.dataset.field]);
  });
}

/** Put a live value back into a field the user left blank or out of range. */
function restoreFieldValue(el, value) {
  if (value == null) return;
  el.value = el.classList.contains('money') ? groupIndian(String(value)) : value;
}

function applyFieldEdit(el) {
  const field = el.dataset.field;
  if (!field) return false;
  const scEl = el.closest('.scenario');
  const sc = findScenario(scEl.dataset.sid);
  if (!sc) return false;

  if (field === 'name') {
    sc.name = el.value;
    return true;
  }

  const ruleEl = el.closest('.rule');
  if (!ruleEl) return false;
  const rule = findRule(sc, ruleEl.dataset.rid);
  if (!rule) return false;

  if (el.tagName === 'SELECT') {
    rule[field] = el.value;
  } else if (el.classList.contains('money')) {
    formatAmountField(el);
    rule[field] = parseAmount(el.value) || 0;
  } else {
    if (!inRange(el)) return false; // see inRange
    rule[field] = parseNum(el.value, 0);
  }
  return true;
}

/* ---- summary panels --------------------------------------------------- */

/** When a loan with no EMIs behind it starts, as a sentence. */
function startText(startISO) {
  const today = todayISO();
  if (startISO === today) return 'This loan starts today.';
  // ISO dates sort in date order as plain text.
  return 'This loan ' + (startISO > today ? 'starts' : 'started') + ' on ' +
         formatLongDate(startISO) + '.';
}

function renderSummary(model) {
  const contractualClose = model.contractual.error
    ? '–' : monthLabel(model.startDate, model.contractual.lastMonth);

  let derived = 'Contractual EMI <strong>' + formatPaise(model.contractualEmi) + '</strong>' +
                ' – closes ' + contractualClose + '.';
  if (model.paidEmi > model.contractualEmi && !model.original.error) {
    derived += ' Paying ' + formatPaise(model.paidEmi) + ' instead closes it ' +
               monthLabel(model.startDate, model.original.lastMonth) + '.';
  }
  $('orig-derived').innerHTML = derived;
  if (state.original.emiPaid == null) {
    $('orig-emi').placeholder = groupIndian(String(toRupees(model.contractualEmi)));
  }

  $('orig-start-shown').textContent = formatLongDate(state.original.startDate);
  $('cur-date-shown').textContent = formatLongDate(state.current.asOfDate);

  // Greying the panel is not enough on its own: without the disabled property
  // a keyboard user tabs straight into fields that look inert and edits values
  // the model throws away.
  $('panel-current').classList.toggle('disabled', state.current.isFresh);
  CURRENT_FIELDS.forEach(function (id) { $(id).disabled = state.current.isFresh; });
  if (state.current.rate == null) {
    $('cur-rate').placeholder = String(model.currentRate);
  }
  if (state.current.emi == null) {
    $('cur-emi').placeholder = groupIndian(String(toRupees(model.paidEmi)));
  }
  // The placeholder tracks the sanctioned amount, so changing the loan moves
  // the assumed outstanding with it.
  $('cur-outstanding').placeholder = model.loanError
    ? '' : groupIndian(String(Math.round(toRupees(model.scheduledBalance))));

  // The help text repeats each default. A placeholder vanishes as soon as you
  // type, and not every screen reader reads it out.
  $('orig-emi-default').textContent = ', ' + formatPaise(model.contractualEmi);
  $('cur-outstanding-default').textContent = model.loanError
    ? '' : ', ' + formatPaise(model.scheduledBalance);
  $('cur-rate-default').textContent = ', ' + state.original.rate + '%';
  $('cur-emi-default').textContent = ', ' + formatPaise(model.paidEmi);

  const remaining = model.remainingAtCurrentEmi;
  $('cur-derived').innerHTML = state.current.isFresh
    ? 'Projecting from disbursal.'
    : '<strong>' + model.asOfMonth + '</strong> EMIs paid so far.' +
      (remaining == null ? '' : ' At ' +
        formatPaise(model.currentEmi) + ' a month this balance takes ' +
        '<strong>' + formatMonths(remaining) + '</strong> more to clear.');

  // The headline sits between two full-width rules, so the rule below it has
  // to come and go with the block itself. The wrapper carries `hidden`, not the
  // headline: a live region has to stay in the accessibility tree, or a change
  // to its text has nothing to announce from.
  const headline = $('panel-headline');
  const headlineWrap = $('panel-headline-wrap');
  const headlineRule = $('headline-rule');
  if (state.current.isFresh) {
    headlineWrap.hidden = true;
    headlineRule.hidden = true;
    return;
  }
  headlineWrap.hidden = false;
  headlineRule.hidden = false;

  if (model.loanError) {
    headline.className = 'headline bad';
    headline.innerHTML = '<p><strong>The original loan cannot be worked out.</strong> ' +
      escapeHtml(model.loanError) + '</p>';
    return;
  }

  const ahead = model.aheadBy;
  const scheduled = model.asOfMonth === 0
    ? 'No EMIs are due yet, so the original schedule has the full ' +
      formatPaise(model.scheduledBalance) + ' outstanding.'
    : 'The original schedule put you at ' + formatPaise(model.scheduledBalance) +
      ' after ' + model.asOfMonth + (model.asOfMonth === 1 ? ' month.' : ' months.');

  if (model.outstandingIsAuto && model.asOfMonth === 0) {
    headline.className = 'headline';
    headline.innerHTML = '<p><strong>' + startText(model.startDate) + '</strong> ' +
      'No EMIs are due yet, so the full ' + formatPaise(model.scheduledBalance) +
      ' is outstanding. If yours started earlier, change “Disbursed on” above.</p>';
    return;
  }
  if (model.outstandingIsAuto) {
    headline.className = 'headline';
    headline.innerHTML = '<p><strong>Assuming you are exactly on schedule.</strong> ' + scheduled +
      ' Enter your real outstanding balance above to see where you actually stand.</p>';
    return;
  }
  if (model.exceedsPrincipal) {
    headline.className = 'headline bad';
    headline.innerHTML = '<p><strong>That outstanding is more than the sanctioned amount.</strong> ' +
      'Check the figures – unless interest was capitalised during a moratorium, ' +
      'you cannot owe more than you borrowed.</p>';
    return;
  }
  if (Math.abs(ahead) < 100) {
    headline.className = 'headline';
    headline.innerHTML = '<p><strong>Exactly on schedule.</strong> ' + scheduled + '</p>';
  } else if (ahead > 0) {
    headline.className = 'headline';
    headline.innerHTML = '<p><strong>' + formatPaise(ahead) + ' ahead of schedule.</strong> ' +
      scheduled + ' Past prepayments account for the difference.</p>';
  } else {
    headline.className = 'headline bad';
    headline.innerHTML = '<p><strong>' + formatPaise(-ahead) + ' behind schedule.</strong> ' +
      scheduled + '</p>';
  }
}

/* ---- comparison table -------------------------------------------------- */

/**
 * A column heading with its explanation. CSS draws the text from data-tip
 * instead of using the browser's own `title`, which is slow, unreliable and
 * unreachable by keyboard or touch. tabindex makes it show on focus too, and
 * a screen reader reads the visually hidden copy.
 */
function th(label, explanation) {
  return '<th scope="col" tabindex="0" data-tip="' + escapeHtml(explanation) + '">' +
         escapeHtml(label) +
         '<span class="sr-only">. ' + escapeHtml(explanation) + '</span>' +
         '</th>';
}

function renderComparison(model) {
  const head = '<thead><tr>' +
    th('Scenario', 'Each payoff plan you are comparing. Everything is measured against the Do nothing baseline.') +
    th('Closes', 'The month the last instalment falls under this plan.') +
    th('Time saved', 'How much sooner the loan closes than it would if you did nothing.') +
    th('Interest from here', 'Interest still to be paid from today onwards. What you have already paid is not counted.') +
    th('Interest saved', 'Interest cancelled compared with the Do nothing baseline.') +
    th('Front-loaded', 'Voluntary prepayments only, on top of the EMI. Money paid earlier, not money paid on top.') +
    th('Total outlay', 'EMIs plus prepayments. Everything that leaves your pocket from here.') +
    th('Saved per ₹1', 'Interest cancelled per rupee front-loaded. Use it to rank plans against each other.') +
    '</tr></thead>';

  // Best value per column gets highlighted.
  const best = { interest: Infinity, outlay: Infinity, saved: -Infinity, ratio: -Infinity };
  model.results.forEach(function (res) {
    if (res.run.error || !res.delta) return;
    best.interest = Math.min(best.interest, res.run.totalInterest);
    best.outlay = Math.min(best.outlay, res.run.totalPaid);
    best.saved = Math.max(best.saved, res.delta.interestSaved);
    if (res.delta.savedPerRupee != null) {
      best.ratio = Math.max(best.ratio, res.delta.savedPerRupee);
    }
  });

  const body = model.results.map(function (res, i) {
    const name = '<th scope="row"><span class="name">' +
               '<span class="swatch" aria-hidden="true" style="background:' + colorFor(i) + '"></span>' +
               '<span>' + escapeHtml(res.scenario.name) + '</span></span></th>';
    if (res.run.error) {
      return '<tr>' + name + '<td colspan="7" class="bad">' + escapeHtml(res.run.error) + '</td></tr>';
    }
    const d = res.delta || { monthsSaved: 0, interestSaved: 0, extraPaid: 0, savedPerRupee: null };
    // The best figure in a column gets a tight tinted block behind it rather
    // than a full-cell wash.
    const cell = function (value, isBest, emphasis) {
      return '<td' + (emphasis ? ' class="emphasis"' : '') + '>' +
             (isBest ? '<span class="hl">' + value + '</span>' : value) + '</td>';
    };
    return '<tr>' + name +
      '<td>' + monthLabel(model.startDate, res.run.lastMonth) + '</td>' +
      '<td>' + (d.monthsSaved ? formatMonths(d.monthsSaved) : '–') + '</td>' +
      cell(formatPaise(res.run.totalInterest), res.run.totalInterest === best.interest) +
      cell(d.interestSaved ? formatPaise(d.interestSaved) : '–',
           d.interestSaved > 0 && d.interestSaved === best.saved, true) +
      '<td>' + (d.extraPaid ? formatPaise(d.extraPaid) : '–') + '</td>' +
      cell(formatPaise(res.run.totalPaid), res.run.totalPaid === best.outlay) +
      cell(d.savedPerRupee == null ? '–' : '₹' + d.savedPerRupee.toFixed(2),
           d.savedPerRupee != null && d.savedPerRupee === best.ratio, true) +
    '</tr>';
  }).join('');

  $('comparison').innerHTML = head + '<tbody>' + body + '</tbody>';
}

/* ---- schedule table ---------------------------------------------------- */

function renderSchedulePicker(model) {
  const sel = $('schedule-scenario');
  sel.innerHTML = state.scenarios.map(function (sc) {
    return '<option value="' + sc.id + '"' +
           (sc.id === state.scheduleScenario ? ' selected' : '') + '>' +
           escapeHtml(sc.name) + '</option>';
  }).join('');
}

/** The result for the scenario picked in the Schedule section. */
function selectedResult(model) {
  return model.results.filter(function (res) {
    return res.scenario.id === state.scheduleScenario;
  })[0] || model.results[0];
}

function renderSchedule(model) {
  $('schedule').innerHTML = scheduleHtml(model, selectedResult(model));
}

/**
 * Contents of the schedule table, shared by the page and the printed report.
 * `endRow` is an extra row for the report, kept on the same printed page as the
 * last row of the schedule.
 */
function scheduleHtml(model, res, endRow) {
  endRow = endRow || '';
  if (res.run.error) {
    return '<tbody><tr><td class="bad" colspan="8">' + escapeHtml(res.run.error) + '</td></tr>' +
      endRow + '</tbody>';
  }

  const rows = state.scheduleView === 'monthly'
    ? res.run.rows.map(function (row) {
        return {
          label: monthLabel(model.startDate, row.month),
          month: row.month,
          opening: row.openingBalance,
          emi: row.emi,
          interest: row.interest,
          principal: row.principal,
          prepayment: row.prepayment,
          closing: row.closingBalance
        };
      })
    : aggregateByYear(res.run.rows, model.startDate);

  const head = '<thead><tr>' +
    th(state.scheduleView === 'monthly' ? 'Month' : 'Year', 'The period each row covers.') +
    th('Opening', 'Balance owed at the start of the period.') +
    th('Paid', 'Instalments paid during the period. The final one clears whatever is left, so it can be lighter or heavier.') +
    th('Interest', 'Interest charged on the balance during the period.') +
    th('Principal', 'The part of the instalment that reduces the balance, interest excluded.') +
    th('Extra', 'Prepayments made on top of the instalment in this period.') +
    th('Closing', 'Balance left at the end of the period.') +
    th('Original', 'What the balance would have been at this point on the original schedule.') +
    '</tr></thead>';

  const body = rows.map(function (row) {
    const scheduled = model.loanError ? null : balanceAtMonth(model.original.rows, row.month);
    return '<tr>' +
      '<th scope="row">' + escapeHtml(row.label) + '</th>' +
      '<td>' + formatPaise(row.opening) + '</td>' +
      '<td>' + formatPaise(row.emi) + '</td>' +
      '<td>' + formatPaise(row.interest) + '</td>' +
      '<td>' + formatPaise(row.principal) + '</td>' +
      '<td class="dim">' + (row.prepayment ? formatPaise(row.prepayment) : '–') + '</td>' +
      '<td class="strong">' + formatPaise(row.closing) + '</td>' +
      '<td class="dim">' + formatPaise(scheduled) + '</td>' +
    '</tr>';
  });

  return head + '<tbody>' + body.slice(0, -1).join('') + '</tbody>' +
    '<tbody class="schedule-end">' + body.slice(-1).join('') + endRow + '</tbody>';
}

function aggregateByYear(rows, startISO) {
  const out = [];
  let bucket = null;
  rows.forEach(function (row) {
    const year = monthAfter(startISO, row.month).getFullYear();
    if (!bucket || bucket.year !== year) {
      bucket = {
        year: year, label: String(year), month: row.month,
        opening: row.openingBalance, emi: 0, interest: 0,
        principal: 0, prepayment: 0, closing: row.closingBalance
      };
      out.push(bucket);
    }
    bucket.emi += row.emi;
    bucket.interest += row.interest;
    bucket.principal += row.principal;
    bucket.prepayment += row.prepayment;
    bucket.closing = row.closingBalance;
    bucket.month = row.month;
  });
  return out;
}

/* ---- printed report ------------------------------------------------------ */

// The PDF comes from the browser's own print window, so there is no library to
// load. #report is hidden on screen, and the print styles show it in place of
// the page. It is built on beforeprint, so Ctrl+P gives the same report as the
// button.

/** A month counted from now, as '3 (Sep 2026)'. */
function monthFromNow(model, month) {
  return month + ' (' + monthLabel(model.startDate, model.asOfMonth + month) + ')';
}

/** A scenario rule in words. On the page the same sentence is made of inputs. */
function ruleText(model, rule) {
  const amount = formatINR(rule.amount);
  if (rule.kind === 'oneoff') {
    return 'Prepay ' + amount + ' in month ' + monthFromNow(model, rule.month) + ', ' +
           (rule.mode === 'emi' ? 'lowering the EMI' : 'shortening the tenure') + '.';
  }
  let text = 'Pay an extra ' + amount + ' every ' +
             (rule.everyK === 1 ? 'month' : rule.everyK + ' months') +
             ', starting month ' + monthFromNow(model, rule.startMonth);
  if (rule.endType === 'count') {
    text += ', for ' + rule.endValue + (rule.endValue === 1 ? ' payment' : ' payments');
  } else if (rule.endType === 'until') {
    text += ', until month ' + monthFromNow(model, rule.endValue);
  } else {
    text += ', until the loan closes';
  }
  return text + '.';
}

function rateChangeText(model, rc) {
  return 'Rate changes to ' + rc.rate + '% a year in month ' + monthFromNow(model, rc.month) + ', ' +
         (rc.mode === 'recompute' ? 'recomputing the EMI' : 'keeping the EMI') + '.';
}

/** A titled list of [label, value] pairs. */
function factsHtml(title, facts) {
  return '<section><h2>' + escapeHtml(title) + '</h2><dl>' + facts.map(function (fact) {
    return '<div><dt>' + escapeHtml(fact[0]) + '</dt><dd>' + escapeHtml(fact[1]) + '</dd></div>';
  }).join('') + '</dl></section>';
}

/** What prints. The text of the two notices is in notices.js. */
function reportHtml(model) {
  const o = state.original;
  const isFresh = state.current.isFresh;
  const res = selectedResult(model);
  const run = res.run;

  const loan = [
    ['Sanctioned amount', formatPaise(model.principal)],
    ['Rate', o.rate + '% a year'],
    ['Tenure', formatMonths(model.tenure)],
    ['Disbursed on', formatLongDate(o.startDate)],
    ['Contractual EMI', formatPaise(model.contractualEmi)]
  ];
  if (model.paidEmi !== model.contractualEmi) {
    loan.push(['EMI actually paid', formatPaise(model.paidEmi)]);
  }

  const now = isFresh
    ? [['Projected from', 'Disbursal']]
    : [
        ['As of', formatLongDate(state.current.asOfDate)],
        ['EMIs paid so far', String(model.asOfMonth)]
      ];
  now.push(
    [model.outstandingIsAuto ? 'Outstanding (assumed on schedule)' : 'Outstanding balance',
     formatPaise(model.outstanding)],
    ['Current rate', model.currentRate + '% a year'],
    ['Current EMI', formatPaise(model.currentEmi)]
  );
  if (!isFresh && !model.outstandingIsAuto && Math.abs(model.aheadBy) >= 100) {
    now.push([model.aheadBy > 0 ? 'Ahead of schedule by' : 'Behind schedule by',
              formatPaise(Math.abs(model.aheadBy))]);
  }

  const plan = res.scenario.rules.map(function (rule) { return ruleText(model, rule); });
  if (!plan.length) plan.push('No extra payments.');
  state.rateChanges.forEach(function (rc) { plan.push(rateChangeText(model, rc)); });

  let outcome = '';
  if (!run.error) {
    const facts = [
      ['Loan closes', monthLabel(model.startDate, run.lastMonth)],
      ['Time remaining', formatMonths(run.months)],
      ['Interest from here', formatPaise(run.totalInterest)],
      ['Total outlay from here', formatPaise(run.totalPaid)]
    ];
    if (run.totalExtra) facts.push(['Extra payments', formatPaise(run.totalExtra)]);
    if (res.delta && res.scenario.id !== 'baseline') {
      facts.push(['Interest saved', formatPaise(res.delta.interestSaved)],
                 ['Time saved', formatMonths(res.delta.monthsSaved)]);
    }
    outcome = '<div class="report-outcome">' + factsHtml('Outcome', facts) + '</div>';
  }

  // A table row, so that it comes before the table's last footer, which the print
  // styles cut off. See .report-schedule.
  const notes = '<tr class="report-end"><td colspan="8"><p class="report-note">' +
      (outcome && res.scenario.id !== 'baseline'
        ? 'Savings are measured against making no extra payments. ' : '') +
      (outcome ? 'Original is the balance on the original schedule. ' : '') +
      'This is a projection, ' +
      'not a statement from your lender.</p>' +
    '<p class="report-note">' + escapeHtml(NOTICES.full) + '</p></td></tr>';

  return '<h1>Loan summary</h1>' +
    '<p class="report-date">Prepared on ' + formatLongDate(todayISO()) + '</p>' +
    '<div class="report-facts">' +
      factsHtml('Original loan', loan) +
      factsHtml(isFresh ? 'Starting point' : 'Where the loan is now', now) +
    '</div>' +
    '<section><h2>Scenario: <span class="report-name">' +
      escapeHtml(res.scenario.name) + '</span></h2><ul>' +
      plan.map(function (line) { return '<li>' + escapeHtml(line) + '</li>'; }).join('') +
    '</ul></section>' +
    outcome +
    '<h2>Repayment schedule, ' + state.scheduleView + '</h2>' +
    '<div class="report-schedule"><table>' + scheduleHtml(model, res, notes) +
    '<tfoot><tr><td colspan="8">' + escapeHtml(NOTICES.short) + '</td></tr></tfoot></table></div>';
}

function bindReport() {
  const pageTitle = document.title;

  window.addEventListener('beforeprint', function () {
    const model = buildModel();
    $('report').innerHTML = reportHtml(model);
    // Browsers suggest the title as the PDF's file name.
    document.title = 'Loan summary – ' + selectedResult(model).scenario.name;
  });

  window.addEventListener('afterprint', function () {
    document.title = pageTitle;
    // Printing can fire a resize while the page is hidden, which would leave
    // the chart drawn at the wrong width.
    drawChart(buildModel());
  });

  $('print-report').addEventListener('click', function () { window.print(); });
}

/* ---- chart -------------------------------------------------------------- */

let PALETTE = [];

function readPalette() {
  const styles = getComputedStyle(document.documentElement);
  PALETTE = ['--c1', '--c2', '--c3', '--c4', '--c5', '--c6'].map(function (name) {
    return styles.getPropertyValue(name).trim();
  });
}

function colorFor(index) {
  if (!PALETTE.length) readPalette();
  return PALETTE[index % PALETTE.length];
}

// Each line gets its own dash pattern as well as its own colour. Two of the
// series are within 1.1:1 of each other in luminance, so to anyone with a
// colour vision deficiency hue alone does not tell them apart.
const DASHES = [[], [7, 4], [2, 3], [11, 4, 2, 4], [1, 3], [14, 5]];
const DASH_ORIGINAL = [4, 4];

function dashFor(index) {
  return DASHES[index % DASHES.length];
}

/** A legend or readout swatch drawn as a line, so it carries the dash too. */
function lineSwatch(s) {
  const dash = s.dash && s.dash.length ? ' stroke-dasharray="' + s.dash.join(' ') + '"' : '';
  return '<svg class="swatch-line" width="20" height="8" viewBox="0 0 20 8" aria-hidden="true" focusable="false">' +
         '<line x1="0" y1="4" x2="20" y2="4" stroke="' + escapeHtml(s.color) + '"' +
         ' stroke-width="' + (s.dashed ? 1.5 : 2.25) + '"' + dash + '/></svg>';
}

/** The sentence that stands in for the chart for anyone who cannot see it. */
function chartSummary(model, series) {
  const parts = series.map(function (s) {
    const last = s.points[s.points.length - 1];
    return s.label + ' ends ' + monthLabel(model.startDate, last[0]);
  });
  return 'Outstanding balance over time, ' + series.length + ' lines. ' +
         parts.join('. ') + '. Use the arrow keys to read the balances month by month.';
}

/* Geometry from the last draw. The pointer handlers use it to turn a position
   into a month without recomputing the chart. */
let chartView = null;
let scrubMonth = null;   // the month the guide line sits on, null when idle
let scrubNear = -1;      // index of the series the pointer is closest to
let scrubPinned = false; // a click leaves the guide in place

function drawChart(model) {
  const canvas = $('chart');
  const ratio = window.devicePixelRatio || 1;
  const cssWidth = canvas.clientWidth;
  const cssHeight = 320;
  canvas.width = cssWidth * ratio;
  canvas.height = cssHeight * ratio;
  canvas.style.height = cssHeight + 'px';

  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const styles = getComputedStyle(document.documentElement);
  const ink = styles.getPropertyValue('--ink').trim();
  const faint = styles.getPropertyValue('--line').trim();

  const pad = { top: 12, right: 12, bottom: 28, left: 68 };
  const w = cssWidth - pad.left - pad.right;
  const h = cssHeight - pad.top - pad.bottom;
  if (w <= 0) return;

  // Curves: the original trajectory plus one per scenario.
  const series = [];
  if (!model.loanError) {
    series.push({
      color: faint, dash: DASH_ORIGINAL, dashed: true, label: 'Original',
      points: model.original.rows.map(function (r) {
        return [r.month, r.closingBalance];
      })
    });
  }
  model.results.forEach(function (res, i) {
    if (res.run.error) return;
    const points = [[model.asOfMonth, model.outstanding]];
    res.run.rows.forEach(function (r) { points.push([r.month, r.closingBalance]); });
    series.push({ color: colorFor(i), dash: dashFor(i), label: res.scenario.name, points: points });
  });
  if (!series.length) {
    // Forget the last chart too, or moving the pointer would paint it again.
    chartView = null;
    $('chart-readout').hidden = true;
    $('chart-legend').textContent = 'Nothing to chart: none of the plans can be worked out.';
    canvas.setAttribute('aria-label', 'Outstanding balance over time. Nothing to chart.');
    return;
  }

  let maxMonth = 1, maxBalance = 1;
  series.forEach(function (s) {
    s.points.forEach(function (p) {
      if (p[0] > maxMonth) maxMonth = p[0];
      if (p[1] > maxBalance) maxBalance = p[1];
    });
  });

  const x = function (month) { return pad.left + (month / maxMonth) * w; };
  const y = function (balance) { return pad.top + h - (balance / maxBalance) * h; };

  // Faint horizontal gridlines, then the two axes as strong 2px rules.
  ctx.fillStyle = ink;
  ctx.font = '11px ' + getComputedStyle(canvas).fontFamily;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let g = 0; g <= 4; g++) {
    const value = (maxBalance / 4) * g;
    const gy = Math.round(y(value)) + 0.5;
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.15;
    ctx.beginPath();
    ctx.moveTo(pad.left, gy);
    ctx.lineTo(pad.left + w, gy);
    ctx.stroke();
    ctx.globalAlpha = 0.65;
    ctx.fillText(compactINR(value), pad.left - 8, gy);
    ctx.globalAlpha = 1;
  }

  ctx.strokeStyle = ink;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(pad.left, pad.top);
  ctx.lineTo(pad.left, pad.top + h);
  ctx.lineTo(pad.left + w, pad.top + h);
  ctx.stroke();

  // Year ticks along the bottom.
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const yearStep = maxMonth > 180 ? 60 : maxMonth > 60 ? 24 : 12;
  let labelledTo = -Infinity;
  for (let m = 0; m <= maxMonth; m += yearStep) {
    const label = monthLabel(model.startDate, m);
    const half = ctx.measureText(label).width / 2;
    // The last tick can sit at the right-hand edge, so its label is pulled back
    // to fit. On a narrow screen that can leave it no room, so it is skipped.
    const middle = Math.min(x(m), cssWidth - half);
    if (middle - half < labelledTo + 4) continue;
    labelledTo = middle + half;
    ctx.globalAlpha = 0.65;
    ctx.fillText(label, middle, pad.top + h + 8);
    ctx.globalAlpha = 1;
  }

  // "You are here" marker.
  if (model.asOfMonth > 0) {
    ctx.save();
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.5;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x(model.asOfMonth), pad.top);
    ctx.lineTo(x(model.asOfMonth), pad.top + h);
    ctx.stroke();
    ctx.restore();
  }

  // The curves themselves.
  series.forEach(function (s) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.dashed ? 1.5 : 2.25;
    if (s.dash.length) ctx.setLineDash(s.dash);
    ctx.beginPath();
    s.points.forEach(function (p, i) {
      const px = x(p[0]), py = y(p[1]);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.stroke();
    ctx.restore();
  });

  $('chart-legend').innerHTML = series.map(function (s) {
    return '<span class="legend-item">' + lineSwatch(s) + escapeHtml(s.label) + '</span>';
  }).join('');

  // The chart itself is a picture. This is the sentence that stands in for it.
  canvas.setAttribute('aria-label', chartSummary(model, series));

  chartView = { series: series, x: x, y: y, pad: pad, w: w, h: h,
                maxMonth: maxMonth, ink: ink, startDate: model.startDate,
                // Scrubbing repaints from this model instead of re-simulating
                // every scenario on each pointer move.
                model: model };

  // A pinned month can fall outside the chart after an edit shortens it.
  if (scrubMonth != null && scrubMonth > maxMonth) scrubMonth = maxMonth;
  drawScrub(ctx);
}

/** Balance on one series at an exact month; null before it starts, 0 once closed. */
function seriesValueAt(s, month) {
  if (!s.index) {
    s.index = {};
    s.points.forEach(function (p) { s.index[p[0]] = p[1]; });
  }
  if (Object.prototype.hasOwnProperty.call(s.index, month)) return s.index[month];
  if (month < s.points[0][0]) return null;
  return month > s.points[s.points.length - 1][0] ? 0 : null;
}

/** The guide line, a dot on every path it crosses, and the readout panel. */
function drawScrub(ctx) {
  const readout = $('chart-readout');
  const view = chartView;
  if (!view || scrubMonth == null) {
    readout.hidden = true;
    return;
  }

  const px = view.x(scrubMonth);
  ctx.save();
  ctx.strokeStyle = scrubPinned ? getComputedStyle(document.documentElement)
                                    .getPropertyValue('--color-accent').trim() : view.ink;
  ctx.lineWidth = 1;
  ctx.globalAlpha = scrubPinned ? 0.9 : 0.55;
  ctx.beginPath();
  ctx.moveTo(Math.round(px) + 0.5, view.pad.top);
  ctx.lineTo(Math.round(px) + 0.5, view.pad.top + view.h);
  ctx.stroke();
  ctx.restore();

  const rows = [];
  const spoken = [];
  view.series.forEach(function (s, i) {
    const value = seriesValueAt(s, scrubMonth);
    if (value == null) return;
    const py = view.y(value);
    ctx.save();
    ctx.beginPath();
    ctx.arc(px, py, i === scrubNear ? 5 : 3.5, 0, Math.PI * 2);
    ctx.fillStyle = s.color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = getComputedStyle(document.documentElement)
                        .getPropertyValue('--color-bg').trim();
    ctx.stroke();
    ctx.restore();
    const reading = value === 0 ? 'cleared' : formatPaise(value);
    rows.push('<div class="readout-row' + (i === scrubNear ? ' near' : '') + '">' +
      lineSwatch(s) +
      '<span class="who">' + escapeHtml(s.label) + '</span>' +
      '<span class="what' + (value === 0 ? ' done' : '') + '">' + reading + '</span></div>');
    spoken.push(s.label + ', ' + reading);
  });

  readout.innerHTML =
    '<div class="readout-month">' + escapeHtml(monthLabel(view.startDate, scrubMonth)) + '</div>' +
    (rows.length ? rows.join('') : '<div class="readout-row">Nothing running yet</div>') +
    (scrubPinned ? '<div class="readout-pinned">Pinned – click again to release</div>' : '');
  readout.hidden = false;

  // Flip to the left of the guide when it would otherwise run off the edge.
  const width = readout.offsetWidth || 200;
  const right = view.pad.left + view.w;
  readout.style.left = (px + 14 + width > right ? Math.max(0, px - 14 - width) : px + 14) + 'px';

  // The panel itself is aria-hidden; this is what actually gets announced.
  $('chart-status').textContent = monthLabel(view.startDate, scrubMonth) + '. ' +
    (spoken.length ? spoken.join('. ') : 'Nothing running yet') +
    (scrubPinned ? '. Pinned.' : '');
}

/** Move the guide to an exact month, keeping the emphasised path sensible. */
function scrubToMonth(month) {
  const view = chartView;
  if (!view) return;
  scrubMonth = Math.max(0, Math.min(view.maxMonth, month));
  // Without a pointer there is no "nearest" line, so emphasise none of them.
  scrubNear = -1;
  drawChart(view.model);
}

function clearScrub() {
  scrubMonth = null;
  scrubNear = -1;
  scrubPinned = false;
  if (chartView) drawChart(chartView.model);
  $('chart-status').textContent = '';
}

/** Turn a pointer position into a month and the nearest path, then repaint. */
function scrubTo(ev) {
  const view = chartView;
  if (!view) return;
  const canvas = $('chart');
  const rect = canvas.getBoundingClientRect();
  const px = ev.clientX - rect.left;
  const py = ev.clientY - rect.top;

  const span = view.w / view.maxMonth;
  const month = Math.max(0, Math.min(view.maxMonth, Math.round((px - view.pad.left) / span)));

  // The path closest to the pointer is the one being asked about.
  let near = -1, best = Infinity;
  view.series.forEach(function (s, i) {
    const value = seriesValueAt(s, month);
    if (value == null) return;
    const d = Math.abs(view.y(value) - py);
    if (d < best) { best = d; near = i; }
  });

  scrubMonth = month;
  scrubNear = near;
  drawChart(chartView.model);
}

function bindChart() {
  const canvas = $('chart');

  canvas.addEventListener('pointermove', function (ev) {
    if (scrubPinned) return;
    scrubTo(ev);
  });

  canvas.addEventListener('pointerleave', function () {
    if (scrubPinned || !chartView) return;
    scrubMonth = null;
    scrubNear = -1;
    drawChart(chartView.model);
    $('chart-status').textContent = '';
  });

  // A pin stays after the pointer leaves, so the figures can be read against
  // the tables below.
  canvas.addEventListener('pointerdown', function (ev) {
    if (!chartView) return;
    scrubPinned = !scrubPinned;
    if (scrubPinned) scrubTo(ev); else { scrubMonth = null; scrubNear = -1; drawChart(chartView.model); }
  });

  // The same reading by keyboard. Without this the chart is mouse-only, and
  // the figures in it are reachable no other way than the schedule table.
  canvas.addEventListener('keydown', function (ev) {
    const view = chartView;
    if (!view) return;
    const at = scrubMonth == null ? Math.round(view.maxMonth / 2) : scrubMonth;
    let handled = true;

    switch (ev.key) {
      case 'ArrowLeft':  scrubToMonth(at - 1); break;
      case 'ArrowRight': scrubToMonth(at + 1); break;
      case 'PageUp':     scrubToMonth(at + 12); break;
      case 'PageDown':   scrubToMonth(at - 12); break;
      case 'Home':       scrubToMonth(0); break;
      case 'End':        scrubToMonth(view.maxMonth); break;
      case 'Enter':
      case ' ':
        scrubPinned = !scrubPinned;
        if (scrubMonth == null) scrubToMonth(at); else drawChart(view.model);
        break;
      case 'Escape':     clearScrub(); break;
      default:           handled = false;
    }
    // Arrow and space would otherwise scroll the page out from under the chart.
    if (handled) ev.preventDefault();
  });

  canvas.addEventListener('blur', function () {
    if (!scrubPinned) clearScrub();
  });
}

/** Axis labels in lakhs and crores – full rupee figures are too wide. */
function compactINR(paise) {
  const rupees = toRupees(paise);
  if (rupees >= 10000000) return '₹' + (rupees / 10000000).toFixed(1) + 'Cr';
  if (rupees >= 100000) return '₹' + (rupees / 100000).toFixed(1) + 'L';
  if (rupees >= 1000) return '₹' + Math.round(rupees / 1000) + 'k';
  return '₹' + Math.round(rupees);
}

/* ---- render orchestration ----------------------------------------------- */

/**
 * Everything recalculates as you type, with nothing on screen announcing it.
 * This is the running commentary for anyone who cannot see the tables change.
 *
 * It is delayed rather than immediate: render() fires on every keystroke, and
 * a live region that speaks each one is unusable.
 */
let statusTimer = null;

function renderStatus(model) {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(function () {
    const baseline = model.results[0];
    if (!baseline || baseline.run.error) {
      $('page-status').textContent = baseline && baseline.run.error ? baseline.run.error : '';
      return;
    }

    let text = 'Updated. ' + baseline.scenario.name + ' closes ' +
               monthLabel(model.startDate, baseline.run.lastMonth) + ', ' +
               formatPaise(baseline.run.totalInterest) + ' interest from here.';

    // Name the plan that saves most, since that is the question being asked.
    let best = null;
    model.results.forEach(function (res, i) {
      if (i === 0 || res.run.error || !res.delta) return;
      if (!best || res.delta.interestSaved > best.delta.interestSaved) best = res;
    });
    if (best && best.delta.interestSaved > 0) {
      text += ' Best of ' + (model.results.length - 1) + ': ' + best.scenario.name +
              ', closing ' + monthLabel(model.startDate, best.run.lastMonth) +
              ' and saving ' + formatPaise(best.delta.interestSaved) + '.';
    }
    $('page-status').textContent = text;
  }, 700);
}

/** Everything outside the two lists you edit, scenarios and rate changes. */
function renderResults(model) {
  renderSummary(model);
  renderComparison(model);
  renderSchedulePicker(model);
  renderSchedule(model);
  drawChart(model);
  renderStatus(model);
}

/** Refresh the figures. The lists stay as they are, so typing is not disturbed. */
function render() {
  const model = buildModel();
  updateScenarioSummaries(model);
  renderResults(model);
}

/**
 * Rebuild the scenario and rate-change lists without losing the keyboard's
 * place. Replacing the markup takes the focused control with it, and the
 * browser then starts again from the top of the page.
 *
 * Focus goes back to the same control. If that was removed, it goes to
 * something close by that does no harm when Enter is pressed twice.
 */
function keepFocus(rebuild) {
  const el = document.activeElement;
  const list = el && el.closest('#scenario-list, #rate-change-list');
  if (!list) {
    rebuild();
    return;
  }
  const card = el.closest('.scenario');
  const cardIndex = Array.prototype.indexOf.call(list.children, card);
  const rule = el.closest('.rule');
  const control = el.dataset.action ? '[data-action="' + el.dataset.action + '"]'
                : el.dataset.field ? '[data-field="' + el.dataset.field + '"]' : null;

  rebuild();

  let scope = list;
  if (card) {
    scope = list.querySelector('.scenario[data-sid="' + card.dataset.sid + '"]');
    if (!scope) {
      // The baseline comes first and cannot be removed, so there is always a
      // card before the one that went.
      list.children[cardIndex - 1].focus();
      return;
    }
  }
  if (rule) {
    const addButton = card ? scope.querySelector('[data-action="add-recurring"]') : $('add-rate-change');
    scope = scope.querySelector('.rule[data-rid="' + rule.dataset.rid + '"]');
    if (!scope) {
      addButton.focus();
      return;
    }
  }
  const same = control ? scope.querySelector(control) : scope;
  if (same) same.focus();
}

/** Refresh the figures and rebuild both lists, for when their rows change. */
function renderAll() {
  const model = buildModel();
  keepFocus(function () {
    renderScenarios(model);
    renderRateChanges(model);
  });
  renderResults(model);
}

/** Refresh the one-line summary on each scenario card without rebuilding it. */
function updateScenarioSummaries(model) {
  $('scenario-list').querySelectorAll('.scenario-summary').forEach(function (el, i) {
    el.innerHTML = scenarioSummaryHtml(model, model.results[i]);
  });
}

/**
 * SC 1.4.13 wants content shown on hover or focus to be dismissable without
 * moving focus. The bubbles are pure CSS, so Escape sets a flag on <body> that
 * suppresses them until the pointer or focus moves somewhere new.
 */
function bindTooltipDismissal() {
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') document.body.classList.add('tips-off');
  });
  const revive = function () { document.body.classList.remove('tips-off'); };
  document.addEventListener('focusin', revive);
  document.addEventListener('pointerover', revive);
}

function init() {
  fillInputs();
  bindInputs();
  bindScenarioList();
  bindRateChanges();
  bindChart();
  bindTooltipDismissal();
  bindReport();

  // A worked example beats an empty comparison table on first load.
  state.scenarios.push({
    id: makeId(), name: '₹5,000 extra a month',
    rules: [{ id: makeId(), kind: 'recurring', amount: 5000, everyK: 1,
              startMonth: 1, endType: 'forever', endValue: 12 }]
  });
  state.scenarios.push({
    id: makeId(), name: '₹1L bonus every year',
    rules: [{ id: makeId(), kind: 'recurring', amount: 100000, everyK: 12,
              startMonth: 3, endType: 'forever', endValue: 12 }]
  });

  renderAll();

  // Some browsers restore form controls after DOMContentLoaded, which leaves
  // the visible fields disagreeing with state. Fill them from state again once
  // the page has fully loaded.
  window.addEventListener('load', function () {
    fillInputs();
    render();
  });

  window.addEventListener('resize', function () { drawChart(buildModel()); });
}

document.addEventListener('DOMContentLoaded', function () {
  // tests.html loads this file without the page around it.
  if ($('scenario-list')) init();
});

// Exposed for console testing.
window.emi = {
  emiFor: emiFor, monthsFor: monthsFor, expandRules: expandRules,
  buildSchedule: buildSchedule, balanceAtMonth: balanceAtMonth,
  compare: compare, toPaise: toPaise, toRupees: toRupees,
  buildModel: buildModel, state: state
};
