const ExcelJS = require('exceljs');
const { domainGroup } = require('./domaingroups');

// A student's apply report, shared by the student's own page and the mentor panel.

/**
 * A student's own report: every company they opened or answered, with the times the system recorded.
 * Nothing is estimated: a time is shown only when it was saved when the student acted.
 */
async function buildReport(db, rollKey, st) {
  const rows = new Map();
  const row = (id) => {
    if (!rows.has(id)) rows.set(id, { company_id: id, name: '', domain: '', group: '', website: '', response: '', reason: '', note: '', first_opened: '', last_opened: '', opens: 0, first_answered: '', last_answered: '', changes: 0 });
    return rows.get(id);
  };
  for (const c of st.clicks) {
    const r = row(c.company_id);
    r.opens += c.clicks || 1;
    if (!r.first_opened || c.first_at < r.first_opened) r.first_opened = c.first_at;
    if (!r.last_opened || c.last_at > r.last_opened) r.last_opened = c.last_at;
  }
  for (const a of st.responses) {
    const r = row(a.company_id);
    Object.assign(r, { response: a.response, reason: a.reason || '', note: a.note || '', last_answered: a.answered_at, changes: a.changes || 0 });
    if (a.first_click_at && (!r.first_opened || a.first_click_at < r.first_opened)) r.first_opened = a.first_click_at;
  }
  const { companies, log } = await db.applyReport(rollKey, [...rows.keys()]);
  for (const c of companies) {
    const r = rows.get(c.company_id);
    if (r) Object.assign(r, { name: c.name, domain: c.domain, website: c.website, group: domainGroup(c.domain), replaced: !!c.retired_at });
  }
  for (const l of log) {
    const r = rows.get(l.company_id);
    if (r && (!r.first_answered || l.at < r.first_answered)) r.first_answered = l.at;
  }
  const list = [...rows.values()].filter((r) => r.name);  // a company that was deleted later has no name left
  for (const r of list) if (r.response && !r.first_answered) r.first_answered = r.last_answered;
  list.sort((a, b) => String(b.last_answered || b.last_opened).localeCompare(String(a.last_answered || a.last_opened)));
  return { summary: summarize(list), rows: list };
}

/** The totals at the top of a report, from its company rows. */
function summarize(list) {
  const n = (x) => list.filter((r) => r.response === x).length;
  const reasons = {};
  for (const r of list) if (r.response === 'could_not') reasons[r.reason] = (reasons[r.reason] || 0) + 1;
  const times = list.flatMap((r) => [r.first_opened, r.last_answered]).filter(Boolean).sort();
  return {
    applied: n('applied'), could_not: n('could_not'), not_interested: n('not_interested'),
    opened_only: list.filter((r) => !r.response).length, total: list.length, reasons,
    first_activity: times[0] || '', last_activity: times[times.length - 1] || '',
  };
}

const RESPONSE_LABEL = { applied: 'Applied', could_not: 'Could not apply', not_interested: 'Not interested', '': 'Not answered' };
const REASON_LABEL = { link_not_working: 'Link not working', job_closed: 'Job closed', no_relevant_opening: 'No relevant role', other: 'Other reason' };

/** "15-11-26, 8:10 pm" in Indian time; '' when there is no time. */
function shortTime(iso) {
  if (!iso) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: '2-digit', hour: 'numeric', minute: '2-digit', hour12: true })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return p.day + '-' + p.month + '-' + p.year + ', ' + p.hour + ':' + p.minute + ' ' + String(p.dayPeriod || '').toLowerCase();
}

/** The report as a small, gridded Excel sheet that prints on A4. */
async function reportWorkbook(r) {
  const book = new ExcelJS.Workbook();
  const ws = book.addWorksheet('Apply report', {
    pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '6:6', margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } },
    headerFooter: { oddFooter: '&L' + r.roll + '&RPage &P of &N' },
  });
  ws.columns = [{ width: 5 }, { width: 30 }, { width: 24 }, { width: 16 }, { width: 20 }, { width: 15 }, { width: 15 }];
  const s = r.summary;
  ws.mergeCells('A1:G1'); ws.getCell('A1').value = 'FEC-28 Apply Report';
  ws.getCell('A1').font = { bold: true, size: 14, color: { argb: 'FF1E3A5F' } };
  ws.mergeCells('A2:G2'); ws.getCell('A2').value = 'Name: ' + (r.name || '-') + '     Roll no: ' + r.roll + '     Branch: ' + (r.branch || '-');
  ws.mergeCells('A3:G3'); ws.getCell('A3').value = 'Companies: ' + s.total + '     Applied: ' + s.applied + '     Could not apply: ' + s.could_not + '     Not interested: ' + s.not_interested + '     Not answered: ' + s.opened_only;
  ws.mergeCells('A4:G4'); ws.getCell('A4').value = 'Generated from the apply page on ' + shortTime(new Date().toISOString()) + ' (Indian time). Times are as recorded by the system.';
  ws.getCell('A2').font = { bold: true, size: 10 };
  ws.getCell('A3').font = { size: 10 };
  ws.getCell('A4').font = { italic: true, size: 9, color: { argb: 'FF666666' } };
  const head = ws.getRow(6);
  head.values = ['S.No', 'Company', 'Role', 'Response', 'Reason', 'Link opened on', 'Answered on'];
  const thin = { style: 'thin', color: { argb: 'FFB7B7B7' } }, box = { top: thin, left: thin, bottom: thin, right: thin };
  head.eachCell((c) => { c.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } }; c.border = box; c.alignment = { vertical: 'middle' }; });
  r.rows.forEach((x, i) => {
    const row = ws.addRow([i + 1, x.name + (x.replaced ? ' (replaced)' : ''), /^general/i.test(x.domain || x.group || '') ? 'General' : (x.domain || x.group), RESPONSE_LABEL[x.response], x.response === 'could_not' ? (REASON_LABEL[x.reason] || x.reason) : '', shortTime(x.first_opened) || '-', x.response ? shortTime(x.first_answered) : '-']);
    row.eachCell({ includeEmpty: true }, (c) => { c.font = { size: 9 }; c.border = box; c.alignment = { vertical: 'top', wrapText: true }; });
    if (i % 2) row.eachCell({ includeEmpty: true }, (c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F6FA' } }; });
  });
  ws.views = [{ state: 'frozen', ySplit: 6 }];
  const end = ws.rowCount + 3;
  ws.getCell('A' + end).value = 'Student signature: ____________________';
  ws.getCell('E' + end).value = 'Mentor signature: ____________________';
  return book.xlsx.writeBuffer();
}


/** true when the student opened or answered anything after the mentor's decision */
function changedSince(report, review) {
  if (!review || !review.decided_at) return false;
  const at = Date.parse(review.decided_at), after = (t) => !!t && Date.parse(t) > at;
  return report.rows.some((r) => after(r.last_answered) || after(r.first_opened));
}

module.exports = { summarize, buildReport, reportWorkbook, shortTime, changedSince };
