// "Update my companies": a student keeps their five companies current, because job links expire and openings close.
// For each company the student can:
//   - confirm it is still open (the links work and it still takes applications),
//   - update its links and domain (every company, accepted ones too: the mentor checks it again),
//   - fill in the three details (employee strength, fresher package, revenue),
//   - add another company (up to 10 in all). When a company has no opening left, the student marks it expired and adds the next one.
//     The new company needs every field at once, exactly like a new submission, and is live at once (no mentor step).
//     The expired company is retired, not overwritten, so every student's apply answers for it stay.
const { cleanText, nameKey, coreKey, websiteKey } = require('./normalize');
const { parseDetails } = require('./details');
const { parseExtras } = require('./extras');
const { liveCheck } = require('./linklive');
const { isSimilar } = require('./similar');
const { getDb } = require('./db');
const { websiteExists } = require('./evaluate');

function editableParts() {
  return { links: true, details: true, add: true };
}

const NO_ERRORS = () => ({ name: null, website: null, domain: null, other: null, dlink: null, glink: null, strength: null, pkg: null, revenue: null });

/** A closed or broken job link is a warning, not a block. */
async function linkWarnings(d, errors, warnings) {
  await Promise.all(
    [['dlink', d.out.dlinkIsLink && d.out.dlink], ['glink', d.out.glinkIsLink && d.out.glink]]
      .filter(([, link]) => link)
      .map(async ([field, link]) => {
        if (errors[field] || warnings[field]) return;
        const r = await liveCheck(link, field);
        if (!r.ok) warnings[field] = r.message;
      })
  );
}

/**
 * Checks one company the student is saving. input.detailsOnly = true saves only the three details
 * (every field required). Otherwise it saves the domain and links (and the three details if the student typed any).
 * Returns { fatal } when the company is not found, else { errors, warnings, clean, extras, company }.
 */
async function evaluateFix(student, input) {
  const company = student.companies.find((c) => c.position === Number(input.position));
  if (!company) return { fatal: 'missing' };
  const errors = NO_ERRORS();
  const warnings = { dlink: null, glink: null };

  if (input.detailsOnly) {
    const x = parseExtras(input, { requireAll: true });
    Object.assign(errors, x.errors);
    return { errors, warnings, clean: {}, extras: x.out, company, detailsOnly: true };
  }

  const d = parseDetails(input, { requireAll: true });
  Object.assign(errors, d.errors);
  warnings.dlink = d.warnings.dlink; // allowed, but "may not be approved"
  warnings.glink = d.warnings.glink;
  await linkWarnings(d, errors, warnings);
  const clean = { domain: d.out.domain, domain_link: d.out.dlink || '', general_link: d.out.glink || '' };

  // the three details are saved together with the links when the student has typed them
  const x = parseExtras(input, { requireAll: false });
  Object.assign(errors, x.errors);
  const extras = x.any && !sameExtras(company, x.out) ? x.out : null;
  return { errors, warnings, clean, extras, company };
}

const sameExtras = (c, x) => c.employee_strength === x.employee_strength && Number(c.package_lpa) === x.package_lpa &&
  Number(c.revenue_amount) === x.revenue_amount && c.revenue_unit === x.revenue_unit && c.revenue_currency === x.revenue_currency;

/** true when the student saved exactly what is already there: that only confirms the company is still open */
const unchanged = (company, clean, extras) => !extras && clean.domain === (company.domain || '') &&
  clean.domain_link === (company.domain_link || '') && clean.general_link === (company.general_link || '');

/**
 * Another company for the student. Every field is needed at once, with the same checks as a new submission:
 * name, official website (it must exist), domain, a link or email, and the three details. It must not be taken by anyone,
 * on the college list, or too similar to a taken name. input.expire (a position) marks that company as expired in the same step.
 * Returns { fatal } when the student has 10 already or the company to expire is not found, else { errors, warnings, clean, expire }.
 */
const MAX_COMPANIES = 10;
async function evaluateNewCompany(student, input) {
  if ((student.total || student.companies.length) >= MAX_COMPANIES) return { fatal: 'limit' };
  const expire = input.expire == null || input.expire === '' ? null : Number(input.expire);
  if (expire != null && !student.companies.find((c) => c.position === expire)) return { fatal: 'missing' };
  const db = getDb();
  const errors = NO_ERRORS();
  const warnings = { dlink: null, glink: null };

  const rawName = cleanText(input.name);
  const rawSite = cleanText(input.website);
  const nk = nameKey(rawName);
  const wk = websiteKey(rawSite);
  if (nk.error) errors.name = nk.error;
  if (wk.error) errors.website = wk.error;

  const d = parseDetails(input, { requireAll: true });
  Object.assign(errors, d.errors);
  warnings.dlink = d.warnings.dlink;
  warnings.glink = d.warnings.glink;
  const x = parseExtras(input, { requireAll: true });
  Object.assign(errors, x.errors);

  await Promise.all([
    linkWarnings(d, errors, warnings),
    (async () => { if (!wk.error && !(await websiteExists(wk.host, wk.domain))) errors.website = 'This website could not be found. Check the spelling.'; })(),
  ]);

  const keys = [!nk.error && nk.key, !wk.error && wk.key].filter(Boolean);
  if (keys.length) {
    const taken = await db.takenMap(keys);
    if (!nk.error && taken.has(nk.key)) errors.name = `"${taken.get(nk.key)}" is already taken.`;
    if (!wk.error && !errors.website && taken.has(wk.key)) errors.website = `This website belongs to "${taken.get(wk.key)}", which is already taken.`;
  }
  if (!nk.error && !errors.name) {
    const mine = coreKey(rawName);
    const hit = (await db.allNames()).find((e) => isSimilar(nk.key, e.name_key) || (mine.length >= 3 && mine === coreKey(e.name)));
    if (hit) errors.name = `Too similar to "${hit.name}", which is already taken.`;
  }

  const clean = {
    name: rawName, name_key: nk.key || null, website: rawSite, domain_key: wk.key || null,
    domain: d.out.domain, domain_link: d.out.dlink || '', general_link: d.out.glink || '', ...x.out,
  };
  return { errors, warnings, clean, expire };
}

const hasErrors = (errors) => Object.values(errors).some(Boolean);

module.exports = { evaluateFix, evaluateNewCompany, editableParts, hasErrors, unchanged, MAX_COMPANIES };
