/*
 * Loan payoff planner – tests. Open tests.html in a browser to run them.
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

// app.js is a plain script, so everything it declares is in scope here.

/* ---- a very small test runner ------------------------------------------ */

const tests = [];

function test(name, run) {
  tests.push({ name: name, run: run });
}

function equal(actual, expected, what) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error((what ? what + ': ' : '') + 'expected ' + e + ', got ' + a);
}

function ok(condition, what) {
  if (!condition) throw new Error(what);
}

function runTests() {
  let failed = 0;
  tests.forEach(function (t) {
    const li = document.createElement('li');
    li.textContent = t.name;
    try {
      t.run();
    } catch (err) {
      failed += 1;
      li.className = 'fail';
      li.textContent = 'FAILED: ' + t.name;
      const pre = document.createElement('pre');
      pre.textContent = err.message;
      li.appendChild(pre);
    }
    document.getElementById('results').appendChild(li);
  });
  const summary = failed
    ? failed + ' of ' + tests.length + ' tests failed'
    : 'All ' + tests.length + ' tests passed';
  document.getElementById('summary').textContent = summary;
  document.title = summary;
}

/* ---- helpers ------------------------------------------------------------ */

/**
 * The model for a loan of ₹50L at 8.5% over 20 years, 66 months in,
 * with anything in `changes` laid over it. Its dates are fixed, so the results
 * do not depend on the day the tests run.
 */
function modelFor(changes) {
  changes = changes || {};
  state.original = Object.assign({
    principal: 5000000, rate: 8.5, years: 20, months: 0,
    startDate: '2021-06-01', emiPaid: null
  }, changes.original);
  state.current = Object.assign({
    isFresh: false, asOfDate: '2026-12-01', outstanding: null, rate: null, emi: null
  }, changes.current);
  state.rateChanges = changes.rateChanges || [];
  state.scenarios = [
    { id: 'baseline', name: 'Do nothing', rules: [] },
    { id: 'plan', name: 'Plan', rules: changes.rules || [] }
  ];
  return buildModel();
}

