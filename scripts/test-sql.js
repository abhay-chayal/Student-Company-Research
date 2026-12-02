// Tests the REAL database code (supabase/schema.sql and the seed) on a real PostgreSQL that is
// started just for this run. Run: npm run test:sql
// It checks what the in-memory tests cannot: uniqueness under truly simultaneous requests,
// all-or-nothing saving, locking of accepted companies, and that the public cannot read the data.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { Pool, Client } = require('pg');
const { nameKey } = require('../lib/normalize');

const PORT = 54329;
const root = path.join(__dirname, '..');
let passed = 0;
const results = [];
async function t(label, fn) {
  try { await fn(); passed++; results.push(['ok', label]); } catch (e) { process.exitCode = 1; results.push(['FAIL', label + '\n     ' + String(e.message).split('\n').join('\n     ')]); }
}

const company = (name, site, extra = {}) => ({
  name, name_key: nameKey(name).key, website: site || `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}.com`,
  domain_key: (site || name.toLowerCase().replace(/[^a-z0-9]/g, '')).replace(/\..*$/, '').replace(/[^a-z0-9]/g, ''),
  domain: 'Data Engineer', domain_link: 'https://example.com/careers/data-engineer-fresher', general_link: '', ...extra,
});
const five = (names, extra) => names.map((n) => company(n, null, extra));

