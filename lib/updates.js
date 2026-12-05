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

module.exports = { buildUpdates };