/** The same "random" loans on every run, so a failure can be repeated. */
function sampleLoans(count) {
  let seed = 1;
  const next = function () {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const loans = [];
  for (let i = 0; i < count; i++) {
    loans.push({
      balance: toPaise(100000 + Math.floor(next() * 20000000)),
      months: 12 + Math.floor(next() * 349),
      rate: 5 + next() * 10
    });
  }
  return loans;
}

/* ---- the engine --------------------------------------------------------- */

test('the EMI matches the figure a bank quotes', function () {
  equal(emiFor(toPaise(5000000), monthlyRate(8.5), 240), toPaise(43391));
});

test('300 loans each finish in exactly their stated tenure, at zero', function () {
  sampleLoans(300).forEach(function (loan) {
    const run = buildSchedule({
      balance: loan.balance, annualRate: loan.rate, termMonths: loan.months,
      emi: emiFor(loan.balance, monthlyRate(loan.rate), loan.months)
    });
    const what = JSON.stringify(loan);
    equal(run.months, loan.months, what);
    equal(run.rows[run.rows.length - 1].closingBalance, 0, what);
  });
});

test('principal and prepayments add up to the starting balance', function () {
  const events = expandRules([
    { kind: 'recurring', amount: toPaise(5000), everyK: 3, startMonth: 2, endType: 'forever' },
    { kind: 'oneoff', amount: toPaise(20000), month: 5 }
  ]);
  sampleLoans(300).forEach(function (loan) {
    const run = buildSchedule({
      balance: loan.balance, annualRate: loan.rate, termMonths: loan.months, events: events,
      emi: emiFor(loan.balance, monthlyRate(loan.rate), loan.months)
    });
    const repaid = run.rows.reduce(function (sum, row) {
      return sum + row.principal + row.prepayment;
    }, 0);
    equal(repaid, loan.balance, JSON.stringify(loan));
  });
});

test('an extra payment every month is the same as a higher EMI', function () {
  const balance = toPaise(5000000), emi = toPaise(43391), extra = toPaise(5000);
  const withExtra = buildSchedule({
    balance: balance, annualRate: 8.5, emi: emi,
    events: expandRules([{ kind: 'recurring', amount: extra, everyK: 1, startMonth: 1, endType: 'forever' }])
  });
  const higherEmi = buildSchedule({ balance: balance, annualRate: 8.5, emi: emi + extra });
  equal(withExtra.months, higherEmi.months);
  equal(withExtra.totalInterest, higherEmi.totalInterest);
});

test('the balance formula agrees with the month-by-month schedule', function () {
  const balance = toPaise(5000000), emi = toPaise(43391);
  const rows = buildSchedule({ balance: balance, annualRate: 8.5, emi: emi }).rows;
  [1, 66, 200].forEach(function (months) {
    const gap = balanceAfter(balance, monthlyRate(8.5), emi, months) - balanceAtMonth(rows, months);
    ok(Math.abs(gap) < 100, months + ' months: out by ' + gap + ' paise');
  });
  equal(balanceAfter(1000, 0, 300, 3), 100, 'no interest');
});

test('an EMI below the interest is an error, not an endless loop', function () {
  const run = buildSchedule({ balance: toPaise(5000000), annualRate: 8.5, emi: toPaise(1000) });
  ok(/does not cover/.test(run.error), 'got ' + run.error);
});

test('lowering the EMI holds the payoff date, with no oversized last instalment', function () {
  [120, 180, 240, 300, 360].forEach(function (months) {
    [7.5, 8.1, 8.5, 9, 9.35].forEach(function (rate) {
      for (let rupees = 2000000; rupees <= 9000000; rupees += 250000) {
        const balance = toPaise(rupees);
        const run = buildSchedule({
          balance: balance, annualRate: rate, termMonths: months,
          emi: emiFor(balance, monthlyRate(rate), months),
          events: expandRules([
            { kind: 'oneoff', amount: toPaise(100000), month: 1, mode: 'emi' },
            { kind: 'oneoff', amount: toPaise(50000), month: 20, mode: 'emi' }
          ])
        });
        const what = [rupees, rate, months].join(', ');
        equal(run.months, months, what);
        const last = run.rows[months - 1].emi, usual = run.rows[months - 2].emi;
        ok(last < usual * 1.1, what + ': last instalment ' + last + ', the rest ' + usual);
      }
    });
  });
});

test('lowering the EMI after shortening the tenure keeps the shorter tenure', function () {
  const balance = toPaise(5000000);
  const early = { kind: 'oneoff', amount: toPaise(1000000), month: 1, mode: 'tenure' };
  const later = { kind: 'oneoff', amount: toPaise(100000), month: 12, mode: 'emi' };
  const months = [[early], [early, later]].map(function (rules) {
    return buildSchedule({
      balance: balance, annualRate: 8.5, termMonths: 240, emi: toPaise(43391),
      events: expandRules(rules)
    }).months;
  });
  equal(months[1], months[0]);
});

/* ---- amount fields ------------------------------------------------------- */

test('an amount keeps its paise', function () {
  equal(parseAmount('42,13,456.78'), 4213456.78);
  equal(parseAmount('₹42,13,456.7'), 4213456.7);
  equal(parseAmount('42,13,456.789'), 4213456.78, 'extra decimals are dropped');
});

test('an amount can be pasted with other text around it', function () {
  equal(parseAmount('Rs. 42,13,456'), 4213456);
  equal(parseAmount('Rs.42,13,456.78 Dr'), 4213456.78);
  equal(parseAmount(' 42 13 456 '), 4213456);
  equal(parseAmount('5,000/-'), 5000);
});

test('a stray letter inside an amount is ignored', function () {
  equal(parseAmount('42,1x3,456'), 4213456);
});

test('an amount field with no digits in it is empty', function () {
  equal([parseAmount(''), parseAmount('.'), parseAmount('Rs.')], [null, null, null]);
});

test('an amount is grouped as it is typed, paise included', function () {
  const el = document.createElement('input');
  const seen = [];
  '4213456.78'.split('').forEach(function (key) {
    el.value += key;
    formatAmountField(el);
    seen.push(el.value);
  });
  equal(seen.slice(-4), ['42,13,456', '42,13,456.', '42,13,456.7', '42,13,456.78']);
});

test('grouping leaves the caret beside the same digit', function () {
  const el = document.createElement('input');
  el.value = '1234,567.89'; // a 4 has just been typed into 1,23,567.89
  el.setSelectionRange(4, 4);
  formatAmountField(el);
  equal([el.value, el.selectionStart], ['12,34,567.89', 5]);
});

/* ---- dates --------------------------------------------------------------- */

test('a loan disbursed at the end of a month still names every month once', function () {
  const labels = [];
  for (let month = 0; month <= 13; month++) labels.push(monthLabel('2021-01-31', month));
  equal(labels, ['Jan 2021', 'Feb 2021', 'Mar 2021', 'Apr 2021', 'May 2021', 'Jun 2021',
                 'Jul 2021', 'Aug 2021', 'Sep 2021', 'Oct 2021', 'Nov 2021', 'Dec 2021',
                 'Jan 2022', 'Feb 2022']);
});

test('the day of the month never changes a label', function () {
  for (let month = 0; month <= 60; month++) {
    ['2021-01-29', '2021-01-30', '2021-01-31'].forEach(function (start) {
      equal(monthLabel(start, month), monthLabel('2021-01-01', month), start + ' + ' + month);
    });
  }
});

test('a loan with no EMIs yet says when it starts', function () {
  equal(startText(todayISO()), 'This loan starts today.');
  equal(startText('2020-03-05'), 'This loan started on 5 Mar 2020.');
  equal(startText('2999-03-05'), 'This loan starts on 5 Mar 2999.');
});

test('an unreadable start date falls back to a month number', function () {
  equal(monthLabel('', 7), 'Month 7');
});

test('yearly rows split at January', function () {
  const rows = [];
  for (let month = 1; month <= 14; month++) {
    rows.push({ month: month, openingBalance: 0, emi: 1, interest: 0, principal: 0,
                prepayment: 0, closingBalance: 0 });
  }
  const years = aggregateByYear(rows, '2021-10-31').map(function (row) { return [row.label, row.emi]; });
  equal(years, [['2021', 2], ['2022', 12]]);
});

/* ---- the model ---------------------------------------------------------- */

test('a loan with no balance typed in is on schedule and closes on its stated date', function () {
  const model = modelFor();
  equal(model.aheadBy, 0);
  equal(model.results[0].run.lastMonth, 240);
});

// If this fails because the calculation was meant to change, update the figures
// in the README too.
test("the README's worked example still holds", function () {
  const example = function (amount, everyK, startMonth) {
    return modelFor({
      current: { asOfDate: '2026-08-01', outstanding: 4200000 },
      rules: [{ kind: 'recurring', amount: amount, everyK: everyK, startMonth: startMonth, endType: 'forever' }]
    });
  };
  const monthly = example(5000, 1, 1), bonus = example(100000, 12, 3);
  equal(monthly.asOfMonth, 62);
  equal([monthly.aheadBy, monthly.scheduledBalance].map(formatPaise), ['₹1,81,927', '₹43,81,927']);
  equal([monthly.results[0], monthly.results[1], bonus.results[1]].map(function (res) {
    return [formatPaise(res.run.totalExtra), formatPaise(res.run.totalPaid)];
  }), [['₹0', '₹71,13,675'], ['₹6,75,000', '₹65,40,151'], ['₹10,00,000', '₹62,34,158']]);
  equal(formatPaise(monthly.results[1].delta.interestSaved), '₹5,73,524');
});

test('a loan on schedule closes on its stated date, whenever you look', function () {
  sampleLoans(60).forEach(function (loan) {
    [0, 0.3, 0.7, 0.95].forEach(function (elapsed) {
      const asOf = monthAfter('2021-06-01', Math.floor(loan.months * elapsed));
      const changes = {
        original: { principal: toRupees(loan.balance), rate: loan.rate, years: 0, months: loan.months },
        current: { asOfDate: asOf.getFullYear() + '-' + String(asOf.getMonth() + 1).padStart(2, '0') + '-01' }
      };
      const what = JSON.stringify(changes);
      const model = modelFor(changes);
      equal(model.results[0].run.lastMonth, loan.months, what);

      // The same balance typed in, to the nearest rupee.
      changes.current.outstanding = Math.round(toRupees(model.scheduledBalance));
      equal(modelFor(changes).results[0].run.lastMonth, loan.months, 'typed: ' + what);
    });
  });
});

test('a loan behind schedule runs longer, with no oversized last instalment', function () {
  const scheduled = toRupees(modelFor().scheduledBalance);
  [500, 2000, 5000, 10000, 12000, 50000].forEach(function (behind) {
    const run = modelFor({ current: { outstanding: Math.round(scheduled) + behind } }).results[0].run;
    ok(run.lastMonth > 240, '₹' + behind + ' behind: closed in month ' + run.lastMonth);
    const last = run.rows[run.rows.length - 1].emi;
    ok(last <= toPaise(43391), '₹' + behind + ' behind: last instalment is ' + last);
  });
});

test('a loan ahead of schedule never closes late', function () {
  const scheduled = toRupees(modelFor().scheduledBalance);
  [100, 5000, 500000].forEach(function (ahead) {
    const run = modelFor({ current: { outstanding: Math.round(scheduled) - ahead } }).results[0].run;
    ok(run.lastMonth <= 240, '₹' + ahead + ' ahead: closed in month ' + run.lastMonth);
  });
});

test('the months left to clear match the do-nothing plan', function () {
  const scheduled = Math.round(toRupees(modelFor().scheduledBalance));
  [null, scheduled, scheduled + 10000, scheduled - 500000, 0].forEach(function (outstanding) {
    const model = modelFor({ current: { outstanding: outstanding } });
    equal(model.remainingAtCurrentEmi, model.results[0].run.months, 'outstanding ' + outstanding);
  });
});

test('a plan that lowers the EMI closes when doing nothing would', function () {
  const run = modelFor({
    rules: [{ kind: 'oneoff', amount: 100000, month: 1, mode: 'emi' }]
  }).results[1].run;
  equal(run.lastMonth, 240);
  equal(run.finalEmi, toPaise(42387));
  ok(run.rows[run.rows.length - 1].emi < toPaise(43000), 'the last instalment is oversized');
});

test('a rate change that recomputes the EMI holds the tenure', function () {
  [1, 12, 60, 173].forEach(function (month) {
    [7, 8, 9, 10.5].forEach(function (rate) {
      const run = modelFor({
        rateChanges: [{ id: 'r', month: month, rate: rate, mode: 'recompute' }]
      }).results[0].run;
      const what = rate + '% in month ' + month;
      equal(run.lastMonth, 240, what);
      const last = run.rows[run.rows.length - 1].emi;
      ok(Math.abs(last - run.finalEmi) < run.finalEmi * 0.1, what + ': last instalment is ' + last);
    });
  });
});

test('a rate change that keeps the EMI moves the tenure', function () {
  const lastMonth = function (rate) {
    return modelFor({
      rateChanges: [{ id: 'r', month: 12, rate: rate, mode: 'keep' }]
    }).results[0].run.lastMonth;
  };
  ok(lastMonth(9.5) > 241, 'a higher rate should take longer');
  ok(lastMonth(7.5) < 239, 'a lower rate should finish sooner');
});

test('a rate change that changes nothing leaves the loan alone', function () {
  const untouched = modelFor().results[0].run;
  [
    { id: 'same rate', month: 12, rate: 8.5, mode: 'keep' },
    { id: 'same rate, recomputed', month: 12, rate: 8.5, mode: 'recompute' },
    { id: 'after the loan closes', month: 900, rate: 9, mode: 'keep' }
  ].forEach(function (change) {
    const run = modelFor({ rateChanges: [change] }).results[0].run;
    equal([run.lastMonth, run.totalInterest], [untouched.lastMonth, untouched.totalInterest], change.id);
  });
});

test('a rate change too steep for the EMI is still an error', function () {
  const run = modelFor({
    rateChanges: [{ id: 'r', month: 2, rate: 20, mode: 'keep' }]
  }).results[0].run;
  ok(/does not cover/.test(run.error), 'got ' + run.error);
});

test('an original loan that cannot work is an error, not a paid-off loan', function () {
  [
    [{ emiPaid: 1000 }, /does not cover/],
    [{ years: 0 }, /tenure/],
    [{ principal: 0 }, /sanctioned amount/]
  ].forEach(function (c) {
    [false, true].forEach(function (isFresh) {
      const model = modelFor({ original: c[0], current: { isFresh: isFresh } });
      const what = JSON.stringify(c[0]) + (isFresh ? ', brand new' : '');
      ok(c[1].test(model.loanError), what + ': got ' + model.loanError);
      equal(model.scheduledBalance, null, what);
      model.results.forEach(function (res) { equal(res.run.error, model.loanError, what); });
    });
  });
});

test('plans still run from a typed balance when the original loan cannot work', function () {
  const model = modelFor({ original: { years: 0 }, current: { outstanding: 4000000, emi: 45000 } });
  ok(model.loanError, 'the original loan should still be reported');
  equal(model.aheadBy, null);
  equal(model.results[0].run.error, null);
  ok(model.results[0].run.months > 0, 'the plan should have run');
});

test('a typed balance of zero is a paid-off loan, not an error', function () {
  const run = modelFor({ current: { outstanding: 0 } }).results[0].run;
  equal([run.error, run.months], [null, 0]);
});

test('a brand-new loan ignores the greyed-out current figures', function () {
  const typed = { isFresh: true, asOfDate: '2030-01-01', outstanding: 100000, rate: 12, emi: 60000 };
  const summary = function (model) {
    const run = model.results[0].run;
    return [model.outstanding, model.currentRate, model.currentEmi, run.lastMonth, run.totalInterest];
  };
  equal(summary(modelFor({ current: typed })), summary(modelFor({ current: { isFresh: true } })));
});

test('a new rate change starts from the rate in use', function () {
  modelFor({ current: { rate: 9 } });
  equal(defaultRateChange().rate, 9.5);
  modelFor({ current: { rate: 9, isFresh: true } });
  equal(defaultRateChange().rate, 9, 'brand new, so half a point over the original 8.5');
});

test('a new scenario never reuses a name', function () {
  modelFor();
  const names = function (list) {
    state.scenarios = list.map(function (name) { return { id: name, name: name, rules: [] }; });
  };
  names(['Do nothing', 'A', 'B']);
  equal(newScenarioName(), 'Scenario 3');
  names(['Do nothing', 'B', 'Scenario 3']); // A was removed
  equal(newScenarioName(), 'Scenario 4');

  names(['Do nothing', 'Bonus']);
  equal(copyName('Bonus'), 'Bonus (copy)');
  names(['Do nothing', 'Bonus', 'Bonus (copy)']);
  equal(copyName('Bonus'), 'Bonus (copy 2)');
  equal(copyName('Bonus (copy)'), 'Bonus (copy 2)', 'a copy of a copy');
});

/* ---- the chart ----------------------------------------------------------- */

/** Put a chart of the given width on the page while `run` uses it. */
function withChart(width, run) {
  const box = document.createElement('div');
  box.innerHTML = '<canvas id="chart" style="display: block; width: ' + width + 'px"></canvas>' +
    '<div id="chart-readout"></div><div id="chart-legend"></div><p id="chart-status"></p>';
  document.body.appendChild(box);
  try {
    run($('chart'));
  } finally {
    box.remove();
  }
}

test('a chart with nothing to draw forgets the last one', function () {
  withChart(600, function (canvas) {
    bindChart();
    drawChart(modelFor());
    ok(chartView, 'the first chart should have been drawn');
    drawChart(modelFor({ original: { years: 0 } }));
    ['pointermove', 'pointerdown', 'pointerleave'].forEach(function (type) {
      canvas.dispatchEvent(new PointerEvent(type, { clientX: 300, clientY: 100 }));
    });
    equal(chartView, null);
    equal(scrubPinned, false);
    ok(/Nothing to chart/.test($('chart-legend').textContent), 'the old legend is still there');
  });
});

test('date labels fit inside the chart without touching', function () {
  [1200, 600, 335, 280].forEach(function (width) {
    [5, 10, 20, 30].forEach(function (years) {
      withChart(width, function (canvas) {
        const ctx = canvas.getContext('2d');
        const labels = [];
        ctx.fillText = function (text, x) {
          const half = ctx.measureText(text).width / 2;
          if (/^[A-Z][a-z]{2} \d{4}$/.test(text)) labels.push([x - half, x + half]);
        };
        drawChart(modelFor({ original: { years: years, startDate: '2026-12-24' } }));
        const what = years + ' years at ' + width + 'px';
        ok(labels.length > 1, what + ': only ' + labels.length + ' labels');
        labels.forEach(function (label, i) {
          ok(label[1] <= width, what + ': label ' + i + ' runs off the edge');
          ok(i === 0 || label[0] > labels[i - 1][1], what + ': label ' + i + ' overlaps');
        });
      });
    });
  });
});

/* ---- keyboard focus ------------------------------------------------------ */

/** Focus a control, make a change, rebuild the lists, and say where focus went. */
function focusAfter(selector, change) {
  const box = document.createElement('div');
  box.innerHTML = '<div id="scenario-list"></div><ul id="rate-change-list"></ul>' +
    '<p id="rate-change-note"></p><button id="add-rate-change"></button>';
  document.body.appendChild(box);
  const draw = function () {
    const model = buildModel();
    renderScenarios(model);
    renderRateChanges(model);
  };
  try {
    modelFor({
      rules: [{ id: 'r1', kind: 'recurring', amount: 5000, everyK: 1, startMonth: 1, endType: 'forever', endValue: 12 },
              { id: 'r2', kind: 'oneoff', amount: 5000, month: 1, mode: 'tenure' }],
      rateChanges: [{ id: 'c1', month: 12, rate: 9, mode: 'keep' }]
    });
    draw();
    box.querySelector(selector).focus();
    change();
    keepFocus(draw);
    const el = document.activeElement;
    const card = el.closest('.scenario'), rule = el.closest('.rule');
    return [card && card.dataset.sid, rule && rule.dataset.rid,
            el.dataset.action || el.dataset.field || el.id || el.tagName];
  } finally {
    box.remove();
  }
}

test('focus stays on the same control after a rebuild', function () {
  const nothing = function () {};
  equal(focusAfter('[data-rid=r2] [data-field=mode]', nothing), ['plan', 'r2', 'mode']);
  equal(focusAfter('[data-sid=plan] [data-action=duplicate]', nothing), ['plan', null, 'duplicate']);
  equal(focusAfter('[data-sid=plan] [data-action=add-oneoff]', function () {
    state.scenarios[1].rules.push(defaultRule('oneoff'));
  }), ['plan', null, 'add-oneoff']);
});

test('focus moves close by when its control is removed', function () {
  equal(focusAfter('[data-rid=r1] [data-action=remove-rule]', function () {
    state.scenarios[1].rules.shift();
  }), ['plan', null, 'add-recurring']);
  equal(focusAfter('[data-sid=plan] [data-action=remove-scenario]', function () {
    state.scenarios.pop();
  }), ['baseline', null, 'ARTICLE']);
  equal(focusAfter('[data-rid=c1] [data-action=remove-rate]', function () {
    state.rateChanges = [];
  }), [null, null, 'add-rate-change']);
});

/** The printed report, as an element, for a model from modelFor. */
function reportBox(changes) {
  const box = document.createElement('div');
  box.innerHTML = reportHtml(modelFor(changes));
  return box;
}

test('the printed report always ends with the no-warranty notice', function () {
  const notice = function (box) { return box.querySelector('table .report-end').textContent; };
  ok(notice(reportBox({})).endsWith(NOTICES.full), 'missing from a normal report');
  const failed = reportBox({ original: { emiPaid: 1000 } });
  ok(/does not cover/.test(failed.textContent), 'expected an error in this report');
  ok(notice(failed).endsWith(NOTICES.full), 'missing from a report with an error');
});

test('the short notice spans the foot of the printed schedule only', function () {
  const box = reportBox({});
  const cell = box.querySelector('table tfoot td');
  equal(cell.textContent, NOTICES.short);
  equal(cell.colSpan, box.querySelectorAll('table thead th').length, 'columns spanned');
  const model = buildModel();
  ok(!/<tfoot/.test(scheduleHtml(model, model.results[0])), 'it should not be in the schedule on screen');
});

runTests();
