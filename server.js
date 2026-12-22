const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const store = require('./lib/store');
const auth = require('./lib/auth');
const terminal = require('./lib/terminal');
const team = require('./lib/team');
const { serverRouteRule, can } = require('./lib/permissions');
const version = require('./lib/version');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;

store.initAdminPassword();

const app = express();
app.disable('x-powered-by');
// TRUST_PROXY=1 (set by the installer, Nginx in front): trust one proxy hop. Express reads a
// string as an IP address, so numbers and true/false must be converted first; otherwise every
// visitor looks like 127.0.0.1 (one lockout would block everyone, logs show the wrong IP).
if (process.env.TRUST_PROXY) {
  const t = process.env.TRUST_PROXY.trim();
  app.set('trust proxy', /^\d+$/.test(t) ? Number(t) : t === 'true' ? true : t === 'false' ? false : t);
}

app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  // Behind HTTPS (Nginx + certbot), tell browsers to always use HTTPS for this address.
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  // Lets open browser tabs notice that Serverboy was updated (public/js/updates.js).
  res.setHeader('X-Serverboy-Build', version.build);
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'",
  );
  next();
});

// Webhooks (push-to-deploy) read the raw body to check signatures, so they come before the JSON parser.
app.use('/hooks', require('./routes/hooks'));
app.use(express.json({ limit: '20mb' }));
// MCP connector for AI assistants (/mcp) and its OAuth sign-in (/oauth/*, /.well-known/*).
app.use(require('./lib/mcp').router);

const vendor = (pkg) => path.dirname(require.resolve(`${pkg}/package.json`));
app.use('/vendor/xterm', express.static(vendor('@xterm/xterm')));
app.use('/vendor/xterm-addon-fit', express.static(vendor('@xterm/addon-fit')));
app.use('/vendor/swagger-ui', express.static(vendor('swagger-ui-dist')));
app.use('/vendor/qrcode', express.static(vendor('qrcode-generator')));
app.use('/vendor/inter', express.static(path.join(vendor('@fontsource-variable/inter'), 'files')));
// Always revalidate (cheap, ETag) so a refresh after an update never runs stale code.
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

app.use('/api', auth.router);

const api = express.Router();
api.use(auth.requireAuth);
api.use(auditLog);
// Which Serverboy version each person's browser runs (for "who still has to refresh").
const clients = new Map();
api.use((req, res, next) => {
  const b = req.get('x-serverboy-client');
  if (b && /^[0-9a-f]{12}$/.test(b)) clients.set(req.user.username, { username: req.user.username, name: req.user.name || req.user.username, build: b, at: Date.now() });
  next();
});
api.get('/updates', auth.requirePermission('owner'), async (req, res) => res.json(await version.updateInfo()));
api.get('/team/clients', auth.requirePermission('owner'), (req, res) => {
  const since = Date.now() - 24 * 3600 * 1000;
  res.json({ build: version.build, clients: [...clients.values()].filter((c) => c.at > since).sort((a, b) => b.at - a.at) });
});
const people = require('./routes/people');
api.get('/version', async (req, res) => {
  res.json({ version: version.version, build: version.build, startedAt: version.startedAt, changelog: version.changelog, announcement: store.getAnnouncement(), unread: await people.unreadCount(req.user) });
});
api.use(people);
api.use(require('./routes/ai'));
api.use(require('./routes/security'));
api.use(require('./routes/servers'));
api.use(require('./routes/team'));
api.use(require('./routes/serverboy-backup'));
api.use(require('./routes/alerts'));
require('./lib/monitor').start();
require('./lib/self-backup').startScheduler();

const perServer = express.Router({ mergeParams: true });
perServer.use((req, res, next) => {
  if (!store.getServer(req.params.id)) return res.status(404).json({ error: 'Server not found' });
  const { perm: needed, known } = serverRouteRule(req.method, req.path);
  // Not a team route: for team members it does not exist (not "only the owner"), so a mistyped
  // address (often by an AI) is not mistaken for a permission problem.
  if (!known && !req.user.isOwner) return res.status(404).json({ error: `There is no Serverboy endpoint ${req.method} /api/servers/<id>${req.path}. Check the address.` });
  if (!can(req.user, needed)) {
    // The most common mix-up: changing a website's Nginx settings when the pages were meant.
    const hint = /^\/sites\/[^/]+\/config$/.test(req.path)
      ? ' (Editing a website\'s Nginx settings is owner-only. To change its pages, change the files in its folder: File Manager, or write_website_file in the AI connector.)'
      : /^\/node-apps(\/|$)/.test(req.path) && can(req.user, 'sites')
        ? ' You do not need it: run a Node.js backend in a website\'s own folder with Websites → Backend (AI connector: website_backend, and website_command for npm / node commands). It is set up, started and logged there, without the owner.'
        : '';
    return res.status(403).json({ error: auth.deniedMessage(needed) + hint });
  }
  next();
});
perServer.use(require('./routes/system'));
perServer.use(require('./routes/health'));
perServer.use(require('./routes/storage'));
perServer.use(require('./routes/files'));
perServer.use(require('./routes/databases'));
perServer.use(require('./routes/dataapi'));
perServer.use(require('./routes/sites'));
perServer.use(require('./routes/nodeapps'));
perServer.use(require('./routes/projects'));
perServer.use(require('./routes/backups'));
perServer.use(require('./routes/dockerapps'));
require('./lib/backups').startScheduler();
api.use('/servers/:id', perServer);
app.use('/api', api);

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500 && !err.status) console.error(err);
  if (res.headersSent) return res.end();
  res.status(status).json({ error: err.message || 'Something went wrong' });
});

// Record every change (and every download) in the team activity log. Request bodies are never
// logged because they can contain passwords.
function auditLog(req, res, next) {
  const isDownload = /\/(files\/download|export)$|\/backups\/[^/]+\/download\//.test(req.path);
  // Team routes write their own, more readable entries ("Created user ravi").
  if ((req.method === 'GET' && !isDownload) || req.path.startsWith('/team')) return next();
  res.on('finish', () => {
    let path = req.originalUrl.split('?')[0];
    let serverName;
    const m = path.match(/^\/api\/servers\/([^/]+)/);
    if (m) {
      serverName = store.listServers().find((s) => s.id === m[1])?.name;
      path = path.replace(m[0], '') || '/';
    }
    team.audit({
      user: req.user.username,
      ip: req.ip,
      action: `${req.method} ${path.replace(/^\/api/, '')}`,
      target: req.query?.path ? String(req.query.path) : undefined,
      server: serverName,
      status: res.statusCode,
    });
  });
  next();
}

const server = http.createServer(app);
terminal.attach(server);

server.listen(PORT, HOST, () => {
  console.log(`Serverboy is running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    // List this machine's network addresses so phones on the same Wi-Fi know what to open.
    const lan = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => `http://${i.address}:${PORT}`);
    if (lan.length) console.log(`On your phone (same Wi-Fi), open: ${lan.join('  or  ')}`);
    console.log('Warning: listening on a network interface. Put it behind HTTPS (see README) before using it over the internet.');
  }
});
