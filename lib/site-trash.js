// Recently deleted websites: deleting a website moves it here for 30 days instead of removing it.
//
//   /var/backups/serverboy/deleted-sites/<site>--<YYYYMMDD-HHMMSS>/
//     site.conf        the Nginx settings (domains, HTTPS lines, API folder include…)
//     test-mode.conf   the test-mode snippet (preview link), if it was in test mode
//     api.conf         the API routes, for reference (they are written again on restore)
//     www/             the website files, when "also delete the files" was chosen
//     meta.json        who, when, enabled, where the files were, which API servers it had
//
// Restore puts everything back, writes the API routes again (from the API servers that still
// point to the website) and reloads Nginx; if Nginx refuses, nothing changes. HTTPS certificates
// stay in /etc/letsencrypt when a website is deleted, so the restored HTTPS lines work.
const ssh = require('./ssh');
const nginx = require('./nginx');

const { q, HttpError } = ssh;
const TRASH = '/var/backups/serverboy/deleted-sites';
const KEEP_DAYS = 30;
const ID_RE = /^[a-z0-9.-]{1,253}--\d{8}-\d{6}$/;
const TEST_DIR = '/etc/nginx/serverboy/test-mode';
const API_DIR = '/etc/nginx/serverboy/api';

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const sudo = (serverId, cmd) => ssh.exec(serverId, cmd, { sudo: true, check: true });

function checkId(id) {
  if (!ID_RE.test(String(id || ''))) throw new HttpError(400, 'Not a deleted website');
  return String(id);
}

// The web folder Serverboy may move with a website: only /var/www/<site>.
function ownFolder(name, root) {
  return root && (root === `/var/www/${name}` || root.startsWith(`/var/www/${name}/`)) ? `/var/www/${name}` : null;
}

async function siteInfo(serverId, name) {
  const { sites } = await nginx.listSites(serverId);
  return sites.find((s) => s.name === name) || null;
}

// Move a website into Recently deleted. withFiles: also move its folder (/var/www/<site>).
async function trash(serverId, name, { withFiles = false, by = '', apiServers = null } = {}) {
  const site = await siteInfo(serverId, name);
  if (!site) throw new HttpError(404, `No website ${name}`);
  if (!apiServers) {
    const mounts = require('./api-mounts');
    apiServers = mounts.plan(name, await mounts.servers(serverId).catch(() => [])).mounted.map((m) => m.name);
  }
  const id = `${name}--${stamp()}`;
  const dir = `${TRASH}/${id}`;
  const folder = withFiles ? ownFolder(name, site.root) : null;
  // Its backend stops with it (and starts again on restore). Nginx keeps forwarding in the bin copy.
  const backend = await require('./site-backend')
    .remove(serverId, name, { keepRoute: true })
    .catch(() => null);
  const meta = { id, name, deletedAt: new Date().toISOString(), by, enabled: site.enabled, serverNames: site.serverNames, root: site.root || null, proxy: site.proxy || null, ssl: site.ssl, testMode: site.testMode, files: Boolean(folder), folder, apiServers, backend };
  await sudo(serverId, `mkdir -p ${q(dir)} && chmod 700 ${q(TRASH)}`);
  await ssh.writeFile(serverId, `${dir}/meta.json`, JSON.stringify(meta, null, 2), { sudo: true });
  await sudo(
    serverId,
    [
      `mv ${q(nginx.siteFile(name))} ${q(`${dir}/site.conf`)}`,
      `rm -f ${q(`${nginx.ENABLED}/${name}`)}`,
      `if [ -f ${q(`${TEST_DIR}/${name}.conf`)} ]; then mv ${q(`${TEST_DIR}/${name}.conf`)} ${q(`${dir}/test-mode.conf`)}; fi`,
      `if [ -f ${q(`${API_DIR}/${name}.conf`)} ]; then cp ${q(`${API_DIR}/${name}.conf`)} ${q(`${dir}/api.conf`)}; fi`,
      folder ? `if [ -d ${q(folder)} ]; then mv ${q(folder)} ${q(`${dir}/www`)}; fi` : 'true',
    ].join(' && '),
  );
  await nginx.testAndReload(serverId);
  await prune(serverId);
  return meta;
}

// Forget deleted websites older than 30 days.
function prune(serverId) {
  return ssh.exec(serverId, `[ -d ${q(TRASH)} ] && find ${q(TRASH)} -mindepth 1 -maxdepth 1 -type d -mtime +${KEEP_DAYS} -exec rm -rf {} + ; true`, { sudo: true });
}

