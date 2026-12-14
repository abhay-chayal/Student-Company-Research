// Admin download: who applied where, split at 30 November (that whole day, Indian time, belongs to the first part).
// An application is dated by the first time the student marked the company "Applied". Only companies whose answer
// is still "Applied" are counted.
const { branchOf, BRANCH_LABEL } = require('./rollout');
const { shortTime } = require('./applyreport');

const SPLIT = Date.parse('2026-12-01T00:00:00+05:30');
const BEFORE = 'Up to 30 Nov';
const AFTER = 'After 30 Nov';
const APPLY_BRANCHES = ['CS', 'IT', 'AD'];

/** data = { students, applied (current "applied" answers), log (every time "applied" was saved), companies } */
function buildPeriods({ students, applied, log, companies }) {
  const first = new Map();
  for (const x of log) {
    const key = x.roll_key + '|' + x.company_id;
    if (!first.has(key) || Date.parse(x.at) < Date.parse(first.get(key))) first.set(key, x.at);
  }
  const company = new Map(companies.map((c) => [Number(c.id), c]));
  const byRoll = new Map();
  for (const a of applied) {
    const c = company.get(Number(a.company_id)) || {};
    const at = first.get(a.roll_key + '|' + a.company_id) || a.answered_at;
    if (!byRoll.has(a.roll_key)) byRoll.set(a.roll_key, []);
    byRoll.get(a.roll_key).push({ company: c.name || 'Company ' + a.company_id, domain: c.domain || '', at, period: Date.parse(at) < SPLIT ? BEFORE : AFTER });
  }
  return students
    .filter((s) => APPLY_BRANCHES.includes(branchOf(s.roll_key)))
    .map((s) => {
      const rows = (byRoll.get(s.roll_key) || []).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const before = rows.filter((r) => r.period === BEFORE).length;
      return { roll_no: s.roll_no, name: s.name, branch: BRANCH_LABEL[branchOf(s.roll_key)], before, after: rows.length - before, total: rows.length, rows };
    })
    .sort((a, b) => String(a.roll_no).localeCompare(String(b.roll_no), 'en', { numeric: true }));
}

/** Two sheets: Summary (one row per student) and Companies (one row per application). safe() guards text cells. */
function periodWorkbook(ExcelJS, students, safe) {
  const book = new ExcelJS.Workbook();
  const sheet = (name, cols) => {
    const ws = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = cols.map(([header, width]) => ({ header, width }));
    ws.getRow(1).eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } }; });
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
    return ws;
  };
  const sum = sheet('Summary', [['RTU Roll No', 16], ['Student', 28], ['Branch', 12], ['Applied up to 30 Nov', 20], ['Applied after 30 Nov', 20], ['Total applied', 14]]);
  const all = sheet('Companies', [['RTU Roll No', 16], ['Student', 28], ['Branch', 12], ['Period', 14], ['S.No', 7], ['Company', 34], ['Role', 28], ['Applied on', 20]]);
  for (const s of students) {
    sum.addRow([s.roll_no, safe(s.name), s.branch, s.before, s.after, s.total]);
    s.rows.forEach((r, i) => all.addRow([s.roll_no, safe(s.name), s.branch, r.period, i + 1, safe(r.company), safe(r.domain), shortTime(r.at)]));
  }
  return book;
}

module.exports = { buildPeriods, periodWorkbook, BEFORE, AFTER };
