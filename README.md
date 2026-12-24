# Loan payoff planner

A calculator for Indian home and car loans, using monthly reducing balance.
No frameworks, no build step, no dependencies. Four files and a browser.

> **Built with AI.** This project was written with a lot of help from AI coding
> tools. The maths has been checked, but do your own sums before acting on
> anything it tells you.

Most EMI calculators start a loan from day one and stop at "what is my EMI?".
This one starts from where your loan is today, and helps you work out what to
do next.

## What it does differently

**It starts from your outstanding balance, not the original loan amount.**
If you have made prepayments over the years, you probably cannot remember the
amounts and dates. But your bank tells you the outstanding. That one number is
enough. The app works out the rest and tells you where you stand:

> **₹1,81,927 ahead of schedule.** The original schedule put you at ₹43,81,927
> after 62 months. Past prepayments account for the difference.

*This example is ₹50,00,000 at 8.5% over 20 years, taken in June 2021, with
₹42,00,000 left today. The page loads with a loan that starts today, so change
the date and type your own outstanding balance to see yours.*

**It compares plans side by side.** Pay ₹5,000 extra each month? ₹1,00,000 a
year when the bonus arrives? Only for the next three years? Each is a scenario.
They appear as rows in one table and lines on one chart, all measured against a
fixed "Do nothing" baseline.

## Running it

Open `index.html` in a browser. That is all. There are no modules and no
network calls, so opening the file directly works, with or without a
connection. Nothing you type leaves your browser.

Text is in your device's own font, so it looks a little different on a Mac, on
Windows and on a phone.

To serve it instead:

```bash
python3 -m http.server 8770 --bind 127.0.0.1
```

## Using it

Dates use your browser's own date picker, so the box shows them however your
system is set. Because that means the same date reads as 01/06/2021 for one
person and 06/01/2021 for another, the text beside each box spells out the date
you picked, such as **1 Jun 2021**, which cannot be read two ways.

**Original loan.** Amount, rate, tenure and start date. The app works out the
contractual EMI. *EMI you actually paid* is a separate box, in case you rounded
₹43,391 up to ₹45,000 from the start.

**Where the loan is now.** Today's date and your outstanding balance. Leave the
balance blank and the app assumes you are exactly on schedule; the grey text in
the box shows that figure. Remaining tenure is worked out from the balance,
rate and EMI, so you never type it.

**Expected rate changes.** For floating-rate resets. These belong to the loan,
not to a scenario, so they apply to every plan at once. A rate change is not
something you choose, so putting it on one scenario only would make that
comparison unfair.

**Scenarios.** Each holds any number of repeating extra payments (₹X every K
months, ending when the loan closes, after M payments, or at a chosen month)
and one-off prepayments (which either shorten the tenure or lower the EMI).
Copy a scenario and change one number to compare ₹5k against ₹10k against ₹15k.
The baseline takes no extra payments, because it sets what "saved" means.

The chart is scrubbable: move across it for a guide line and every plan's
balance at that month, and click to pin it.

**Printing or saving a PDF.** Under *Schedule*, pick a scenario and yearly or
monthly rows, then press *Print or save as PDF*. The report has your loan
details, the scenario's extra payments, what it saves, and its full schedule.
It uses the browser's own print window, so choose "Save as PDF" there to keep a
copy. The browser's print shortcut gives the same report. It ends with a notice
that the figures come with no warranty and are the reader's to check. Firefox
and Chrome also print a one-line version on the earlier pages of the schedule.
Safari does not, and it prints the column headings only once. To change either
notice, edit the text in `notices.js`.

## Reading the table

Two columns are easy to misread.

**Front-loaded** counts only your extra payments, not your EMIs. This is money
paid *earlier*, not money paid *on top*. Every rupee of it is principal you
owed anyway.

**Total outlay** is everything you pay from here, EMIs included. It goes *down*
as front-loading goes up:

| Scenario | Front-loaded | Total outlay |
|---|---|---|
| Do nothing | – | ₹71,13,675 |
| ₹5,000 extra a month | ₹6,75,000 | ₹65,40,151 |
| ₹1L bonus every year | ₹10,00,000 | ₹62,34,158 |

That is not a trick. Both paths start at the same balance and end at zero, so
what you pay is the balance plus the interest. Only the interest changes. Put
in ₹6,75,000 early and you pay ₹5,73,524 less overall.

**Saved per ₹1** is the interest cancelled by each rupee you pay early. Use it
to rank plans against each other. It cannot tell you whether to prepay at all,
because that depends on what else you could do with the money, and the app
knows nothing about that. No figure here is adjusted for inflation or for
returns you might earn elsewhere.

Interest is counted **from today onwards**. What you have already paid cannot
be worked out from a balance alone, so it is left out rather than guessed.

