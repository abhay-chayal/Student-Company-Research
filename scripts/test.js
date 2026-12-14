// Quick self-check of the rules. Run: npm test
process.env.SKIP_DNS = '1';
process.env.SKIP_LINK_LIVE = '1';
delete process.env.SUPABASE_URL;
process.env.ADMIN_PASSWORD = 'secret-test-pw';
process.env.MENTOR_PASSWORD = 'mentor-test-pw';
process.env.CRON_SECRET = 'cron-test-secret';
const assert = require('assert');
const { nameKey, coreKey, websiteKey, rollNumber, emailAddress, hiringLink, domainText } = require('../lib/normalize');
const { evaluate, hasErrors } = require('../lib/evaluate');
const { getDb } = require('../lib/db');

let passed = 0;
const t = (label, fn) =>
  Promise.resolve()
    .then(fn)
    .then(() => { passed++; })
    .catch((e) => { console.log('FAIL:', label, '\n  ', e.message); process.exitCode = 1; });

const same = (a, b) => assert.strictEqual(nameKey(a).key, nameKey(b).key, `${a} vs ${b}`);
const site = (s) => websiteKey(s).key;

// A complete, valid company row.
const co = (name, website, extra) => ({
  name, website, domain: 'Data Engineer', domainLink: 'https://example.com/careers/data-engineer-fresher', generalLink: '',
  strength: '201-1,000', packageLpa: '6.5', revenueAmount: '250', revenueUnit: 'Crore', revenueCurrency: 'INR', ...extra,
});
const slug = (n) => n.toLowerCase().replace(/[^a-z]/g, '');
const five = (names) => names.map((n) => co(n, `${slug(n)}.com`));
const EMAIL = 'student@gmail.com';

