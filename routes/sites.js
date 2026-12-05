// Websites: Nginx virtual hosts + free SSL with certbot.
const path = require('path').posix;
const express = require('express');
const trashBin = require('../lib/site-trash');
const backend = require('../lib/site-backend');
const ssh = require('../lib/ssh');
const nginx = require('../lib/nginx');
const jobs = require('../lib/jobs');
const scope = require('../lib/scope');
const team = require('../lib/team');
const protect = require('../lib/self-protect');

const { q, HttpError } = ssh;
const router = express.Router({ mergeParams: true });

router.get('/sites', async (req, res) => {
  const r = await nginx.listSites(req.params.id);
  // Users limited to specific websites only see those, with their access level.
  r.sites = r.sites
    .filter((site) => scope.canSeeSite(req.user, req.params.id, site.name))
    .map((site) => ({ ...site, access: scope.siteLevel(req.user, req.params.id, site.name) }));
  // The site that serves Serverboy itself (on the machine Serverboy runs on) is marked and protected.
  const f = await protect.facts(req.params.id).catch(() => ({ self: false, sites: [] }));
  if (f.self) for (const site of r.sites) site.serverboy = f.sites.some((s) => s.name === site.name || s.domains.includes(site.name));
  r.canCreate = scope.isAll(req.user, 'sites');
  res.json(r);
});

router.post('/sites', async (req, res) => {
  scope.requireSite(req, null, 'all');
  const body = req.body || {};
  const aliases = String(body.aliases || '')
    .split(/[\s,]+/)
    .filter(Boolean);
  // Every new website starts in test mode until the owner makes it live.
  const site = await nginx.createSite(req.params.id, { ...body, aliases, restrictRoot: !req.user.isOwner, testMode: true });
  team.audit({ user: req.user.username, ip: req.ip, action: `Created website ${site.domain} (test mode)` });
  // A website created again after a delete: API servers that still point to it get their routes back.
  let apis = null;
  try {
    apis = await trashBin.reconnectApis(req.params.id, site.domain);
  } catch (err) {
    apis = { error: err.message };
  }
  res.json({ ...site, apis });
});

// ---------- Recently deleted websites (30 days) ----------

router.get('/sites/trash', async (req, res) => {
  scope.requireSite(req, null, 'all');
  res.json(await trashBin.list(req.params.id));
});

router.post('/sites/trash/:tid/restore', async (req, res) => {
  scope.requireSite(req, null, 'all');
  const r = await trashBin.restore(req.params.id, req.params.tid, { replace: req.body?.replace === true, by: req.user.username });
  // It had a backend: start it again (packages are already there).
  if (r.backend) {
    try {
      const b = r.backend;
      const site = (await nginx.listSites(req.params.id)).sites.find((x) => x.name === r.name);
      const { steps } = await backend.plan(req.params.id, r.name, { startCmd: b.startCmd, port: b.port, path: b.path, folder: site?.root && b.dir.startsWith(site.root) ? path.relative(site.root, b.dir) : '', install: false }, req.user.username);
      r.backendJob = jobs.create(req.params.id, `Backend for ${r.name}`, steps);
    } catch (err) {
      r.backendError = err.message;
    }
  }
  team.audit({ user: req.user.username, ip: req.ip, action: `Restored the deleted website ${r.name}${r.apis?.routes ? ` with ${r.apis.routes} API route(s)` : ''}` });
  res.json(r);
});

router.delete('/sites/trash/:tid', async (req, res) => {
  scope.requireSite(req, null, 'all');
  await trashBin.forget(req.params.id, req.params.tid);
  team.audit({ user: req.user.username, ip: req.ip, action: `Deleted a website from Recently deleted for good (${req.params.tid})` });
  res.json({ ok: true });
});

router.get('/sites/:name/config', async (req, res) => {
  scope.requireSite(req, req.params.name, 'view');
  const file = nginx.siteFile(req.params.name);
  const buf = await ssh.readFile(req.params.id, file);
  res.json({ content: buf.toString('utf8') });
});

router.put('/sites/:name/config', async (req, res) => {
  await protect.checkSite(req.params.id, req.params.name, 'edited');
  const file = nginx.siteFile(req.params.name);
  const serverId = req.params.id;
  const backup = `${file}.serverboy-bak`;
  await ssh.exec(serverId, `cp ${q(file)} ${q(backup)}`, { sudo: true, check: true });
  await ssh.writeFile(serverId, file, String(req.body?.content || ''), { sudo: true });
  const result = await nginx.testAndReload(serverId);
  if (!result.ok) {
    await ssh.exec(serverId, `mv ${q(backup)} ${q(file)}`, { sudo: true });
    throw new HttpError(400, `Nginx rejected the configuration, your change was rolled back:\n${result.output}`);
  }
  await ssh.exec(serverId, `rm -f ${q(backup)}`, { sudo: true });
  res.json({ ok: true });
});

router.post('/sites/:name/toggle', async (req, res) => {
  scope.requireSite(req, req.params.name, 'edit');
  if (!req.body?.enabled) await protect.checkSite(req.params.id, req.params.name, 'switched off');
  const file = nginx.siteFile(req.params.name);
  const link = path.join(nginx.ENABLED, path.basename(file));
  const cmd = req.body?.enabled ? `ln -sf ${q(file)} ${q(link)}` : `rm -f ${q(link)}`;
  await ssh.exec(req.params.id, cmd, { sudo: true, check: true });
  const result = await nginx.testAndReload(req.params.id);
  if (!result.ok) throw new HttpError(400, result.output);
  res.json({ ok: true });
});

