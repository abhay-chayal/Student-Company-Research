const { getDb } = require('../lib/db');
const { send, readBody, isMentor } = require('../lib/http');
const { rollNumber } = require('../lib/normalize');
const { isComplete } = require('../lib/extras');
const { buildReport, changedSince } = require('../lib/applyreport');

// The mentor panel. One shared mentor login (MENTOR_PASSWORD), separate from the admin password.
// A mentor sees roll numbers and company data only: never a student's name or email.
// Actions: list (roll numbers by branch), student (one student's companies), decide, decide_all, log,
//          reports / report / report_decide (the apply report of each CS, IT and AI & DS student: check it, approve or return it).
const BRANCHES = [['AD', 'AI & DS'], ['CS', 'CS'], ['IT', 'IT'], ['EC', 'Electronics'], ['EE', 'Electrical'], ['ME', 'Mechanical'], ['OT', 'Other']];

function branchOf(roll) {
  const m = /EAR([A-Z]{2})/.exec(String(roll || '').toUpperCase().replace(/[\s\-_/.]/g, ''));
  const code = m ? m[1] : '';
  return BRANCHES.some((b) => b[0] === code && code !== 'OT') ? code : 'OT';
}
const natural = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const MESSAGES = {
  decision: 'Choose approve or not approve.',
  mentor: 'Enter your name first (at least 2 letters).',
  note: 'Write a short reason for the student (at least 3 characters).',
  details: 'The three company details are not filled yet, so this company cannot be approved. Choose not approve and say so.',
  missing: 'That student or company was not found.',
};

const APPLY_BRANCHES = ['CS', 'IT', 'AD'];   // only these students have the apply page
const REPORT_MESSAGES = {
  decision: 'Choose approve or return.',
  note: 'Write the reason the student will read (at least 3 characters).',
  not_set_up: 'Report checking is not set up in the database yet. Ask the admin to run supabase/schema.sql once.',
};