(async () => {
  await t('name variants collapse', () => {
    ['SNOWFLAKE', 'snowflake', 'Snow_flake', 'S.n.o.w.f.l.a.k.e', 'snow flake', 'Snowflake Pvt. Ltd.', 'Snowflake Private Limited', 'Snowflake Technologies India', 'The Snowflake', 'Snöwflake'].forEach((v) => same('Snowflake', v));
    same('Microsoft', 'Microsoft Corporation');
    same('Procter & Gamble', 'Procter and Gamble');
    assert.notStrictEqual(nameKey('Amadeus').key, nameKey('Amazon').key);
  });
  await t('bad names rejected', () => {
    ['', 'a', 'aaaa', 'test', '!!!', 'Wіpro' /* cyrillic i */, '公司'].forEach((v) => assert(nameKey(v).error, `should reject "${v}"`));
  });
  await t('loose key ignores words like Software and Systems', () => {
    assert.strictEqual(coreKey('Daffodil Software'), coreKey('Daffodil'));
    assert.strictEqual(coreKey('Encon Systems'), coreKey('Encon System'.replace('System', 'Systems')));
    assert.strictEqual(coreKey('Pinnacle Infotech Solutions'), coreKey('Pinnacle'));
    assert.notStrictEqual(coreKey('Tata Elxsi'), coreKey('Tata Motors'));
  });
  await t('website variants collapse', () => {
    ['amazon.com', 'amazon.in', 'https://www.amazon.co.uk/jobs', 'careers.amazon.ca', 'aws.amazon.com', 'HTTP://AMAZON.COM/x?y=1', 'amazon.com.', 'amazon.com:8080'].forEach((v) => assert.strictEqual(site(v), 'amazon', v));
    assert.strictEqual(site('tata-consultancy.com'), 'tataconsultancy');
    assert.strictEqual(site('bharat-petroleum.in'), site('bharatpetroleum.com'));
  });
  await t('bad websites rejected', () => {
    ['', 'wipro', 'localhost', '127.0.0.1', 'linkedin.com/company/wipro', 'foo.github.io', 'sites.google.com/view/x', 'ftp://wipro.com', 'wi pro.com', 'javascript:alert(1)', 'a.com'].forEach((v) => assert(websiteKey(v).error, `should reject "${v}"`));
  });
  await t('roll numbers', () => {
    assert.strictEqual(rollNumber(' 22ecead 001 ').value, '22ECEAD001');
    assert.strictEqual(rollNumber('22ECEAD-001').value, rollNumber('22ecead001').value);
    ['', '12', 'ABCDEFG', '@@@@@11'].forEach((v) => assert(rollNumber(v).error, v));
  });
  await t('student email', () => {
    assert.strictEqual(emailAddress(' Student.Name+x@Gmail.com ').value, 'student.name+x@gmail.com');
    assert.strictEqual(emailAddress('a@college.ac.in').value, 'a@college.ac.in');
    ['', 'student', 'student@', '@gmail.com', 'student@gmail', 'stu dent@gmail.com', 'a..b@gmail.com', '.a@gmail.com', 'a.@gmail.com', 'a@@gmail.com', 'a@gmail.notarealtld123', 'a@127.0.0.1'].forEach((v) => assert(emailAddress(v).error, `should reject "${v}"`));
  });
  await t('links and emails', () => {
    assert.strictEqual(hiringLink('').empty, true);
    assert.strictEqual(hiringLink('https://celebaltech.com/careers/data').value, 'https://celebaltech.com/careers/data');
    assert.strictEqual(hiringLink('celebaltech.com/careers').value, 'https://celebaltech.com/careers');
    assert.deepStrictEqual(hiringLink('HR@Celebaltech.com'), { value: 'hr@celebaltech.com', kind: 'email' });
    assert.strictEqual(hiringLink('mailto:hr@company.in').value, 'hr@company.in');
    ['hello', 'n/a', 'hr@', '@company.com', 'hr@company', 'ftp://x.com/a', 'javascript:alert(1)', 'https://user:pw@x.com', 'two words.com', 'http://127.0.0.1/x', 'a b@c.com'].forEach((v) => assert(hiringLink(v).error, `should reject "${v}"`));
  });
  await t('typed domains', () => {
    assert.strictEqual(domainText('Site Reliability Engineer').value, 'Site Reliability Engineer');
    ['', 'x', 'aaaa', 'none', '!!!', '公司'].forEach((v) => assert(domainText(v).error, `should reject "${v}"`));
  });

  // ---- the college's existing list ----
  const reservedCount = await getDb().reservedCount();
  await t('college list is loaded', () => assert(reservedCount > 600, `only ${reservedCount} reserved`));
  const check = async (name, website) => (await evaluate({ companies: [co(name, website)] })).companies[0];
  await t('a company on the college list is already taken', async () => {
    for (const [n, w] of [['Wipro', 'wipro-new.com'], ['Infosys', 'infosys-new.com'], ['Amazon', 'amazon-new.com'], ['Tech Mahindra', 'tm-new.com']]) {
      const c = await check(n, w);
      assert(/already taken/.test(c.name || ''), `${n}: ${JSON.stringify(c)}`);
    }
  });
  await t('variants of a listed company are also taken', async () => {
    const tries = ['WIPRO LTD', 'Wipro Technologies', 'Daffodil', 'Daffodil Software Pvt Ltd', 'Unthinkable', 'Mind Tree', 'Mindtree', 'Info Objects', 'A3 Logics', 'A3logics', 'Celebal', 'Tata Consultancy Services', 'TCS', 'IBM India', 'Kyndryl', 'Hexaware', 'Wiprro'];
    for (const n of tries) {
      const c = await check(n, slug(n) + '-new.com');
      assert(c.name, `"${n}" should be taken`);
    }
  });
  await t('a listed company is also caught by its website', async () => {
    const c = await check('Totally New Name', 'https://www.daffodilsoftware.com');
    assert(/already taken/.test(c.website || ''), JSON.stringify(c));
  });
  await t('typeahead shows listed companies', async () => {
    const hits = await getDb().suggest('daffo');
    assert(hits.some((h) => h.name === 'Daffodil Software' && h.prefix));
  });
  await t('listed companies are not students', async () => {
    assert.strictEqual((await getDb().listAll()).length, 0);
  });

  const base = { name: 'Asha Verma', roll: '22ECEAD001', email: EMAIL, companies: five(['Snowflake', 'Databricks', 'Fractal Analytics', 'Tiger Analytics', 'Sigmoid']) };

  await t('first submission saves, with email, domain and links', async () => {
    const r = await evaluate(base, { requireAll: true });
    assert(!hasErrors(r), JSON.stringify(r));
    assert.strictEqual(r.clean.email, EMAIL);
    const c0 = r.clean.companies[0];
    assert.strictEqual(c0.domain, 'Data Engineer');
    assert.strictEqual(c0.domain_link, 'https://example.com/careers/data-engineer-fresher');
    assert.strictEqual((await getDb().submit(r.clean)).ok, true);
  });
  await t('stored row keeps the email and new fields', async () => {
    const all = await getDb().listAll();
    assert.strictEqual(all[0].email, EMAIL);
    assert.strictEqual(all[0].companies[0].domain, 'Data Engineer');
  });
  await t('email is required and checked on submit', async () => {
    let r = await evaluate({ ...base, roll: '22ECEAD099', email: '' }, { requireAll: true });
    assert(r.student.email, 'missing email flagged');
    r = await evaluate({ ...base, roll: '22ECEAD099', email: 'not-an-email' }, { requireAll: true });
    assert(r.student.email, 'bad email flagged');
  });
  await t('same roll number is blocked', async () => {
    const r = await evaluate({ ...base, companies: five(['A1 Corp', 'B2 Corp', 'C3 Corp', 'D4 Corp', 'E5 Corp']) }, { requireAll: true });
    assert(r.student.roll, 'roll should be flagged');
  });
  await t('taken company blocked by name variants', async () => {
    for (const v of ['SNOWFLAKE', 'Snowflake Pvt Ltd', 'snow_flake', 'Snowflake Technologies']) {
      const r = await evaluate({ ...base, roll: '22ECEAD002', companies: [co(v, 'different.com'), ...five(['Zeta', 'Eta', 'Theta', 'Iota'])] }, { requireAll: true });
      assert(/already taken/.test(r.companies[0].name || ''), `${v}: ${JSON.stringify(r.companies[0])}`);
    }
  });
  await t('taken company blocked by website variants', async () => {
    for (const w of ['snowflake.in', 'https://www.snowflake.co.uk/careers', 'careers.snowflake.com']) {
      const r = await evaluate({ roll: '22ECEAD002', companies: [co('Brand New Name', w)] });
      assert(/already taken/.test(r.companies[0].website || ''), `${w}: ${JSON.stringify(r.companies[0])}`);
    }
  });
  await t("name matching someone else's website is blocked", async () => {
    const r = await evaluate({ roll: '22ECEAD002', companies: [co('Snowflake', 'snowflake-new-domain.com')] });
    assert(r.companies[0].name, 'name snowflake already taken');
  });
  await t('duplicate inside one form is blocked', async () => {
    const r = await evaluate({ name: 'Ravi', roll: '22ECEAD003', companies: [
      co('Zomato', 'zomato.com'), co('Zomato Ltd', 'zomato.in'), co('Swiggy', 'swiggy.com'), co('Other', 'swiggy.in')] });
    assert(r.companies[1].name && r.companies[1].website, JSON.stringify(r.companies[1]));
    assert(r.companies[3].website, JSON.stringify(r.companies[3]));
    assert(!r.companies[0].name && !r.companies[0].website, 'first occurrence is fine');
  });
  await t("a company's own name and website may match", async () => {
    const r = await evaluate({ name: 'Ravi', roll: '22ECEAD003', companies: [co('Cloudera', 'cloudera.com')] });
    assert(!r.companies[0].name && !r.companies[0].website, JSON.stringify(r.companies[0]));
  });

  // ---- domain and hiring-link rules ----
  const ok5 = (first) => [first, ...five(['Zeta', 'Eta', 'Theta', 'Iota'])];
  const full = (first) => evaluate({ name: 'Ravi Kumar', roll: '22ECEAD050', email: EMAIL, companies: ok5(first) }, { requireAll: true });

  await t('domain is required and must be on the list', async () => {
    let r = await full(co('Zylker', 'zylker.com', { domain: '' }));
    assert(r.companies[0].domain, 'missing domain flagged');
    r = await full(co('Zylker', 'zylker.com', { domain: 'Wizard' }));
    assert(/list/.test(r.companies[0].domain || ''), 'unknown domain flagged');
  });
  await t('"Other" domain needs typed text', async () => {
    let r = await full(co('Zylker', 'zylker.com', { domain: '__other__', domainOther: '' }));
    assert(r.companies[0].other, 'empty other flagged');
    r = await full(co('Zylker', 'zylker.com', { domain: '__other__', domainOther: 'Site Reliability Engineer' }));
    assert(!hasErrors(r), JSON.stringify(r));
    assert.strictEqual(r.clean.companies[0].domain, 'Site Reliability Engineer');
  });
  await t('role company: either link works, but not neither', async () => {
    let r = await full(co('Zylker', 'zylker.com', { domainLink: '', generalLink: '' }));
    assert(r.companies[0].dlink, 'neither given -> flagged');
    assert(/fresher hiring link/.test(r.companies[0].dlink), 'message uses the new wording');
    r = await full(co('Zylker', 'zylker.com', { domainLink: 'hr@zylker.com', generalLink: '' }));
    assert(/Emails are not accepted/.test(r.companies[0].dlink || ''), 'an email is not accepted: ' + JSON.stringify(r.companies[0]));
    r = await full(co('Zylker', 'zylker.com', { domainLink: '', generalLink: 'zylker.com/careers/graduate-engineer-trainee' }));
    assert(!hasErrors(r), 'fresher link only is fine');
    assert.strictEqual(r.clean.companies[0].general_link, 'https://zylker.com/careers/graduate-engineer-trainee');
    r = await full(co('Zylker', 'zylker.com', { domainLink: 'https://zylker.com/jobs/data-engineer-fresher-12', generalLink: 'https://zylker.com/careers/graduate-engineer-trainee' }));
    assert(!hasErrors(r), 'both is fine');
  });
  await t('General company needs the fresher link only', async () => {
    let r = await full(co('Zylker', 'zylker.com', { domain: '__general__', domainLink: '', generalLink: '' }));
    assert(/Enter the fresher hiring link/.test(r.companies[0].glink || ''), JSON.stringify(r.companies[0]));
    r = await full(co('Zylker', 'zylker.com', { domain: '__general__', domainLink: 'ignored@x.com', generalLink: 'https://zylker.com/freshers' }));
    assert(!hasErrors(r), JSON.stringify(r));
    assert.strictEqual(r.clean.companies[0].domain, 'General (not domain specific)');
    assert.strictEqual(r.clean.companies[0].domain_link, '', 'domain link dropped for General');
  });
  await t('garbage links are rejected', async () => {
    const r = await full(co('Zylker', 'zylker.com', { domainLink: 'not a link', generalLink: 'hr@' }));
    assert(r.companies[0].dlink && r.companies[0].glink, JSON.stringify(r.companies[0]));
  });

  // ---- stricter link rules ----
  const jobLinkError = async (link) => (await full(co('Zylker', 'zylker.com', { domainLink: link }))).companies[0].dlink;
  const jobLinkWarning = async (link) => (await full(co('Zylker', 'zylker.com', { domainLink: link }))).warnings[0].dlink;
  await t('careers pages, home pages and search pages only get a warning as the job link, and can still be saved', async () => {
    for (const bad of ['company.com', 'https://company.com/', 'https://company.com/careers', 'https://company.com/jobs', 'https://company.com/en/careers',
      'https://www.linkedin.com/company/wipro', 'https://www.google.com/search?q=data+engineer+jobs', 'https://freshersdunia.in/some-company-off-campus-recruitment-2026/',
      'https://company.com/contact-us', 'https://jobs.lever.co/acme', 'https://www.linkedin.com/posts/someone_hiring-for-data-engineers-123']) {
      const r = await full(co('Zylker', 'zylker.com', { domainLink: bad }));
      assert(r.warnings[0].dlink && /may not be approved/.test(r.warnings[0].dlink), `should warn about ${bad}`);
      assert(!hasErrors(r), `${bad} must still be allowed: ${JSON.stringify(r.companies[0])}`);
    }
  });
  await t('real job links are accepted', async () => {
    for (const good of ['https://company.com/careers/data-engineer-fresher', 'https://jobs.lever.co/acme/1a2b3c4d-1111-2222-3333-444455556666',
      'https://acme.wd1.myworkdayjobs.com/en-US/Careers/job/Pune/Software-Engineer_R-12345', 'https://www.amazon.jobs/en/jobs/10496769/data-engineer-intern-2027',
      'https://careers.tigeranalytics.com/#!/job-view/x-ops-trainee-campus-2027-hiring-chennai-tamil-nadu-india-2026093012572964',
      'https://boards.greenhouse.io/acme/jobs/1234567', 'https://www.linkedin.com/jobs/view/4476163990/']) {
      assert(!(await jobLinkError(good)) && !(await jobLinkWarning(good)), `should accept ${good} without a warning: ${await jobLinkWarning(good)}`);
    }
  });
  await t('tracking parameters are removed but real ones stay', async () => {
    const r = await full(co('Zylker', 'zylker.com', { domainLink: 'https://company.com/careers/data-engineer-fresher?utm_source=chatgpt.com&jobId=77&gclid=abc' }));
    assert(!hasErrors(r), JSON.stringify(r.companies[0]));
    assert.strictEqual(r.clean.companies[0].domain_link, 'https://company.com/careers/data-engineer-fresher?jobId=77');
  });
  await t('pasted accidents are refused', async () => {
    assert(/Two links/.test(await jobLinkError('https://a.com/job/12345 https://b.com/job/99999')));
    assert(/brackets/.test(await jobLinkError('[careers](https://a.com/careers/data-engineer)')));
    assert(/brackets/.test(await jobLinkError('microland.com/careers](https://www.microland.com/careers')));
  });
  await t('the three details are compulsory and checked: strength range, package in LPA, revenue with unit and currency', async () => {
    let r = await full(co('Zylker', 'zylker.com', { strength: '', packageLpa: '', revenueAmount: '', revenueUnit: '', revenueCurrency: '' }));
    assert(r.companies[0].strength && r.companies[0].pkg && r.companies[0].revenue, 'all three missing: ' + JSON.stringify(r.companies[0]));
    r = await full(co('Zylker', 'zylker.com', { strength: 'lots', packageLpa: 'six', revenueAmount: 'a lot' }));
    assert(r.companies[0].strength && r.companies[0].pkg && r.companies[0].revenue, 'junk values refused');
    r = await full(co('Zylker', 'zylker.com', { packageLpa: '0.1' })); assert(r.companies[0].pkg, 'package too low');
    r = await full(co('Zylker', 'zylker.com', { packageLpa: '500' })); assert(r.companies[0].pkg, 'package too high');
    r = await full(co('Zylker', 'zylker.com', { revenueUnit: '' })); assert(r.companies[0].revenue, 'revenue needs a unit');
    r = await full(co('Zylker', 'zylker.com', { revenueCurrency: '' })); assert(r.companies[0].revenue, 'revenue needs a currency');
    r = await full(co('Zylker', 'zylker.com', { packageLpa: '6,5 LPA', revenueAmount: '1,250.5' }));
    assert(!hasErrors(r), 'commas and the word LPA are tolerated: ' + JSON.stringify(r.companies[0]));
    assert.strictEqual(r.clean.companies[0].package_lpa, 6.5);
    assert.strictEqual(r.clean.companies[0].revenue_amount, 1250.5);
    assert.strictEqual(r.clean.companies[0].employee_strength, '201-1,000');
  });
  await t('a careers page gets a warning in both fields; the fresher warning no longer says it is fine', async () => {
    const both = await full(co('Zylker', 'zylker.com', { domain: 'Data Engineer', domainLink: 'https://zylker.com/careers', generalLink: 'https://zylker.com/careers' }));
    assert(!hasErrors(both) && /careers page/.test(both.warnings[0].dlink) && /careers page/.test(both.warnings[0].glink), JSON.stringify(both.warnings[0]));
    assert(/may not be approved/.test(both.warnings[0].glink));
  });
  await t('a specific job link gives no warning in the fresher field, and an email is refused', async () => {
    for (const good of ['https://zylker.com/careers/data-engineer-fresher']) {
      const r = await full(co('Zylker', 'zylker.com', { domain: 'Data Engineer', domainLink: '', generalLink: good }));
      assert(!hasErrors(r) && !r.warnings[0].glink, good + ': ' + JSON.stringify(r.warnings[0]));
    }
    const bad = await full(co('Zylker', 'zylker.com', { domain: 'Data Engineer', domainLink: '', generalLink: 'hr@zylker.com' }));
    assert(/Emails are not accepted/.test(bad.companies[0].glink || ''), JSON.stringify(bad.companies[0]));
  });
  await t('the fresher home-page warning does not mention careers pages', async () => {
    let r = await full(co('Zylker', 'zylker.com', { domain: '__general__', domainLink: '', generalLink: 'https://zylker.com/careers/freshers' }));
    assert(!hasErrors(r), JSON.stringify(r.companies[0]));
    r = await full(co('Zylker', 'zylker.com', { domain: 'Data Engineer', domainLink: 'https://zylker.com/careers', generalLink: '' }));
    assert(!hasErrors(r) && /careers page/.test(r.warnings[0].dlink), 'a careers page as the domain-specific link is only a warning');
    r = await full(co('Zylker', 'zylker.com', { domain: 'Data Engineer', domainLink: '', generalLink: 'https://zylker.com/' }));
    assert(!hasErrors(r) && /home page/.test(r.warnings[0].glink) && !/careers page/i.test(r.warnings[0].glink), 'the fresher warning does not mention careers pages');
  });
  await t('live check: refuses dead or closed jobs, lets unclear cases through', async () => {
    const http = require('http');
    const { liveCheck } = require('../lib/linklive');
    const page = (title, text) => `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${text.repeat(6)}</p></body></html>`;
    const server = http.createServer((req, res) => {
      const send = (code, body, headers) => { res.writeHead(code, { 'Content-Type': 'text/html', ...headers }); res.end(body); };
      if (req.url === '/job/11111') return send(404, page('Not found', 'Page not found. '));
      if (req.url === '/job/22222') return send(200, page('Data Engineer', 'This job is no longer accepting applications. '));
      if (req.url === '/job/33333') return send(302, '', { Location: '/careers' });
      if (req.url === '/careers') return send(200, page('Careers at Acme', 'Come and join us at Acme, we have many teams. '));
      if (req.url === '/job/44444') return send(200, page('Data Engineer - Acme', 'You will build pipelines. Apply now to join the team. '));
      if (req.url === '/job/55555') return send(403, 'blocked');
      if (req.url === '/info/page') return send(200, page('Welcome', 'We make pumps and valves for industry and agriculture across the world. '));
      send(404, 'no');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const saved = process.env.SKIP_LINK_LIVE;
    process.env.SKIP_LINK_LIVE = '0';
    try {
      assert.strictEqual((await liveCheck(base + '/job/11111')).ok, false, 'not found');
      assert.strictEqual((await liveCheck(base + '/job/22222')).ok, false, 'closed text');
      assert.strictEqual((await liveCheck(base + '/job/33333')).ok, false, 'redirect to a general page');
      assert.strictEqual((await liveCheck(base + '/job/44444')).ok, true, 'a live job');
      assert.strictEqual((await liveCheck(base + '/job/55555')).ok, true, 'blocked site is let through');
      assert.strictEqual((await liveCheck(base + '/info/page')).ok, false, 'not a hiring page');
    } finally {
      process.env.SKIP_LINK_LIVE = saved;
      server.close();
    }
  });

  await t('small spelling changes of a taken name are blocked', async () => {
    for (const v of ['Snowflak', 'Snowflakes', 'Snowfalke', 'Databrick', 'Databrickss', 'Fractal Analytic', 'Tiger Analytic']) {
      const key = nameKey(v).key;
      const r = await evaluate({ name: 'Ravi', roll: '22ECEAD009', companies: [co(v, 'unrelated-site.com')] });
      assert(/already taken/.test(r.companies[0].name || ''), `${v} (${key}): ${JSON.stringify(r.companies[0])}`);
    }
  });
  await t('genuinely different names are allowed', async () => {
    for (const v of ['Intellect Design', 'Zoho', 'Swiggy', 'Amadeus', 'Oracle', 'Snowplow']) {
      const r = await evaluate({ name: 'Ravi', roll: '22ECEAD009', companies: [co(v, v.toLowerCase().replace(/ /g, '') + '.com')] });
      assert(!r.companies[0].name, `${v}: ${r.companies[0].name}`);
    }
  });
  await t('near-duplicates inside one form are blocked', async () => {
    const r = await evaluate({ name: 'Ravi', roll: '22ECEAD009', companies: [co('Freshworks', 'freshworks.com'), co('Freshwork', 'freshwrk.com')] });
    assert(/Too similar/.test(r.companies[1].name || ''), JSON.stringify(r.companies[1]));
  });
  await t('simultaneous submissions: only one wins', async () => {
    const mk = (roll) => ({ name: 'Racer', roll, email: EMAIL, companies: five(['Racecorp', 'Race Two', 'Race Three', 'Race Four', 'Race Five']) });
    const results = await Promise.all(['22RACE0001', '22RACE0002', '22RACE0003'].map((roll) => evaluate(mk(roll), { requireAll: true }).then((r) => getDb().submit(r.clean))));
    assert.strictEqual(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
  });
  await t('database refuses a listed company even if the checks were skipped', async () => {
    const r = await evaluate({ name: 'Sneaky', roll: '22SNEAK001', email: EMAIL, companies: five(['Zzyzx One', 'Zzyzx Two', 'Zzyzx Three', 'Zzyzx Four', 'Zzyzx Five']) }, { requireAll: true });
    assert(!hasErrors(r), JSON.stringify(r));
    r.clean.companies[2].name_key = nameKey('Wipro').key; // as if someone bypassed the form
    const out = await getDb().submit(r.clean);
    assert.strictEqual(out.ok, false);
    assert(out.conflicts.some((c) => c.position === 3 && c.field === 'name' && c.taken === 'Wipro'), JSON.stringify(out));
  });
  await t('typeahead finds taken names', async () => {
    const hits = await getDb().suggest('snow');
    assert(hits.some((h) => h.name === 'Snowflake' && h.prefix));
    const mid = await getDb().suggest('atabric');
    assert(mid.some((h) => h.name === 'Databricks' && !h.prefix));
  });

  // ---- admin: email column and the fresher-link heading ----
  const ExcelJS = require('exceljs');
  const admin = require('../api/admin');
  const callAdmin = (action, password = 'secret-test-pw') => new Promise((resolve) => {
    const chunks = [];
    const res = { statusCode: 200, setHeader() {}, end(body) { resolve({ status: res.statusCode, body }); } };
    admin({ method: 'GET', query: { action }, headers: { 'x-admin-password': password }, body: {} }, res);
  });
  await t('admin list: needs the password and shows email and the college-list count', async () => {
    assert.strictEqual((await callAdmin('list', 'wrong')).status, 401);
    const out = JSON.parse((await callAdmin('list')).body);
    assert.strictEqual(out.students[0].email, EMAIL);
    assert(out.reservedCount > 600);
  });
  await t('csv export: Email ID column and Fresher Hiring heading', async () => {
    const text = (await callAdmin('csv')).body;
    const header = text.split('\r\n')[0];
    assert(/"Email ID"/.test(header) && /"Fresher Hiring Link \/ Email"/.test(header), header);
    assert(!/General Fresher/.test(header), 'old heading must be gone');
    assert(text.includes(`"${EMAIL}"`), 'email value is in the rows');
  });
  await t('excel export: columns line up, email is a link, no merged cells', async () => {
    const out = await callAdmin('xlsx');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(out.body);
    const sheet = book.getWorksheet('Student Research');
    const head = sheet.getRow(1).values.slice(1);
    assert.deepStrictEqual(head.slice(0, 5), ['S.No', 'Student Name', 'RTU Roll No', 'Email ID', 'Company']);
    assert.strictEqual(head[8], 'Fresher Hiring Link / Email');
    const row = sheet.getRow(2);
    assert.strictEqual(row.getCell(1).value, 1);
    assert.strictEqual(row.getCell(3).value, '22ECEAD001');
    assert.strictEqual(row.getCell(4).value.text, EMAIL);
    assert(/^mailto:/.test(row.getCell(4).value.hyperlink));
    assert.strictEqual(Object.keys(sheet._merges || {}).length, 0);
  });

  // ---- review import and "fix my companies" ----
  const fixApi = require('../api/fix');
  const call = (handler, { method = 'POST', query = {}, body = {}, headers = {} } = {}) => new Promise((resolve) => {
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { res.headers[k.toLowerCase()] = v; }, end(text) { let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ } resolve({ status: res.statusCode, json, text, raw: text, headers: res.headers }); } };
    handler({ method, query, body, headers }, res);
  });
  const adminCall = (action, body, password = 'secret-test-pw') => call(admin, { query: { action }, body, headers: { 'x-admin-password': password } });
  const key = (n) => nameKey(n).key;
  const ASHA = { roll: '22ECEAD001', email: 'student@gmail.com' };
  const JOBLINK = 'https://databricks.com/company/careers/university-recruiting/software-engineering-intern-2027-6865687002';

  await t('admin review import: needs the password, ignores bad rows, sets statuses', async () => {
    const items = [
      { roll: '22ECEAD001', name_key: key('Snowflake'), status: 'Accepted', reason: '' },
      { roll: '22ecead 001', name_key: key('Databricks'), status: 'To redo', reason: "Only the company's general careers page was given." },
      { roll: '22ECEAD001', name_key: key('Fractal Analytics'), status: 'To redo', reason: 'The website does not belong to this company. Enter the official website.' },
      { roll: '22ECEAD001', name_key: key('Tiger Analytics'), status: 'Pending: email only', reason: 'Only an email was given.' },
      { roll: '22ECEAD001', name_key: key('Sigmoid'), status: 'To redo', reason: 'The job link no longer works.' },
      { roll: '22ECEAD001', name_key: key('Sigmoid'), status: 'nonsense', reason: 'ignored: not a real status' },
      { roll: 'NOSUCH9999', name_key: 'nothing', status: 'Accepted' },
    ];
    assert.strictEqual((await adminCall('review', { items }, 'wrong')).status, 401);
    assert.strictEqual((await adminCall('review', { items: [] })).status, 400);
    const out = await adminCall('review', { items });
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.json.valid, 6);
    assert.strictEqual(out.json.updated, 5, JSON.stringify(out.json));
    const me = (await getDb().listAll()).find((s) => s.roll_no === '22ECEAD001');
    assert.deepStrictEqual(me.companies.map((c) => c.review_status), ['accepted', 'to_fix', 'to_fix', 'pending', 'to_fix']);
  });
  await t('admin shows the review status in the list and the exports', async () => {
    const list = JSON.parse((await callAdmin('list')).body);
    assert.strictEqual(list.students[0].companies[0].review_status, 'accepted');
    const csv = (await callAdmin('csv')).body;
    assert(/"Review"$/.test(csv.split('\r\n')[0]), 'Review is the last heading');
    assert(csv.includes('"Accepted"') && csv.includes('"To fix"') && csv.includes('"Pending decision"'));
  });

  await t('fix: the roll number and email must match', async () => {
    assert.strictEqual(await getDb().getStudentForFix('22ECEAD001', 'someone@else.com'), null);
    assert.strictEqual(await getDb().getStudentForFix('NOSUCH9999', ASHA.email), null);
    assert((await getDb().getStudentForFix('22ECEAD001', 'STUDENT@Gmail.com')), 'email match ignores capital letters');
    let r = await call(fixApi, { body: { ...ASHA, email: 'someone@else.com', action: 'lookup' } });
    assert.strictEqual(r.status, 401);
    r = await call(fixApi, { body: { roll: '', email: '', action: 'lookup' } });
    assert.strictEqual(r.status, 400);
    r = await call(fixApi, { method: 'GET' });
    assert.strictEqual(r.status, 405);
  });
  await t('fix: lookup shows status, reason, what may be edited and how many companies are checked', async () => {
    const r = await call(fixApi, { body: { ...ASHA, action: 'lookup' } });
    assert.strictEqual(r.status, 200);
    const [snow, data] = r.json.companies;
    assert.strictEqual(snow.review_status, 'accepted');
    assert(r.json.companies.every((c) => c.editable.links && c.editable.details && c.editable.add), 'links, details and adding are open for every company, accepted ones too');
    assert.deepStrictEqual([r.json.total, r.json.max], [5, 10]);
    assert.strictEqual(r.json.checked, 0, 'nothing checked yet');
    assert.strictEqual(snow.checked_at, null);
    assert(/general careers page/.test(data.review_note));
  });
  await t('fix: saving a company unchanged only confirms it is still open; it stays accepted', async () => {
    const before = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[0];
    const r = await call(fixApi, { body: { ...ASHA, action: 'save', declared: true, company: { position: 1, domain: before.domain, domainLink: before.domain_link, generalLink: before.general_link } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.unchanged, true);
    const c = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[0];
    assert.strictEqual(c.review_status, 'accepted', 'nothing to check again');
    assert(c.checked_at, 'the check is recorded');
    assert.strictEqual(c.links_updated_at, null);
    const ok = await call(fixApi, { body: { ...ASHA, action: 'confirm', company: { position: 2 } } });
    assert.strictEqual(ok.status, 200, 'the Still open button');
    assert.strictEqual((await call(fixApi, { body: { ...ASHA, action: 'lookup' } })).json.checked, 2);
    assert.strictEqual((await call(fixApi, { body: { ...ASHA, action: 'confirm', company: { position: 9 } } })).status, 404);
    const log = (await getDb().companyChecks()).filter((x) => x.roll_key === '22ECEAD001');
    assert.deepStrictEqual(log.map((x) => x.action), ['still_open', 'still_open']);
  });
  const DETAILS = { strength: '1,001-5,000', packageLpa: '7.2', revenueAmount: '1,250', revenueUnit: 'Million', revenueCurrency: 'USD' };
  await t('details: lookup offers the dropdown options and says which companies are complete', async () => {
    // an older student, who submitted before the three details existed
    const old = (n) => ({ name: n, name_key: key(n), website: slug(n) + '.com', domain_key: slug(n), domain: 'Data Engineer', domain_link: JOBLINK, general_link: '' });
    const made = await getDb().submit({ rollNo: '21LEG0001', rollKey: '21LEG0001', name: 'Old Student', email: 'old@student.com', companies: ['Legacy One', 'Legacy Two', 'Legacy Three', 'Legacy Four', 'Legacy Five'].map(old) });
    assert.strictEqual(made.ok, true);
    const r = await call(fixApi, { body: { roll: '21LEG0001', email: 'old@student.com', action: 'lookup' } });
    assert(r.json.options.strength.includes('201-1,000') && r.json.options.units.includes('Crore') && r.json.options.currencies.includes('INR'));
    assert(r.json.companies.every((c) => c.details_complete === false), 'nothing is filled yet');
    assert(r.json.companies.every((c) => c.editable.details === true), 'the details are open for every company');
    const mine = await call(fixApi, { body: { ...ASHA, action: 'lookup' } });
    assert(mine.json.companies.every((c) => c.details_complete === true), 'a student who used the new form has them filled');
  });
  await t('details: the three details of an accepted company can be saved', async () => {
    const r = await call(fixApi, { body: { ...ASHA, action: 'details', company: { position: 1, ...DETAILS } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const c = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[0];
    assert.deepStrictEqual([c.employee_strength, c.package_lpa, c.revenue_amount, c.revenue_unit, c.revenue_currency], ['1,001-5,000', 7.2, 1250, 'Million', 'USD']);
    assert.strictEqual(c.review_status, 'accepted', 'still accepted');
    assert.strictEqual(c.domain_link, 'https://example.com/careers/data-engineer-fresher', 'links untouched');
    const look = await call(fixApi, { body: { ...ASHA, action: 'lookup' } });
    assert.strictEqual(look.json.companies[0].details_complete, true);
  });
  await t('details: every field is compulsory, with no "not available" way out', async () => {
    for (const bad of [{ strength: '' }, { packageLpa: '' }, { packageLpa: 'n/a' }, { revenueAmount: '' }, { revenueAmount: 'not available' }, { revenueUnit: '' }, { revenueCurrency: '' }]) {
      const r = await call(fixApi, { body: { ...ASHA, action: 'details', company: { position: 2, ...DETAILS, ...bad } } });
      assert.strictEqual(r.status, 400, JSON.stringify(bad) + ' should be refused');
    }
    const c = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[1];
    assert.deepStrictEqual([c.employee_strength, c.package_lpa], ['201-1,000', 6.5], 'nothing was changed');
  });
  await t('details: a wrong email is refused, and every save is kept in the history', async () => {
    const r = await call(fixApi, { body: { roll: ASHA.roll, email: 'someone@else.com', action: 'details', company: { position: 2, ...DETAILS } } });
    assert.strictEqual(r.status, 401);
    const h = (await call(admin, { method: 'GET', query: { action: 'history', roll: ASHA.roll }, headers: { 'x-admin-password': 'secret-test-pw' } })).json.history;
    assert(h.some((x) => x.source === 'details' && x.position === 1 && x.employee_strength === '201-1,000' && x.package_lpa === 6.5), 'the values before the save are kept');
  });
  await t('details: links and details are saved together, and a half-filled set is refused', async () => {
    let r = await call(fixApi, { body: { ...ASHA, action: 'save', declared: true, company: { position: 3, domain: 'Data Engineer', domainLink: JOBLINK, strength: '51-200' } } });
    assert.strictEqual(r.status, 400, 'only the strength was typed, the rest is missing');
    assert(r.json.errors.pkg && r.json.errors.revenue, JSON.stringify(r.json.errors));
    r = await call(fixApi, { body: { ...ASHA, action: 'save', declared: true, company: { position: 3, domain: 'Data Engineer', domainLink: JOBLINK, ...DETAILS } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const c = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[2];
    assert.deepStrictEqual([c.employee_strength, c.package_lpa, c.revenue_amount], ['1,001-5,000', 7.2, 1250]);
    assert.strictEqual(c.domain_link, JOBLINK);
  });
  // ---- mentor panel ----
  const mentorApi = require('../api/mentor');
  const mcall = (action, { method = 'GET', query = {}, body = {}, password = 'mentor-test-pw' } = {}) =>
    call(mentorApi, { method, query: { action, ...query }, body, headers: { 'x-mentor-password': password } });
  const decide = (o) => mcall('decide', { method: 'POST', body: { roll: 'MEN2600001', mentor: 'Dr Rao', ...o } });
  await t('mentor: needs the mentor password, and the admin password does not open it', async () => {
    assert.strictEqual((await mcall('list', { password: 'wrong' })).status, 401);
    assert.strictEqual((await mcall('list', { password: 'secret-test-pw' })).status, 401, 'the admin password is not the mentor password');
    assert.strictEqual((await call(mentorApi, { query: { action: 'list' } })).status, 401, 'no password at all');
  });
  await t('mentor: sees roll numbers and company data, never names or emails', async () => {
    const co2 = (n) => ({ name: n, name_key: key(n), website: slug(n) + '.com', domain_key: slug(n) + 'mm', domain: 'Data Engineer', domain_link: JOBLINK, general_link: '',
      employee_strength: '51-200', package_lpa: 5, revenue_amount: 10, revenue_unit: 'Crore', revenue_currency: 'INR' });
    const names = ['Mentor Alpha', 'Mentor Bravo', 'Mentor Charlie', 'Mentor Delta'].map(co2);
    names.push({ ...co2('Mentor Echo'), employee_strength: '', package_lpa: null, revenue_amount: null, revenue_unit: '', revenue_currency: '' }); // details missing
    const made = await getDb().submit({ rollNo: 'MEN2600001', rollKey: 'MEN2600001', name: 'Secret Studentname', email: 'secret.student@private.org', companies: names });
    assert.strictEqual(made.ok, true, JSON.stringify(made));
    const list = await mcall('list');
    assert.strictEqual(list.status, 200);
    assert(list.json.students.some((x) => x.roll_no === 'MEN2600001' && x.count === 5 && x.unchecked === 5));
    assert(list.json.branches.some((b) => b.code === 'AD' && b.label === 'AI & DS'));
    const one = await mcall('student', { query: { roll: 'men2600001' } });
    assert.strictEqual(one.status, 200);
    assert.strictEqual(one.json.companies.length, 5);
    assert.strictEqual(one.json.companies[0].employee_strength, '51-200');
    for (const text of [list.text, one.text]) assert(!/Secret Studentname|secret\.student@private\.org/i.test(text), 'a name or email leaked');
    assert.strictEqual(one.json.companies[4].details_complete, false);
  });
  await t('mentor: approve makes a company Accepted; not approve needs a reason the student then reads', async () => {
    assert.strictEqual((await decide({ position: 1, decision: 'approved', mentor: '' })).status, 400, 'a mentor name is needed');
    assert.strictEqual((await decide({ position: 2, decision: 'not_approved' })).status, 400, 'a reason is needed');
    assert.strictEqual((await decide({ position: 5, decision: 'approved' })).status, 400, 'details missing: cannot be approved');
    assert.strictEqual((await decide({ position: 9, decision: 'approved' })).status, 404);
    assert.strictEqual((await decide({ position: 1, decision: 'approved' })).status, 200);
    assert.strictEqual((await decide({ position: 2, decision: 'not_approved', note: 'Careers page. Give the link of one specific job.' })).status, 200);
    const one = (await mcall('student', { query: { roll: 'MEN2600001' } })).json.companies;
    assert.deepStrictEqual([one[0].mentor_decision, one[0].review_status, one[0].mentor_name], ['approved', 'accepted', 'Dr Rao']);
    assert.deepStrictEqual([one[1].mentor_decision, one[1].review_status, one[1].mentor_note], ['not_approved', 'to_fix', 'Careers page. Give the link of one specific job.']);
    const mine = await call(fixApi, { body: { roll: 'MEN2600001', email: 'secret.student@private.org', action: 'lookup' } });
    assert.strictEqual(mine.json.companies[0].editable.links, true, 'links stay open (they expire), the mentor checks any change again');
    assert(/specific job/.test(mine.json.companies[1].review_note), 'the student reads the mentor reason');
    const list = (await mcall('list')).json.students.find((x) => x.roll_no === 'MEN2600001');
    assert.deepStrictEqual([list.approved, list.not_approved, list.unchecked], [1, 1, 3]);
    const log = (await mcall('log')).json.log;
    assert(log.length >= 2 && log.some((x) => x.mentor_name === 'Dr Rao' && x.decision === 'not_approved' && x.company_name === 'Mentor Bravo'), 'every decision is recorded');
  });
  await t('mentor: "approve all" only touches companies nobody decided yet, and skips those with missing details', async () => {
    const r = await mcall('decide_all', { method: 'POST', body: { roll: 'MEN2600001', mentor: 'Dr Rao' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.approved, 2, 'companies 3 and 4 were still open');
    assert.deepStrictEqual(r.json.skipped.map((x) => x.position + ':' + x.reason), ['1:already decided', '2:already decided', '5:details not filled']);
    const c = (await mcall('student', { query: { roll: 'MEN2600001' } })).json.companies;
    assert.strictEqual(c[1].mentor_decision, 'not_approved', 'the rejected company stays rejected');
  });
  await t('mentor: a change by the student sends the company back to the mentor', async () => {
    // the approved company 3: the student edits its three details
    let r = await call(fixApi, { body: { roll: 'MEN2600001', email: 'secret.student@private.org', action: 'details', company: { position: 3, ...DETAILS } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    let c = (await mcall('student', { query: { roll: 'MEN2600001' } })).json.companies[2];
    assert.strictEqual(c.mentor_decision, null, 'the mentor must look again');
    assert.strictEqual(c.review_status, 'accepted');
    // a company that was not approved: the student fixes it and saves
    await decide({ position: 4, decision: 'not_approved', note: 'Closed job. Give a current one.' });
    r = await call(fixApi, { body: { roll: 'MEN2600001', email: 'secret.student@private.org', action: 'save', declared: true, company: { position: 4, domain: 'Data Engineer', domainLink: JOBLINK + '?x=1' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    c = (await mcall('student', { query: { roll: 'MEN2600001' } })).json.companies[3];
    assert.deepStrictEqual([c.mentor_decision, c.review_status], [null, 'resubmitted']);
  });
  // ---- the daily "apply" page ----
  const rollout = require('../lib/rollout');
  await t('roll order: CS first, then IT, then AI & DS, five at a time, by roll number, never twice', () => {
    const rolls = ['23EARCS010', '23EARCS002', '223EARCS113', '23EARCS001', '23EARCS003', '23EARCS004', '23EARCS005', '23EARCS006', '23EARIT002', '23EARIT001', '23EARAD002', '23EAREC001'];
    let w = rollout.nextWindow(rolls, new Set());
    assert.strictEqual(w.branch, 'CS');
    assert.deepStrictEqual(w.rolls, ['23EARCS001', '23EARCS002', '23EARCS003', '23EARCS004', '23EARCS005']);
    w = rollout.nextWindow(rolls, new Set(w.rolls));
    assert.deepStrictEqual(w.rolls, ['23EARCS006', '23EARCS010', '223EARCS113'], 'the rest of CS, still in number order');
    w = rollout.nextWindow(rolls, new Set(rolls.filter((r) => r.includes('EARCS'))));
    assert.deepStrictEqual([w.branch, w.rolls], ['IT', ['23EARIT001', '23EARIT002']], 'IT starts only when CS is complete');
    w = rollout.nextWindow(rolls, new Set(rolls.filter((r) => /EAR(CS|IT)/.test(r))));
    assert.deepStrictEqual([w.branch, w.rolls], ['AD', ['23EARAD002']]);
    assert.strictEqual(rollout.nextWindow(rolls, new Set(rolls.filter((r) => /EAR(CS|IT|AD)/.test(r)))), null, 'EC is not part of the rollout');
    assert.strictEqual(rollout.numberOf('23EARADO50'), 50, 'a typo with the letter O still sorts as 50');
    assert.strictEqual(rollout.todayIST(new Date('2026-11-05T19:00:00Z')), '2026-11-06', 'the day changes at midnight in India');
    assert.strictEqual(rollout.todayIST(new Date('2026-11-05T10:00:00Z')), '2026-11-05');
  });

  const applyApi = require('../api/apply');
  const cronApi = require('../api/publish-daily');
  const { domainGroup } = require('../lib/domaingroups');
  const mk = (roll, n) => ({ rollNo: roll, rollKey: roll, name: 'Apply Student ' + n, email: 'apply' + n + '@student.com', companies: [1, 2, 3, 4, 5].map((j) => {
    const nm = 'Applyco' + n + 'x' + j;
    return { name: nm, name_key: key(nm), website: nm.toLowerCase() + '.com', domain_key: 'dk' + nm.toLowerCase(), domain: 'Data Engineer', domain_link: JOBLINK, general_link: j === 5 ? '' : 'hr@' + nm.toLowerCase() + '.com',
      employee_strength: '201-1,000', package_lpa: 6, revenue_amount: 100, revenue_unit: 'Crore', revenue_currency: 'INR', review_status: 'accepted' };
  }) });
  const special = () => ({ rollNo: '23EARAD001', rollKey: '23EARAD001', name: 'Special Student', email: 'special@student.com', companies: [
    { name: 'Zeta Corp', domain: 'Software Developmnet', domain_link: JOBLINK, general_link: 'hr@zeta.com' },
    { name: 'Alpha Mailonly', domain: 'Data Analyst', domain_link: 'hr@onlymail.com', general_link: '' },
    { name: 'Beta General', domain: 'General (not domain specific)', domain_link: '', general_link: JOBLINK },
    { name: 'gamma lower', domain: 'Data Analyst', domain_link: JOBLINK, general_link: '' },
    { name: 'Omega Strange', domain: 'Underwater Basket Weaving', domain_link: JOBLINK, general_link: 'apply by mailing us' },
  ].map((c, n) => ({ ...c, name_key: key(c.name), website: 'special' + n + '.com', domain_key: 'dkspecial' + n, employee_strength: '', package_lpa: 6, revenue_amount: 100, revenue_unit: 'Crore', revenue_currency: 'INR', review_status: 'accepted' })) });
  const ecStudent = () => ({ rollNo: '23EAREC001', rollKey: '23EAREC001', name: 'Ec Student', email: 'apply30@student.com', companies: [
    { name: 'Ecfull Web', domain: 'Full Stack Developer' },
    { name: 'Ecembedded Soft', domain: 'Embedded Software' },
    { name: 'Ecdesign Power', domain: 'Electrical Design Engineer' },
    { name: 'Ecrobot Works', domain: 'Robotics Engineer' },
    { name: 'Ecsales House', domain: 'Marketing' },
  ].map((c, n) => ({ ...c, domain_link: JOBLINK, general_link: '', name_key: key(c.name), website: 'ecstudent' + n + '.com', domain_key: 'dkec' + n, employee_strength: '', package_lpa: 6, revenue_amount: 100, revenue_unit: 'Crore', revenue_currency: 'INR', review_status: 'accepted' })) });
  let batchCompanies = [];
  const ME = { roll: '23EARCS001', email: 'apply1@student.com' };
  const acall = (action, body) => call(applyApi, { method: 'POST', query: { action }, body });
  await t('domain tiles: spelling variants of a role land in one tile', () => {
    assert.strictEqual(domainGroup('Software enginner'), 'Software Engineer / Developer');
    assert.strictEqual(domainGroup('JAVA Developer'), 'Software Engineer / Developer');
    assert.strictEqual(domainGroup('Salesforce developer'), 'Salesforce Developer');
    assert.strictEqual(domainGroup('Cloud Engineer( Salesforce Domain )'), 'Cloud Engineer');
    assert.strictEqual(domainGroup('Data Analyst'), 'Data Analyst');
    assert.strictEqual(domainGroup('Junior AI /ML Programer'), 'ML / AI Engineer');
    assert.strictEqual(domainGroup('Full Stack Developer'), 'Full Stack Developer');
    assert.strictEqual(domainGroup(''), 'General (not domain specific)');
    assert.strictEqual(domainGroup('General (not domain specific)'), 'General (not domain specific)');
    assert.strictEqual(domainGroup('Marketing'), 'Other roles');
  });
  await t('publish all: everything of CS, IT and AI & DS goes live once; a second click or admin changes nothing', async () => {
    for (let i = 1; i <= 7; i++) { const sr = await getDb().submit(mk('23EARCS00' + i, i)); assert.strictEqual(sr.ok, true, JSON.stringify(sr)); }
    for (let i = 1; i <= 2; i++) assert.strictEqual((await getDb().submit(mk('23EARIT00' + i, 10 + i))).ok, true);
    assert.strictEqual((await getDb().submit(special())).ok, true);
    assert.strictEqual((await getDb().submit(ecStudent())).ok, true, 'an EC student');
    assert.strictEqual((await adminCall('apply_publish', {}, 'wrong')).status, 401, 'only the admin can publish');
    const first = await adminCall('apply_publish', {});
    assert.strictEqual(first.status, 200, JSON.stringify(first.json));
    const everything = (await getDb().listAll()).reduce((n, st) => n + st.companies.length, 0);
    assert.strictEqual(first.json.companies, everything, 'every company of every student is published; what students see is filtered');
    const again = await adminCall('apply_publish', {});
    assert.strictEqual(again.status, 409, 'a second admin cannot publish again: ' + JSON.stringify(again.json));
    assert.strictEqual((await adminCall('apply_publish', { date: '2099-06-01' })).status, 409, 'a typed date changes nothing');
  });
  await t('daily job is off: no secret is refused, with the secret it does nothing', async () => {
    assert.strictEqual((await call(cronApi, { method: 'GET', headers: {} })).status, 401);
    const r = await call(cronApi, { method: 'GET', headers: { authorization: 'Bearer cron-test-secret' } });
    assert.deepStrictEqual([r.status, r.json.ok, r.json.off], [200, false, true]);
    assert.strictEqual(JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'vercel.json'), 'utf8')).crons, undefined, 'no schedule in vercel.json');
  });
  await t('apply page: login is needed, only CS, IT and AI & DS can enter, and the tiles are General first, Other last', async () => {
    assert.strictEqual((await call(applyApi, { method: 'GET', query: { action: 'batches' } })).status, 405, 'no public listing any more');
    assert.strictEqual((await acall('companies', { roll: ME.roll, email: 'wrong@student.com' })).status, 401);
    const ec = await acall('companies', { roll: '23EAREC001', email: 'apply30@student.com' });
    assert.strictEqual(ec.status, 403, 'an EC student is not let in');
    assert.strictEqual((await acall('status', { roll: '23EAREC001', email: 'apply30@student.com' })).status, 403);
    const r = await acall('companies', ME);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.tiles[0].name, 'General (not domain specific)');
    assert.strictEqual(r.json.tiles[r.json.tiles.length - 1].name, 'Other roles');
    const names = r.json.tiles.map((x) => x.name);
    assert(names.includes('Software Engineer / Developer') && names.includes('Data Analyst') && names.includes('Data Engineer'), names.join(' | '));
    assert.strictEqual(r.json.tiles.reduce((n, x) => n + x.count, 0), r.json.total);
    batchCompanies = r.json.companies;
    const mine = r.json.companies.filter((c) => /^(Applyco|Zeta Corp|Beta General|gamma lower|Omega Strange|Alpha Mailonly|Ec)/.test(c.name));
    assert.strictEqual(mine.length, 9 * 5 + 4 + 2, 'the email-only company is left out; of the EC student only the two tech roles are listed, got ' + mine.length);
  });
  await t('apply page: a company that was never published is listed anyway, and can be answered', async () => {
    assert.strictEqual((await getDb().submit(mk('23EARCS008', 40))).ok, true);
    const r = await acall('companies', ME);
    const late = r.json.companies.filter((c) => /^Applyco40x/.test(c.name));
    assert.strictEqual(late.length, 5, 'the new students companies appear without any publishing');
    const other = { roll: '23EARCS003', email: 'apply3@student.com' };
    assert.strictEqual((await acall('click', { ...other, company_id: late[0].company_id, link: 'domain' })).status, 200);
    assert.strictEqual((await acall('respond', { ...other, company_id: late[0].company_id, response: 'not_interested' })).status, 200);
    batchCompanies = r.json.companies.filter((c) => !/^Applyco40x/.test(c.name));
    assert.strictEqual((await adminCall('apply_publish', {})).status, 409, 'nothing left for the button to publish');
  });
  await t('apply page: no email ever, companies A to Z, nothing private, only the relevant companies of other branches', async () => {
    const r = await acall('companies', ME);
    assert(!/@|onlymail|package_lpa|revenue|review_status|roll_key|apply\d+@/i.test(r.text), 'an email or something private leaked');
    const seen = batchCompanies.map((c) => c.name);
    assert(seen.includes('Ecfull Web') && seen.includes('Ecembedded Soft'), 'tech roles of another branch are listed');
    assert(!/Ecdesign|Ecrobot|Ecsales/.test(r.text), 'electrical, robotics and sales roles of another branch are not');
    const lower = batchCompanies.map((c) => c.name.toLowerCase());
    assert.deepStrictEqual(lower, [...lower].sort((a, b) => a.localeCompare(b)), 'alphabetical');
    const c = batchCompanies.find((x) => x.name === 'Zeta Corp');
    assert.deepStrictEqual([c.domain_link, c.general_link, c.group], [JOBLINK, '', 'Software Engineer / Developer'], 'the email was removed, the link stays');
    const g = batchCompanies.find((x) => x.name === 'Beta General');
    assert.deepStrictEqual([g.domain_link === '', g.general_link, g.group], [true, JOBLINK, 'General (not domain specific)']);
    assert.strictEqual(batchCompanies.find((x) => x.name === 'Omega Strange').general_link, '', 'free text is not a link');
    assert(c.student_name && c.roll_no, 'the submitter is still shown');
    assert.strictEqual(batchCompanies.find((x) => x.name === 'Alpha Mailonly'), undefined);
  });
  await t('apply page: the answer buttons need a login and a click on the company first', async () => {
    const id = batchCompanies[0].company_id;
    { const w = await acall('status', { roll: ME.roll, email: 'wrong@student.com' }); assert.strictEqual(w.status, 401, w.text); }
    const st = await acall('status', ME);
    assert.strictEqual(st.status, 200);
    assert.deepStrictEqual([st.json.clicks.length, st.json.responses.length], [0, 0]);
    let r = await acall('respond', { ...ME, company_id: id, response: 'applied' });
    assert.strictEqual(r.status, 400); assert.strictEqual(r.json.code, 'click_first', 'answering before opening a link is refused');
    assert.strictEqual((await acall('click', { roll: ME.roll, email: 'wrong@student.com', company_id: id, link: 'domain' })).status, 401);
    assert.strictEqual((await acall('click', { ...ME, company_id: id, link: 'nonsense' })).status, 400);
    assert.strictEqual((await acall('click', { ...ME, company_id: 999999, link: 'domain' })).status, 400, 'only published companies');
    assert.strictEqual((await acall('click', { ...ME, company_id: id, link: 'domain' })).status, 200);
    assert.strictEqual((await acall('respond', { roll: ME.roll, email: 'wrong@student.com', company_id: id, response: 'applied' })).status, 401);
    assert.strictEqual((await acall('respond', { ...ME, company_id: id, response: 'maybe' })).status, 400);
    assert.strictEqual((await acall('respond', { ...ME, company_id: id, response: 'applied' })).status, 200);
  });
  await t('apply page: "could not apply" needs a reason, answers can be changed, and every answer is kept', async () => {
    const id2 = batchCompanies[1].company_id, id3 = batchCompanies[2].company_id;
    await acall('click', { ...ME, company_id: id2, link: 'domain' });
    assert.strictEqual((await acall('respond', { ...ME, company_id: id2, response: 'could_not' })).json.code, 'reason');
    assert.strictEqual((await acall('respond', { ...ME, company_id: id2, response: 'could_not', reason: 'because' })).json.code, 'reason', 'only the listed reasons');
    assert.strictEqual((await acall('respond', { ...ME, company_id: id2, response: 'could_not', reason: 'link_not_working', note: 'page not found' })).status, 200);
    await acall('click', { ...ME, company_id: id3, link: 'domain' });
    assert.strictEqual((await acall('respond', { ...ME, company_id: id3, response: 'not_interested' })).status, 200);
    assert.strictEqual((await acall('respond', { ...ME, company_id: id2, response: 'applied' })).status, 200, 'the student changes their mind');
    const st = (await acall('status', ME)).json;
    assert.strictEqual(st.responses.length, 3);
    const changed = st.responses.find((x) => x.company_id === id2);
    assert.deepStrictEqual([changed.response, changed.reason, changed.changes], ['applied', '', 1]);
    assert.strictEqual(st.clicks.length, 3);
  });
  await t('apply page: the admin sees the numbers per company and per student, and can download them', async () => {
    assert.strictEqual((await call(admin, { method: 'GET', query: { action: 'apply_stats' }, headers: { 'x-admin-password': 'wrong' } })).status, 401);
    const stats = (await call(admin, { method: 'GET', query: { action: 'apply_stats' }, headers: { 'x-admin-password': 'secret-test-pw' } })).json;
    const co = stats.companies.find((c) => c.company_id === batchCompanies[0].company_id);
    assert.deepStrictEqual([co.opened, co.applied, co.answered], [1, 1, 1]);
    const me = stats.students.find((x) => x.roll_no === ME.roll);
    assert.deepStrictEqual([me.opened, me.applied, me.not_interested, me.answered], [3, 2, 1, 3]);
    assert.strictEqual(stats.totals.applied, 2);
    const status = (await call(admin, { method: 'GET', query: { action: 'apply_status' }, headers: { 'x-admin-password': 'secret-test-pw' } })).json;
    assert(status.days.length >= 1 && status.totals.applied === 2, JSON.stringify(status.totals));
    const x = await call(admin, { method: 'GET', query: { action: 'apply_xlsx' }, headers: { 'x-admin-password': 'secret-test-pw' } });
    assert.strictEqual(x.status, 200);
    assert(x.text.length > 1000, 'an Excel file came back');
  });
  await t('apply page: the published batch cannot be taken back once students have answered', async () => {
    const days = (await call(admin, { method: 'GET', query: { action: 'apply_status' }, headers: { 'x-admin-password': 'secret-test-pw' } })).json.days;
    const r = await adminCall('apply_unpublish', { date: days[0].date });
    assert.strictEqual(r.status, 409, JSON.stringify(r.json));
  });
  await t('my report: a student sees only their own companies, with the recorded times, and nothing private', async () => {
    assert.strictEqual((await acall('report', { roll: ME.roll, email: 'wrong@student.com' })).status, 401, 'login needed');
    assert.strictEqual((await acall('report', { roll: '23EAREC001', email: 'apply30@student.com' })).status, 403, 'CS, IT and AI & DS only');
    const id4 = batchCompanies[3].company_id;
    await acall('click', { ...ME, company_id: id4, link: 'domain' });
    await acall('click', { ...ME, company_id: id4, link: 'domain' });
    const r = await acall('report', ME);
    assert.strictEqual(r.status, 200, r.text);
    const s = r.json.summary;
    assert.deepStrictEqual([s.applied, s.could_not, s.not_interested, s.opened_only, s.total], [2, 0, 1, 1, 4], JSON.stringify(s));
    assert.strictEqual(r.json.roll, ME.roll);
    const id2 = batchCompanies[1].company_id;
    const changed = r.json.rows.find((x) => x.company_id === id2);
    assert.strictEqual(changed.response, 'applied');
    assert(changed.first_answered && changed.last_answered && changed.first_answered <= changed.last_answered, 'first and last answer times are both kept');
    assert(changed.first_opened && changed.first_opened <= changed.first_answered, 'opened before answered');
    const opened = r.json.rows.find((x) => x.company_id === id4);
    assert.deepStrictEqual([opened.response, opened.opens, opened.first_answered], ['', 2, ''], 'opened twice, not answered, no answer time made up');
    assert(r.json.rows.every((x) => x.name), 'every row has the company name');
    assert(!/@|roll_key|student_name|package_lpa|revenue/i.test(JSON.stringify(r.json.rows)), 'nothing private in the rows');
    assert.strictEqual(r.json.branch, 'CS');
    assert.strictEqual((await acall('report_xlsx', { roll: ME.roll, email: 'wrong@student.com' })).status, 401, 'the Excel needs the login too');
    const x = await call(applyApi, { method: 'POST', query: { action: 'report_xlsx' }, body: ME });
    assert.strictEqual(x.status, 200);
    assert(/FEC-28_Apply_Report_23EARCS001\.xlsx/.test(x.headers['content-disposition']), 'named after the roll number');
    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(x.raw);
    const ws = book.getWorksheet('Apply report');
    assert(/Roll no: 23EARCS001/.test(ws.getCell('A2').value), 'name and roll on top');
    assert.deepStrictEqual(ws.getRow(6).values.slice(1), ['S.No', 'Company', 'Role', 'Response', 'Reason', 'Link opened on', 'Answered on']);
    assert.strictEqual(ws.getRow(7 + 3).getCell(1).value, 4, 'one row per company');
    assert(/^\d\d-\d\d-\d\d, \d{1,2}:\d\d (am|pm)$/.test(ws.getRow(7).getCell(6).value), 'short Indian time: ' + ws.getRow(7).getCell(6).value);
    const other = await acall('report', { roll: '23EARCS003', email: 'apply3@student.com' });
    assert(!other.json.rows.some((x) => [id2, id4].includes(x.company_id) && x.response === 'applied' && x.opens === 2), 'another student does not see these answers');
  });
  await t('mentor report check: the mentor sees the full report, approves or returns it, and the student sees the decision', async () => {
    assert.strictEqual((await mcall('reports', { password: 'wrong' })).status, 401, 'mentor password needed');
    const list = await mcall('reports');
    assert.strictEqual(list.status, 200, list.text);
    assert.strictEqual(list.json.ready, true);
    assert.deepStrictEqual(list.json.branches.map((b) => b.code).sort(), ['AD', 'CS', 'IT'], 'only the branches with the apply page');
    assert(!list.json.students.some((s) => /EAREC|MEN26/.test(s.roll_no)), 'no student of another branch');
    const mine = list.json.students.find((s) => s.roll_no === ME.roll);
    assert.deepStrictEqual([mine.total, mine.applied, mine.not_interested, mine.opened_only, mine.review], [4, 2, 1, 1, null]);
    assert(!/@|"name"|email/i.test(JSON.stringify(list.json.students)), 'no names or emails in the list');

    const rep = await mcall('report', { query: { roll: ME.roll.toLowerCase() } });
    assert.strictEqual(rep.status, 200, rep.text);
    assert.strictEqual(rep.json.rows.length, 4);
    assert.strictEqual(rep.json.review, null);
    assert.strictEqual((await mcall('report', { query: { roll: '23EAREC001' } })).status, 400, 'not for other branches');

    const d = (o) => mcall('report_decide', { method: 'POST', body: { roll: ME.roll, mentor: 'Dr Rao', ...o } });
    assert.strictEqual((await d({ decision: 'returned', note: '' })).json.code, 'note', 'returning needs a reason');
    assert.strictEqual((await d({ decision: 'maybe' })).json.code, 'decision');
    assert.strictEqual((await d({ decision: 'approved', mentor: 'R' })).json.code, 'mentor', 'the mentor name is needed');
    assert.strictEqual((await d({ decision: 'returned', note: 'Printout does not match' })).status, 200);
    let s = (await acall('report', ME)).json.review;
    assert.deepStrictEqual([s.decision, s.note, s.mentor_name, s.changed], ['returned', 'Printout does not match', 'Dr Rao', false]);
    assert.strictEqual((await d({ decision: 'approved' })).status, 200);
    s = (await acall('report', ME)).json.review;
    assert.deepStrictEqual([s.decision, s.note, s.changed], ['approved', '', false]);

    await new Promise((r) => setTimeout(r, 5));
    await acall('click', { ...ME, company_id: batchCompanies[4].company_id, link: 'domain' });   // the student does more after the approval
    assert.strictEqual((await acall('report', ME)).json.review.changed, true, 'the student sees it will be checked again');
    const again = (await mcall('reports')).json.students.find((x) => x.roll_no === ME.roll);
    assert.deepStrictEqual([again.review.decision, again.changed, again.total], ['approved', true, 5], 'the mentor sees the change');
    const log = await getDb().applyReportLog();
    assert.deepStrictEqual(log.filter((x) => x.roll_key === ME.roll).map((x) => x.decision), ['approved', 'returned'], 'every decision is kept');
    assert.strictEqual(log[0].snapshot.total, 4, 'with the numbers the mentor saw');
  });
  await t('fix: the links of an accepted company can be updated and it stays accepted; the name never changes in place', async () => {
    const r = await call(fixApi, { body: { ...ASHA, action: 'save', declared: true, company: { position: 1, domain: 'Data Engineer', domainLink: JOBLINK.replace('6865687002', '7777777'), name: 'Sneaky Replacement', website: 'sneaky-replacement.com' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const c = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[0];
    assert.strictEqual(c.domain_link, JOBLINK.replace('6865687002', '7777777'));
    assert.strictEqual(c.review_status, 'accepted', 'a new link alone needs no new approval');
    assert(c.links_updated_at && c.checked_at);
    assert.strictEqual(c.name, 'Snowflake', 'a typed name or website is ignored: a company is changed only by replacing it');
    assert.strictEqual((await getDb().takenMap(['sneakyreplacement'])).size, 0);
  });
  await t('fix: a careers page only warns, a real job link is saved and marked for re-check', async () => {
    let r = await call(fixApi, { body: { ...ASHA, action: 'check', company: { position: 2, domain: 'Data Engineer', domainLink: 'https://databricks.com/company/careers' } } });
    assert.strictEqual(r.json.ok, true, 'a warning does not block');
    assert(/general careers page/.test(r.json.warnings.dlink), JSON.stringify(r.json));
    r = await call(fixApi, { body: { ...ASHA, action: 'check', company: { position: 2, domain: 'Data Engineer', domainLink: JOBLINK } } });
    assert.strictEqual(r.json.ok, true, 'check is a dry run');
    assert.strictEqual((await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[1].review_status, 'to_fix', 'check saves nothing');
    r = await call(fixApi, { body: { ...ASHA, action: 'save', declared: true, company: { position: 2, domain: 'Data Engineer', domainLink: JOBLINK + '?utm_source=chatgpt.com' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const c = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[1];
    assert.strictEqual(c.domain_link, JOBLINK, 'tracking removed');
    assert.strictEqual(c.review_status, 'resubmitted');
    assert.strictEqual(c.name, 'Databricks', 'the company itself is unchanged');
  });
  await t('add: another company needs every field and the declaration, goes live at once, and an expired company keeps every apply answer', async () => {
    const raw = await getDb().applyRaw();
    const sigmoid = raw.items.find((i) => i.company_name === 'Sigmoid');
    assert(sigmoid, 'Sigmoid is on the apply page');
    assert.strictEqual((await acall('click', { ...ME, company_id: sigmoid.company_id, link: 'domain' })).status, 200);
    assert.strictEqual((await acall('respond', { ...ME, company_id: sigmoid.company_id, response: 'applied' })).status, 200);

    const NEW = { expire: 5, name: 'Quantiva Labs', website: 'quantiva-labs.com', domain: 'Data Engineer', domainLink: 'https://quantiva-labs.com/jobs/data-engineer-fresher-2201', ...DETAILS };
    let r = await call(fixApi, { body: { ...ASHA, action: 'add', declared: true, company: { expire: 5, name: 'Quantiva Labs', website: 'quantiva-labs.com' } } });
    assert.strictEqual(r.status, 400, 'every field is needed at once');
    assert(r.json.errors.domain && r.json.errors.strength && r.json.errors.pkg && r.json.errors.revenue, JSON.stringify(r.json.errors));
    r = await call(fixApi, { body: { ...ASHA, action: 'add_check', company: { ...NEW, name: 'Snowflake', website: 'snowflake.com' } } });
    assert(/already taken/.test(r.json.errors.name) && /already taken/.test(r.json.errors.website), 'a taken company cannot be chosen');
    r = await call(fixApi, { body: { ...ASHA, action: 'add_check', company: { ...NEW, name: 'Sigmoids', website: 'sigmoids-labs.com' } } });
    assert(/Too similar to "Sigmoid"/.test(r.json.errors.name), 'not the same company under another name: ' + JSON.stringify(r.json.errors));
    r = await call(fixApi, { body: { ...ASHA, action: 'add_check', company: NEW } });
    assert.strictEqual(r.json.ok, true, JSON.stringify(r.json));
    assert.strictEqual((await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[4].name, 'Sigmoid', 'checking saves nothing');

    r = await call(fixApi, { body: { ...ASHA, action: 'add', company: NEW } });
    assert.strictEqual(r.status, 400, 'the declaration is needed');
    assert(/declaration/.test(r.json.message), JSON.stringify(r.json));
    assert.strictEqual((await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[4].name, 'Sigmoid', 'nothing was saved');
    r = await call(fixApi, { body: { ...ASHA, action: 'add', declared: true, company: NEW } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const me = await getDb().getStudentForFix('22ECEAD001', ASHA.email);
    assert.strictEqual(me.companies.length, 5, 'four of the first five and the new one');
    assert.strictEqual(me.total, 6, 'the expired company still counts towards the 10');
    const mine = (await call(fixApi, { body: { ...ASHA, action: 'lookup' } })).json;
    assert.deepStrictEqual(mine.expired.map((x) => x.name), ['Sigmoid'], 'the older company is still shown to the student');
    assert(mine.expired[0].expired_at && mine.companies.length === 5);
    const c = me.companies[4];
    assert.deepStrictEqual([c.name, c.website, c.domain, c.review_status, c.employee_strength, c.package_lpa, c.revenue_amount], ['Quantiva Labs', 'quantiva-labs.com', 'Data Engineer', 'accepted', '1,001-5,000', 7.2, 1250]);
    assert.strictEqual(c.position, 6, 'added after the first five');
    assert(c.checked_at && c.links_updated_at && c.replaced_from === sigmoid.company_id);
    const taken = await getDb().takenMap(['sigmoid', 'quantivalabs']);
    assert(taken.has('sigmoid') && taken.has('quantivalabs'), 'the old company stays taken, the new one is reserved');

    // the apply page: the old company is gone, the new one is listed, and the answers given for the old one stay
    const list = (await acall('companies', ME)).json.companies;
    assert(!list.some((x) => x.company_id === sigmoid.company_id), 'the replaced company is not listed');
    const fresh = list.find((x) => x.name === 'Quantiva Labs');
    assert(fresh && fresh.replaced_from === sigmoid.company_id, 'the new company is published at once');
    assert.strictEqual((await acall('click', { ...ME, company_id: sigmoid.company_id, link: 'domain' })).status, 400, 'no new clicks on a replaced company');
    const rep = (await acall('report', ME)).json.rows.find((x) => x.company_id === sigmoid.company_id);
    assert.deepStrictEqual([rep.name, rep.response, rep.replaced], ['Sigmoid', 'applied', true], 'the answer for the old company is kept, marked as replaced');
    const st = (await acall('status', ME)).json;
    assert(st.responses.some((x) => x.company_id === sigmoid.company_id), 'the record itself is untouched');
    const log = (await getDb().companyChecks()).filter((x) => x.roll_key === '22ECEAD001').map((x) => x.action);
    assert.deepStrictEqual(log.slice(-2), ['added', 'expired']);
  });
  await t('history: every change is recorded, the admin can see it and restore an old version', async () => {
    let r = await adminCall('history', {}, 'wrong');
    assert.strictEqual(r.status, 401, 'history is for the admin only');
    r = await call(admin, { method: 'GET', query: { action: 'history', roll: '22ecead001' }, headers: { 'x-admin-password': 'secret-test-pw' } });
    assert.strictEqual(r.status, 200);
    const fix = r && (await call(admin, { method: 'GET', query: { action: 'history', roll: '22ECEAD001' }, headers: { 'x-admin-password': 'secret-test-pw' } })).json.history.find((x) => x.source === 'fix' && x.name === 'Databricks');
    assert(fix, 'the earlier link fix of Databricks was saved');
    r = await adminCall('restore', { id: fix.id });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    const c = (await getDb().getStudentForFix('22ECEAD001', ASHA.email)).companies[1];
    assert.strictEqual(c.domain_link, fix.domain_link, 'the old link is back');
    const after = (await call(admin, { method: 'GET', query: { action: 'history', roll: '22ECEAD001' }, headers: { 'x-admin-password': 'secret-test-pw' } })).json.history;
    assert(after.some((x) => x.source === 'restore' && x.name === 'Databricks'), 'the restore itself is recorded, so it can be undone');
    assert.strictEqual((await adminCall('restore', { id: 99999 })).status, 404);
  });
  await t('admin export: the "Company updates" sheet shows how many companies each student has checked', async () => {
    const x = await call(admin, { method: 'GET', query: { action: 'xlsx' }, headers: { 'x-admin-password': 'secret-test-pw' } });
    assert.strictEqual(x.status, 200);
    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(x.raw);
    const ws = book.getWorksheet('Company updates');
    assert(ws, 'the sheet is there');
    let row = null;
    ws.eachRow((r) => { if (r.getCell(1).value === '22ECEAD001') row = r; });
    assert(row, 'one row per student');
    assert.deepStrictEqual([row.getCell(3).value, row.getCell(4).value, row.getCell(5).value, row.getCell(6).value, row.getCell(7).value, row.getCell(9).value], [4, 2, 3, 1, 1, 'In progress']);
    const names = [];
    book.getWorksheet('All companies A-Z').eachRow((r) => names.push(r.getCell(1).value));
    assert(names.includes('Quantiva Labs') && !names.includes('Sigmoid'), 'the export lists the current companies, not the expired one');
  });
  await t('add: emails are refused (links only), the limit is 10 companies in all, and a plain add expires nothing', async () => {
    const BASE = { domain: 'Data Engineer', ...DETAILS };
    let r = await call(fixApi, { body: { ...ASHA, action: 'save', declared: true, company: { position: 2, domain: 'Data Engineer', domainLink: 'someone.name@gmail.com' } } });
    assert.strictEqual(r.status, 400);
    assert(/Emails are not accepted/.test(r.json.errors.dlink), JSON.stringify(r.json));
    r = await call(fixApi, { body: { ...ASHA, action: 'add_check', company: { ...BASE, name: 'Extra Seven', website: 'extra-seven.com', domainLink: 'careers@extra-seven.com' } } });
    assert(/Emails are not accepted/.test(r.json.errors.dlink), 'a company mailbox is refused too: ' + JSON.stringify(r.json));
    let added = 0;
    for (const n of ['Zephyr', 'Borealis', 'Quartz', 'Nimbus']) {
      r = await call(fixApi, { body: { ...ASHA, action: 'add', declared: true, company: { ...BASE, name: n + ' Works', website: n.toLowerCase() + '-works.com', domainLink: 'https://' + n.toLowerCase() + '-works.com/jobs/data-engineer-fresher-3301' } } });
      if (r.status === 200) added++;
    }
    assert.strictEqual(added, 4, 'companies 7 to 10 are added (6 exists): ' + JSON.stringify(r.json));
    const me = await getDb().getStudentForFix('22ECEAD001', ASHA.email);
    assert.strictEqual(me.total, 10);
    assert.strictEqual(me.companies.filter((c) => c.position > 5).length, 5, 'added ones keep their number, none expired');
    r = await call(fixApi, { body: { ...ASHA, action: 'add', declared: true, company: { ...BASE, name: 'Eleven Works', website: 'eleven-works.com', domainLink: 'https://eleven-works.com/jobs/data-engineer-fresher-3302' } } });
    assert.strictEqual(r.status, 409, 'the 11th is refused');
    assert(/up to 10/.test(r.json.message));
    assert.strictEqual((await call(fixApi, { body: { ...ASHA, action: 'lookup' } })).json.total, 10);
  });
  await t('admin link updates: every company of every student with its state, expired ones too, and a CSV', async () => {
    assert.strictEqual((await call(admin, { method: 'GET', query: { action: 'updates' }, headers: { 'x-admin-password': 'wrong' } })).status, 401);
    const r = await call(admin, { method: 'GET', query: { action: 'updates' }, headers: { 'x-admin-password': 'secret-test-pw' } });
    assert.strictEqual(r.status, 200);
    const me = r.json.students.find((s) => s.roll_no === '22ECEAD001');
    const state = (n) => me.companies.find((c) => c.name === n).state;
    assert.strictEqual(state('Sigmoid'), 'Expired');
    assert.strictEqual(state('Quantiva Labs'), 'Added');
    assert.strictEqual(me.expired, 1);
    assert.strictEqual(me.live + me.expired, me.companies.length);
    assert.strictEqual(me.status, me.checked === me.live ? 'All checked' : 'In progress');
    assert(r.json.students.some((s) => s.status === 'Not started'), 'students who did nothing are listed too');
    const csv = await call(admin, { method: 'GET', query: { action: 'updates_csv' }, headers: { 'x-admin-password': 'secret-test-pw' } });
    assert.strictEqual(csv.status, 200);
    const text = Buffer.from(csv.raw).toString('utf8');
    assert(text.includes('Link status') && text.includes('Sigmoid') && text.includes('Expired'));
    const x = await call(admin, { method: 'GET', query: { action: 'updates_xlsx' }, headers: { 'x-admin-password': 'secret-test-pw' } });
    assert.strictEqual(x.status, 200);
    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(x.raw);
    let row = null;
    book.worksheets.forEach((ws) => ws.eachRow((line) => { if (line.getCell(2).value === '22ECEAD001') row = line; }));
    const v = (n) => row.getCell(n).value;
    assert.deepStrictEqual([v(5), v(6), v(7), v(11), v(12)], [me.live, me.checked, me.live - me.checked, me.expired, me.status === 'All checked' ? 'All checked' : 'Partly checked']);
    assert.strictEqual(v(8) + v(9) + v(10), v(6), 'still working + updated + added = checked');
  });
  await t('admin apply report: a chosen date range, the same totals as the student sees, one sheet per branch', async () => {
    const { buildPeriods, dateRange } = require('../lib/periodreport');
    const data = {
      students: [{ roll_key: '23EARAD001', roll_no: '23EARAD001', name: 'A' }, { roll_key: '23EAREC001', roll_no: '23EAREC001', name: 'other branch' }],
      clicks: [1, 2, 3, 4].map((id) => ({ roll_key: '23EARAD001', company_id: id, first_at: id === 4 ? '2026-11-30T05:00:00+00:00' : '2026-11-01T05:00:00+00:00', last_at: '2026-11-30T05:00:00+00:00', clicks: 1 })),
      responses: [[1, 'applied', '2026-12-05T10:00:00+00:00'], [2, 'applied', '2026-11-30T18:29:00+00:00'], [3, 'could_not', '2026-11-30T18:30:00+00:00']].map(([id, response, at]) => ({ roll_key: '23EARAD001', company_id: id, response, reason: response === 'could_not' ? 'job_closed' : '', answered_at: at })),
      log: [{ roll_key: '23EARAD001', company_id: 1, at: '2026-11-20T10:00:00+00:00' }],
      companies: [1, 2, 3, 4].map((id) => ({ id, name: 'C' + id })),
    };
    const upto = await buildPeriods(data, dateRange('2026-11-01', '2026-11-30'));
    assert.strictEqual(upto.length, 1, 'CS, IT and AI & DS only');
    assert.deepStrictEqual([upto[0].applied, upto[0].could_not, upto[0].opened_only, upto[0].total], [2, 0, 1, 3], 'until midnight IST on 30 Nov; the first answer date counts');
    const after = await buildPeriods(data, dateRange('2026-12-01', ''));
    assert.deepStrictEqual([after[0].applied, after[0].could_not, after[0].total, after[0].reasons], [0, 1, 1, { job_closed: 1 }]);
    assert(dateRange('2026-12-02', '2026-12-01').error && dateRange('12/01', '').error);
    const get = (q, pw = 'secret-test-pw') => call(admin, { method: 'GET', query: { action: 'periods_xlsx', ...q }, headers: { 'x-admin-password': pw } });
    assert.strictEqual((await get({}, 'wrong')).status, 401);
    assert.strictEqual((await get({ from: '2026-12-02', to: '2026-12-01' })).status, 400);
    const x = await get({ from: '2020-01-01', to: '2099-01-01' });
    assert.strictEqual(x.status, 200);
    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(x.raw);
    assert.strictEqual(book.worksheets.length, 3, 'one sheet per branch');
    assert(book.worksheets.some((w) => w.rowCount > 3), 'students are listed');
  });
  await t('add: two students taking the same new company at once - only one wins', async () => {
    const mkStudent = async (roll, email, names) => {
      const r = await evaluate({ name: 'Claimant', roll, email, companies: five(names) }, { requireAll: true });
      assert(!hasErrors(r), JSON.stringify(r));
      assert.strictEqual((await getDb().submit(r.clean)).ok, true);
    };
    await mkStudent('22CLAIM001', 'one@gmail.com', ['Claimone Alpha', 'Claimone Beta', 'Claimone Gamma', 'Claimone Delta', 'Claimone Epsilon']);
    await mkStudent('22CLAIM002', 'two@gmail.com', ['Claimtwo Alpha', 'Claimtwo Beta', 'Claimtwo Gamma', 'Claimtwo Delta', 'Claimtwo Epsilon']);
    const claim = (who, email) => call(fixApi, { body: { roll: who, email, action: 'add', declared: true, company: { name: 'Contested Systems', website: 'contested.com', domain: 'Data Engineer', domainLink: 'https://contested.com/careers/data-engineer-fresher-9911', ...DETAILS } } });
    const results = await Promise.all([claim('22CLAIM001', 'one@gmail.com'), claim('22CLAIM002', 'two@gmail.com')]);
    assert.strictEqual(results.filter((r) => r.status === 200).length, 1, JSON.stringify(results.map((r) => r.json)));
    const owners = (await getDb().listAll()).flatMap((s) => s.companies.filter((c) => c.domain_key === 'contested').map(() => s.roll_no));
    assert.strictEqual(owners.length, 1, 'exactly one company holds the website');
  });
  await t('fix: after correction the one-submission and duplicate rules still hold', async () => {
    const r = await evaluate({ name: 'Late Comer', roll: '22LATE0001', email: 'late@gmail.com', companies: five(['Fractal Analytics', 'Late Two', 'Late Three', 'Late Four', 'Late Five']) }, { requireAll: true });
    assert(/already taken/.test(r.companies[0].name), 'a company stays reserved');
  });

  // ---- hostile input ----
  const submitApi = require('../api/submit');
  await t('huge and hostile input is refused quickly and never crashes', async () => {
    const big = 'A'.repeat(1_000_000);
    const started = Date.now();
    const r = await evaluate({ name: big, roll: big, email: big + '@x.com', companies: Array.from({ length: 5 }, () => ({ name: big, website: big, domain: big, domainOther: big, domainLink: big, generalLink: big })) }, { requireAll: true });
    assert(hasErrors(r));
    assert(r.student.name && r.student.roll && r.student.email);
    assert(Date.now() - started < 3000, 'took ' + (Date.now() - started) + ' ms');
    const weird = await evaluate({ name: '<script>alert(1)</script>', roll: "22'; DROP TABLE students;--", email: '"><img src=x onerror=alert(1)>@x.com',
      companies: [{ name: '<img src=x onerror=alert(1)>', website: 'javascript:alert(1)', domain: '__other__', domainOther: '<b>x</b>', domainLink: 'javascript:alert(document.cookie)', generalLink: 'data:text/html,<script>1</script>' }] });
    assert(weird.student.name && weird.student.roll && weird.student.email);
    const c = weird.companies[0];
    assert(c.name && c.website && c.other && c.dlink && c.glink, JSON.stringify(c));
  });
  await t('odd request bodies do not crash the server routes', async () => {
    for (const body of [null, undefined, 'text', 42, [], { companies: 'x' }, { companies: [null, 7, 'a'] }, JSON.parse('{"__proto__":{"admin":true}}'), { roll: { a: 1 }, email: ['x'], name: {} }]) {
      for (const [name, handler] of [['submit', submitApi], ['fix', fixApi], ['check', require('../api/check')]]) {
        const r = await call(handler, { body });
        assert(r.status >= 200 && r.status < 500, `${name} with ${JSON.stringify(body)} gave ${r.status}`);
      }
    }
    assert.strictEqual({}.admin, undefined, 'prototype was not polluted');
  });
  await t('the hidden trap field makes a bot look successful but saves nothing', async () => {
    const before = (await getDb().listAll()).length;
    const r = await call(submitApi, { body: { hp: 'i am a bot', name: 'Bot Bot', roll: '99BOT00001', email: 'bot@x.com', companies: five(['Bot A', 'Bot B', 'Bot C', 'Bot D', 'Bot E']) } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await getDb().listAll()).length, before);
  });
  await t('exports never run a typed value as a formula', async () => {
    const evil = ['=HYPERLINK("http://evil.test","click")', '+cmd|"/c calc"!A0', '-2+3', '@SUM(A1)'];
    const companies = evil.concat(['Plain Five']).map((n, i) => ({ name: n, name_key: 'evil' + i, website: n, domain_key: 'evilsite' + i, domain: 'Data Engineer', domain_link: evil[i] || '', general_link: '' }));
    assert.strictEqual((await getDb().submit({ rollNo: '99EVIL0001', rollKey: '99EVIL0001', name: '=1+1', email: '@evil@x.com', companies })).ok, true);
    const csv = (await callAdmin('csv')).body;
    for (const e of evil) assert(!csv.includes(`"${e.replace(/"/g, '""')}"`), `${e} must not appear as a bare cell`);
    assert(csv.includes(`"'=1+1"`), 'student name defused');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await callAdmin('xlsx')).body);
    const cells = [];
    book.getWorksheet('Student Research').eachRow((row) => row.eachCell((cell) => cells.push(typeof cell.value === 'string' ? cell.value : (cell.value && cell.value.text) || '')));
    assert(!cells.some((v) => /^[=+\-@]/.test(v) && !/^[+\-]?\d/.test(v)), 'no cell starts with a formula character: ' + cells.find((v) => /^[=+\-@]/.test(v)));
    await getDb().deleteByRoll('99EVIL0001');
  });

  // ---- a full-size dataset ----
  await t('with 2,600 companies already saved, a check still answers in well under a second', async () => {
    const db = getDb();
    for (let s = 0; s < 520; s++) {
      const companies = Array.from({ length: 5 }, (_, i) => { const n = `Scale Company ${s} Number ${i}`; return { name: n, name_key: nameKey(n).key, website: `scale${s}n${i}.com`, domain_key: `scale${s}n${i}`, domain: 'Data Engineer', domain_link: '', general_link: '' }; });
      assert.strictEqual((await db.submit({ rollNo: `99SCALE${s}`, rollKey: `99SCALE${s}`, name: 'Scale ' + s, email: 'scale@x.com', companies })).ok, true);
    }
    const started = Date.now();
    const r = await evaluate({ name: 'Perf Test', roll: '99PERF0001', email: 'perf@x.com', companies: five(['Perf Alpha', 'Perf Beta', 'Perf Gamma', 'Perf Delta', 'Perf Epsilon']) }, { requireAll: true });
    const ms = Date.now() - started;
    assert(!hasErrors(r), JSON.stringify(r.companies[0]));
    assert(ms < 800, `took ${ms} ms`);
    const hit = await evaluate({ name: 'Perf Test', roll: '99PERF0001', email: 'perf@x.com', companies: [co('Scale Company 300 Numbr 2', 'x-new.com')] });
    assert(/Too similar|already taken/.test(hit.companies[0].name || ''), 'near-duplicate of one of 2,600 is still caught: ' + JSON.stringify(hit.companies[0]));
  });

  console.log(`${passed} checks passed${process.exitCode ? ', some FAILED' : ''}`);
})();
