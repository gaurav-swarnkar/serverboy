// Website backends: a team member runs the Node.js backend that lives in their website's folder,
// without the "Node apps" permission (which is full server access).
//
// Each website's backend runs as its own system user (sbs-<hash>, no sudo, no login) in a hardened
// systemd service. It sees only its own website folder (/var/www/<site>); the other websites,
// Serverboy, certificates, backups and home folders are hidden from it. `npm install` runs the
// same way. Nginx then forwards the whole website, or one path of it (e.g. /api), to the backend.
//
//   /var/lib/serverboy-sites/<site>/backend.json   settings (root-owned)
//   /var/lib/serverboy-sites/<site>/start.sh       the start command (root-owned)
//   /var/lib/serverboy-sites/<site>/home/          the backend user's HOME (npm cache)
//   /etc/systemd/system/serverboy-site-<site>.service
const crypto = require('crypto');
const path = require('path');
const ssh = require('./ssh');
const nginx = require('./nginx');

const { q, HttpError } = ssh;
const BASE = '/var/lib/serverboy-sites';
const MARK = '# serverboy-backend';
const PORTS = [5000, 5999];
// Hidden from every backend (the "-" means: fine if it does not exist).
const HIDDEN = ['/var/lib/serverboy', '/opt/serverboy', '/etc/letsencrypt', '/var/backups', '/root', '/etc/nginx'];

function names(site) {
  const s = nginx.validDomain(site);
  return {
    site: s,
    unit: `serverboy-site-${s}.service`,
    user: `sbs-${crypto.createHash('sha1').update(s).digest('hex').slice(0, 10)}`,
    base: `${BASE}/${s}`,
    unitFile: `/etc/systemd/system/serverboy-site-${s}.service`,
  };
}

// The website's own folder (/var/www/<site>): the only place a backend may run from.
function siteHome(site, root) {
  const top = `/var/www/${site}`;
  if (!root || !(root === top || root.startsWith(`${top}/`))) {
    throw new HttpError(400, `A backend can only run from the website's own folder (${top}). This website's folder is ${root || 'not set (it forwards to an app already)'}.`);
  }
  return top;
}

function cleanFolder(root, folder) {
  const rel = String(folder || '').trim().replace(/^\/+|\/+$/g, '');
  if (rel && (!/^[A-Za-z0-9._\/-]{1,200}$/.test(rel) || rel.split('/').some((p) => p === '..' || p === '.'))) throw new HttpError(400, 'Folder must be a plain path inside the website folder, like "backend"');
  return rel ? path.posix.join(root, rel) : root;
}

function cleanPath(p) {
  const v = String(p || '/').trim() || '/';
  if (v === '/') return '/';
  const m = v.match(/^\/?([A-Za-z0-9._-]{1,60}(\/[A-Za-z0-9._-]{1,60}){0,3})\/?$/);
  if (!m || m[1].split('/').some((x) => /^\.+$/.test(x))) throw new HttpError(400, 'Path must be "/" (the whole website) or like "/api"');
  return `/${m[1]}/`;
}

function cleanCmd(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return '';
  if (c.length > 300 || /[\r\n\0]/.test(c)) throw new HttpError(400, 'The start command must be one line (like "npm start" or "node server.js")');
  return c;
}

// ---------- Nginx: forward the website (or one path) to the backend ----------

function proxyLines(ind, port) {
  return [
    `proxy_pass http://127.0.0.1:${port};`,
    'proxy_http_version 1.1;',
    'proxy_set_header Upgrade $http_upgrade;',
    'proxy_set_header Connection "upgrade";',
    'proxy_set_header Host $host;',
    'proxy_set_header X-Real-IP $remote_addr;',
    'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    'proxy_set_header X-Forwarded-Proto $scheme;',
    'proxy_read_timeout 300s;',
  ]
    .map((l) => `${ind}    ${l}`)
    .join('\n');
}

// Remove what a backend added: the original "location /" comes back, added paths go.
function unroute(conf) {
  return conf
    .replace(new RegExp(`^([ \\t]*)location / \\{ ${MARK} was:([A-Za-z0-9+/=]*)\\n[^{}]*\\}`, 'gm'), (all, ind, was) => `${ind}location / {${Buffer.from(was, 'base64').toString()}}`)
    .replace(new RegExp(`^[ \\t]*location \\S+ \\{ ${MARK}\\n[^{}]*\\}\\n?`, 'gm'), '');
}