## How it calculates

- The monthly rate is the yearly rate **divided by 12** (9% a year is
  0.75% a month), which is how Indian lenders do it.
- EMIs are whole rupees, **rounded to the nearest**, the same figure a bank
  quotes. A whole-rupee instalment almost never divides the balance exactly, so
  the last one clears whatever is left – it can come in lighter or heavier than
  the rest. A loan that is on schedule still runs exactly its stated tenure. One
  that is behind runs longer.
- Prepayments **shorten the tenure** by default. One-off prepayments can lower
  the EMI instead. Repeating extra payments always shorten the tenure.
- Rate changes **keep the EMI and move the tenure** by default, which is what
  lenders have done since 2019. Recalculating the EMI is the other option.
- Money is stored as whole paise. Over 240 to 360 rows, decimal drift would
  show up. Here every schedule ends at exactly zero.

Two things it does not model:

- **Only the month of a date counts, not the day.** Elapsed months are the
  difference in calendar months, so a loan disbursed on the 30th and checked on
  the 1st already counts one EMI paid. If your EMI falls late in the month the
  count can be one high, which moves the *ahead of schedule* figure by roughly
  one instalment. It does not affect the projection itself – that starts from
  the outstanding balance you enter.
- **Total interest will not match a bank calculator exactly.** Those quote
  `EMI x months - principal`, which assumes every instalment is identical. The
  last one is not, so this app can be up to a few hundred rupees off them on a
  20-year loan, in the direction of being right.

## Files

| File | |
|---|---|
| `index.html` | Markup. Plain script tag, no modules. |
| `app.js` | Part 1 is the calculation engine. Part 2 is the interface. |
| `notices.js` | The no-warranty text on the printed report, and nothing else. |
| `styles.css` | Hand-written. Stacks below 760px. |
| `tests.html` | Runs the tests. Not needed to use the app. |
| `tests.js` | The tests. |

## Running the tests

Open `tests.html` in a browser. It loads `app.js`, runs every test and lists
the results. There is nothing to install.

## The engine

Part 1 of `app.js` never touches the page. It is available as `window.emi` so
you can use it from the browser console:

```js
emiFor(balancePaise, monthlyRate, months)   // the EMI formula
monthsFor(balancePaise, monthlyRate, emi)   // the reverse
expandRules(rules, offset, horizon)         // repeating rules to a flat list
buildSchedule({ balance, annualRate, emi, events, startMonth, termMonths })
balanceAtMonth(rows, k)
compare(scenario, baseline)
```

`buildSchedule` does all the work. It takes a starting balance and an EMI, so
the same function draws every line on the chart. The original loan starts from
the sanctioned amount at month 0. Each scenario starts from today's balance at
month *k*. It steps through month by month, because the formula stops working
once prepayments are involved.

`termMonths` is the stated tenure, and is optional. Give it and the last
instalment clears whatever rounding the EMI leaves over. Without it, that can
run on into one more month.

Try it in the console:

```js
const P = emi.toPaise(5000000);
const e = emi.emiFor(P, 8.5/12/100, 240);      // 4339100 paise, or ₹43,391
const s = emi.buildSchedule({ balance: P, annualRate: 8.5, emi: e, termMonths: 240 });
s.months;                                       // 240
s.rows[s.rows.length - 1].closingBalance;       // 0
```

Three things hold exactly, not roughly. Principal plus prepayments always adds
up to the starting balance, down to the paise. A repeating extra of ₹X a month
gives the same schedule as raising the EMI by ₹X. And across 300 random loans,
every one finishes in exactly its stated tenure. The tests check all three.

If an EMI is too small to cover the interest, the app says so instead of
looping forever. Runs stop at 1200 months. A prepayment bigger than the balance
is cut down to what is left, since the last of a repeating series usually
overshoots.

## Accessibility

Built to WCAG 2.2 Level AA.

- Every control has a name, including the ones inside a scenario rule, which
  read as a sentence and so have no visible label of their own.
- The chart can be read by keyboard: focus it, then arrow keys move a guide
  line a month at a time, PageUp and PageDown a year, Home and End to either
  end. Enter pins the guide, Escape clears it. Each move is announced.
- Chart lines differ by dash pattern as well as colour, so they can be told
  apart without seeing hue.
- Results recalculate as you type, and a status region says what changed.
- All text meets 4.5:1, and the edges of fields and buttons 3:1. A scenario's
  name is the one field with no edge until you use it.

Not covered: AAA contrast, and a real screen-reader pass, which needs a person
rather than a checker.

## Not built yet

Flat rate comparison, APR including fees and GST, pre-EMI interest on
part-released loans, daily reducing balance, saving your scenarios between
visits, a dark mode, and the savings side (FD, RD, PPF, SIP).
