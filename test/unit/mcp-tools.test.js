'use strict';
// Each person's AI only sees the tools their role allows.
const { useTempData } = require('../helpers');
useTempData();
const test = require('node:test');
const assert = require('node:assert/strict');
const { toolsFor } = require('../../lib/mcp');

const names = (user, access) => toolsFor(user, { access }).map((t) => t.name);
const owner = { isOwner: true, permissions: [] };
const developer = { isOwner: false, permissions: ['databases', 'sites', 'files', 'services'] };
const viewer = { isOwner: false, permissions: [] };

test('the owner gets every tool with a manage token', () => {
  const all = names(owner, 'manage');
  for (const t of ['create_api', 'run_backup', 'run_command', 'node_app_action']) assert.ok(all.includes(t), t);
});

test('a developer gets the tools of their role, no owner-only or Terminal tools', () => {
  const dev = names(developer, 'manage');
  for (const t of ['create_website', 'create_api', 'move_api', 'service_action', 'find_documents']) assert.ok(dev.includes(t), t);
  for (const t of ['run_backup', 'backups_status', 'run_command', 'node_app_action', 'list_node_apps']) assert.ok(!dev.includes(t), t);
  assert.ok(!names(developer, 'read').includes('create_api'), 'read tokens never change things');
});

test('a viewer can still look at servers and health', () => {
  const v = names(viewer, 'manage');
  assert.ok(v.includes('list_servers') && v.includes('server_health'));
  assert.ok(!v.includes('list_databases') && !v.includes('create_website'));
});

test('someone limited to some websites cannot be offered "create website"', () => {
  const limited = { isOwner: false, permissions: ['databases', 'sites'], scope: { sites: [{ s: 'x', n: 'shop.com', l: 'edit' }], databases: 'all' } };
  const t = names(limited, 'manage');
  assert.ok(!t.includes('create_website'));
  assert.ok(t.includes('set_website_live') && t.includes('create_api') && t.includes('my_access'));
});

test('website file tools follow the "files" permission and the token access', () => {
  const dev = names(developer, 'manage');
  for (const t of ['list_website_files', 'read_website_file', 'write_website_file', 'delete_website_file']) assert.ok(dev.includes(t), t);
  const read = names(developer, 'read');
  assert.ok(read.includes('read_website_file') && !read.includes('write_website_file'));
  const noFiles = names({ isOwner: false, permissions: ['sites'] }, 'manage');
  assert.ok(!noFiles.includes('write_website_file'));
});

test('a website address works on that website only, and checks the person can see it', async () => {
  const { _space } = require('../../lib/mcp');
  const sites = { s1: [{ name: 'dev-priya.example', serverNames: ['dev-priya.example'], root: '/var/www/dev-priya.example/public_html' }], s2: [] };
  const c = { user: { username: 'priya' }, api: async (m, p) => (p === '/servers' ? [{ id: 's1', name: 'vmcore' }, { id: 's2', name: 'other' }] : { sites: sites[p.split('/')[2]] }) };
  const r = await _space.resolveSpace(c, { site: 'dev-priya.example' });
  assert.equal(r.serverId, 's1');
  assert.deepEqual(_space.inSpace({ path: 'index.html' }, r), { path: 'index.html', site: 'dev-priya.example', server: 's1' });
  assert.throws(() => _space.inSpace({ site: 'shop.example' }, r), /only on dev-priya\.example/);
  await assert.rejects(_space.resolveSpace(c, { site: 'not-mine.example' }), /cannot see that website/);
  const names = _space.spaceTools(developer, { access: 'manage' }, { site: 'x' }).map((t) => t.name);
  assert.ok(names.includes('write_website_file') && !names.includes('call_api') && !names.includes('service_action'));
});

test('shell commands: the owner gets run_command on a website address too, a developer gets website_command', () => {
  const { _space: sp } = require('../../lib/mcp');
  const own = sp.spaceTools(owner, { access: 'manage' }, { site: 'x' }).map((t) => t.name);
  assert.ok(own.includes('run_command') && own.includes('website_command'));
  const dev = sp.spaceTools(developer, { access: 'manage' }, { site: 'x' }).map((t) => t.name);
  assert.ok(dev.includes('website_command') && !dev.includes('run_command'));
  assert.ok(!sp.spaceTools(owner, { access: 'read' }, { site: 'x' }).some((t) => t.name === 'run_command' || t.name === 'website_command'));
});

test('tool results carry structuredContent, and a file\'s text as its own block', () => {
  const { _toolResult } = require('../../lib/mcp');
  const html = '<!doctype html><script>let a="x"</script>\n'.repeat(400);
  const r = _toolResult({ path: '/var/www/a/public_html/index.html', content: html });
  assert.equal(r.structuredContent.content, html);
  assert.equal(r.content[1].text, html);
  assert.equal(JSON.parse(r.content[0].text).content, html);
  assert.deepEqual(_toolResult([1, 2]).structuredContent, { items: [1, 2] });
  assert.deepEqual(_toolResult('plain'), { content: [{ type: 'text', text: 'plain' }] });
  const big = _toolResult({ path: 'x', content: 'y'.repeat(100000) });
  assert.ok(big.structuredContent.content.length < 21000 && /cut: 100000/.test(big.structuredContent.content));
});

test('database work: anyone with the Databases permission gets database_operation, also on a website address', () => {
  const { _space: sp } = require('../../lib/mcp');
  assert.ok(sp.spaceTools(developer, { access: 'manage' }, { site: 'x' }).some((t) => t.name === 'database_operation'));
  assert.ok(names(developer, 'manage').includes('database_operation'));
  assert.ok(!names({ isOwner: false, permissions: ['sites', 'files'] }, 'manage').includes('database_operation'));
  assert.ok(!names(developer, 'read').includes('database_operation'), 'look-only connections cannot change data');
});
