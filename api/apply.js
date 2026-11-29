const ExcelJS = require('exceljs');
const { send, readBody } = require('../lib/http');
const { getDb } = require('../lib/db');
const { rollNumber, emailAddress } = require('../lib/normalize');
const { branchOf, BRANCH_LABEL } = require('../lib/rollout');
const { domainGroup, isTechRelevant, GENERAL, OTHER } = require('../lib/domaingroups');
const { publishAll } = require('../lib/applybatch');

// The "apply" page. Every published company is on it at once, grouped by domain. Only CS, IT and AI & DS students can log in.
//   POST action=companies  all published companies and the domain tiles (needs the roll number and email)
//   POST action=status     who the student is and what they already did
//   POST action=click      a student opened a link of a company
//   POST action=respond    applied | could_not (with a reason) | not_interested. A click must come first.
//   POST action=report     the student's own report: every company they opened or answered, and when
// No email address is ever sent to a student: only web links are kept, and a company with no link left is left out.
const MESSAGES = {
  identity: 'The roll number and email do not match. Use the email you entered in the form.',
  branch: 'This page is for CS, IT and AI & DS students.',
  click_first: 'Open the link of this company first, then tell us what happened.',
  missing: 'This company is not on the list.',
  link: 'Unknown link.',
  response: 'Choose one of the three options.',
  reason: 'Tell us why you could not apply.',
};

const webLink = (v) => (/^https?:\/\/\S+$/i.test(String(v || '').trim()) ? String(v).trim() : '');

/** The version of a company a student may see: web links only, no roll key. null when no link is left. */
function publicView(c) {
  const { roll_key, ...rest } = c; // the roll key is internal
  // companies of other branches (EC, EE, ME ...) are listed only when the role is one a CS, IT or AI & DS student can apply to
  if (!['CS', 'IT', 'AD'].includes(branchOf(roll_key)) && !isTechRelevant(c.domain)) return null;
  const domain_link = webLink(c.domain_link), general_link = webLink(c.general_link);
  if (!domain_link && !general_link) return null;
  return { ...rest, domain_link, general_link, group: domainGroup(c.domain) };
}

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
    if (r) Object.assign(r, { name: c.name, domain: c.domain, website: c.website, group: domainGroup(c.domain) });
  }
  for (const l of log) {
    const r = rows.get(l.company_id);
    if (r && (!r.first_answered || l.at < r.first_answered)) r.first_answered = l.at;
  }
  const list = [...rows.values()].filter((r) => r.name);  // a company that was deleted later has no name left
  for (const r of list) if (r.response && !r.first_answered) r.first_answered = r.last_answered;
  list.sort((a, b) => String(b.last_answered || b.last_opened).localeCompare(String(a.last_answered || a.last_opened)));
  const n = (x) => list.filter((r) => r.response === x).length;
  const reasons = {};
  for (const r of list) if (r.response === 'could_not') reasons[r.reason] = (reasons[r.reason] || 0) + 1;
  const times = list.flatMap((r) => [r.first_opened, r.last_answered]).filter(Boolean).sort();
  return {
    summary: {
      applied: n('applied'), could_not: n('could_not'), not_interested: n('not_interested'),
      opened_only: list.filter((r) => !r.response).length, total: list.length, reasons,
      first_activity: times[0] || '', last_activity: times[times.length - 1] || '',
    },
    rows: list,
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
    const row = ws.addRow([i + 1, x.name, /^general/i.test(x.domain || x.group || '') ? 'General' : (x.domain || x.group), RESPONSE_LABEL[x.response], x.response === 'could_not' ? (REASON_LABEL[x.reason] || x.reason) : '', shortTime(x.first_opened) || '-', x.response ? shortTime(x.first_answered) : '-']);
    row.eachCell({ includeEmpty: true }, (c) => { c.font = { size: 9 }; c.border = box; c.alignment = { vertical: 'top', wrapText: true }; });
    if (i % 2) row.eachCell({ includeEmpty: true }, (c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F6FA' } }; });
  });
  ws.views = [{ state: 'frozen', ySplit: 6 }];
  const end = ws.rowCount + 3;
  ws.getCell('A' + end).value = 'Student signature: ____________________';
  ws.getCell('E' + end).value = 'Mentor signature: ____________________';
  return book.xlsx.writeBuffer();
}