module.exports = async (req, res) => {
  if (!isMentor(req)) {
    await wait(400); // slows down anyone guessing the password
    return send(res, 401, { error: 'Wrong password.' });
  }
  const db = getDb();
  const action = (req.query && req.query.action) || 'list';
  try {
    if (action === 'list') {
      const rows = await db.mentorList();
      const students = rows.map((s) => ({
        roll_no: s.roll_no,
        branch: branchOf(s.roll_no),
        count: s.companies.length,
        approved: s.companies.filter((c) => c.mentor_decision === 'approved').length,
        not_approved: s.companies.filter((c) => c.mentor_decision === 'not_approved').length,
        unchecked: s.companies.filter((c) => !c.mentor_decision).length,
      })).sort((a, b) => natural(a.roll_no, b.roll_no));
      return send(res, 200, { branches: BRANCHES.map(([code, label]) => ({ code, label })), students });
    }

    if (action === 'student') {
      const roll = rollNumber(req.query && req.query.roll);
      if (roll.error) return send(res, 400, { error: 'Enter a roll number.' });
      const s = await db.mentorStudent(roll.value);
      if (!s) return send(res, 404, { error: MESSAGES.missing });
      return send(res, 200, { roll_no: s.roll_no, branch: branchOf(s.roll_no), companies: s.companies.map((c) => ({ ...c, details_complete: isComplete(c) })) });
    }

    if (action === 'log') return send(res, 200, { log: (await db.mentorLog()).slice(0, 300) });

    // ---- the apply report of each CS, IT and AI & DS student ----
    if (action === 'reports') {
      const branches = BRANCHES.filter((b) => APPLY_BRANCHES.includes(b[0])).map(([code, label]) => ({ code, label }));
      const [fast, reviews] = await Promise.all([db.applyReportSummary(), db.applyReportReviews()]);
      const reviewOf = new Map((reviews || []).map((r) => [r.roll_key, r]));
      const row = (s, x) => {
        const rv = reviewOf.get(s.roll_key) || null;
        const last = x.last || '';
        return {
          roll_no: s.roll_no, branch: branchOf(s.roll_no), total: x.total, applied: x.applied, could_not: x.could_not, not_interested: x.not_interested,
          opened_only: x.total - x.applied - x.could_not - x.not_interested, last_activity: last,
          review: rv && { decision: rv.decision, note: rv.note, mentor_name: rv.mentor_name, decided_at: rv.decided_at },
          changed: !!(rv && last && Date.parse(last) > Date.parse(rv.decided_at)),
        };
      };
      let students;
      if (fast) {   // the database has already counted
        students = fast.filter((s) => APPLY_BRANCHES.includes(branchOf(s.roll_no)))
          .map((s) => row(s, { total: s.total, applied: s.applied, could_not: s.could_not, not_interested: s.not_interested, last: s.last_activity || '' }));
      } else {      // the function is not in the database yet: count here
        const raw = await db.applyRaw();
        const exists = new Set(raw.items.map((i) => i.company_id));
        const byRoll = new Map();
        const of = (k) => { if (!byRoll.has(k)) byRoll.set(k, { ids: new Set(), answers: new Map(), times: [] }); return byRoll.get(k); };
        for (const c of raw.clicks) { if (!exists.has(c.company_id)) continue; const x = of(c.roll_key); x.ids.add(c.company_id); x.times.push(c.first_at); }
        for (const r of raw.responses) { if (!exists.has(r.company_id)) continue; const x = of(r.roll_key); x.ids.add(r.company_id); x.answers.set(r.company_id, r.response); x.times.push(r.answered_at); }
        students = raw.students.filter((s) => APPLY_BRANCHES.includes(branchOf(s.roll_no))).map((s) => {
          const x = byRoll.get(s.roll_key) || { ids: new Set(), answers: new Map(), times: [] };
          const n = (v) => [...x.answers.values()].filter((a) => a === v).length;
          return row(s, { total: x.ids.size, applied: n('applied'), could_not: n('could_not'), not_interested: n('not_interested'),
            last: x.times.filter(Boolean).sort((p, q) => Date.parse(p) - Date.parse(q)).pop() || '' });
        });
      }
      students.sort((a, b) => natural(a.roll_no, b.roll_no));
      return send(res, 200, { ready: reviews !== null, branches, students });
    }

    if (action === 'report') {
      const roll = rollNumber(req.query && req.query.roll);
      if (roll.error) return send(res, 400, { error: 'Enter a roll number.' });
      if (!APPLY_BRANCHES.includes(branchOf(roll.value))) return send(res, 400, { error: 'Apply reports are for CS, IT and AI & DS students.' });
      const s = await db.mentorStudent(roll.value);
      if (!s) return send(res, 404, { error: MESSAGES.missing });
      const [report, reviews] = await Promise.all([buildReport(db, s.roll_key, await db.applyActivity(s.roll_key)), db.applyReportReviews()]);
      const rv = (reviews || []).find((r) => r.roll_key === s.roll_key) || null;
      return send(res, 200, { ready: reviews !== null, roll_no: s.roll_no, branch: branchOf(s.roll_no), ...report, review: rv, changed: changedSince(report, rv) });
    }

    if (action === 'report_decide' && req.method === 'POST') {
      const body = readBody(req);
      const roll = rollNumber(body.roll);
      if (roll.error) return send(res, 400, { ok: false, message: 'Enter a roll number.' });
      if (!APPLY_BRANCHES.includes(branchOf(roll.value))) return send(res, 400, { ok: false, message: 'Apply reports are for CS, IT and AI & DS students.' });
      const report = await buildReport(db, roll.value, await db.applyActivity(roll.value));
      const { total, applied, could_not, not_interested, opened_only, last_activity } = report.summary;
      const out = await db.applyReportDecide({ rollKey: roll.value, decision: String(body.decision || ''), note: body.note, mentor: body.mentor, snapshot: { total, applied, could_not, not_interested, opened_only, last_activity } });
      if (out.ok) return send(res, 200, { ok: true });
      return send(res, out.code === 'missing' ? 404 : out.code === 'not_set_up' ? 503 : 400, { ok: false, code: out.code, message: REPORT_MESSAGES[out.code] || MESSAGES[out.code] || 'Could not save.' });
    }

    if ((action === 'decide' || action === 'decide_all') && req.method === 'POST') {
      const body = readBody(req);
      const roll = rollNumber(body.roll);
      if (roll.error) return send(res, 400, { ok: false, message: 'Enter a roll number.' });
      const base = { rollKey: roll.value, mentor: body.mentor, note: body.note };

      if (action === 'decide') {
        const out = await db.mentorDecide({ ...base, position: Number(body.position), decision: body.decision });
        if (out.ok) return send(res, 200, { ok: true });
        return send(res, out.code === 'missing' ? 404 : 400, { ok: false, code: out.code, message: MESSAGES[out.code] || 'Could not save.' });
      }

      // approve the companies nobody has decided yet and whose three details are filled;
      // a company a mentor already approved or rejected is left as it is
      const s = await db.mentorStudent(roll.value);
      if (!s) return send(res, 404, { ok: false, message: MESSAGES.missing });
      let approved = 0;
      const skipped = [];
      for (const c of s.companies) {
        if (c.mentor_decision) { skipped.push({ position: c.position, name: c.name, reason: 'already decided' }); continue; }
        const out = await db.mentorDecide({ ...base, position: c.position, decision: 'approved' });
        if (out.ok) approved++;
        else if (out.code === 'mentor') return send(res, 400, { ok: false, code: 'mentor', message: MESSAGES.mentor });
        else skipped.push({ position: c.position, name: c.name, reason: out.code === 'details' ? 'details not filled' : out.code });
      }
      return send(res, 200, { ok: true, approved, skipped });
    }

    return send(res, 400, { error: 'Unknown action.' });
  } catch (err) {
    console.error(err);
    return send(res, 500, { error: 'Something went wrong.' });
  }
};