(async () => {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const dir = path.join(os.tmpdir(), 'fec-pg-test-' + Date.now());
  const server = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'pw', port: PORT, persistent: false, onLog: () => {}, onError: () => {} });
  console.log('starting a temporary PostgreSQL...');
  await server.initialise();
  await server.start();
  await server.createDatabase('fec');

  const conn = { host: '127.0.0.1', port: PORT, user: 'postgres', password: 'pw', database: 'fec' };
  const admin = new Client(conn);
  await admin.connect();
  const pool = new Pool({ ...conn, max: 40 });
  const q = (sql, params) => pool.query(sql, params);
  const submit = async (roll, email, names, extra) => (await q('select submit_entry($1,$2,$3,$4,$5::jsonb) as r', [roll, roll, 'Student ' + roll, email, JSON.stringify(Array.isArray(names) && typeof names[0] === 'string' ? five(names, extra) : names)])).rows[0].r;

  try {
    // Supabase provides these roles; a plain PostgreSQL does not.
    await admin.query('create role anon nologin; create role authenticated nologin; create role service_role nologin;');
    const schema = fs.readFileSync(path.join(root, 'supabase', 'schema.sql'), 'utf8');
    const seed = fs.readFileSync(path.join(root, 'supabase', 'seed_reserved.sql'), 'utf8');

    await t('schema.sql runs, and can be run again without errors', async () => {
      await admin.query(schema);
      await admin.query(schema);
    });
    await t('the college list loads, and loads again without duplicates', async () => {
      await admin.query(seed);
      const first = (await q('select count(*)::int as n from reserved_companies')).rows[0].n;
      await admin.query(seed);
      const second = (await q('select count(*)::int as n from reserved_companies')).rows[0].n;
      assert(first > 600, 'rows loaded: ' + first);
      assert.strictEqual(first, second);
    });

    // ---------------- the main submission ----------------
    await t('a valid submission is saved with email, domain and links', async () => {
      const r = await submit('22SQL00001', 'a@x.com', ['Snowflake', 'Databricks', 'Fractal Analytics', 'Tiger Analytics', 'Sigmoid']);
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      const row = (await q("select s.email, count(*)::int n, min(c.domain) d from students s join companies c on c.student_id = s.id where s.roll_key = '22SQL00001' group by s.email")).rows[0];
      assert.deepStrictEqual([row.email, row.n, row.d], ['a@x.com', 5, 'Data Engineer']);
    });
    await t('the same roll number cannot submit twice', async () => {
      const r = await submit('22SQL00001', 'a@x.com', ['Other One', 'Other Two', 'Other Three', 'Other Four', 'Other Five']);
      assert.strictEqual(r.roll, true);
    });
    await t('a company already taken, or on the college list, is refused with every conflict listed', async () => {
      const r = await submit('22SQL00002', 'b@x.com', ['Snowflake', 'Fresh Two', 'Wipro', 'Fresh Four', 'Fresh Five']);
      assert.strictEqual(r.ok, false);
      const fields = r.conflicts.map((c) => `${c.position}:${c.field}:${c.taken}`).sort();
      assert(fields.includes('1:name:Snowflake') && fields.includes('1:website:Snowflake'), JSON.stringify(fields));
      assert(fields.some((f) => f.startsWith('3:name:Wipro')), JSON.stringify(fields));
      assert.strictEqual((await q("select count(*)::int n from students where roll_key = '22SQL00002'")).rows[0].n, 0, 'nothing saved');
    });
    await t('a college-list company is also caught by its website', async () => {
      const r = await submit('22SQL00003', 'c@x.com', [company('Brand New Name', 'daffodilsoftware.com'), ...five(['Fresh B', 'Fresh C', 'Fresh D', 'Fresh E'])]);
      assert.strictEqual(r.ok, false);
      assert(r.conflicts.some((c) => c.position === 1 && c.field === 'website'), JSON.stringify(r));
    });
    await t('the unique constraints hold even if the function were bypassed', async () => {
      await assert.rejects(q("insert into companies (student_id, position, name, name_key, website, domain_key) select id, 1, 'x', 'snowflake', 'x.com', 'xdomain' from students limit 1"), /duplicate key|unique/i);
    });

    // ---------------- simultaneous requests ----------------
    await t('40 students submit the same five companies at the same instant: exactly one wins', async () => {
      const names = ['Racing Alpha', 'Racing Beta', 'Racing Gamma', 'Racing Delta', 'Racing Epsilon'];
      const out = await Promise.all(Array.from({ length: 40 }, (_, i) => submit('22RACE' + String(i).padStart(4, '0'), `r${i}@x.com`, names)));
      assert.strictEqual(out.filter((r) => r.ok).length, 1, JSON.stringify(out.map((r) => r.ok)));
      assert.strictEqual((await q("select count(*)::int n from companies where name_key like 'racing%'")).rows[0].n, 5);
    });
    await t('120 students with overlapping choices: nobody shares a company, nobody is left with a part-saved entry', async () => {
      const pool120 = Array.from({ length: 150 }, (_, i) => 'Pool Company ' + String.fromCharCode(97 + Math.floor(i / 26)) + String.fromCharCode(97 + (i % 26)));
      let seed2 = 7;
      const rnd = () => (seed2 = (seed2 * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const pick = () => { const s = new Set(); while (s.size < 5) s.add(pool120[Math.floor(rnd() * pool120.length)]); return [...s]; };
      const out = await Promise.all(Array.from({ length: 120 }, (_, i) => submit('22MIX' + String(i).padStart(5, '0'), `m${i}@x.com`, pick())));
      const winners = out.filter((r) => r.ok).length;
      assert(winners > 0 && winners < 120, 'winners: ' + winners);
      const dupes = (await q("select name_key, count(*) from companies group by name_key having count(*) > 1")).rows;
      assert.strictEqual(dupes.length, 0, 'duplicate companies: ' + JSON.stringify(dupes));
      const dupSites = (await q("select domain_key, count(*) from companies group by domain_key having count(*) > 1")).rows;
      assert.strictEqual(dupSites.length, 0, 'duplicate websites: ' + JSON.stringify(dupSites));
      const partial = (await q("select s.roll_key, count(c.id)::int n from students s left join companies c on c.student_id = s.id group by s.roll_key having count(c.id) <> 5")).rows;
      assert.strictEqual(partial.length, 0, 'students with a part-saved entry: ' + JSON.stringify(partial));
      assert.strictEqual((await q("select count(*)::int n from students where roll_key like '22MIX%'")).rows[0].n, winners);
    });
    await t('a name that is a different company\'s website is refused (cross-check) under load', async () => {
      const a = submit('22XCHK0001', 'x1@x.com', [company('Crosswise One', 'crosswise.com'), ...five(['Cx A', 'Cx B', 'Cx C', 'Cx D'])]);
      const b = submit('22XCHK0002', 'x2@x.com', [company('Crosswise', 'unrelatedsite.com'), ...five(['Cy A', 'Cy B', 'Cy C', 'Cy D'])]);
      const out = await Promise.all([a, b]);
      assert.strictEqual(out.filter((r) => r.ok).length, 1, JSON.stringify(out));
    });

    // ---------------- review import ----------------
    await t('review results are imported, bad statuses are ignored', async () => {
      const items = [
        { roll: '22SQL00001', name_key: 'snowflake', status: 'accepted', reason: '' },
        { roll: '22SQL00001', name_key: 'databricks', status: 'to_fix', reason: 'Only the general careers page was given.' },
        { roll: '22SQL00001', name_key: 'fractalanalytics', status: 'to_fix', reason: 'The website does not belong to this company.' },
        { roll: '22SQL00001', name_key: 'tigeranalytics', status: 'pending', reason: 'email only' },
        { roll: '22SQL00001', name_key: 'sigmoid', status: 'hacked', reason: 'not a status' },
        { roll: 'NOSUCH', name_key: 'nothing', status: 'accepted', reason: '' },
      ];
      const n = (await q('select apply_review($1::jsonb) n', [JSON.stringify(items)])).rows[0].n;
      assert.strictEqual(n, 4);
      const st = (await q("select name_key, review_status from companies c join students s on s.id = c.student_id where s.roll_key = '22SQL00001' order by position")).rows;
      assert.deepStrictEqual(st.map((r) => r.review_status), ['accepted', 'to_fix', 'to_fix', 'pending', 'new']);
    });

    // ---------------- fix my companies ----------------
    const fix = async (roll, email, position, extra = {}) => (await q('select fix_company($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) r',
      [roll, email, position, extra.domain ?? 'Data Engineer', extra.dl ?? 'https://databricks.com/careers/data-engineer-fresher-1', extra.gl ?? '', extra.name ?? null, extra.nk ?? null, extra.site ?? null, extra.dk ?? null])).rows[0].r;
    await t('fix: wrong email or roll number is refused', async () => {
      assert.strictEqual((await fix('22SQL00001', 'wrong@x.com', 2)).code, 'identity');
      assert.strictEqual((await fix('NOSUCH', 'a@x.com', 2)).code, 'identity');
      assert.strictEqual((await fix('22SQL00001', 'A@X.COM', 9)).code, 'missing', 'email match ignores capitals; a missing position is reported');
    });
    await t('fix: an accepted company keeps its name; its links can be updated and it stays accepted', async () => {
      assert.strictEqual((await fix('22SQL00001', 'a@x.com', 1, { name: 'Other Name', nk: 'othername', site: 'othername.com', dk: 'othername' })).code, 'locked');
      const r = await fix('22SQL00001', 'a@x.com', 1, { dl: 'https://snowflake.com/careers/data-engineer-fresher-777' });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      const c = (await q("select name, domain_link, review_status, links_updated_at is not null l, checked_at is not null k from companies where name_key = 'snowflake'")).rows[0];
      assert.deepStrictEqual([c.name, c.domain_link, c.review_status, c.l, c.k], ['Snowflake', 'https://snowflake.com/careers/data-engineer-fresher-777', 'accepted', true, true]);
    });
    await t('fix: a link correction is saved and marked for re-check', async () => {
      const r = await fix('22SQL00001', 'a@x.com', 2, { dl: 'https://databricks.com/company/careers/job-12345' });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      const c = (await q("select domain_link, review_status, fixed_at is not null f, name from companies where name_key = 'databricks'")).rows[0];
      assert.deepStrictEqual([c.domain_link, c.review_status, c.f, c.name], ['https://databricks.com/company/careers/job-12345', 'resubmitted', true, 'Databricks']);
    });
    await t('fix: a website correction cannot take another company\'s website or one on the college list', async () => {
      let r = await fix('22SQL00001', 'a@x.com', 3, { name: 'Fractal Analytics', nk: 'fractalanalytics', site: 'snowflake.com', dk: 'snowflake' });
      assert.strictEqual(r.code, 'conflict', JSON.stringify(r));
      r = await fix('22SQL00001', 'a@x.com', 3, { name: 'Wipro', nk: 'wipro', site: 'fractal.ai', dk: 'fractal' });
      assert.strictEqual(r.code, 'conflict', JSON.stringify(r));
      r = await fix('22SQL00001', 'a@x.com', 3, { name: 'Fractal Analytics', nk: 'fractalanalytics', site: 'fractal.ai', dk: 'fractal' });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual((await q("select domain_key from companies where name_key = 'fractalanalytics'")).rows[0].domain_key, 'fractal');
    });
    await t('fix: replacing a company releases the old one and reserves the new one', async () => {
      const before = (await q("select name_key, domain_key from companies where student_id = (select id from students where roll_key = '22SQL00001') and position = 4")).rows[0];
      const r = await fix('22SQL00001', 'a@x.com', 4, { name: 'Brand New Co', nk: 'brandnewco', site: 'brandnewco.io', dk: 'brandnewco' });
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual((await q('select count(*)::int n from companies where name_key = $1 or domain_key = $2', [before.name_key, before.domain_key])).rows[0].n, 0, 'old company is free');
      assert.strictEqual((await q("select count(*)::int n from companies where name_key = 'brandnewco' and domain_key = 'brandnewco'")).rows[0].n, 1);
      // somebody else can now take the old company
      const again = await submit('22REL00001', 'rel@x.com', [before.name_key, 'Rel B', 'Rel C', 'Rel D', 'Rel E']);
      assert.strictEqual(again.ok, true, JSON.stringify(again));
    });
    await t('history: changes are recorded; restore is refused while the old company is taken, works once it is free, and can be undone', async () => {
      // 22SQL00001 position 4 was replaced by "Brand New Co" in the test above
      const h = (await q("select * from company_history where roll_key = '22SQL00001' and position = 4 and source = 'fix' order by id desc limit 1")).rows[0];
      assert(h && h.name_key && h.name_key !== 'brandnewco', 'the old company was saved to the history');
      // 22REL00001 took the old company above, so it cannot be restored now
      let r = (await q('select restore_company($1) r', [h.id])).rows[0].r;
      assert.strictEqual(r.code, 'conflict', JSON.stringify(r));
      assert.strictEqual((await q("select count(*)::int n from companies where name_key = 'brandnewco'")).rows[0].n, 1, 'nothing changed');
      // free the old company again, then restore
      await q("delete from students where roll_key = '22REL00001'");
      r = (await q('select restore_company($1) r', [h.id])).rows[0].r;
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual((await q('select count(*)::int n from companies where name_key = $1', [h.name_key])).rows[0].n, 1);
      assert.strictEqual((await q("select count(*)::int n from companies where name_key = 'brandnewco'")).rows[0].n, 0);
      const undo = (await q("select id from company_history where roll_key = '22SQL00001' and position = 4 and source = 'restore' and name_key = 'brandnewco'")).rows[0];
      assert(undo, 'the restore itself is in the history');
      assert.strictEqual((await q('select restore_company($1) r', [undo.id])).rows[0].r.ok, true, 'the restore can be undone');
      assert.strictEqual((await q("select count(*)::int n from companies where name_key = 'brandnewco'")).rows[0].n, 1);
      assert.strictEqual((await q('select restore_company(987654321) r')).rows[0].r.code, 'missing');
    });
    await t('details: a new submission stores them; save_details works for every company, accepted ones too, and is recorded', async () => {
      const item = (n, i) => ({ name: n, name_key: n.toLowerCase().replace(/[^a-z]/g, ''), website: n.toLowerCase().replace(/[^a-z]/g, '') + '.com', domain_key: n.toLowerCase().replace(/[^a-z]/g, '') + 'dk', domain: 'Data Engineer', domain_link: 'hr@x.com', general_link: '',
        employee_strength: '51-200', package_lpa: 5.5, revenue_amount: 120.5, revenue_unit: 'Crore', revenue_currency: 'INR' });
      const r = await submit('22DET00001', 'det@x.com', ['Detail Alpha', 'Detail Bravo', 'Detail Charlie', 'Detail Delta', 'Detail Echo'].map(item));
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      let c = (await q("select employee_strength, package_lpa::float p, revenue_amount::float v, revenue_unit, revenue_currency from companies where name_key = 'detailalpha'")).rows[0];
      assert.deepStrictEqual([c.employee_strength, c.p, c.v, c.revenue_unit, c.revenue_currency], ['51-200', 5.5, 120.5, 'Crore', 'INR']);
      // an accepted company: the links are locked, the three details are not
      await q("update companies set review_status = 'accepted' where name_key = 'detailalpha'");
      assert.strictEqual((await fix('22DET00001', 'det@x.com', 1, { name: 'Detail Other', nk: 'detailother', site: 'detailother.com', dk: 'detailother' })).code, 'locked', 'the company itself stays');
      const save = async (email, pos, extras) => (await q('select save_details($1,$2,$3,$4::jsonb) r', ['22DET00001', email, pos, JSON.stringify(extras)])).rows[0].r;
      const more = { employee_strength: '10,000+', package_lpa: 12, revenue_amount: 3.5, revenue_unit: 'Billion', revenue_currency: 'USD' };
      assert.strictEqual((await save('wrong@x.com', 1, more)).code, 'identity');
      assert.strictEqual((await save('DET@x.com', 9, more)).code, 'missing');
      assert.strictEqual((await save('DET@x.com', 1, more)).ok, true);
      c = (await q("select employee_strength, package_lpa::float p, revenue_amount::float v, revenue_unit, revenue_currency, review_status, domain_link from companies where name_key = 'detailalpha'")).rows[0];
      assert.deepStrictEqual([c.employee_strength, c.p, c.v, c.revenue_unit, c.revenue_currency, c.review_status, c.domain_link], ['10,000+', 12, 3.5, 'Billion', 'USD', 'accepted', 'hr@x.com']);
      const h = (await q("select source, employee_strength, package_lpa::float p, id from company_history where roll_key = '22DET00001' and position = 1 order by id desc limit 1")).rows[0];
      assert.deepStrictEqual([h.source, h.employee_strength, h.p], ['details', '51-200', 5.5], 'the old values are in the history');
      // restoring that history row brings the old details back
      assert.strictEqual((await q('select restore_company($1) r', [h.id])).rows[0].r.ok, true);
      c = (await q("select employee_strength, package_lpa::float p from companies where name_key = 'detailalpha'")).rows[0];
      assert.deepStrictEqual([c.employee_strength, c.p], ['51-200', 5.5]);
      // fix_company can carry the details together with the links
      const f = (await q("select fix_company('22DET00001','det@x.com',2,'Data Engineer','https://detailbravo.com/jobs/12345','',null,null,null,null,$1::jsonb) r", [JSON.stringify(more)])).rows[0].r;
      assert.strictEqual(f.ok, true, JSON.stringify(f));
      c = (await q("select employee_strength, package_lpa::float p, domain_link from companies where name_key = 'detailbravo'")).rows[0];
      assert.deepStrictEqual([c.employee_strength, c.p, c.domain_link], ['10,000+', 12, 'https://detailbravo.com/jobs/12345']);
      // a fix without details leaves the saved ones alone
      const g = (await q("select fix_company('22DET00001','det@x.com',2,'Data Engineer','https://detailbravo.com/jobs/99999','') r")).rows[0].r;
      assert.strictEqual(g.ok, true);
      assert.strictEqual((await q("select employee_strength from companies where name_key = 'detailbravo'")).rows[0].employee_strength, '10,000+');
    });
    await t('mentor: approve and not approve are recorded, need a name, a reason and the three details, and a student change sends it back', async () => {
      const item = (n, full = true) => ({ name: n, name_key: n.toLowerCase().replace(/[^a-z]/g, ''), website: n.toLowerCase().replace(/[^a-z]/g, '') + '.com', domain_key: n.toLowerCase().replace(/[^a-z]/g, '') + 'mk', domain: 'Data Engineer', domain_link: 'hr@x.com', general_link: '',
        ...(full ? { employee_strength: '51-200', package_lpa: 5.5, revenue_amount: 120.5, revenue_unit: 'Crore', revenue_currency: 'INR' } : {}) });
      const r = await submit('22MEN00001', 'men@x.com', [item('Mentor One'), item('Mentor Two'), item('Mentor Three'), item('Mentor Four'), item('Mentor Five', false)]);
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      const md = async (pos, decision, note, who) => (await q('select mentor_decide($1,$2,$3,$4,$5) r', ['22MEN00001', pos, decision, note, who])).rows[0].r;
      assert.strictEqual((await md(1, 'maybe', '', 'Dr Rao')).code, 'decision');
      assert.strictEqual((await md(1, 'approved', '', '')).code, 'mentor');
      assert.strictEqual((await md(1, 'not_approved', 'no', 'Dr Rao')).code, 'note', 'a reason of at least 3 characters');
      assert.strictEqual((await md(5, 'approved', '', 'Dr Rao')).code, 'details', 'details missing: cannot be approved');
      assert.strictEqual((await md(9, 'approved', '', 'Dr Rao')).code, 'missing');
      assert.strictEqual((await q("select mentor_decide('NOSUCH',1,'approved','','Dr Rao') r")).rows[0].r.code, 'missing');
      assert.strictEqual((await md(1, 'approved', '', 'Dr Rao')).ok, true);
      assert.strictEqual((await md(2, 'not_approved', 'Careers page, give one job link', 'Prof Sen')).ok, true);
      let rows = (await q("select position, mentor_decision, review_status, review_note, mentor_name from companies c join students s on s.id = c.student_id where s.roll_key = '22MEN00001' order by position")).rows;
      assert.deepStrictEqual([rows[0].mentor_decision, rows[0].review_status, rows[0].mentor_name], ['approved', 'accepted', 'Dr Rao']);
      assert.deepStrictEqual([rows[1].mentor_decision, rows[1].review_status, rows[1].review_note, rows[1].mentor_name], ['not_approved', 'to_fix', 'Careers page, give one job link', 'Prof Sen']);
      assert.strictEqual(rows[2].mentor_decision, null, 'not looked at yet');
      const log = (await q("select mentor_name, decision, company_name, previous_status from mentor_log where roll_key = '22MEN00001' order by id")).rows;
      assert.deepStrictEqual(log.map((x) => [x.mentor_name, x.decision, x.company_name]), [['Dr Rao', 'approved', 'Mentor One'], ['Prof Sen', 'not_approved', 'Mentor Two']]);
      // the student changes the details of an approved company: it goes back to the mentor
      await q("select save_details('22MEN00001','men@x.com',1,'{\"employee_strength\":\"1-50\",\"package_lpa\":4,\"revenue_amount\":2,\"revenue_unit\":\"Crore\",\"revenue_currency\":\"INR\"}'::jsonb)");
      rows = (await q("select mentor_decision, review_status from companies c join students s on s.id = c.student_id where s.roll_key = '22MEN00001' and c.position = 1")).rows;
      assert.deepStrictEqual([rows[0].mentor_decision, rows[0].review_status], [null, 'accepted']);
      // the student fixes the not-approved company: it goes back to the mentor too
      await q("select fix_company('22MEN00001','men@x.com',2,'Data Engineer','https://mentortwo.com/jobs/12345','')");
      rows = (await q("select mentor_decision, review_status from companies c join students s on s.id = c.student_id where s.roll_key = '22MEN00001' and c.position = 2")).rows;
      assert.deepStrictEqual([rows[0].mentor_decision, rows[0].review_status], [null, 'resubmitted']);
    });
    await t('fix: 25 students claim the same new website at once - exactly one wins', async () => {
      const tasks = [];
      for (let i = 0; i < 25; i++) {
        const roll = '22FIX' + String(i).padStart(5, '0');
        const r = await submit(roll, `f${i}@x.com`, [`Fixer ${i} A`, `Fixer ${i} B`, `Fixer ${i} C`, `Fixer ${i} D`, `Fixer ${i} E`]);
        assert.strictEqual(r.ok, true);
        await q('select apply_review($1::jsonb)', [JSON.stringify([{ roll, name_key: nameKey(`Fixer ${i} A`).key, status: 'to_fix', reason: 'The website does not belong' }])]);
        tasks.push([roll, `f${i}@x.com`, `Fixer ${i} A`]);
      }
      const out = await Promise.all(tasks.map(([roll, email, name]) => fix(roll, email, 1, { name, nk: nameKey(name).key, site: 'contested.com', dk: 'contested' })));
      assert.strictEqual(out.filter((r) => r.ok).length, 1, JSON.stringify(out.map((r) => r.code || 'ok')));
      assert.strictEqual((await q("select count(*)::int n from companies where domain_key = 'contested'")).rows[0].n, 1);
    });

    // ---------------- the daily apply page ----------------
    await t('apply: publishing a window is idempotent per date and never repeats a student', async () => {
      for (let i = 1; i <= 3; i++) await submit('23APPLY00' + i, 'ap' + i + '@x.com', ['Apco' + i + 'a', 'Apco' + i + 'b', 'Apco' + i + 'c', 'Apco' + i + 'd', 'Apco' + i + 'e']);
      const a = (await q("select apply_publish('2030-01-01', 'CS', array['23APPLY001','23APPLY002'], 'auto') r")).rows[0].r;
      assert.strictEqual(a.ok, true, JSON.stringify(a));
      assert.strictEqual(a.companies, 10);
      const same = (await q("select apply_publish('2030-01-01', 'CS', array['23APPLY003'], 'auto') r")).rows[0].r;
      assert.strictEqual(same.existing, true, 'the same date gives back the same batch');
      assert.strictEqual((await q("select count(*)::int n from apply_items")).rows[0].n, 10);
      const again = (await q("select apply_publish('2030-01-02', 'CS', array['23APPLY001'], 'auto') r")).rows[0].r;
      assert.strictEqual(again.ok, false);
      assert.strictEqual(again.code, 'already');
      assert.strictEqual((await q("select apply_publish('2030-01-03', 'CS', array[]::text[], 'auto') r")).rows[0].r.code, 'empty');
    });
    await t('apply: answers need the right email and a click first; could-not needs a reason; changes are counted', async () => {
      const item = (await q("select i.company_id id from apply_items i join companies c on c.id = i.company_id join students s on s.id = c.student_id where s.roll_key = '23APPLY001' order by c.position limit 1")).rows[0].id;
      const click = async (email, kind) => (await q('select apply_record_click($1,$2,$3,$4) r', ['23APPLY003', email, item, kind])).rows[0].r;
      const respond = async (email, resp, reason) => (await q('select apply_save_response($1,$2,$3,$4,$5,$6) r', ['23APPLY003', email, item, resp, reason || '', ''])).rows[0].r;
      assert.strictEqual((await click('wrong@x.com', 'domain')).code, 'identity');
      assert.strictEqual((await respond('ap3@x.com', 'applied')).code, 'click_first');
      assert.strictEqual((await click('ap3@x.com', 'nonsense')).code, 'link');
      assert.strictEqual((await click('ap3@x.com', 'domain')).ok, true);
      assert.strictEqual((await click('AP3@x.com', 'domain')).ok, true, 'email is not case sensitive');
      assert.strictEqual((await q("select clicks from apply_clicks where roll_key = '23APPLY003' and company_id = $1", [item])).rows[0].clicks, 2);
      assert.strictEqual((await respond('wrong@x.com', 'applied')).code, 'identity');
      assert.strictEqual((await respond('ap3@x.com', 'maybe')).code, 'response');
      assert.strictEqual((await respond('ap3@x.com', 'could_not')).code, 'reason');
      assert.strictEqual((await respond('ap3@x.com', 'could_not', 'job_closed')).ok, true);
      assert.strictEqual((await respond('ap3@x.com', 'applied')).ok, true);
      const row = (await q("select response, reason, changes from apply_responses where roll_key = '23APPLY003' and company_id = $1", [item])).rows[0];
      assert.deepStrictEqual([row.response, row.reason, row.changes], ['applied', '', 1]);
      assert.strictEqual((await q("select count(*)::int n from apply_response_log where roll_key = '23APPLY003' and company_id = $1", [item])).rows[0].n, 2, 'every answer is kept');
      const other = (await q("select c.id from companies c join students s on s.id = c.student_id where s.roll_key = '23APPLY003' limit 1")).rows[0].id;
      assert.strictEqual((await q('select apply_record_click($1,$2,$3,$4) r', ['23APPLY003', 'ap3@x.com', other, 'domain'])).rows[0].r.code, 'missing', 'only published companies');
    });

    await t('apply: publish-all puts every company live once, and never twice', async () => {
      await submit('23EARCS901', 'pa1@x.com', ['Pubco A1', 'Pubco A2', 'Pubco A3', 'Pubco A4', 'Pubco A5']);
      await submit('23EARIT901', 'pa2@x.com', ['Pubco B1', 'Pubco B2', 'Pubco B3', 'Pubco B4', 'Pubco B5']);
      await submit('23EARME901', 'pa3@x.com', ['Pubco C1', 'Pubco C2', 'Pubco C3', 'Pubco C4', 'Pubco C5']);
      const waiting = (await q("select count(*)::int n from companies c where not exists (select 1 from apply_items i where i.company_id = c.id)")).rows[0].n;
      const a = (await q("select apply_publish_all('manual') r")).rows[0].r;
      assert.strictEqual(a.ok, true, JSON.stringify(a));
      assert.strictEqual(a.companies, waiting, 'every company of every student is included, whatever the branch');
      assert(waiting >= 15, 'the three new students are among them: ' + waiting);
      assert.strictEqual((await q("select count(*)::int n from apply_items i join companies c on c.id = i.company_id where c.name like 'Pubco C%'")).rows[0].n, 5);
      const again = (await q("select apply_publish_all('manual') r")).rows[0].r;
      assert.strictEqual(again.companies, 0, 'a second run finds nothing new');
      await submit('23EARAD901', 'pa4@x.com', ['Pubco D1', 'Pubco D2', 'Pubco D3', 'Pubco D4', 'Pubco D5']);
      const third = (await q("select apply_publish_all('manual') r")).rows[0].r;
      assert.strictEqual(third.companies, 5, 'only the new student is added');
      assert.strictEqual((await q("select count(*)::int n from (select company_id from apply_items group by company_id having count(*) > 1) x")).rows[0].n, 0, 'no company twice');
    });

    await t('report check: a mentor decision needs a name and, to return, a reason; the latest is kept and every one is logged', async () => {
      const dec = async (roll, d, note, mentor) => (await q('select apply_report_decide($1,$2,$3,$4,$5::jsonb) r', [roll, d, note, mentor, '{"total":5}'])).rows[0].r;
      assert.strictEqual((await dec('23EARCS901', 'returned', '', 'Dr Rao')).code, 'note');
      assert.strictEqual((await dec('23EARCS901', 'approved', '', 'R')).code, 'mentor');
      assert.strictEqual((await dec('23EARCS901', 'maybe', '', 'Dr Rao')).code, 'decision');
      assert.strictEqual((await dec('NOSUCH001', 'approved', '', 'Dr Rao')).code, 'missing');
      assert.strictEqual((await dec('23EARCS901', 'returned', 'Printout does not match', 'Dr Rao')).ok, true);
      assert.strictEqual((await dec('23EARCS901', 'approved', 'ignored? no, kept', 'Dr Iyer')).ok, true);
      const row = (await q("select decision, mentor_name, snapshot from apply_report_reviews where roll_key = '23EARCS901'")).rows;
      assert.strictEqual(row.length, 1, 'one row per student');
      assert.deepStrictEqual([row[0].decision, row[0].mentor_name, row[0].snapshot.total], ['approved', 'Dr Iyer', 5]);
      const log = (await q("select decision from apply_report_review_log where roll_key = '23EARCS901' order by id")).rows.map((x) => x.decision);
      assert.deepStrictEqual(log, ['returned', 'approved']);
    });

    await t('fast report list: the database counts every student the same as a direct count, and it is closed to anon', async () => {
      const fast = (await q('select * from apply_report_summary()')).rows;
      assert(fast.length > 0, 'one row per student');
      const direct = (await q(`
        with pub as (select distinct company_id from apply_items),
        ids as (select roll_key, company_id from apply_clicks where company_id in (select company_id from pub)
                union select roll_key, company_id from apply_responses where company_id in (select company_id from pub))
        select i.roll_key, count(*)::int total,
               count(*) filter (where r.response = 'applied')::int applied,
               count(*) filter (where r.response = 'could_not')::int could_not,
               count(*) filter (where r.response = 'not_interested')::int not_interested
        from ids i left join apply_responses r on r.roll_key = i.roll_key and r.company_id = i.company_id group by i.roll_key`)).rows;
      let withActivity = 0;
      for (const d of direct) {
        const f = fast.find((x) => x.roll_key === d.roll_key);
        assert.deepStrictEqual([f.total, f.applied, f.could_not, f.not_interested], [d.total, d.applied, d.could_not, d.not_interested], d.roll_key);
        assert(f.last_activity, 'last activity is set');
        withActivity++;
      }
      assert(withActivity > 0, 'the test needs students with activity');
      assert.strictEqual(fast.filter((x) => x.total === 0).every((x) => x.last_activity === null), true, 'students with no activity have none');
    });

    await t('keeping current: same links = still open; replacing retires the old company, keeps every apply answer and needs every field', async () => {
      assert.strictEqual((await submit('23EARCS777', 'k7@x.com', ['Keep Alpha', 'Keep Bravo', 'Keep Charlie', 'Keep Delta', 'Keep Echo'])).ok, true);
      assert.strictEqual((await submit('23EARCS778', 'k8@x.com', ['Keep Foxtrot', 'Keep Golf', 'Keep Hotel', 'Keep India', 'Keep Juliet'])).ok, true);
      await q("select apply_publish_all('manual')");
      const old = (await q("select id, domain, domain_link from companies where name_key = 'keepalpha'")).rows[0];
      // another student opens it and applies
      assert.strictEqual((await q('select apply_record_click($1,$2,$3,$4) r', ['23EARCS778', 'k8@x.com', old.id, 'domain'])).rows[0].r.ok, true);
      assert.strictEqual((await q('select apply_save_response($1,$2,$3,$4,$5,$6) r', ['23EARCS778', 'k8@x.com', old.id, 'applied', '', ''])).rows[0].r.ok, true);

      // the owner saves the same links: only "still open"
      const same = await fix('23EARCS777', 'k7@x.com', 1, { domain: old.domain, dl: old.domain_link });
      assert.deepStrictEqual([same.ok, same.unchanged], [true, true], JSON.stringify(same));
      assert.strictEqual((await q("select review_status from companies where id = $1", [old.id])).rows[0].review_status, 'new', 'nothing for the mentor to check again');
      const confirm = async (email, pos) => (await q('select confirm_company($1,$2,$3) r', ['23EARCS777', email, pos])).rows[0].r;
      assert.strictEqual((await confirm('wrong@x.com', 2)).code, 'identity');
      assert.strictEqual((await confirm('k7@x.com', 9)).code, 'missing');
      assert.strictEqual((await confirm('K7@x.com', 2)).ok, true);
      assert.strictEqual((await q("select count(*)::int n from companies c join students s on s.id = c.student_id where s.roll_key = '23EARCS777' and c.checked_at is not null")).rows[0].n, 2);

      const replace = async (email, pos, k) => (await q('select add_company($1,$2,$3::jsonb,$4) r', ['23EARCS777', email, JSON.stringify(k), pos])).rows[0].r;
      const NEW = { ...company('Keep Zulu', 'keepzulu.io'), employee_strength: '51-200', package_lpa: 6, revenue_amount: 40, revenue_unit: 'Crore', revenue_currency: 'INR' };
      assert.strictEqual((await replace('wrong@x.com', 1, NEW)).code, 'identity');
      assert.strictEqual((await replace('k7@x.com', 1, { ...NEW, package_lpa: null })).code, 'incomplete', 'every field at once');
      assert.strictEqual((await replace('k7@x.com', 1, { ...NEW, domain_link: '', general_link: '' })).code, 'incomplete');
      const taken = await replace('k7@x.com', 1, { ...NEW, name_key: 'keepbravo' });
      assert.strictEqual(taken.code, 'conflict', 'a taken company cannot be chosen');
      const back = await replace('k7@x.com', 1, { ...NEW, name_key: 'keepalpha', domain_key: 'keepalpha' });
      assert.strictEqual(back.code, 'conflict', 'not the same company again');
      const r = await replace('k7@x.com', 1, NEW);
      assert.strictEqual(r.ok, true, JSON.stringify(r));
      assert.strictEqual(r.position, 6);

      const rows = (await q("select c.id, c.name, c.position, c.retired_at is not null retired, c.review_status, c.replaced_from, c.package_lpa::float p from companies c join students s on s.id = c.student_id where s.roll_key = '23EARCS777' order by c.position, c.id")).rows;
      assert.strictEqual(rows.length, 6, 'five active companies and the retired one');
      assert.strictEqual(rows.filter((x) => !x.retired).length, 5);
      const fresh = rows.find((x) => x.name === 'Keep Zulu');
      assert.deepStrictEqual([fresh.position, fresh.review_status, Number(fresh.replaced_from), fresh.p], [6, 'accepted', Number(old.id), 6]);
      assert(rows.find((x) => Number(x.id) === Number(old.id)).retired, 'the old company is retired, not overwritten');
      // the other student's answer is untouched
      const ans = (await q("select response from apply_responses where roll_key = '23EARCS778' and company_id = $1", [old.id])).rows;
      assert.deepStrictEqual(ans.map((x) => x.response), ['applied']);
      // the old company takes no new clicks; the new one is published by the next publish-all
      assert.strictEqual((await q('select apply_record_click($1,$2,$3,$4) r', ['23EARCS778', 'k8@x.com', old.id, 'domain'])).rows[0].r.code, 'missing');
      assert.strictEqual((await q("select apply_publish_all('auto') r")).rows[0].r.companies, 1, 'only the new company is published');
      assert.strictEqual((await q('select apply_record_click($1,$2,$3,$4) r', ['23EARCS778', 'k8@x.com', fresh.id, 'domain'])).rows[0].r.ok, true);
      // the old company stays taken
      const again = await submit('23EARCS779', 'k9@x.com', ['Keep Alpha', 'Keep Kilo', 'Keep Lima', 'Keep Mike', 'Keep November']);
      assert.notStrictEqual(again.ok, true, 'the retired company stays taken: ' + JSON.stringify(again));
      // the position of the retired company is free for its replacement only: still one active company per position
      const dup = (await q("select count(*)::int n from (select student_id, position from companies where retired_at is null group by 1, 2 having count(*) > 1) x")).rows[0].n;
      assert.strictEqual(dup, 0);
      const log = (await q("select action from company_checks where roll_key = '23EARCS777' order by id")).rows.map((x) => x.action);
      assert.deepStrictEqual(log, ['still_open', 'still_open', 'added', 'expired']);
      assert.strictEqual((await q("select declared_at is not null d from companies where name = 'Keep Zulu'")).rows[0].d, true, 'the declaration is recorded');
      assert.strictEqual((await q("select record_declaration('23EARCS777','wrong@x.com',array[1]) r")).rows[0].r.code, 'identity');
      assert.strictEqual((await q("select record_declaration('23EARCS777','k7@x.com',array[2]) r")).rows[0].r.ok, true);
      assert.strictEqual((await q("select count(*)::int n from companies c join students s on s.id = c.student_id where s.roll_key = '23EARCS777' and c.declared_at is not null")).rows[0].n, 2);
      // adding without expiring anything, up to 10 in all (the retired one counts), never more
      for (const [i2, n] of ['Keep Pi', 'Keep Rho', 'Keep Tau', 'Keep Psi'].entries()) {
        const ok = await replace('k7@x.com', null, { ...company(n, n.toLowerCase().replace(/ /g, '') + '.io'), employee_strength: '51-200', package_lpa: 6, revenue_amount: 40, revenue_unit: 'Crore', revenue_currency: 'INR' });
        assert.strictEqual(ok.ok, true, JSON.stringify(ok));
        assert.strictEqual(ok.position, 7 + i2);
      }
      const eleven = await replace('k7@x.com', null, { ...company('Keep Omega', 'keepomega.io'), employee_strength: '51-200', package_lpa: 6, revenue_amount: 40, revenue_unit: 'Crore', revenue_currency: 'INR' });
      assert.strictEqual(eleven.code, 'limit');
    });

    // ---------------- who can read the data ----------------
    await t('the public (anon) role cannot read or call anything', async () => {
      const c = new Client(conn);
      await c.connect();
      try {
        for (const sql of ['select * from students', 'select * from companies', 'select * from reserved_companies', 'select * from company_history', 'select restore_company(1)', "select mentor_decide('X',1,'approved','','Dr')", 'select * from mentor_log', "select save_details('X','x@x.com',1,'{}'::jsonb)",
          "select submit_entry('X','X','X','x@x.com','[]'::jsonb)", "select fix_company('X','x@x.com',1,'d','','')", "select apply_review('[]'::jsonb)", 'select * from apply_batches', 'select * from apply_responses', 'select * from apply_clicks', "select apply_publish('2030-02-01','CS',array['X'],'auto')", "select apply_publish_all('manual')", "select apply_record_click('X','x@x.com',1,'domain')", "select apply_save_response('X','x@x.com',1,'applied','','')", 'select * from apply_report_reviews', 'select * from apply_report_review_log', "select apply_report_decide('X','approved','','Dr','{}'::jsonb)", 'select * from company_checks', 'select * from apply_report_summary()', "select confirm_company('X','x@x.com',1)", "select replace_company('X','x@x.com',1,'{}'::jsonb)", "select add_company('X','x@x.com','{}'::jsonb,null)", "select record_declaration('X','x@x.com',array[1])"]) {
          await c.query('set role anon');
          await assert.rejects(c.query(sql), /permission denied/i, 'anon must not run: ' + sql);
          await c.query('reset role');
        }
      } finally { await c.end(); }
    });
    await t('the server (service_role) can use the functions', async () => {
      const c = new Client(conn);
      await c.connect();
      try {
        await c.query('set role service_role');
        const r = await c.query("select apply_review('[]'::jsonb) n");
        assert.strictEqual(r.rows[0].n, 0);
      } finally { await c.end(); }
    });
  } finally {
    await pool.end().catch(() => {});
    await admin.end().catch(() => {});
    await server.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  for (const [state, label] of results) console.log(`${state === 'ok' ? '  ok  ' : ' FAIL '} ${label}`);
  console.log(`\n${passed} of ${results.length} database checks passed${process.exitCode ? ', some FAILED' : ''}`);
})().catch((e) => { console.error(e); process.exit(1); });