module.exports = async (req, res) => {
  const db = getDb();
  const action = (req.query && req.query.action) || '';
  try {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const body = readBody(req);
    if (body.hp) return send(res, 200, { ok: true });
    const roll = rollNumber(body.roll);
    const email = emailAddress(body.email);
    if (roll.error || email.error) return send(res, 400, { error: 'Enter your roll number and the email you used in the form.' });
    if (!['CS', 'IT', 'AD'].includes(branchOf(roll.value))) return send(res, 403, { error: MESSAGES.branch, code: 'branch' });

    if (action === 'status') {
      const st = await db.applyStatus(roll.value, email.value);
      if (!st) return send(res, 401, { error: MESSAGES.identity });
      const student = await db.getStudentForFix(roll.value, email.value);
      return send(res, 200, { name: student ? student.name : '', ...st });
    }

    if (action === 'companies') {
      const st = await db.applyStatus(roll.value, email.value);
      if (!st) return send(res, 401, { error: MESSAGES.identity });
      // every company of the CS, IT and AI & DS students is always listed: whatever is not published yet is published now (a no-op when nothing is new)
      try { await publishAll(db, { source: 'auto' }); } catch (e) { console.error('publishAll failed (is apply_publish_all in the database?)', e.message); }
      const seen = new Set(), companies = [];
      for (const b of await db.applyBatches(400)) {
        for (const c of b.companies) {
          if (seen.has(c.company_id)) continue;
          seen.add(c.company_id);
          const v = publicView(c);
          if (v) companies.push(v);
        }
      }
      companies.sort((a, b) => String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()) || a.company_id - b.company_id);
      const count = new Map();
      for (const c of companies) count.set(c.group, (count.get(c.group) || 0) + 1);
      // General first, "Other roles" last, the rest by size
      const rank = (n) => (n === GENERAL ? 0 : n === OTHER ? 2 : 1);
      const tiles = [...count.entries()].map(([name, n]) => ({ name, count: n }))
        .sort((a, b) => rank(a.name) - rank(b.name) || b.count - a.count || a.name.localeCompare(b.name));
      return send(res, 200, { tiles, total: companies.length, companies });
    }

    if (action === 'report' || action === 'report_xlsx') {
      const st = await db.applyStatus(roll.value, email.value);
      if (!st) return send(res, 401, { error: MESSAGES.identity });
      const student = await db.getStudentForFix(roll.value, email.value);
      const report = { name: student ? student.name : '', roll: roll.value, branch: BRANCH_LABEL[branchOf(roll.value)] || '', ...(await buildReport(db, roll.value, st)) };
      if (action === 'report') return send(res, 200, report);
      const buffer = await reportWorkbook(report);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="FEC-28_Apply_Report_' + roll.value + '.xlsx"');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(Buffer.from(buffer));
    }

    const companyId = Number(body.company_id);
    if (!Number.isInteger(companyId)) return send(res, 400, { ok: false, message: MESSAGES.missing });

    if (action === 'click') {
      const out = await db.applyClick({ rollKey: roll.value, email: email.value, companyId, linkKind: String(body.link || '') });
      if (out.ok) return send(res, 200, { ok: true });
      return send(res, out.code === 'identity' ? 401 : 400, { ok: false, message: MESSAGES[out.code] || 'Could not save.' });
    }

    if (action === 'respond') {
      const out = await db.applyRespond({ rollKey: roll.value, email: email.value, companyId, response: String(body.response || ''), reason: String(body.reason || ''), note: String(body.note || '') });
      if (out.ok) return send(res, 200, { ok: true });
      return send(res, out.code === 'identity' ? 401 : 400, { ok: false, code: out.code, message: MESSAGES[out.code] || 'Could not save.' });
    }

    return send(res, 400, { error: 'Unknown action.' });
  } catch (err) {
    console.error(err);
    return send(res, 500, { ok: false, message: 'Could not save right now. Please try again.' });
  }
};