// Test mode on (anyone who may edit the site) or off = make it live (owner only).
router.post('/sites/:name/test-mode', async (req, res) => {
  scope.requireSite(req, req.params.name, 'edit');
  const name = path.basename(nginx.siteFile(req.params.name));
  const on = Boolean(req.body?.on);
  if (on) await protect.checkSite(req.params.id, name, 'put in test mode');
  if (!on && !req.user.isOwner) throw new HttpError(403, 'Only the owner (super admin) can make a website live.');
  const token = await nginx.setTestMode(req.params.id, name, on);
  team.audit({ user: req.user.username, ip: req.ip, action: on ? `Put website ${name} in test mode` : `Made website ${name} live` });
  res.json({ testMode: on, previewToken: token });
});

router.delete('/sites/:name', async (req, res) => {
  scope.requireSite(req, req.params.name, 'all');
  await protect.checkSite(req.params.id, req.params.name, 'deleted');
  const name = path.basename(nginx.siteFile(req.params.name));
  // Not removed: moved to Recently deleted for 30 days (with its files if chosen), so it can be
  // restored with its settings, test mode and API folder.
  const meta = await trashBin.trash(req.params.id, name, { withFiles: Boolean(req.body?.deleteFiles), by: req.user.username });
  team.audit({ user: req.user.username, ip: req.ip, action: `Deleted website ${name}${meta.files ? ' and its files' : ''} (kept in Recently deleted for ${trashBin.KEEP_DAYS} days)` });
  res.json({ ok: true, trash: meta.id, keepDays: trashBin.KEEP_DAYS });
});

// ---------- Website backend (a Node.js app in the website's own folder, isolated) ----------
// Anyone who may change the website: no "Node apps" permission needed, because the backend runs
// as its own user without sudo and sees only this website's folder.

router.get('/sites/:name/backend', async (req, res) => {
  scope.requireSite(req, req.params.name, 'view');
  res.json(await backend.status(req.params.id, req.params.name));
});

router.post('/sites/:name/backend', async (req, res) => {
  scope.requireSite(req, req.params.name, 'edit');
  const b = req.body || {};
  const { cfg, steps } = await backend.plan(req.params.id, req.params.name, { startCmd: b.startCmd, port: b.port, folder: b.folder, path: b.path, install: b.install }, req.user.username);
  team.audit({ user: req.user.username, ip: req.ip, action: `Started the backend of ${cfg.site} (${cfg.startCmd}, port ${cfg.port}, ${cfg.path})` });
  res.json(jobs.create(req.params.id, `Backend for ${cfg.site}`, steps));
});

// A shell command in the website's folder, inside the backend's walls (its own user, no sudo).
router.post('/sites/:name/backend/run', async (req, res) => {
  scope.requireSite(req, req.params.name, 'edit');
  const command = String(req.body?.command || '');
  const r = await backend.runCommand(req.params.id, req.params.name, command, { folder: req.body?.folder, timeout: req.body?.timeout });
  team.audit({ user: req.user.username, ip: req.ip, action: `Ran a command in the website ${r.site} (exit ${r.exitCode}): ${command.slice(0, 200)}` });
  res.json(r);
});

router.get('/sites/:name/backend/logs', async (req, res) => {
  scope.requireSite(req, req.params.name, 'view');
  res.json({ logs: await backend.logs(req.params.id, req.params.name, req.query.lines) });
});

router.post('/sites/:name/backend/:action', async (req, res) => {
  scope.requireSite(req, req.params.name, 'edit');
  const r = await backend.action(req.params.id, req.params.name, req.params.action);
  team.audit({ user: req.user.username, ip: req.ip, action: `${{ start: 'Started', stop: 'Stopped', restart: 'Restarted' }[req.params.action]} the backend of ${r.site}` });
  res.json(r);
});

router.delete('/sites/:name/backend', async (req, res) => {
  scope.requireSite(req, req.params.name, 'edit');
  const cfg = await backend.remove(req.params.id, req.params.name);
  if (!cfg) throw new HttpError(404, 'This website has no backend');
  team.audit({ user: req.user.username, ip: req.ip, action: `Removed the backend of ${cfg.site} (the website serves its files again)` });
  res.json({ ok: true });
});

router.post('/sites/:name/ssl', async (req, res) => {
  scope.requireSite(req, req.params.name, 'edit');
  const file = nginx.siteFile(req.params.name);
  const email = String(req.body?.email || '').trim();
  if (!/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/.test(email)) throw new HttpError(400, "Enter a valid email (Let's Encrypt sends expiry notices to it)");
  const r = await ssh.exec(req.params.id, `grep -m1 -E '^\\s*server_name' ${q(file)} | sed -E 's/^\\s*server_name\\s+//; s/;.*//'`, { check: true });
  const domains = r.stdout.trim().split(/\s+/).filter((d) => d && d !== '_').map(nginx.validDomain);
  if (!domains.length) throw new HttpError(400, 'This site has no domain names');
  res.json(
    jobs.create(req.params.id, `SSL certificate for ${domains[0]}`, [
      {
        label: 'Checking certbot',
        cmd: 'command -v certbot >/dev/null || { apt-get update -y && apt-get install -y certbot python3-certbot-nginx; }',
        sudo: true,
      },
      {
        label: `Requesting certificate for ${domains.join(', ')} (the domain's DNS must already point to this server, and port 80/443 must be open in Azure)`,
        cmd: `certbot --nginx --non-interactive --agree-tos --redirect -m ${q(email)} ${domains.map((d) => `-d ${q(d)}`).join(' ')}`,
        sudo: true,
      },
    ]),
  );
});

module.exports = router;
