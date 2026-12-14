// Admin "Link updates": what every student has done with the job links of their companies.
// The states are what the students themselves recorded on the update page; nothing here opens or tests a link.
const { branchOf, BRANCH_LABEL } = require('./rollout');

const STATE = { still_open: 'Still open', links: 'Link updated', details: 'Details updated', added: 'Added', replaced: 'Added' };
const BROKEN = { link_not_working: 'Link not working', job_closed: 'Job closed', no_relevant_opening: 'No relevant opening' };

const time = (v) => (v ? Date.parse(v) : 0);
const link = (v) => (/^https?:\/\/\S+$/i.test(String(v || '').trim()) ? String(v).trim() : '');

/** data = { students (with every company, expired ones too), checks, broken (other students' "could not apply" answers) } */
function buildUpdates({ students, checks, broken }) {
  const lastCheck = new Map(); // company id -> its latest action
  for (const x of checks) {
    const old = lastCheck.get(Number(x.company_id));
    if (!old || time(x.at) >= time(old.at)) lastCheck.set(Number(x.company_id), x);
  }
  const reports = new Map(); // company id -> { count, reasons }
  for (const r of broken) {
    const id = Number(r.company_id);
    const e = reports.get(id) || { count: 0, reasons: new Set() };
    e.count++;
    e.reasons.add(BROKEN[r.reason] || r.reason);
    reports.set(id, e);
  }

  return students.map((s) => {
    const companies = [...s.companies].sort((a, b) => a.position - b.position).map((c) => {
      const last = lastCheck.get(Number(c.id));
      const report = reports.get(Number(c.id));
      const state = c.retired_at ? 'Expired' : !c.checked_at ? 'Not checked' : (last && STATE[last.action]) || 'Checked';
      return {
        position: c.position, name: c.name, domain: c.domain || '', state,
        at: c.retired_at || c.checked_at || null,
        link: link(c.domain_link) || link(c.general_link) || c.domain_link || c.general_link || '',
        reports: report ? report.count : 0,
        report_reasons: report ? [...report.reasons].join(', ') : '',
      };
    });
    const live = companies.filter((c) => c.state !== 'Expired');
    const checked = live.filter((c) => c.state !== 'Not checked').length;
    const done = companies.filter((c) => c.state !== 'Not checked');
    return {
      roll_no: s.roll_no, name: s.name, branch: BRANCH_LABEL[branchOf(s.roll_key)] || 'Other',
      companies,
      live: live.length, checked,
      updated: live.filter((c) => c.state === 'Link updated').length,
      added: live.filter((c) => c.state === 'Added').length,
      expired: companies.length - live.length,
      last: done.map((c) => c.at).sort((a, b) => time(b) - time(a))[0] || null,
      status: live.length && checked === live.length ? 'All checked' : done.length ? 'In progress' : 'Not started',
    };
  }).sort((a, b) => String(a.roll_no).localeCompare(String(b.roll_no), 'en', { numeric: true }));
}

const FIRST = ['CS', 'IT', 'AD'].map((code) => BRANCH_LABEL[code]);
const statusOf = (s) => (s.status === 'All checked' ? 'All checked' : s.status === 'Not started' ? 'Not started' : 'Partly checked');

/** One sheet per branch, one row per student: how many of their links they have checked and how many are pending. safe() guards text cells. */
function updatesWorkbook(ExcelJS, students, safe) {
  const book = new ExcelJS.Workbook();
  const cols = [['S.No', 7], ['Roll no', 16], ['Name', 28], ['Branch', 12], ['Companies', 12], ['Checked', 10], ['Pending', 10], ['Still working', 14], ['Link updated', 13], ['Newly added', 13], ['Expired', 9], ['Status', 16], ['Progress', 30]];
  const edge = { style: 'thin', color: { argb: 'FFB9B9B9' } };
  const border = { top: edge, left: edge, bottom: edge, right: edge };
  const colour = { 'All checked': 'FF2F6B3F', 'Partly checked': 'FF7A5A14', 'Not started': 'FFA63228' };
  const made = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const rank = (b) => (FIRST.indexOf(b) === -1 ? FIRST.length : FIRST.indexOf(b));
  const branches = [...new Set(students.map((s) => s.branch))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  for (const branch of branches.length ? branches : ['No students']) {
    const mine = students.filter((s) => s.branch === branch);
    const count = (st) => mine.filter((s) => statusOf(s) === st).length;
    const ws = book.addWorksheet(branch.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31), { views: [{ state: 'frozen', ySplit: 3 }], pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '3:3' } });
    ws.columns = cols.map(([, width]) => ({ width }));
    ws.addRow(['Job link update status: ' + branch]).font = { bold: true, size: 14 };
    ws.addRow(['Students: ' + mine.length + '    All checked: ' + count('All checked') + '    Partly checked: ' + count('Partly checked') + '    Not started: ' + count('Not started') + '    (as on ' + made + ', Indian time)']);
    const head = ws.addRow(cols.map(([h]) => h));
    head.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } }; c.alignment = { vertical: 'middle', wrapText: true }; c.border = border; });
    mine.forEach((s, i) => {
      const status = statusOf(s), pending = s.live - s.checked;
      const progress = pending === 0 && s.live ? 'All ' + s.live + ' checked' : s.checked + ' checked, ' + pending + ' pending';
      const row = ws.addRow([i + 1, s.roll_no, safe(s.name), s.branch, s.live, s.checked, pending, s.checked - s.updated - s.added, s.updated, s.added, s.expired, status, progress]);
      row.eachCell({ includeEmpty: true }, (c) => { c.border = border; });
      row.getCell(12).font = { bold: true, color: { argb: colour[status] } };
    });
    ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: cols.length } };
  }
  return book;
}

module.exports = { buildUpdates, updatesWorkbook };
