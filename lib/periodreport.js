// Admin download: each student's apply report (the totals at the top of their own "My report" page) for a chosen
// date range, one sheet per branch. Dates are Indian time and both ends are included.
// A company belongs to the day the student first answered it, or, if not answered yet, the day they first opened it.
const { branchOf, BRANCH_LABEL } = require('./rollout');
const { buildReport, summarize, shortTime } = require('./applyreport');

const APPLY_BRANCHES = ['CS', 'IT', 'AD'];
const REASON = { link_not_working: 'Link not working', job_closed: 'Job closed or expired', no_relevant_opening: 'No relevant opening', other: 'Other' };

const validDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00+05:30'));

/** from / to: 'YYYY-MM-DD' or '' for no limit. Returns { from, to, start, end } or { error }. */
function dateRange(from = '', to = '') {
  if ((from && !validDay(from)) || (to && !validDay(to))) return { error: 'Choose valid dates.' };
  if (from && to && from > to) return { error: 'The "from" date is after the "to" date.' };
  return {
    from, to,
    start: from ? Date.parse(from + 'T00:00:00+05:30') : -Infinity,
    end: to ? Date.parse(to + 'T00:00:00+05:30') + 86400000 : Infinity,
  };
}

const group = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.roll_key)) m.set(r.roll_key, []); m.get(r.roll_key).push(r); } return m; };

/** data = { students, clicks, responses, log, companies } */
async function buildPeriods({ students, clicks, responses, log, companies }, range) {
  const company = new Map(companies.map((c) => [Number(c.id), c]));
  const myClicks = group(clicks), myResponses = group(responses), myLog = group(log);
  const out = [];
  for (const s of students) {
    if (!APPLY_BRANCHES.includes(branchOf(s.roll_key))) continue;
    const source = {
      applyReport: async (_, ids) => ({
        companies: ids.filter((id) => company.has(Number(id))).map((id) => { const c = company.get(Number(id)); return { company_id: id, name: c.name, domain: c.domain || '', website: '' }; }),
        log: myLog.get(s.roll_key) || [],
      }),
    };
    const full = await buildReport(source, s.roll_key, { clicks: myClicks.get(s.roll_key) || [], responses: myResponses.get(s.roll_key) || [] });
    const rows = full.rows.filter((r) => { const t = Date.parse(r.response ? r.first_answered : r.first_opened); return t >= range.start && t < range.end; });
    out.push({ roll_no: s.roll_no, name: s.name, branch: branchOf(s.roll_key), ...summarize(rows) });
  }
  return out.sort((a, b) => String(a.roll_no).localeCompare(String(b.roll_no), 'en', { numeric: true }));
}

/** One sheet per branch. safe() guards text cells. */
function periodWorkbook(ExcelJS, students, range, safe) {
  const book = new ExcelJS.Workbook();
  const day = (d) => new Date(d + 'T12:00:00+05:30').toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' });
  const period = range.from || range.to ? (range.from ? day(range.from) : 'the start') + ' to ' + (range.to ? day(range.to) : 'today') : 'All dates';
  const cols = [['S.No', 7], ['RTU Roll No', 16], ['Name', 28], ['Applied', 10], ['Could not apply', 16], ['Not interested', 15], ['Opened, not answered', 21], ['Companies opened', 18], ['Could not apply because', 44], ['First activity', 19], ['Last activity', 19]];
  const edge = { style: 'thin', color: { argb: 'FFB9B9B9' } };
  const border = { top: edge, left: edge, bottom: edge, right: edge };
  for (const code of APPLY_BRANCHES) {
    const label = BRANCH_LABEL[code] || code;
    const ws = book.addWorksheet(label.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31), { views: [{ state: 'frozen', ySplit: 3 }], pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '3:3' } });
    ws.columns = cols.map(([, width]) => ({ width }));
    ws.addRow(['Apply report: ' + label]).font = { bold: true, size: 14 };
    ws.addRow(['Period: ' + period + '. Generated on ' + shortTime(new Date().toISOString()) + ' (Indian time).']);
    const head = ws.addRow(cols.map(([h]) => h));
    head.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } }; c.alignment = { vertical: 'middle', wrapText: true }; c.border = border; });
    students.filter((s) => s.branch === code).forEach((s, i) => {
      const why = Object.entries(s.reasons).map(([k, n]) => (REASON[k] || k || 'Other') + ' (' + n + ')').join(', ');
      const row = ws.addRow([i + 1, s.roll_no, safe(s.name), s.applied, s.could_not, s.not_interested, s.opened_only, s.total, why, shortTime(s.first_activity) || '-', shortTime(s.last_activity) || '-']);
      row.eachCell({ includeEmpty: true }, (c) => { c.border = border; });
    });
    ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: cols.length } };
  }
  return book;
}

module.exports = { dateRange, buildPeriods, periodWorkbook };