async function list(serverId) {
  const r = await ssh.exec(serverId, `[ -d ${q(TRASH)} ] || exit 0; for d in ${q(TRASH)}/*/; do [ -f "$d/meta.json" ] && { cat "$d/meta.json"; printf '\\n\\036\\n'; }; done`, { sudo: true });
  const out = [];
  for (const part of r.stdout.split('\u001e')) {
    try {
      const m = JSON.parse(part);
      if (ID_RE.test(m.id)) out.push({ ...m, keepUntil: new Date(Date.parse(m.deletedAt) + KEEP_DAYS * 86400e3).toISOString() });
    } catch {
      /* empty or broken entry */
    }
  }
  return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

async function readMeta(serverId, id) {
  const r = await ssh.exec(serverId, `cat ${q(`${TRASH}/${checkId(id)}/meta.json`)}`, { sudo: true });
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new HttpError(404, 'This deleted website is not there any more');
  }
}

// Put a deleted website back. replace: a website with the same name was created since; it goes to
// Recently deleted itself (so this can be undone too).
async function restore(serverId, id, { replace = false, by = '' } = {}) {
  const meta = await readMeta(serverId, id);
  const dir = `${TRASH}/${meta.id}`;
  const name = nginx.validDomain(meta.name);
  const current = await siteInfo(serverId, name);
  let replaced = null;
  if (current) {
    if (!replace) throw new HttpError(409, `A website called ${name} exists again (it was created after the delete). Restore with "replace": the current one goes to Recently deleted, so you can switch back.`);
    replaced = await trash(serverId, name, { withFiles: meta.files, by });
  }
  if (meta.files && meta.folder) {
    const exists = await ssh.exec(serverId, `[ -e ${q(meta.folder)} ] && echo YES`, { sudo: true });
    if (exists.stdout.includes('YES')) throw new HttpError(409, `${meta.folder} exists. Move it away first (File Manager), then restore.`);
  }
  const moves = [
    `mv ${q(`${dir}/site.conf`)} ${q(nginx.siteFile(name))}`,
    meta.enabled ? `ln -sfn ${q(nginx.siteFile(name))} ${q(`${nginx.ENABLED}/${name}`)}` : 'true',
    `if [ -f ${q(`${dir}/test-mode.conf`)} ]; then mkdir -p ${q(TEST_DIR)} && mv ${q(`${dir}/test-mode.conf`)} ${q(`${TEST_DIR}/${name}.conf`)}; fi`,
    meta.files && meta.folder ? `if [ -d ${q(`${dir}/www`)} ]; then mv ${q(`${dir}/www`)} ${q(meta.folder)}; fi` : 'true',
  ];
  await sudo(serverId, moves.join(' && '));
  const result = await nginx.testAndReload(serverId);
  if (!result.ok) {
    // Put it back in the bin as it was.
    await sudo(
      serverId,
      [
        `mv ${q(nginx.siteFile(name))} ${q(`${dir}/site.conf`)}`,
        `rm -f ${q(`${nginx.ENABLED}/${name}`)}`,
        `if [ -f ${q(`${TEST_DIR}/${name}.conf`)} ]; then mv ${q(`${TEST_DIR}/${name}.conf`)} ${q(`${dir}/test-mode.conf`)}; fi`,
        meta.files && meta.folder ? `if [ -d ${q(meta.folder)} ]; then mv ${q(meta.folder)} ${q(`${dir}/www`)}; fi` : 'true',
      ].join(' ; '),
    );
    await nginx.testAndReload(serverId);
    throw new HttpError(400, `Nginx refused the restored website, nothing was changed:\n${result.output}`);
  }
  // The API folder: written again from the API servers that point to this website.
  let apis = null;
  try {
    apis = await reconnectApis(serverId, name);
  } catch (err) {
    apis = { error: err.message };
  }
  await ssh.exec(serverId, `rm -rf -- ${q(dir)}`, { sudo: true });
  return { name, replaced: replaced?.id || null, apis, backend: meta.backend || null };
}

async function forget(serverId, id) {
  await sudo(serverId, `rm -rf -- ${q(`${TRASH}/${checkId(id)}`)}`);
}

// A website that API servers point to gets its API routes (again): after a restore, or when a
// deleted website is created again by hand.
async function reconnectApis(serverId, name) {
  const mounts = require('./api-mounts');
  const p = mounts.plan(name, await mounts.servers(serverId));
  if (!p.mounted.length) return null;
  const r = await mounts.sync(serverId, name);
  return { folder: r.folder, routes: r.routes, servers: p.mounted.map((m) => m.name) };
}

module.exports = { TRASH, KEEP_DAYS, trash, list, restore, forget, reconnectApis, ownFolder, _stamp: stamp, ID_RE };
