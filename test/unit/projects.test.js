'use strict';
// Projects: main + a branch website per member, with real git (lib/projects.sh run locally).
const { useTempData, tempDir } = require('../helpers');
useTempData();
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = tempDir('sb-projects-');
process.env.SERVERBOY_PROJECTS_DIR = path.join(root, 'projects');
const ssh = require('../../lib/ssh');
const nginx = require('../../lib/nginx');
const backend = require('../../lib/site-backend');

const hasGit = spawnSync('git', ['--version']).status === 0 && spawnSync('flock', ['--version']).status === 0;
// The "server" is this machine: commands run in bash, files are written locally.
ssh.exec = async (_id, cmd) => {
  const r = spawnSync('bash', ['-c', cmd], { encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
ssh.writeFile = async (_id, file, data) => fs.writeFileSync(file, data);
const SITES = ['shop.com', 'dev-priya.shop.com', 'dev-hari.shop.com'];
const folder = (s) => path.join(root, 'www', s);
nginx.listSites = async () => ({ sites: SITES.map((name) => ({ name, root: `/var/www/${name}/public_html` })) });
backend.siteHome = (site) => folder(site);
backend.status = async () => ({ configured: false });
const projects = require('../../lib/projects');

const write = (site, file, text) => {
  fs.mkdirSync(path.dirname(path.join(folder(site), file)), { recursive: true });
  fs.writeFileSync(path.join(folder(site), file), text);
};
const read = (site, file) => fs.readFileSync(path.join(folder(site), file), 'utf8');
const exists = (site, file) => fs.existsSync(path.join(folder(site), file));

test('main + branches: save, send to main, merge, conflicts, update from main, go back', { skip: !hasGit && 'git is not installed' }, async () => {
  for (const s of SITES) fs.mkdirSync(folder(s), { recursive: true });
  write('shop.com', 'public_html/index.html', 'title\nbody\nfooter\n');
  write('shop.com', 'server.js', 'listen()\n');
  write('shop.com', '.env', 'DB=main\n');
  write('shop.com', 'node_modules/x/a.js', 'x');
  write('dev-priya.shop.com', 'old.html', 'priya before');
  write('dev-priya.shop.com', '.env', 'DB=priya\n');

  const p = await projects.create('s1', { name: 'Shop', mainSite: 'shop.com' }, 'owner');
  assert.equal(p.id, 'shop');
  await assert.rejects(projects.create('s1', { name: 'Other', mainSite: 'shop.com' }, 'owner'), /already in the project/);

  // Priya starts from main: she gets main's files, keeps her .env, and her old files are in the history.
  await projects.addBranch('s1', 'shop', { site: 'dev-priya.shop.com', user: 'priya' }, 'owner');
  assert.equal(read('dev-priya.shop.com', 'public_html/index.html'), 'title\nbody\nfooter\n');
  assert.equal(read('dev-priya.shop.com', '.env'), 'DB=priya\n', 'ignored files (.env) are never touched');
  assert.ok(!exists('dev-priya.shop.com', 'old.html'));
  assert.ok(!exists('dev-priya.shop.com', 'node_modules'), 'node_modules is not copied');
  await projects.addBranch('s1', 'shop', { site: 'dev-hari.shop.com', user: 'hari' }, 'owner');
  await assert.rejects(projects.addBranch('s1', 'shop', { site: 'dev-hari.shop.com', user: 'hari2' }, 'owner'), /already in the project/);

  // Priya changes the title and adds a page.
  write('dev-priya.shop.com', 'public_html/index.html', 'title PRIYA\nbody\nfooter\n');
  write('dev-priya.shop.com', 'public_html/about.html', 'about');
  let p2 = await projects.load('s1', 'shop');
  const st = await projects.status('s1', p2, 'priya');
  assert.deepEqual(st.unsaved.map((c) => `${c.change} ${c.file}`).sort(), ['changed public_html/index.html', 'new public_html/about.html']);
  const rq = await projects.request('s1', 'shop', 'priya', { title: 'About page' }, 'priya');
  assert.equal(rq.status, 'open');
  const d = await projects.diff('s1', 'shop', 'main', 'priya');
  assert.deepEqual(d.files.map((f) => f.file).sort(), ['public_html/about.html', 'public_html/index.html']);
  assert.match(d.patch, /\+title PRIYA/);

  // Hari changes the same line.
  write('dev-hari.shop.com', 'public_html/index.html', 'title HARI\nbody\nfooter\n');
  const rh = await projects.request('s1', 'shop', 'hari', { title: 'Header' }, 'hari');

  // The owner also edited main directly: that is saved and kept by the merge.
  write('shop.com', 'public_html/index.html', 'title PRIYA\nbody\nfooter OWNER\n');
  write('shop.com', 'public_html/index.html', 'title\nbody\nfooter OWNER\n');
  const m = await projects.merge('s1', 'shop', rq.id, 'owner');
  assert.equal(m.result, 'merged');
  assert.equal(read('shop.com', 'public_html/index.html'), 'title PRIYA\nbody\nfooter OWNER\n');
  assert.equal(read('shop.com', 'public_html/about.html'), 'about');
  assert.equal(read('shop.com', '.env'), 'DB=main\n');
  assert.ok(exists('shop.com', 'node_modules/x/a.js'));

  // Hari's request conflicts: nothing changes on main.
  const c = await projects.merge('s1', 'shop', rh.id, 'owner');
  assert.equal(c.result, 'conflicts');
  assert.deepEqual(c.conflicts, ['public_html/index.html']);
  assert.equal(read('shop.com', 'public_html/index.html'), 'title PRIYA\nbody\nfooter OWNER\n');

  // Hari updates from main: the conflict is in his website, with marks; saving needs them gone.
  const u = await projects.updateFromMain('s1', 'shop', 'hari', 'hari');
  assert.equal(u.result, 'conflicts');
  assert.match(read('dev-hari.shop.com', 'public_html/index.html'), /<<<<<<< hari\ntitle HARI\n=======\ntitle PRIYA\n>>>>>>> main/);
  assert.equal(read('dev-hari.shop.com', 'public_html/about.html'), 'about', 'the rest of main came in');
  await assert.rejects(projects.save('s1', 'shop', 'hari', 'fixed', 'hari'), /conflict marks/);
  await assert.rejects(projects.request('s1', 'shop', 'hari', { title: 'x' }, 'hari'), /Finish the update/);
  write('dev-hari.shop.com', 'public_html/index.html', 'title HARI+PRIYA\nbody\nfooter OWNER\n');
  assert.equal((await projects.save('s1', 'shop', 'hari', 'Both titles', 'hari')).saved, true);
  await projects.request('s1', 'shop', 'hari', { title: 'Header' }, 'hari');
  assert.equal((await projects.merge('s1', 'shop', rh.id, 'owner')).result, 'merged');
  assert.equal(read('shop.com', 'public_html/index.html'), 'title HARI+PRIYA\nbody\nfooter OWNER\n');

  // History, and going back on main (a new state; nothing is lost).
  const h = await projects.history('s1', 'shop', 'main');
  assert.ok(h[0].merge && /Merge hari/.test(h[0].message));
  const first = h.find((x) => /First version/.test(x.message)).commit;
  await projects.restore('s1', 'shop', 'main', first, 'owner');
  assert.equal(read('shop.com', 'public_html/index.html'), 'title\nbody\nfooter\n');
  assert.ok(!exists('shop.com', 'public_html/about.html'));
  assert.equal(read('shop.com', '.env'), 'DB=main\n');

  // A link out of the website cannot reach main.
  fs.symlinkSync('/etc', path.join(folder('dev-priya.shop.com'), 'etc'));
  const r2 = await projects.request('s1', 'shop', 'priya', { title: 'link' }, 'priya');
  await assert.rejects(projects.merge('s1', 'shop', r2.id, 'owner'), /outside the website/);
  assert.ok(!exists('shop.com', 'etc'));

  p2 = await projects.load('s1', 'shop');
  assert.deepEqual(p2.requests.map((r) => r.status), ['merged', 'merged', 'open']);
  assert.equal(projects.findSite([p2], 'dev-hari.shop.com').branch.name, 'hari');
});

test('names and diff parsing', () => {
  const d = projects._parseDiff('RANGE a b\nSTAT 1\t2\tx.js\nSTAT -\t-\timg.png\nPATCH\ndiff --git a/x.js b/x.js\n');
  assert.deepEqual(d.files, [{ file: 'x.js', added: 1, removed: 2, binary: false }, { file: 'img.png', added: null, removed: null, binary: true }]);
  assert.match(d.patch, /^diff --git/);
});