// Forward "/" (every "location /" block: the http and, with HTTPS, the https one) or a path.
function route(conf, port, at) {
  const clean = unroute(conf);
  let n = 0;
  const next =
    at === '/'
      ? clean.replace(/^([ \t]*)location \/ \{([^{}]*)\}/gm, (all, ind, inner) => {
          n++;
          return `${ind}location / { ${MARK} was:${Buffer.from(inner).toString('base64')}\n${proxyLines(ind, port)}\n${ind}}`;
        })
      : clean.replace(/^([ \t]*)location \/ \{/gm, (all, ind) => {
          n++;
          return `${ind}location ${at} { ${MARK}\n${proxyLines(ind, port)}\n${ind}}\n${all}`;
        });
  if (!n) throw new HttpError(400, 'This website\'s Nginx settings have no "location /" block, so Serverboy cannot forward it. Ask the owner to look at its Config.');
  return next;
}

async function setRoute(serverId, site, port, at) {
  const file = nginx.siteFile(site);
  const conf = (await ssh.exec(serverId, `cat ${q(file)}`, { sudo: true, check: true })).stdout;
  const next = port ? route(conf, port, at) : unroute(conf);
  if (next === conf) return;
  await ssh.writeFile(serverId, file, next, { sudo: true });
  const r = await nginx.testAndReload(serverId);
  if (!r.ok) {
    await ssh.writeFile(serverId, file, conf, { sudo: true });
    await nginx.testAndReload(serverId);
    throw new HttpError(400, `Nginx refused to forward ${at || 'the website'} to the backend, so the website was left as it was:\n${r.output}`);
  }
}

// ---------- the service ----------

function hardening(n, home) {
  return [
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectControlGroups=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'CapabilityBoundingSet=',
    'AmbientCapabilities=',
    'ProtectKernelLogs=yes',
    'ProtectClock=yes',
    'ProtectHostname=yes',
    'ProtectProc=invisible',
    'RestrictNamespaces=yes',
    'RestrictRealtime=yes',
    'SystemCallArchitectures=native',
    'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK',
    'UMask=0007',
    'TemporaryFileSystem=/var/www:ro',
    `BindPaths=${home}`,
    `ReadWritePaths=${n.base}/home`,
    `InaccessiblePaths=${HIDDEN.map((p) => `-${p}`).join(' ')}`,
    'MemoryMax=1G',
    'TasksMax=512',
  ];
}

function unitText(n, cfg) {
  return `# Managed by Serverboy: the backend of ${n.site}. Change it in Websites → Backend.
[Unit]
Description=Serverboy website backend: ${n.site}
After=network.target mongod.service mysql.service mariadb.service

[Service]
Type=simple
User=${n.user}
Group=${n.user}
WorkingDirectory=${cfg.dir}
Environment=NODE_ENV=production
Environment=PORT=${cfg.port}
Environment=HOME=${n.base}/home
Environment=npm_config_cache=${n.base}/home/.npm
ExecStart=/bin/sh ${n.base}/start.sh
Restart=always
RestartSec=3
${hardening(n, cfg.home).join('\n')}

[Install]
WantedBy=multi-user.target
`;
}

const startScript = (n, cfg) => `#!/bin/sh
# Managed by Serverboy: how the backend of ${n.site} starts.
cd ${q(cfg.dir)} || exit 1
exec ${cfg.startCmd}
`;

// Run a command (npm install, or a developer's command) as the backend's user, with the same walls
// as the service: a one-off unit (a unit file skips settings an older systemd does not know;
// systemd-run would fail). Each run has its own unit, so two runs never collide.
async function asBackend(serverId, n, cfg, cmd, log, { what = 'installs the packages', minutes = 15 } = {}) {
  const id = crypto.randomBytes(4).toString('hex');
  const unit = n.unit.replace(/\.service$/, `-run-${id}.service`);
  const file = `/etc/systemd/system/${unit}`;
  const script = `${n.base}/run-${id}.sh`;
  await ssh.writeFile(serverId, script, `#!/bin/sh\ncd ${q(cfg.dir)} || exit 1\n${cmd}\n`, { sudo: true });
  await ssh.writeFile(
    serverId,
    file,
    `# Managed by Serverboy: ${what} of ${n.site}'s backend, then exits.
[Service]
Type=oneshot
User=${n.user}
Group=${n.user}
WorkingDirectory=${cfg.dir}
Environment=NODE_ENV=development
Environment=HOME=${n.base}/home
Environment=npm_config_cache=${n.base}/home/.npm
ExecStart=/bin/sh ${script}
TimeoutStartSec=${minutes}min
${hardening(n, cfg.home).join('\n')}
`,
    { sudo: true },
  );
  const env = [`HOME=${n.base}/home`, `npm_config_cache=${n.base}/home/.npm`, 'NODE_ENV=development'];
  let output = '';
  const r = await ssh.exec(
    serverId,
    `chmod 755 ${q(script)}
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload; since=$(date '+%Y-%m-%d %H:%M:%S'); systemctl start ${q(unit)} 2>&1; rc=$?
  journalctl -u ${q(unit)} --since "$since" -o cat --no-pager 2>/dev/null | tail -n 400
  rm -f ${q(file)} ${q(script)}; systemctl daemon-reload; exit $rc
else
  rm -f ${q(file)}; sudo -u ${n.user} env ${env.map(q).join(' ')} /bin/sh ${q(script)} 2>&1; rc=$?; rm -f ${q(script)}; exit $rc
fi`,
    {
      sudo: true,
      onData: (d) => {
        output += d;
        if (output.length > 200000) output = output.slice(-100000);
        log?.(d);
      },
      timeout: (minutes + 1) * 60 * 1000,
    },
  );
  return { code: r.code, output };
}

// The backend user and its folders (also for a command before any backend was set up).
const prepare = (n, dir) => `set -e
id ${n.user} >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir ${q(`${n.base}/home`)} --shell /usr/sbin/nologin ${n.user}
mkdir -p ${q(`${n.base}/home`)} && chmod 755 ${q(BASE)} ${q(n.base)} && chown ${n.user}:${n.user} ${q(`${n.base}/home`)} && chmod 700 ${q(`${n.base}/home`)}
# The backend may write in its folder (node_modules, uploads); files keep their owner.
chgrp -R ${n.user} ${q(dir)} && chmod -R g+rwX ${q(dir)} && find ${q(dir)} -type d -exec chmod g+s {} +
echo ok`;

async function readCfg(serverId, n) {
  const r = await ssh.exec(serverId, `cat ${q(`${n.base}/backend.json`)} 2>/dev/null`, { sudo: true });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

async function freePort(serverId) {
  const r = await ssh.exec(serverId, `ss -ltnH 2>/dev/null | awk '{print $4}' | sed 's/.*://'; cat ${q(BASE)}/*/backend.json 2>/dev/null | grep -o '"port": *[0-9]*' | grep -o '[0-9]*$'`, { sudo: true });
  const used = new Set(r.stdout.split(/\s+/).filter(Boolean).map(Number));
  for (let p = PORTS[0]; p <= PORTS[1]; p++) if (!used.has(p)) return p;
  throw new HttpError(409, 'No free port between 5000 and 5999');
}

async function siteOf(serverId, site) {
  const { sites } = await nginx.listSites(serverId);
  const s = sites.find((x) => x.name === site);
  if (!s) throw new HttpError(404, `No website ${site}`);
  if (s.serverboy) throw new HttpError(403, 'This website serves Serverboy itself.');
  return s;
}

// What Serverboy suggests for a folder: the start command and whether it has a package.json.
async function detect(serverId, dir) {
  const r = await ssh.exec(serverId, `cd ${q(dir)} 2>/dev/null || exit 0; [ -f package.json ] && cat package.json; echo; echo '\u001e'; ls -1 2>/dev/null | head -100`, { sudo: true });
  const [pkgText, files = ''] = r.stdout.split('\u001e');
  let pkg = null;
  try {
    pkg = JSON.parse(pkgText);
  } catch {
    /* no or broken package.json */
  }
  const list = files.split('\n').map((x) => x.trim()).filter(Boolean);
  const main = pkg?.main && list.includes(pkg.main) ? pkg.main : ['server.js', 'app.js', 'index.js', 'main.js'].find((f) => list.includes(f));
  const startCmd = pkg?.scripts?.start ? 'npm start' : main ? `node ${main}` : '';
  return { packageJson: Boolean(pkg), lockFile: list.includes('package-lock.json'), startCmd, files: list };
}

async function status(serverId, site) {
  const n = names(site);
  const s = await siteOf(serverId, n.site);
  const cfg = await readCfg(serverId, n);
  let home = null;
  try {
    home = siteHome(n.site, s.root);
  } catch {
    /* not a folder website */
  }
  const out = { site: n.site, possible: Boolean(home), folder: s.root || null, configured: Boolean(cfg), running: false, ...(cfg ? { port: cfg.port, startCmd: cfg.startCmd, dir: cfg.dir, path: cfg.path, updatedAt: cfg.updatedAt, by: cfg.by } : {}) };
  if (cfg) {
    const r = await ssh.exec(serverId, `systemctl is-active ${q(n.unit)} 2>/dev/null; ss -ltnH 2>/dev/null | awk '{print $4}' | grep -q ':${Number(cfg.port)}$' && echo LISTENING`, { sudo: true });
    out.state = r.stdout.split('\n')[0].trim() || 'unknown';
    out.running = out.state === 'active';
    out.listening = r.stdout.includes('LISTENING');
    out.address = `${s.ssl ? 'https' : 'http'}://${s.serverNames[0]}${cfg.path === '/' ? '/' : cfg.path}`;
  } else if (home) {
    out.suggested = await detect(serverId, s.root);
  }
  return out;
}

// Its real place (no symlink out of the website): Serverboy changes this folder's permissions as root.
async function realDir(serverId, home, asked) {
  const dir = (await ssh.exec(serverId, `realpath -e -- ${q(asked)} 2>/dev/null`, { sudo: true })).stdout.trim();
  if (!dir) throw new HttpError(400, `${asked} does not exist. Upload the files first.`);
  if (!(dir === home || dir.startsWith(`${home}/`))) throw new HttpError(400, `${asked} leads outside the website's folder (${home}). Not used.`);
  return dir;
}

// A developer's shell command (npm run build, node seed.js, ls…) in the website's folder, as the
// website's backend user inside the same walls as the backend: no sudo, only this website's folder.
async function runCommand(serverId, site, command, { folder = '', timeout = 120 } = {}) {
  const n = names(site);
  const s = await siteOf(serverId, n.site);
  const home = siteHome(n.site, s.root);
  const cmd = String(command || '').replace(/\r/g, '');
  if (!cmd.trim()) throw new HttpError(400, 'Give a command, like "ls -la" or "npm run build"');
  if (cmd.length > 4000 || cmd.includes('\0')) throw new HttpError(400, 'The command is too long');
  const dir = await realDir(serverId, home, cleanFolder(s.root, folder));
  await ssh.exec(serverId, prepare(n, dir), { sudo: true, check: true });
  const minutes = Math.min(Math.max(Math.ceil((Number(timeout) || 120) / 60), 1), 30);
  const r = await asBackend(serverId, n, { dir, home }, cmd, null, { what: 'a command', minutes });
  return { site: n.site, folder: dir, user: n.user, exitCode: r.code, output: r.output.slice(-60000) };
}

// Set up (or update) and start the backend; returns job steps.
async function plan(serverId, site, input = {}, by = '') {
  const n = names(site);
  const s = await siteOf(serverId, n.site);
  const home = siteHome(n.site, s.root);
  const old = await readCfg(serverId, n);
  const dir = await realDir(serverId, home, cleanFolder(s.root, input.folder ?? (old ? path.posix.relative(s.root, old.dir) : '')));
  const found = await detect(serverId, dir);
  const startCmd = cleanCmd(input.startCmd) || old?.startCmd || found.startCmd;
  if (!startCmd) throw new HttpError(400, `No start command: ${dir} has no package.json "start" script and no server.js / app.js / index.js. Give the start command, like "node src/server.js".`);
  const wanted = input.port ? Number(input.port) : null;
  if (wanted !== null && (!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535)) throw new HttpError(400, 'Port must be between 1024 and 65535');
  // Its own port stays (its old process is what listens there now).
  const port = wanted || old?.port || (await freePort(serverId));
  const at = cleanPath(input.path ?? old?.path ?? '/');
  const install = input.install !== false && found.packageJson;
  const cfg = { site: n.site, dir, home, port, startCmd, path: at, updatedAt: new Date().toISOString(), by };

  const steps = [
    {
      label: 'Checking Node.js',
      cmd: 'command -v node >/dev/null && command -v npm >/dev/null || { echo "Node.js is not installed on this server. Ask the owner to install it (App Store)."; exit 1; }; echo "node $(node --version), npm $(npm --version)"',
    },
    {
      label: `Preparing the backend user ${n.user} (no sudo, sees only ${home})`,
      sudo: true,
      cmd: prepare(n, dir),
    },
  ];
  if (install) {
    steps.push({
      label: found.lockFile ? 'Installing packages (npm ci)' : 'Installing packages (npm install)',
      fn: async (log) => {
        const r = await asBackend(serverId, n, cfg, found.lockFile ? 'exec npm ci --no-audit --no-fund' : 'exec npm install --no-audit --no-fund', log);
        if (r.code !== 0) throw new Error(`Installing the packages failed (exit code ${r.code}). See the lines above.`);
      },
    });
  }
  steps.push(
    {
      label: `Starting it on port ${port}: ${startCmd}`,
      fn: async (log) => {
        await ssh.writeFile(serverId, `${n.base}/start.sh`, startScript(n, cfg), { sudo: true });
        await ssh.writeFile(serverId, n.unitFile, unitText(n, cfg), { sudo: true });
        await ssh.writeFile(serverId, `${n.base}/backend.json`, JSON.stringify(cfg, null, 2), { sudo: true });
        await ssh.exec(serverId, `chmod 755 ${q(`${n.base}/start.sh`)} && chmod 644 ${q(`${n.base}/backend.json`)} ${q(n.unitFile)} && systemctl daemon-reload && systemctl enable ${q(n.unit)} >/dev/null 2>&1; systemctl restart ${q(n.unit)}`, { sudo: true, check: true });
        log('Started.\n');
      },
    },
    {
      label: `Waiting for it to answer on port ${port}`,
      fn: async (log) => {
        const r = await ssh.exec(serverId, `for i in $(seq 1 30); do ss -ltnH | awk '{print $4}' | grep -q ':${port}$' && { echo UP; exit 0; }; systemctl is-active --quiet ${q(n.unit)} || [ $i -lt 5 ] || break; sleep 1; done; echo DOWN`, { sudo: true, timeout: 60000 });
        if (r.stdout.includes('UP')) return log(`It answers on port ${port}.\n`);
        log(`It did not start listening on port ${port}. The last lines it printed:\n\n${await logs(serverId, n.site, 40)}\n`);
        throw new Error(`The backend did not listen on port ${port}. It must use the PORT environment variable (process.env.PORT), or set the port to the one it uses. The website was not changed.`);
      },
    },
    {
      label: at === '/' ? 'Sending the whole website to the backend (Nginx)' : `Sending ${at} to the backend (Nginx); the rest stays as files`,
      fn: async (log) => {
        await setRoute(serverId, n.site, port, at);
        log(`Done. ${s.ssl ? 'https' : 'http'}://${s.serverNames[0]}${at}\n`);
      },
    },
  );
  return { cfg, steps };
}

async function action(serverId, site, what) {
  const n = names(site);
  if (!(await readCfg(serverId, n))) throw new HttpError(404, `${n.site} has no backend yet. Start one first.`);
  if (!['start', 'stop', 'restart'].includes(what)) throw new HttpError(400, 'Action must be start, stop or restart');
  await ssh.exec(serverId, `systemctl ${what} ${q(n.unit)}`, { sudo: true, check: true });
  return status(serverId, n.site);
}

async function logs(serverId, site, lines = 200) {
  const n = names(site);
  const k = Math.min(Math.max(Number(lines) || 200, 10), 2000);
  const r = await ssh.exec(serverId, `if command -v journalctl >/dev/null && [ -d /run/systemd/system ]; then journalctl -u ${q(n.unit)} -n ${k} --no-pager -o short-iso; else tail -n ${k} ${q(`/var/log/${n.unit}.log`)} 2>/dev/null; fi`, { sudo: true });
  return r.stdout.trim() || '(nothing printed yet)';
}

// Stop and forget the backend. keepRoute: leave Nginx as it is (the website is being deleted).
async function remove(serverId, site, { keepRoute = false } = {}) {
  const n = names(site);
  const cfg = await readCfg(serverId, n);
  if (!cfg) return null;
  if (!keepRoute) await setRoute(serverId, n.site, null).catch(() => {});
  await ssh.exec(serverId, `systemctl disable --now ${q(n.unit)} >/dev/null 2>&1; rm -f ${q(n.unitFile)}; systemctl daemon-reload; rm -rf -- ${q(n.base)}; pkill -KILL -u ${n.user} 2>/dev/null; sleep 0.5; userdel ${n.user} >/dev/null 2>&1; true`, { sudo: true });
  return cfg;
}

module.exports = { BASE, names, status, plan, action, logs, remove, detect, runCommand, _route: route, _unroute: unroute, _cleanPath: cleanPath, _unitText: unitText, siteHome };
