const { send, readBody } = require('../lib/http');
const { getDb } = require('../lib/db');
const { rollNumber, emailAddress } = require('../lib/normalize');
const { evaluateFix, evaluateNewCompany, editableParts, hasErrors, unchanged, MAX_COMPANIES } = require('../lib/fix');
const { isComplete, STRENGTH, UNITS, CURRENCIES } = require('../lib/extras');

// "Update my companies". The student proves who they are with the roll number and the email they used in the form.
// Actions:
//   lookup         the student's five companies, and how many of them they have checked
//   check / save   the domain and links of one company (and the three details if typed). Saving with nothing changed
//                  only confirms that the company is still open.
//   details        only the three details: employee strength, fresher package, revenue
//   confirm        "still open": the links work and the company still takes applications
//   add_check / add   another company (up to 10 in all), every field at once; input.expire marks a company with no opening left as expired in the same step
// Saving links and adding a company need the student's declaration (declared: true). Nothing waits for a mentor: it is live at once.
// FIX_CLOSE_AT (an ISO date) closes the page.
const LOCKED = 'The name and website of this company cannot be changed. Add another company instead.';
const DECLARE = 'Tick the declaration before saving.';

module.exports = async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  try {
    const body = readBody(req);
    if (body.hp) return send(res, 200, { ok: true });
    if (process.env.FIX_CLOSE_AT && Date.now() > Date.parse(process.env.FIX_CLOSE_AT)) {
      return send(res, 403, { error: 'Updates are closed.' });
    }

    const roll = rollNumber(body.roll);
    const email = emailAddress(body.email);
    if (roll.error || email.error) return send(res, 400, { error: 'Enter your roll number and the email you used in the form.' });

    const db = getDb();
    const student = await db.getStudentForFix(roll.value, email.value);
    if (!student) return send(res, 401, { error: 'The roll number and email do not match. Use the email you entered in the form.' });
    const who = { rollKey: roll.value, email: email.value };

    const action = body.action || 'lookup';
    if (action === 'lookup') {
      return send(res, 200, {
        name: student.name,
        options: { strength: STRENGTH, units: UNITS, currencies: CURRENCIES },
        closes_at: process.env.FIX_CLOSE_AT || null,
        checked: student.companies.filter((c) => c.checked_at).length,
        total: student.total || student.companies.length, max: MAX_COMPANIES,
        // older companies the student marked expired (or replaced): still shown to them, read only
        expired: (student.expired || []).map((c) => ({ position: c.position, name: c.name, website: c.website, domain: c.domain || '', domain_link: c.domain_link || '', general_link: c.general_link || '', expired_at: c.retired_at })),
        companies: student.companies.map((c) => ({ ...c, editable: editableParts(c), details_complete: isComplete(c) })),
      });
    }

    const input = { ...(body.company || {}) };
    const position = Number(input.position);

    if (action === 'confirm') {
      const out = await db.confirmCompany({ ...who, position });
      if (out.ok) return send(res, 200, { ok: true, checked_at: new Date().toISOString() });
      if (out.code === 'identity') return send(res, 401, { error: 'The roll number and email do not match.' });
      return send(res, 404, { ok: false, message: 'Company not found.' });
    }

    if (action === 'add_check' || action === 'add') {
      const r = await evaluateNewCompany(student, input);
      if (r.fatal === 'limit') return send(res, 409, { ok: false, message: `You can add up to ${MAX_COMPANIES} companies in all.` });
      if (r.fatal) return send(res, 404, { ok: false, message: 'Company not found.' });
      if (action === 'add_check' || hasErrors(r.errors)) {
        return send(res, action === 'add_check' ? 200 : 400, { ok: !hasErrors(r.errors), errors: r.errors, warnings: r.warnings });
      }
      if (body.declared !== true) return send(res, 400, { ok: false, message: DECLARE });
      const out = await db.addCompany({ ...who, company: r.clean, expirePosition: r.expire });
      if (out.ok) return send(res, 200, { ok: true, position: out.position, warnings: r.warnings });
      if (out.code === 'conflict') return send(res, 409, { ok: false, errors: conflictErrors(out.conflicts) });
      if (out.code === 'identity') return send(res, 401, { error: 'The roll number and email do not match.' });
      if (out.code === 'limit') return send(res, 409, { ok: false, message: `You can add up to ${MAX_COMPANIES} companies in all.` });
      if (out.code === 'incomplete') return send(res, 400, { ok: false, message: 'Fill in every field of the new company.' });
      return send(res, 409, { ok: false, message: 'Someone just took that name or website. Please check and save again.' });
    }

    if (action !== 'check' && action !== 'save' && action !== 'details') return send(res, 400, { error: 'Unknown action.' });
    if (action === 'details') input.detailsOnly = true;
    if (action === 'save' && body.declared !== true) return send(res, 400, { ok: false, message: DECLARE });
    const result = await evaluateFix(student, input);
    if (result.fatal) return send(res, 404, { ok: false, message: 'Company not found.' });
    if (action === 'check' || hasErrors(result.errors)) {
      return send(res, action === 'check' ? 200 : 400, { ok: !hasErrors(result.errors), errors: result.errors, warnings: result.warnings });
    }

    if (result.detailsOnly) {
      const saved = await db.saveDetails({ ...who, position: result.company.position, extras: result.extras });
      if (saved.ok) return send(res, 200, { ok: true });
      if (saved.code === 'identity') return send(res, 401, { error: 'The roll number and email do not match.' });
      return send(res, 404, { ok: false, message: 'Company not found.' });
    }

    // nothing changed: the student has checked the company and it is still open
    if (unchanged(result.company, result.clean, result.extras)) {
      const out = await db.confirmCompany({ ...who, position: result.company.position });
      if (out.ok) await db.recordDeclaration({ ...who, positions: [result.company.position] });
      if (out.ok) return send(res, 200, { ok: true, unchanged: true, warnings: result.warnings });
      return send(res, 404, { ok: false, message: 'Company not found.' });
    }

    const outcome = await db.fixCompany({ ...who, position: result.company.position, ...result.clean, extras: result.extras || undefined });
    if (outcome.ok) {
      await db.recordDeclaration({ ...who, positions: [result.company.position] });
      return send(res, 200, { ok: true, unchanged: !!outcome.unchanged, warnings: result.warnings });
    }
    if (outcome.code === 'conflict') return send(res, 409, { ok: false, errors: conflictErrors(outcome.conflicts) });
    if (outcome.code === 'locked') return send(res, 409, { ok: false, message: LOCKED });
    if (outcome.code === 'identity') return send(res, 401, { error: 'The roll number and email do not match.' });
    return send(res, 409, { ok: false, message: 'Someone just took that name or website. Please check and save again.' });
  } catch (err) {
    console.error(err);
    send(res, 500, { ok: false, message: 'Could not save right now. Please try again.' });
  }
};

function conflictErrors(conflicts) {
  const errors = { name: null, website: null, domain: null, other: null, dlink: null, glink: null };
  for (const c of conflicts || []) errors[c.field] = c.field === 'name' ? `"${c.taken}" is already taken.` : `This website belongs to "${c.taken}", which is already taken.`;
  return errors;
}
