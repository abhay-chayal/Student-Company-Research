const { send, readBody } = require('../lib/http');
const { getDb } = require('../lib/db');
const { rollNumber, emailAddress } = require('../lib/normalize');
const { branchOf } = require('../lib/rollout');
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

    if (action === 'report') {
      const st = await db.applyStatus(roll.value, email.value);
      if (!st) return send(res, 401, { error: MESSAGES.identity });
      const student = await db.getStudentForFix(roll.value, email.value);
      return send(res, 200, { name: student ? student.name : '', roll: roll.value, ...(await buildReport(db, roll.value, st)) });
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
