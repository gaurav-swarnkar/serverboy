'use strict';
// Recently deleted websites: ids, which folder may move with a website, and the commands it runs.
const { useTempData } = require('../helpers');
useTempData();
const test = require('node:test');
const assert = require('node:assert/strict');
const ssh = require('../../lib/ssh');
const nginx = require('../../lib/nginx');
const trash = require('../../lib/site-trash');

test('ids are <site>--<date>-<time> and nothing else', () => {
  assert.match(`shop.com--${trash._stamp(new Date('2026-12-02T05:17:49Z'))}`, trash.ID_RE);
  assert.equal(trash._stamp(new Date('2026-12-02T05:17:49Z')), '20261202-051749');
  for (const bad of ['../../etc', 'shop.com', 'shop.com--x', 'a/b--20261202-051749', 'shop.com--20261202-051749/..']) assert.doesNotMatch(bad, trash.ID_RE);
});

test('only /var/www/<site> moves with a website', () => {
  assert.equal(trash.ownFolder('shop.com', '/var/www/shop.com/public_html'), '/var/www/shop.com');
  assert.equal(trash.ownFolder('shop.com', '/var/www/shop.com'), '/var/www/shop.com');
  assert.equal(trash.ownFolder('shop.com', '/var/www/other/public_html'), null);
  assert.equal(trash.ownFolder('shop.com', '/var/www/shop.com.evil/x'), null);
  assert.equal(trash.ownFolder('shop.com', '/home/admin/site'), null);
  assert.equal(trash.ownFolder('shop.com', ''), null);
});

test('delete moves the site into the bin; restore refuses a bad id before touching the server', async () => {
  const cmds = [];
  const orig = { exec: ssh.exec, writeFile: ssh.writeFile, listSites: nginx.listSites, reload: nginx.testAndReload };
  ssh.exec = async (id, cmd) => (cmds.push(cmd), { code: 0, stdout: '', stderr: '' });
  ssh.writeFile = async () => {};
  nginx.listSites = async () => ({ installed: true, sites: [{ name: 'shop.com', enabled: true, serverNames: ['shop.com'], root: '/var/www/shop.com/public_html', ssl: true, testMode: true }] });
  nginx.testAndReload = async () => ({ ok: true });
  try {
    const meta = await trash.trash('s1', 'shop.com', { withFiles: true, by: 'admin', apiServers: ['shop-api'] });
    assert.match(meta.id, trash.ID_RE);
    assert.deepEqual([meta.files, meta.folder, meta.apiServers, meta.testMode], [true, '/var/www/shop.com', ['shop-api'], true]);
    const move = cmds.find((c) => c.includes('site.conf'));
    assert.ok(move.includes("mv '/etc/nginx/sites-available/shop.com'") && move.includes("mv '/var/www/shop.com'"), move);
    assert.ok(!cmds.some((c) => /rm -rf -- '\/var\/www/.test(c)), 'files are moved, never removed');
    cmds.length = 0;
    await assert.rejects(trash.restore('s1', '../../etc'), /Not a deleted website/);
    assert.equal(cmds.length, 0);
  } finally {
    Object.assign(ssh, { exec: orig.exec, writeFile: orig.writeFile });
    Object.assign(nginx, { listSites: orig.listSites, testAndReload: orig.reload });
  }
});
