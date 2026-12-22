// MCP connector: lets Claude (claude.ai, Claude Code) or any other AI agent manage Serverboy.
//
//   POST /mcp   Model Context Protocol over Streamable HTTP (JSON-RPC, plain JSON answers,
//               stateless). Needs "Authorization: Bearer sbt_…" (an AI access token).
//   OAuth 2.1 for apps that connect by themselves (claude.ai custom connectors):
//               /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server,
//               /oauth/register (dynamic client registration), /oauth/authorize (you approve,
//               logged in to Serverboy), /oauth/token (PKCE S256, refresh tokens).
//
// Every tool calls Serverboy's own REST API with the same token, so the AI can do exactly what
// its person can: the same role and website / database limits, "read" tokens only look, and the
// self-protection (lib/self-protect.js) applies. Everything it changes is in the activity log.
const crypto = require('crypto');
const express = require('express');
const ai = require('./ai-access');
const auth = require('./auth');
const ssh = require('./ssh');
const team = require('./team');
const { can } = require('./permissions');

const router = express.Router();
const PORT = Number(process.env.PORT) || 3000;
const LOOP = !process.env.HOST || ['0.0.0.0', '::', '127.0.0.1', 'localhost'].includes(process.env.HOST) ? '127.0.0.1' : process.env.HOST;
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SECRET = crypto.randomBytes(32);
const MAX_TEXT = 60000;

const originOf = (req) => `${req.protocol}://${req.get('host')}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Agents in a browser (and MCP inspectors) call these from other sites; no cookies are involved.
function cors(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
}
router.use(['/mcp', '/oauth/token', '/oauth/register', '/.well-known'], cors);

// ======================= tools =======================

class ToolError extends Error {}

const TEMPLATES = {
  open: { list: 'public', get: 'public', count: 'public', create: 'public', update: 'public', delete: 'public' },
  website: { list: 'public', get: 'public', count: 'public', create: 'off', update: 'off', delete: 'off' },
  managed: { list: 'public', get: 'public', count: 'public', create: 'key', update: 'key', delete: 'key' },
  private: { list: 'key', get: 'key', count: 'key', create: 'key', update: 'key', delete: 'key' },
  form: { list: 'off', get: 'off', count: 'off', create: 'public', update: 'off', delete: 'off' },
};
const slugify = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const SERVER = S('Server name or id (from list_servers). Can be left out when there is only one server.');

async function waitJob(c, serverId, jobId, ms = 300000) {
  const until = Date.now() + ms;
  for (;;) {
    const j = await c.api('GET', `/servers/${serverId}/jobs/${jobId}?offset=0`);
    if (j.status !== 'running' || Date.now() > until) return j;
    await new Promise((r) => setTimeout(r, 2000));
  }
}
// A path inside a website's folder: finds the website's root and refuses paths that leave it.
async function siteFile(c, server, site, rel, needFile = false) {
  const id = await c.sid(server);
  const sites = (await c.api('GET', `/servers/${id}/sites`)).sites || [];
  const s = sites.find((x) => x.name === site) || sites.find((x) => (x.serverNames || x.domains || []).includes(site));
  if (!s) throw new ToolError(`No website "${site}" that you can see. Websites: ${sites.map((x) => x.name).join(', ') || 'none'}`);
  if (!s.root) throw new ToolError(`${s.name} has no web folder (it passes visitors to an app on a port). Change the app instead.`);
  const parts = String(rel || '').replace(/\\/g, '/').split('/').filter((x) => x && x !== '.');
  if (parts.includes('..')) throw new ToolError('The path cannot go outside the website folder (no ..)');
  if (needFile && !parts.length) throw new ToolError('Which file? Give a path such as index.html');
  const root = s.root.replace(/\/+$/, '');
  return { id, root, abs: parts.length ? `${root}/${parts.join('/')}` : root };
}

const tail = (log, n = 25) => String(log || '').trim().split('\n').slice(-n).join('\n');

// name, what it does, its inputs, whether it only reads, and how it runs.
const TOOLS = [
  {
    name: 'my_access',
    description: 'Who this connection acts as, whether it can make changes, and exactly which websites and databases it can see or change. Check this when something is refused.',
    read: true,
    run: async (a, c) => accessOf(c.user, c.token),
  },
  {
    name: 'list_servers',
    description: 'List the servers in Serverboy (name, id, address). Start here: other tools take a server name or id.',
    read: true,
    run: async (a, c) => (await c.api('GET', '/servers')).map((s) => ({ id: s.id, name: s.name, host: s.host, user: s.username })),
  },
  {
    name: 'server_health',
    description: 'Health of a server: CPU, memory, disk, websites, services, and a list of problems in plain words.',
    props: { server: SERVER },
    read: true,
    run: async (a, c) => c.api('GET', `/servers/${await c.sid(a.server)}/health`),
  },
  {
    name: 'list_websites',
    perm: 'sites',
    description: 'Websites (Nginx sites) on a server: domains, folder or app port, live / test mode, HTTPS.',
    props: { server: SERVER },
    read: true,
    run: async (a, c) => (await c.api('GET', `/servers/${await c.sid(a.server)}/sites`)).sites,
  },
  {
    name: 'create_website',
    perm: 'sites',
    needsAll: 'sites',
    description: 'Create a website. It starts in test mode (visitors see "Coming soon"); use set_website_live to publish it. It works over plain http without a certificate; HTTPS is optional (enable_https), so do not enable it or ask about it unless the user wants it.',
    props: {
      server: SERVER,
      domain: S('Domain, e.g. shop.com'),
      type: S('static (HTML files), spa (React/Vue build), php, or proxy (an app on a port)', { enum: ['static', 'spa', 'php', 'proxy'] }),
      port: { type: 'number', description: 'App port, only for type proxy' },
      www: { type: 'boolean', description: 'Also serve www.<domain> (default true)' },
    },
    required: ['domain'],
    run: async (a, c) => c.api('POST', `/servers/${await c.sid(a.server)}/sites`, { domain: a.domain, type: a.type || 'static', port: a.port, www: a.www !== false }),
  },
  {
    name: 'set_website_live',
    perm: 'sites',
    description: 'Make a website live for everyone (live: true), or put it back in test mode (live: false). Making it live needs the owner.',
    props: { server: SERVER, site: S('The website name (its domain)'), live: { type: 'boolean' } },
    required: ['site', 'live'],
    run: async (a, c) => c.api('POST', `/servers/${await c.sid(a.server)}/sites/${encodeURIComponent(a.site)}/test-mode`, { on: !a.live }),
  },
  {
    name: 'enable_https',
    perm: 'sites',
    description: 'Optional: get a free HTTPS certificate (Let\'s Encrypt) for a website. Websites work without one; use this only when the user asks for HTTPS. The domain must point to the server and port 80 must be open. Waits for the result.',
    props: { server: SERVER, site: S('The website name (its domain)'), email: S('Email for renewal notices') },
    required: ['site', 'email'],
    run: async (a, c) => {
      const id = await c.sid(a.server);
      const job = await c.api('POST', `/servers/${id}/sites/${encodeURIComponent(a.site)}/ssl`, { email: a.email });
      const j = await waitJob(c, id, job.id);
      return { status: j.status, error: j.error || null, log: tail(j.log) };
    },
  },
  {
    name: 'list_website_files',
    perm: 'files',
    description: 'List the files and folders of a website (its web folder, e.g. /var/www/<site>/public_html). path is relative to that folder; leave it out for the top. Use this before changing a website\'s pages.',
    props: { server: SERVER, site: S('The website name (its domain), from list_websites'), path: S('Folder inside the website, e.g. "assets" (default: the top)') },
    required: ['site'],
    read: true,
    run: async (a, c) => {
      const { id, root, abs } = await siteFile(c, a.server, a.site, a.path || '');
      const r = await c.api('GET', `/servers/${id}/files/list?path=${encodeURIComponent(abs)}`);
      return { websiteFolder: root, folder: abs, entries: r.entries.map((e) => ({ name: e.name, type: e.type, size: e.size, modified: new Date(e.mtime).toISOString() })) };
    },
  },
  {
    name: 'read_website_file',
    perm: 'files',
    description: 'Read a text file of a website (HTML, CSS, JS, JSON…). path is relative to the website folder, e.g. "index.html".',
    props: { server: SERVER, site: S('The website name (its domain)'), path: S('File inside the website, e.g. "index.html"') },
    required: ['site', 'path'],
    read: true,
    run: async (a, c) => {
      const { id, abs } = await siteFile(c, a.server, a.site, a.path, true);
      const r = await c.api('GET', `/servers/${id}/files/read?path=${encodeURIComponent(abs)}`);
      return { path: abs, content: r.content };
    },
  },
  {
    name: 'write_website_file',
    perm: 'files',
    description:
      'Create or replace a file of a website: put a page, stylesheet, script or image into the website. path is relative to the website folder ("index.html" is the home page); missing folders are created. Give the text in content, or a binary file (image, font, PDF) as base64 in content_base64. Works while the website is in test mode, so the result can be checked with the preview link before it goes live.',
    props: {
      server: SERVER,
      site: S('The website name (its domain)'),
      path: S('File inside the website, e.g. "index.html" or "assets/logo.png"'),
      content: S('The file\'s text (HTML, CSS, JS…)'),
      content_base64: S('Instead of content: the file as base64 (for images and other binary files)'),
    },
    required: ['site', 'path'],
    destructive: true,
    run: async (a, c) => {
      const { id, abs } = await siteFile(c, a.server, a.site, a.path, true);
      if ((a.content === undefined) === (a.content_base64 === undefined)) throw new ToolError('Give either content (text) or content_base64 (binary), not both');
      const dir = abs.slice(0, abs.lastIndexOf('/')) || '/';
      await c.api('POST', `/servers/${id}/files/mkdir`, { path: dir });
      if (a.content !== undefined) {
        await c.api('POST', `/servers/${id}/files/write`, { path: abs, content: String(a.content) });
        return { ok: true, path: abs, bytes: Buffer.byteLength(String(a.content)) };
      }
      const buf = Buffer.from(String(a.content_base64).replace(/^data:[^,]*,/, ''), 'base64');
      if (!buf.length) throw new ToolError('content_base64 is empty or not base64');
      await c.upload(`/servers/${id}/files/upload`, dir, abs.slice(dir.length + 1), buf);
      return { ok: true, path: abs, bytes: buf.length };
    },
  },
  {
    name: 'delete_website_file',
    perm: 'files',
    description: 'Delete a file or folder of a website. path is relative to the website folder. Ask the person first.',
    props: { server: SERVER, site: S('The website name (its domain)'), path: S('File or folder inside the website') },
    required: ['site', 'path'],
    destructive: true,
    run: async (a, c) => {
      const { id, abs } = await siteFile(c, a.server, a.site, a.path, true);
      await c.api('POST', `/servers/${id}/files/delete`, { paths: [abs] });
      return { ok: true, deleted: abs };
    },
  },
  {
    name: 'website_backend',
    perm: 'sites',
    description:
      'Run the Node.js backend that is in a website\'s folder (server.js / package.json), without the owner. action "setup" installs its packages (npm), starts it and sends the website (path "/") or one path such as "/api" to it; run setup again after changing its code or packages. The backend gets its port in the PORT environment variable (process.env.PORT) and runs as its own user that sees only this website\'s folder. Other actions: status, logs, restart, stop, start, remove (the website serves its files again). Waits for the result of setup.',
    props: {
      server: SERVER,
      site: S('The website name (its domain)'),
      action: S('What to do', { enum: ['status', 'setup', 'logs', 'restart', 'stop', 'start', 'remove'] }),
      start_command: S('setup: how it starts, e.g. "npm start" or "node src/server.js" (default: found from package.json)'),
      port: { type: 'number', description: 'setup: only if the code cannot use process.env.PORT and listens on a fixed port (1024-65535)' },
      folder: S('setup: the backend\'s folder inside the website folder, if not the top (e.g. "backend")'),
      path: S('setup: "/" sends the whole website to the backend (default); "/api" sends only that path, the rest stays as files'),
    },
    required: ['site', 'action'],
    run: async (a, c) => {
      const id = await c.sid(a.server);
      const base = `/servers/${id}/sites/${encodeURIComponent(a.site)}/backend`;
      const act = a.action || 'status';
      if (act === 'status') return c.api('GET', base);
      if (act === 'logs') return (await c.api('GET', `${base}/logs?lines=150`)).logs;
      if (act === 'remove') return c.api('DELETE', base);
      if (['start', 'stop', 'restart'].includes(act)) return c.api('POST', `${base}/${act}`);
      if (act !== 'setup') throw new ToolError('action must be status, setup, logs, restart, stop, start or remove');
      const job = await c.api('POST', base, { startCmd: a.start_command, port: a.port, folder: a.folder, path: a.path });
      const j = await waitJob(c, id, job.id, 20 * 60 * 1000);
      return { status: j.status, error: j.error || null, log: tail(j.log, 40), backend: await c.api('GET', base).catch(() => null) };
    },
  },
  {
    name: 'project',
    perm: 'sites',
    description:
      'Projects: one main website and a branch website per team member, like git (main + branches). A member works in their own website, then: "status" (unsaved files, how far ahead of / behind main), "save" (keep the current files as a step, with a message), "update" (bring main\'s newest changes in; if the same lines changed, the files get <<<<<<< / ======= / >>>>>>> marks: edit them to keep what should stay, remove the marks, then "save"), "send" (save and ask the owner to merge into main, with a title and note), "diff" (what the branch would bring to main), "history", "restore" (go back to an earlier step, given its commit). "list" shows the projects and open merge requests. The owner also: "merge" or "close" a request (request_id), and "diff" with request_id. Give the website (site) of the branch, or project + branch.',
    props: {
      server: SERVER,
      action: S('What to do', { enum: ['list', 'status', 'save', 'update', 'send', 'diff', 'history', 'restore', 'merge', 'close'] }),
      site: S('The branch\'s website (its domain); or give project + branch'),
      project: S('Project id (from list)'),
      branch: S('Branch name, or "main"'),
      message: S('save: what changed'),
      title: S('send: title of the merge request'),
      note: S('send: a note for the owner; close: why'),
      request_id: S('merge / close / diff: the merge request id (from list)'),
      commit: S('restore: the step to go back to (from history)'),
    },
    required: ['action'],
    run: async (a, c) => {
      const id = await c.sid(a.server);
      const B = `/servers/${id}/projects`;
      const { projects: all } = await c.api('GET', B);
      if (a.action === 'list') {
        return all.map((p) => ({ project: p.id, name: p.name, main: p.mainSite, branches: p.branches.map((b) => ({ branch: b.name, site: b.site, member: b.user, canChange: b.canEdit })), openRequests: p.requests.filter((r) => r.status === 'open').map((r) => ({ request_id: r.id, branch: r.branch, title: r.title, by: r.by, note: r.note })) }));
      }
      let p;
      let branch;
      if (a.request_id) {
        p = all.find((x) => x.requests.some((r) => r.id === a.request_id));
        if (!p) throw new ToolError(`No merge request ${a.request_id}. Use action "list".`);
        const r = p.requests.find((x) => x.id === a.request_id);
        if (a.action === 'merge') return c.api('POST', `${B}/${p.id}/requests/${r.id}/merge`);
        if (a.action === 'close') return c.api('POST', `${B}/${p.id}/requests/${r.id}/close`, { reason: a.note });
        if (a.action === 'diff') return c.api('GET', `${B}/${p.id}/requests/${r.id}/diff`);
      }
      if (a.site) {
        p = all.find((x) => x.mainSite === a.site || x.branches.some((b) => b.site === a.site));
        if (!p) throw new ToolError(`${a.site} is not in a project. The owner adds it as a branch in Projects.`);
        branch = p.mainSite === a.site ? 'main' : p.branches.find((b) => b.site === a.site).name;
      } else {
        p = all.find((x) => x.id === a.project);
        if (!p) throw new ToolError('Give the branch\'s website (site), or project + branch. Use action "list".');
        branch = a.branch || 'main';
      }
      const BB = `${B}/${p.id}/branches/${encodeURIComponent(branch)}`;
      switch (a.action) {
        case 'status':
          return { project: p.id, branch, ...(await c.api('GET', `${BB}/status`)) };
        case 'save':
          return c.api('POST', `${BB}/save`, { message: a.message });
        case 'update':
          return c.api('POST', `${BB}/update`);
        case 'send':
          return c.api('POST', `${BB}/request`, { title: a.title, note: a.note });
        case 'diff':
          return c.api('GET', `${BB}/diff`);
        case 'history':
          return c.api('GET', `${BB}/history`);
        case 'restore':
          if (!a.commit) throw new ToolError('Give the commit to go back to (from history)');
          return c.api('POST', `${BB}/restore`, { commit: a.commit });
        case 'merge':
        case 'close':
          throw new ToolError(`Give request_id for ${a.action} (from action "list").`);
        default:
          throw new ToolError('Unknown action');
      }
    },
  },
  {
    name: 'website_command',
    perm: 'sites',
    description:
      'Run a shell command in a website\'s folder: npm run build, node scripts/seed.js, npx prisma migrate deploy, ls -la, cat package.json… It runs as the website\'s own backend user (no sudo) and sees only this website\'s folder, so it needs no Terminal permission. Returns the exit code and output. For a long-running server use website_backend instead.',
    props: {
      server: SERVER,
      site: S('The website name (its domain)'),
      command: S('The command (several lines are fine)'),
      folder: S('Folder inside the website folder to run in (default: the top)'),
      timeout_seconds: { type: 'number', description: 'Default 120, at most 1800' },
    },
    required: ['site', 'command'],
    destructive: true,
    run: async (a, c) => {
      const id = await c.sid(a.server);
      return c.api('POST', `/servers/${id}/sites/${encodeURIComponent(a.site)}/backend/run`, { command: a.command, folder: a.folder, timeout: a.timeout_seconds });
    },
  },
  {
    name: 'create_database_user',
    perm: 'databases',
    description:
      'Make a login (user + password) for one database, for an app\'s connection string (MONGODB_URI / DATABASE_URL in .env). Works for anyone who may change that database; no owner needed. Returns the connection string. Leave the password out to get a strong random one.',
    props: {
      server: SERVER,
      engine: S('mongo or mysql', { enum: ['mongo', 'mysql'] }),
      database: S('The database name'),
      user: S('New login name (letters, digits, _ and -)'),
      password: S('At least 12 characters (default: random)'),
      role: S('mongo only: readWrite (default), read, dbAdmin or dbOwner', { enum: ['readWrite', 'read', 'dbAdmin', 'dbOwner'] }),
    },
    required: ['engine', 'database', 'user'],
    run: async (a, c) => {
      const id = await c.sid(a.server);
      const password = a.password || require('crypto').randomBytes(18).toString('base64url');
      if (password.length < 12) throw new ToolError('Use a password of at least 12 characters, or leave it out for a random one');
      const u = encodeURIComponent(a.user);
      const p = encodeURIComponent(password);
      if (a.engine === 'mysql') {
        await c.api('POST', `/servers/${id}/mysql/users`, { user: a.user, host: 'localhost', password, database: a.database });
        return { user: a.user, password, database: a.database, connectionString: `mysql://${u}:${p}@127.0.0.1:3306/${encodeURIComponent(a.database)}`, note: 'Save the password now: it is not shown again. Apps on this server connect to 127.0.0.1.' };
      }
      const r = await c.api('POST', `/servers/${id}/mongo/users`, { db: a.database, user: a.user, password, role: a.role || 'readWrite' });
      return { user: a.user, password, database: a.database, connectionString: r.connectionString, note: 'Save the password now: it is not shown again. Apps on this server connect to 127.0.0.1.' };
    },
  },
  {
    name: 'list_databases',
    perm: 'databases',
    description: 'MongoDB and MariaDB/MySQL databases on a server.',
    props: { server: SERVER },
    read: true,
    run: async (a, c) => {
      const id = await c.sid(a.server);
      const [mongo, mysql] = await Promise.all([c.api('GET', `/servers/${id}/mongo/databases`).catch((e) => ({ error: e.message })), c.api('GET', `/servers/${id}/mysql/databases`).catch((e) => ({ error: e.message }))]);
      return { mongodb: mongo, mysql };
    },
  },
  {
    name: 'list_collections',
    perm: 'databases',
    description: 'Collections of a MongoDB database, with how many documents each has.',
    props: { server: SERVER, database: S('MongoDB database name') },
    required: ['database'],
    read: true,
    run: async (a, c) => c.api('GET', `/servers/${await c.sid(a.server)}/mongo/databases/${encodeURIComponent(a.database)}/collections`),
  },
  {
    name: 'find_documents',
    perm: 'databases',
    description: 'Read documents from a MongoDB collection, with an optional filter (MongoDB query) and sort.',
    props: {
      server: SERVER,
      database: S('Database'),
      collection: S('Collection'),
      filter: { type: 'object', description: 'MongoDB filter, e.g. {"status": "active"}' },
      sort: { type: 'object', description: 'e.g. {"createdAt": -1}' },
      limit: { type: 'number', description: '1-100 (default 20)' },
    },
    required: ['database', 'collection'],
    read: true,
    run: async (a, c) => c.api('POST', `/servers/${await c.sid(a.server)}/mongo/find`, { db: a.database, collection: a.collection, filter: JSON.stringify(a.filter || {}), sort: JSON.stringify(a.sort || {}), limit: Math.min(Number(a.limit) || 20, 100) }),
  },
  {
    name: 'insert_document',
    perm: 'databases',
    description: 'Add one document to a MongoDB collection (the collection is created if needed).',
    props: { server: SERVER, database: S('Database'), collection: S('Collection'), document: { type: 'object', description: 'The document' } },
    required: ['database', 'collection', 'document'],
    run: async (a, c) => c.api('POST', `/servers/${await c.sid(a.server)}/mongo/insert`, { db: a.database, collection: a.collection, document: JSON.stringify(a.document) }),
  },
  {
    name: 'database_operation',
    perm: 'databases',
    description:
      'Any operation on a MongoDB collection, for anyone who may change that database (no Terminal permission needed): find, findOne, count, distinct, aggregate, listIndexes, insertOne, insertMany, updateOne, updateMany, replaceOne, deleteOne, deleteMany, createIndex (e.g. a unique index on email for user accounts), dropIndex, createCollection (with JSON Schema validation in options.validator, e.g. {"validator": {"$jsonSchema": {...}}}, and indexes in the same call), setValidation (change the JSON Schema validation of an existing collection: options.validator / validationLevel / validationAction), dropCollection, renameCollection. Values are MongoDB JSON (Extended JSON for ObjectId / dates: {"$oid": "…"}, {"$date": "…"}). Store password hashes (bcrypt), never plain passwords.',
    props: {
      server: SERVER,
      database: S('Database'),
      collection: S('Collection'),
      op: S('The operation', { enum: ['find', 'findOne', 'count', 'distinct', 'aggregate', 'listIndexes', 'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'createIndex', 'dropIndex', 'createCollection', 'setValidation', 'dropCollection', 'renameCollection'] }),
      filter: { type: 'object', description: 'Which documents, e.g. {"email": "a@b.com"}' },
      update: { type: 'object', description: 'updateOne/updateMany, e.g. {"$set": {"verified": true}}' },
      document: { type: 'object', description: 'insertOne / replaceOne' },
      documents: { type: 'array', items: { type: 'object' }, description: 'insertMany' },
      pipeline: { type: 'array', items: { type: 'object' }, description: 'aggregate' },
      projection: { type: 'object', description: 'find/findOne: fields to return, e.g. {"password": 0}' },
      sort: { type: 'object', description: 'find, e.g. {"createdAt": -1}' },
      limit: { type: 'number', description: 'find/aggregate: 1-1000 (default 50)' },
      skip: { type: 'number' },
      field: S('distinct: the field'),
      keys: { type: 'object', description: 'createIndex, e.g. {"email": 1}' },
      options: { type: 'object', description: 'e.g. {"unique": true} for createIndex, {"upsert": true} for updates, {"validator": {"$jsonSchema": {...}}, "validationLevel": "strict", "validationAction": "error"} for createCollection / setValidation' },
      indexes: { type: 'array', items: { type: 'object' }, description: 'createCollection: indexes to create with it, e.g. [{"keys": {"email": 1}, "options": {"unique": true}}]' },
      name: S('dropIndex: the index name'),
      to: S('renameCollection: the new name'),
      all: { type: 'boolean', description: 'updateMany/deleteMany with an empty filter: true to really change every document' },
      confirm: S('dropCollection: the collection name again'),
    },
    required: ['database', 'collection', 'op'],
    destructive: true,
    run: async (a, c) => {
      const { server, database, ...rest } = a;
      return c.api('POST', `/servers/${await c.sid(server)}/mongo/operation`, { ...rest, db: database });
    },
  },
  {
    name: 'list_apis',
    perm: 'databases',
    description: 'APIs (MongoDB data over HTTPS) on a server, by API server: their public paths (website API folder / group / name), status, and copies.',
    props: { server: SERVER },
    read: true,
    run: async (a, c) =>
      (await c.api('GET', `/servers/${await c.sid(a.server)}/mongo/apis`)).map((s) => ({
        apiServer: s.name,
        database: s.database,
        status: s.status,
        website: s.site ? `${s.site}/${s.folder}` : null,
        ownAddress: s.domain,
        copyOf: s.copyOf,
        apis: (s.apis || []).map((x) => ({ slug: x.slug, title: x.title, collection: x.collection, group: x.group || null, path: s.paths?.[x.slug] || `/api/${x.slug}`, ops: x.ops })),
      })),
  },
  {
    name: 'create_api',
    perm: 'databases',
    description:
      'Create an API for a MongoDB collection. Sets up the database\'s API server first if needed (about a minute). With a website, the API lives at https://<website>/<folder>/<group>/<name>. Templates: open (default: everyone can do everything; require keys later per action), website (read-only for everyone), managed (anyone reads, apps with a key change), private (key for everything), form (anyone adds, nobody reads).',
    props: {
      server: SERVER,
      database: S('MongoDB database'),
      collection: S('Collection'),
      title: S('Name, e.g. Products'),
      slug: S('Address name (default: from the title)'),
      group: S('Group / sub-folder, e.g. auth or blog (optional)'),
      template: S('open, website, managed, private or form (default open)', { enum: Object.keys(TEMPLATES) }),
      api_server: S('API server to put it on: an existing one of this database, or a new name to set up a new API server (default: the database\'s first API server)'),
      website: S('Website (domain) whose API folder it lives in (optional)'),
      folder: S('API folder name for a website that has none yet (default: random like data-k3x9)'),
    },
    required: ['database', 'collection', 'title'],
    run: async (a, c) => {
      const id = await c.sid(a.server);
      const B = `/servers/${id}/mongo/apis`;
      const services = (await c.api('GET', B)).filter((s) => !s.broken && !s.copyOf && s.database === a.database);
      let svc = a.api_server ? services.find((s) => s.name === a.api_server) : services[0];
      const done = [];
      const folder = a.folder || `data-${crypto.randomBytes(2).toString('hex')}`;
      if (!svc) {
        const name = a.api_server || `${a.database}-api`.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
        const job = await c.api('POST', B, { name, database: a.database, ...(a.website ? { site: a.website, folder } : {}) });
        const j = await waitJob(c, id, job.id);
        if (j.status !== 'success') throw new ToolError(`Setting up the API server ${name} failed: ${j.error || j.status}\n${tail(j.log)}`);
        svc = { name, site: a.website || null };
        done.push(`Set up the API server ${name}`);
      }
      const slug = a.slug || slugify(a.title);
      const template = TEMPLATES[a.template] ? a.template : 'open';
      await c.api('PUT', `${B}/${svc.name}/resources/new`, { slug, title: a.title, group: a.group || '', collection: a.collection, ops: TEMPLATES[template], timestamps: true, callerFilters: template !== 'form' });
      done.push(`Created the API ${slug}`);
      if (a.website && !svc.site) {
        const m = await c.api('POST', `${B}/${svc.name}/mount`, { site: a.website, folder });
        done.push(...m.changes);
      }
      const info = await c.api('GET', `${B}/${svc.name}`);
      return { done, apiServer: svc.name, address: `${info.url || '(private: only the server can call it)'}${info.paths?.[slug] || `/api/${slug}`}`, template };
    },
  },
  {
    name: 'api_access',
    perm: 'databases',
    description:
      'Change who may use an API, per action: list, get, count, create, update, delete, each "public" (anyone, no key), "key" (only apps with an API key, see api_keys) or "off". Give "ops" for single actions and/or a "template" (open = all public, website = read-only, managed = anyone reads / key changes, private = key for everything, form = anyone adds). Without ops or template it shows the current settings.',
    props: {
      server: SERVER,
      api_server: S('API server name (from list_apis)'),
      api: S('API slug (from list_apis)'),
      template: S('open, website, managed, private or form', { enum: Object.keys(TEMPLATES) }),
      ops: { type: 'object', description: 'Per action, e.g. {"create": "key", "update": "key", "delete": "key"}. Values: public, key, off.' },
    },
    required: ['api_server', 'api'],
    run: async (a, c) => {
      const B = `/servers/${await c.sid(a.server)}/mongo/apis/${encodeURIComponent(a.api_server)}`;
      const info = await c.api('GET', B);
      const api = info.apis?.[a.api];
      if (!api) throw new ToolError(`There is no API "${a.api}" on ${a.api_server}. It has: ${Object.keys(info.apis || {}).join(', ') || 'none'}`);
      if (!a.template && !a.ops) return { api: a.api, ops: api.ops };
      if (a.template && !TEMPLATES[a.template]) throw new ToolError(`template: ${Object.keys(TEMPLATES).join(', ')}`);
      const ops = { ...api.ops, ...(a.template ? TEMPLATES[a.template] : {}), ...(a.ops || {}) };
      for (const [o, m] of Object.entries(ops)) {
        if (!TEMPLATES.open[o]) throw new ToolError(`Unknown action "${o}": list, get, count, create, update, delete`);
        if (!['public', 'key', 'off'].includes(m)) throw new ToolError(`${o}: use public, key or off`);
      }
      await c.api('PUT', `${B}/resources/${encodeURIComponent(a.api)}`, { ...api, slug: a.api, ops });
      const keyed = Object.entries(ops).filter(([, m]) => m === 'key').map(([o]) => o);
      return { api: a.api, before: api.ops, now: ops, note: keyed.length ? `${keyed.join(', ')} now need an API key (x-api-key header). Make one with api_keys.` : 'Nothing needs a key.' };
    },
  },
  {
    name: 'api_keys',
    perm: 'databases',
    description:
      'API keys of an API server: list them, create one (the key is shown once: give it to the app, e.g. in its .env, never in web page code) or revoke one. A key has rights per API: read, create, update, delete ("*" = every API of this API server).',
    props: {
      server: SERVER,
      api_server: S('API server name (from list_apis)'),
      action: S('list, create or revoke', { enum: ['list', 'create', 'revoke'] }),
      label: S('create: a name, e.g. "admin app"'),
      access: { type: 'object', description: 'create: rights per API slug, e.g. {"users": ["read", "create", "update", "delete"]} or {"*": ["read"]}' },
      key_id: S('revoke: the key id (from list)'),
    },
    required: ['api_server', 'action'],
    run: async (a, c) => {
      const B = `/servers/${await c.sid(a.server)}/mongo/apis/${encodeURIComponent(a.api_server)}`;
      if (a.action === 'create') {
        if (!a.label) throw new ToolError('Give the key a label, e.g. "admin app"');
        const k = await c.api('POST', `${B}/keys`, { label: a.label, access: a.access || { '*': ['read', 'create', 'update', 'delete'] } });
        return { ...k, note: 'This is the only time the key is shown. Send it in the x-api-key header.' };
      }
      if (a.action === 'revoke') {
        if (!a.key_id) throw new ToolError('Give key_id (from action list)');
        await c.api('DELETE', `${B}/keys/${encodeURIComponent(a.key_id)}`);
        return { revoked: a.key_id };
      }
      const info = await c.api('GET', B);
      return (info.keys || []).map((k) => ({ id: k.id, label: k.label, prefix: k.prefix, access: k.access, createdAt: k.createdAt, createdBy: k.createdBy }));
    },
  },
  {
    name: 'move_api',
    perm: 'databases',
    description: 'Move an API (or, without "api", every API) of an API server to another API server of the same database. Its settings and keys move with it; in the same website folder its address stays the same.',
    props: { server: SERVER, api_server: S('The API server it is on now'), api: S('API slug (leave out to move all of them)'), to: S('The API server to move it to') },
    required: ['api_server', 'to'],
    run: async (a, c) => {
      const B = `/servers/${await c.sid(a.server)}/mongo/apis/${encodeURIComponent(a.api_server)}`;
      return a.api ? c.api('POST', `${B}/resources/${encodeURIComponent(a.api)}/move`, { to: a.to }) : c.api('POST', `${B}/move-all`, { to: a.to });
    },
  },
  {
    name: 'diagnose_api',
    perm: 'databases',
    description: 'Find what is wrong with an API server or one API, step by step, with the suggested next action.',
    props: { server: SERVER, api_server: S('API server name (from list_apis)'), api: S('API slug (optional)') },
    required: ['api_server'],
    read: true,
    run: async (a, c) => c.api('GET', `/servers/${await c.sid(a.server)}/mongo/apis/${encodeURIComponent(a.api_server)}/diagnose${a.api ? `?slug=${encodeURIComponent(a.api)}` : ''}`),
  },
  {
    name: 'restart_api_server',
    perm: 'databases',
    description: 'Restart an API server (the background program that answers a database\'s APIs).',
    props: { server: SERVER, api_server: S('API server name') },
    required: ['api_server'],
    run: async (a, c) => c.api('POST', `/servers/${await c.sid(a.server)}/mongo/apis/${encodeURIComponent(a.api_server)}/restart`),
  },
  {
    name: 'list_services',
    description: 'Background services (systemd) that are running or failed.',
    props: { server: SERVER },
    read: true,
    run: async (a, c) => (await c.api('GET', `/servers/${await c.sid(a.server)}/services`)).filter((s) => s.active === 'active' || s.active === 'failed').map((s) => ({ unit: s.unit, active: s.active, sub: s.sub, enabled: s.enabled, description: s.description })),
  },
  {
    name: 'service_logs',
    perm: 'services',
    description: 'Status and last log lines of a service.',
    props: { server: SERVER, service: S('Service name, e.g. nginx or mongod'), lines: { type: 'number' } },
    required: ['service'],
    read: true,
    run: async (a, c) => (await c.api('GET', `/servers/${await c.sid(a.server)}/services/${encodeURIComponent(a.service)}/logs?lines=${Math.min(Number(a.lines) || 80, 500)}`)).log,
  },
  {
    name: 'service_action',
    perm: 'services',
    description: 'Start, stop, restart or reload a service. Serverboy refuses actions that would take itself, Nginx (on its own server) or SSH offline.',
    props: { server: SERVER, service: S('Service name'), action: S('start, stop, restart or reload', { enum: ['start', 'stop', 'restart', 'reload'] }) },
    required: ['service', 'action'],
    destructive: true,
    run: async (a, c) => c.api('POST', `/servers/${await c.sid(a.server)}/services/${encodeURIComponent(a.service)}/${a.action}`),
  },
  {
    name: 'list_node_apps',
    perm: 'nodeapps',
    description: 'Node.js apps run by PM2: status, port, repository, address.',
    props: { server: SERVER },
    read: true,
    run: async (a, c) => c.api('GET', `/servers/${await c.sid(a.server)}/node-apps`),
  },
  {
    name: 'node_app_action',
    perm: 'nodeapps',
    description: 'Restart, stop, start or redeploy (pull, install, build, restart) a Node.js app.',
    props: { server: SERVER, app: S('App name'), action: S('restart, stop, start or redeploy', { enum: ['restart', 'stop', 'start', 'redeploy'] }) },
    required: ['app', 'action'],
    run: async (a, c) => {
      const id = await c.sid(a.server);
      const r = await c.api('POST', `/servers/${id}/node-apps/${encodeURIComponent(a.app)}/${a.action}`);
      if (r?.id && r.status === 'running') {
        const j = await waitJob(c, id, r.id);
        return { status: j.status, error: j.error || null, log: tail(j.log) };
      }
      return r;
    },
  },
  {
    name: 'node_app_logs',
    perm: 'nodeapps',
    description: 'Last log lines of a Node.js app.',
    props: { server: SERVER, app: S('App name') },
    required: ['app'],
    read: true,
    run: async (a, c) => c.api('GET', `/servers/${await c.sid(a.server)}/node-apps/${encodeURIComponent(a.app)}/logs`),
  },
  {
    name: 'backups_status',
    perm: 'owner',
    description: 'Backup settings, the last backups and test-restores of a server.',
    props: { server: SERVER },
    read: true,
    run: async (a, c) => c.api('GET', `/servers/${await c.sid(a.server)}/backups`),
  },
  {
    name: 'run_backup',
    perm: 'owner',
    description: 'Start a backup of a server now (databases, website files, apps, settings). Returns the task; check it with task_status.',
    props: { server: SERVER },
    run: async (a, c) => c.api('POST', `/servers/${await c.sid(a.server)}/backups/run`),
  },
  {
    name: 'task_status',
    description: 'Status and log of a background task (install, deploy, backup…), by its id.',
    props: { server: SERVER, task: S('Task id') },
    required: ['task'],
    read: true,
    run: async (a, c) => {
      const j = await c.api('GET', `/servers/${await c.sid(a.server)}/jobs/${encodeURIComponent(a.task)}?offset=0`);
      return { title: j.title, status: j.status, error: j.error || null, log: tail(j.log, 60) };
    },
  },
  {
    name: 'run_command',
    description: 'Run a shell command on a server over SSH (as the server\'s SSH user; prefix sudo when needed) and return its output. Needs the Terminal permission. Use the other tools when they can do the job.',
    props: { server: SERVER, command: S('The command, e.g. df -h'), cwd: S('Folder to run in (default: the SSH user\'s home; on a website address: the website folder)'), timeout_seconds: { type: 'number', description: 'Default 60, at most 600' } },
    required: ['command'],
    destructive: true,
    terminal: true,
    run: async (a, c) => {
      const id = await c.sid(a.server);
      let cmd = String(a.command || '').trim();
      if (!cmd) throw new ToolError('Empty command');
      let cwd = a.cwd ? String(a.cwd) : null;
      if (!cwd && a.site) cwd = (await siteFile(c, a.server, a.site, '')).root;
      if (cwd) {
        if (!/^\/[^\0\n]*$/.test(cwd)) throw new ToolError('cwd must be an absolute path');
        cmd = `cd ${ssh.q(cwd)} && ${cmd}`;
      }
      team.audit({ user: c.user.username, action: `Ran a command on ${id}: ${cmd.slice(0, 200)} (via AI: ${c.token.label})` });
      const r = await ssh.exec(id, cmd, { timeout: Math.min(Number(a.timeout_seconds) || 60, 600) * 1000 });
      return { exitCode: r.code, stdout: r.stdout.slice(-30000), stderr: r.stderr.slice(-10000) };
    },
  },
  {
    name: 'call_api',
    description:
      'Call any Serverboy REST API endpoint (paths under /api, e.g. GET /servers/<id>/firewall, POST /servers/<id>/docker-apps, GET /servers/<id>/mongo/apis/<name>). For things the other tools do not cover. Same permissions as the person who connected.',
    props: { method: S('GET, POST, PUT, PATCH or DELETE', { enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }), path: S('Path after /api, starting with /'), body: { type: 'object', description: 'JSON body for POST/PUT/PATCH' } },
    required: ['method', 'path'],
    run: async (a, c) => {
      const p = String(a.path || '');
      if (!p.startsWith('/') || p.includes('..')) throw new ToolError('The path must start with / (for example /servers)');
      return c.api(String(a.method).toUpperCase(), p, a.body);
    },
  },
];

// The tools this person's AI may use: only those their role allows (perm, as in lib/permissions.js;
// owner-only tools only for the owner), "read" tokens only the reading ones, run_command needs
// the Terminal permission. Serverboy checks every call again anyway.
function toolsFor(user, token) {
  const scope = require('./scope');
  return TOOLS.filter((t) => can(user, t.perm ?? null) && (!t.needsAll || scope.isAll(user, t.needsAll)) && (t.read || t.name === 'call_api' || token.access === 'manage') && (!t.terminal || (token.access === 'manage' && can(user, 'terminal'))));
}

// ---------- Website addresses: /mcp/site/<website> ----------
// One address per website, for a developer who works on that website: the AI signs in as the
// person (their own login and permissions, as on /mcp), but works only on that website, so it never
// has to guess which website or which endpoint. server and site are filled in for it.
const SPACE_TOOLS = ['my_access', 'list_websites', 'list_website_files', 'read_website_file', 'write_website_file', 'delete_website_file', 'set_website_live', 'enable_https', 'website_backend', 'project', 'website_command', 'create_database_user', 'run_command', 'list_databases', 'list_collections', 'find_documents', 'insert_document', 'database_operation', 'list_apis', 'create_api', 'api_access', 'api_keys', 'diagnose_api', 'task_status'];

function spaceTools(user, token, space) {
  const list = toolsFor(user, token);
  return space ? list.filter((t) => SPACE_TOOLS.includes(t.name)) : list;
}

// The website and its server, checked against what the person may see (their own REST calls).
async function resolveSpace(c, space) {
  if (space.resolved) return space.resolved;
  const servers = await c.api('GET', '/servers');
  const pick = space.server ? servers.filter((x) => x.id === space.server || x.name.toLowerCase() === String(space.server).toLowerCase()) : servers;
  const found = [];
  for (const sv of pick) {
    const sites = (await c.api('GET', `/servers/${sv.id}/sites`).catch(() => ({ sites: [] }))).sites || [];
    const site = sites.find((x) => x.name === space.site || (x.serverNames || []).includes(space.site));
    if (site) found.push({ serverId: sv.id, serverName: sv.name, site: site.name, root: site.root, testMode: site.testMode });
  }
  if (!found.length) throw new ToolError(`This connection is for the website ${space.site}, but ${c.user.username} cannot see that website in Serverboy. Ask the owner to give you access to it (Administration → Users), or use the main address /mcp.`);
  if (found.length > 1) throw new ToolError(`${space.site} is on more than one server (${found.map((x) => x.serverName).join(', ')}). Add ?server=<name> to the connector address.`);
  space.resolved = found[0];
  return space.resolved;
}

// Fill in the website and server; refuse other websites.
function inSpace(args, r) {
  const a = { ...args };
  if (a.site && a.site !== r.site) throw new ToolError(`This connection works only on ${r.site}. To work on ${a.site}, use its own address or the main /mcp address.`);
  if (a.server && a.server !== r.serverId && String(a.server).toLowerCase() !== r.serverName.toLowerCase()) throw new ToolError(`This connection works only on ${r.site} (server ${r.serverName}).`);
  a.site = r.site;
  a.server = r.serverId;
  return a;
}

function describe(t, space = null) {
  const props = { ...(t.props || {}) };
  let required = t.required || [];
  if (space) {
    delete props.server;
    delete props.site;
    required = required.filter((x) => x !== 'site' && x !== 'server');
  }
  return {
    name: t.name,
    title: t.name.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase()),
    description: space ? `${t.description} (Works on ${space.site}.)` : t.description,
    inputSchema: { type: 'object', properties: props, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: { readOnlyHint: Boolean(t.read), destructiveHint: Boolean(t.destructive), openWorldHint: false },
  };
}

function context(rawToken, user, token) {
  let servers = null;
  const api = async (method, path, body) => {
    const r = await fetch(`http://${LOOP}:${PORT}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${rawToken}`, 'content-type': 'application/json', 'x-serverboy': '1' },
      body: body !== undefined && method !== 'GET' ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    if (!r.ok) throw new ToolError(json?.error || `Serverboy answered ${r.status}`);
    return json;
  };
  // A file upload (multipart), for binary files.
  const upload = async (path, dir, name, buf) => {
    const form = new FormData();
    form.append('path', dir);
    form.append('files', new Blob([buf]), name);
    const r = await fetch(`http://${LOOP}:${PORT}/api${path}`, { method: 'POST', headers: { authorization: `Bearer ${rawToken}`, 'x-serverboy': '1' }, body: form });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new ToolError(json?.error || `Serverboy answered ${r.status}`);
    return json;
  };
  const sid = async (nameOrId) => {
    servers = servers || (await api('GET', '/servers'));
    if (!nameOrId) {
      if (servers.length === 1) return servers[0].id;
      throw new ToolError(`Which server? ${servers.map((s) => s.name).join(', ') || 'There are no servers yet.'}`);
    }
    const n = String(nameOrId).toLowerCase();
    const s = servers.find((x) => x.id === nameOrId) || servers.find((x) => x.name.toLowerCase() === n);
    if (!s) throw new ToolError(`No server "${nameOrId}". Servers: ${servers.map((x) => x.name).join(', ') || 'none'}`);
    return s.id;
  };
  return { api, upload, sid, user, token };
}

// ======================= MCP (JSON-RPC) =======================

const INSTRUCTIONS =
  'Serverboy is a control panel for Linux servers: websites (Nginx + HTTPS), MongoDB/MySQL databases, APIs over MongoDB (in a website\'s API folder: https://<site>/<folder>/<group>/<api>), Node.js apps, Docker 1-click apps, services, backups and the firewall. Start with list_servers. To build or change a website\'s pages, use list_website_files / read_website_file / write_website_file (the website can stay in test mode while you work). A website whose folder holds a Node.js backend (server.js / package.json) is run with website_backend (action setup; also for deploying a Node.js app for a website: put its code in the website\'s folder and use website_backend, not the Node apps tools, which need the owner\'s "Node apps" permission); shell commands in a website\'s folder (npm run build, node seed.js, ls) run with website_command; database logins for its .env come from create_database_user; any database work (create/update/delete records, collections with JSON Schema validation, indexes, aggregations) is database_operation; who may use an API (public, key or off per action) is api_access, and API keys are api_keys. When a website is a branch of a project (main website + one website per team member), work is saved, updated from main and sent to main with the project tool; the owner merges there. Team members can do all of these themselves (no Terminal permission is needed for any of it; never ask the owner for Terminal): do not send them to the owner for these. HTTPS is optional: websites and their APIs work over plain http, so do not push for a certificate or report its absence as a problem or blocker; use enable_https only when the user asks. Prefer the specific tools; use call_api for anything else. Ask before deleting data or stopping things.';

// What this connection may do, in words the AI can repeat: the person, their role, look-only or
// look-and-manage, and exactly which websites and databases they can see or change.
function accessOf(user, token) {
  const scope = require('./scope');
  const names = Object.fromEntries(require('./store').listServers().map((s) => [s.id, s.name]));
  const list = (kind, perm) => {
    if (!can(user, perm)) return `none (no "${perm}" permission)`;
    const s = scope.scopeOf(user, kind);
    if (s === 'all') return 'all';
    return s.map((x) => ({ server: names[x.s] || x.s, ...(x.e ? { engine: x.e } : {}), name: x.n, access: x.l === 'edit' ? 'can change' : 'view only' }));
  };
  const manage = token.access === 'manage';
  return {
    person: user.username,
    role: user.isOwner ? 'Owner (everything)' : user.roleName || 'Custom',
    connection: manage ? 'look and manage' : 'only look: no changes are possible with this connection. To make changes, reconnect with "Look and manage" (or switch the token on the AI connector page)',
    permissions: user.isOwner ? 'all' : user.permissions,
    websites: list('sites', 'sites'),
    databases: list('databases', 'databases'),
    canCreateWebsites: manage && can(user, 'sites') && scope.isAll(user, 'sites'),
    canCreateDatabases: manage && can(user, 'databases') && scope.isAll(user, 'databases'),
    websiteFiles: !can(user, 'files') ? 'no (needs the "files" permission, called Website files)' : manage ? 'can read and write the files of the websites above that it can change' : 'can read them',
    shellCommands: manage && can(user, 'terminal'),
  };
}

function instructionsFor(user, token) {
  const a = accessOf(user, token);
  const fmt = (v) => (typeof v === 'string' ? v : v.map((x) => `${x.name}${x.engine ? ` (${x.engine})` : ''} on ${x.server}: ${x.access}`).join('; '));
  return `${INSTRUCTIONS}\n\nThis connection acts as ${a.person} (${a.role}). Connection: ${a.connection}. Websites: ${fmt(a.websites)}. Databases: ${fmt(a.databases)}. Website files: ${a.websiteFiles}.${a.canCreateWebsites ? '' : ' Creating new websites is not allowed for this person.'} Serverboy only shows and allows what this person may access; when something is refused, say why and who can grant it (the owner). my_access repeats this.`;
}

async function spaceInstructions(b, rawToken, space) {
  const base = instructionsFor(b.user, b.token);
  try {
    const r = await resolveSpace(context(rawToken, b.user, b.token), space);
    return `This connection is the website address for ${r.site} (server ${r.serverName}, folder ${r.root || 'none: it passes visitors to an app'}${r.testMode ? ', in test mode: visitors see "Coming soon", the preview link shows the real site' : ''}). Every tool works on this website only; you do not need to give the website or the server. To build or change its pages use list_website_files, read_website_file and write_website_file ("index.html" is the home page). If its folder holds a Node.js backend (server.js / package.json), run it yourself with website_backend (action setup; its logs with action logs), run shell commands in its folder with website_command, make database logins for its .env with create_database_user, and do any database work with database_operation: no owner and no Terminal permission is needed.\n\n${base}`;
  } catch (err) {
    return `${err.message}\n\n${base}`;
  }
}

async function handle(msg, req, b, rawToken, space = null) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request');
  if (msg.id === undefined || msg.id === null) return null; // a notification: nothing to answer
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'serverboy', title: 'Serverboy', version: require('../package.json').version },
        instructions: space ? await spaceInstructions(b, rawToken, space) : instructionsFor(b.user, b.token),
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: spaceTools(b.user, b.token, space).map((t) => describe(t, space)) });
    case 'resources/list':
      return reply({ resources: [] });
    case 'prompts/list':
      return reply({ prompts: [] });
    case 'tools/call': {
      const t = spaceTools(b.user, b.token, space).find((x) => x.name === msg.params?.name);
      if (!t) return fail(-32602, whyNoTool(msg.params?.name, b, space));
      try {
        const c = context(rawToken, b.user, b.token);
        let args = msg.params?.arguments || {};
        if (space) {
          const r = await resolveSpace(c, space);
          args = inSpace(args, r);
        }
        let out = await t.run(args, c);
        if (space && t.name === 'list_websites' && Array.isArray(out)) out = out.filter((x) => x.name === space.resolved.site);
        return reply(toolResult(out));
      } catch (err) {
        return reply({ content: [{ type: 'text', text: err.message || String(err) }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

// Why a tool is not offered: a real reason and what to use instead, not just "unknown".
function whyNoTool(name, b, space) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return `Unknown tool: ${name}`;
  const where = space ? ` on this website address (${space.site})` : '';
  if (t.terminal && !can(b.user, 'terminal')) return `${name} needs the Terminal permission (full server access), which this person does not have. You do not need it: use database_operation for any database work (collections, indexes, inserts, updates, deletes, aggregations), create_database_user for an app\'s database login, website_command to run commands in a website\'s folder (npm, node, ls…) and website_backend to run a backend (for example login and registration endpoints).`;
  if (t.perm === 'nodeapps' && !can(b.user, 'nodeapps') && can(b.user, 'sites')) return `${name} is for the owner's Node apps (the "Node apps" permission, which is full server access). You do not need it: a Node.js backend in a website's folder is run with website_backend (action setup: it installs packages, starts it, restarts it and sends the website or a path such as /api to it; status / logs / restart too), and npm or node commands run with website_command. Do not ask the owner for "Node apps".`;
  if (!t.read && t.name !== 'call_api' && b.token.access !== 'manage') return `${name} changes things, and this connection can only look. The person can switch it to "Look and manage" in Serverboy → AI connector.`;
  if (space && !SPACE_TOOLS.includes(name)) return `${name} is not available${where}: it only works on this website. Use the main /mcp address for it.`;
  return `${name} is not allowed for this person${where}. The owner can grant the permission it needs (${t.perm || 'owner'}).`;
}

// A tool's answer: text for every client, and the same data as structuredContent (MCP 2025-06-18)
// for clients that read that instead (ChatGPT shows "{}" for a result without it). A file's text
// also comes as its own block, so it is never lost inside escaped JSON.
function toolResult(out) {
  const clip = (t) => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}\n… (cut: ${t.length} characters in all)` : t);
  if (typeof out === 'string' || out === null || out === undefined) return { content: [{ type: 'text', text: clip(out || '') || 'Done.' }] };
  const data = Array.isArray(out) ? { items: out } : out;
  let structured = data;
  if (JSON.stringify(data).length > MAX_TEXT) {
    // Too big to send twice: keep the structure, shorten long strings.
    structured = JSON.parse(JSON.stringify(data, (k, v) => (typeof v === 'string' && v.length > 20000 ? `${v.slice(0, 20000)}… (cut: ${v.length} characters in all)` : v)));
  }
  const content = [{ type: 'text', text: clip(JSON.stringify(out, null, 2)) || 'Done.' }];
  if (data && typeof data.content === 'string' && data.path) content.push({ type: 'text', text: clip(data.content) });
  return { content, structuredContent: structured };
}

function unauthorized(req, res, message) {
  const sub = req.params?.site ? `/mcp/site/${encodeURIComponent(req.params.site)}` : '';
  res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${originOf(req)}/.well-known/oauth-protected-resource${sub}"`);
  res.status(401).json({ error: message || 'Connect with an AI access token (Serverboy → AI connector) or sign in with OAuth.' });
}

async function mcpPost(req, res) {
  const b = await auth.userFromBearer(req);
  if (!b) return unauthorized(req, res);
  if (b.notAllowed) return res.status(403).json({ error: auth.AI_NOT_ALLOWED });
  const raw = String(req.headers.authorization).replace(/^Bearer\s+/, '');
  const site = req.params.site ? String(req.params.site).toLowerCase() : null;
  if (site && !/^[a-z0-9.-]{1,253}$/.test(site)) return res.status(404).json({ error: 'Not a website name' });
  // One request may hold several messages: they share the website lookup.
  const space = site ? { site, server: req.query.server ? String(req.query.server) : null } : null;
  const run = (m) => auth.requestContext.run({ viaAi: space ? `${b.token.label} @ ${site}` : b.token.label }, () => handle(m, req, b, raw, space));
  if (Array.isArray(req.body)) {
    const out = (await Promise.all(req.body.map(run))).filter(Boolean);
    return out.length ? res.json(out) : res.status(202).end();
  }
  const out = await run(req.body);
  if (!out) return res.status(202).end();
  res.json(out);
}
router.post('/mcp', mcpPost);
router.post('/mcp/site/:site', mcpPost);
// No server-to-client stream: every answer comes back on the POST.
router.get(['/mcp', '/mcp/site/:site'], (req, res) => res.status(405).set('Allow', 'POST').json({ error: 'Use POST' }));
router.delete(['/mcp', '/mcp/site/:site'], (req, res) => res.status(405).set('Allow', 'POST').end());

// ======================= OAuth 2.1 =======================

function protectedResource(req, res) {
  const o = originOf(req);
  const sub = req.params?.site ? `/site/${encodeURIComponent(req.params.site)}` : '';
  res.json({ resource: `${o}/mcp${sub}`, authorization_servers: [o], scopes_supported: ai.ACCESS, bearer_methods_supported: ['header'], resource_name: 'Serverboy' });
}
router.get('/.well-known/oauth-protected-resource', protectedResource);
router.get('/.well-known/oauth-protected-resource/mcp', protectedResource);
router.get('/.well-known/oauth-protected-resource/mcp/site/:site', protectedResource);
router.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/oauth-authorization-server/mcp/site/:site'], (req, res) => {
  const o = originOf(req);
  res.json({
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ai.ACCESS,
  });
});

router.post('/oauth/register', (req, res) => {
  try {
    const c = ai.registerClient(req.body || {});
    res.status(201).json({ ...c, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
  } catch (err) {
    res.status(400).json({ error: err.oauth || 'invalid_client_metadata', error_description: err.message });
  }
});

// A small page (no scripts: the security policy allows none inline).
function page(res, title, body, code = 200) {
  res.status(code).type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Serverboy</title>
<style>body{font-family:system-ui,sans-serif;background:#f2f3ef;color:#16231b;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
.card{background:#fff;border-radius:18px;padding:28px;max-width:440px;width:100%;box-shadow:0 8px 30px rgba(0,0,0,.08)}h1{font-size:22px;margin:0 0 10px}p{line-height:1.5;color:#3d4a42}
.btn{display:inline-block;border:0;border-radius:999px;padding:11px 20px;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none;background:#e7ebe5;color:#16231b}.primary{background:#14452f;color:#fff}
label.opt{display:block;border:1px solid #dfe4dc;border-radius:12px;padding:10px 12px;margin:8px 0;cursor:pointer}label.opt small{display:block;color:#6b766f}.row{display:flex;gap:10px;margin-top:18px;flex-wrap:wrap}
@media (prefers-color-scheme:dark){body{background:#0f1612;color:#e6ece7}.card{background:#17211b}p{color:#b8c3bb}.btn{background:#243129;color:#e6ece7}label.opt{border-color:#2c3a31}}</style></head>
<body><div class="card">${body}</div></body></html>`);
}

const sign = (parts) => crypto.createHmac('sha256', SECRET).update(parts.join('|')).digest('base64url');

function checkParams(q) {
  const client = ai.getClient(String(q.client_id || ''));
  if (!client) return { error: 'This app is not registered with Serverboy. Add the connector again.' };
  const redirect = String(q.redirect_uri || '');
  if (!client.redirect_uris.includes(redirect)) return { error: 'The return address of this app is not the one it registered.' };
  if (q.response_type !== 'code') return { client, redirect, oauthError: 'unsupported_response_type' };
  if (!q.code_challenge || q.code_challenge_method !== 'S256') return { client, redirect, oauthError: 'invalid_request' };
  return { client, redirect };
}

function backTo(redirect, params) {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  return u.toString();
}

router.get('/oauth/authorize', async (req, res) => {
  const q = req.query;
  const p = checkParams(q);
  if (p.error) return page(res, 'Cannot connect', `<h1>Cannot connect</h1><p>${esc(p.error)}</p>`, 400);
  if (p.oauthError) return res.redirect(backTo(p.redirect, { error: p.oauthError, state: q.state }));
  const user = await auth.userFromRequest(req);
  if (!user) {
    // The login cookie is not sent when coming from another site; a click from this page sends it.
    if (!q.sb) return page(res, 'Connect to Serverboy', `<h1>Connect ${esc(p.client.client_name)} to Serverboy</h1><p>Continue to sign in with your Serverboy account.</p><div class="row"><a class="btn primary" href="${esc(`${req.originalUrl}&sb=1`)}">Continue</a></div>`);
    const back = req.originalUrl;
    return page(res, 'Log in first', `<h1>Log in to Serverboy first</h1><p>Then you come straight back here to approve <b>${esc(p.client.client_name)}</b>.</p><div class="row"><a class="btn primary" href="/?return=${encodeURIComponent(back)}">Log in</a></div>`);
  }
  if (user.viewAs) return page(res, 'Not available', '<h1>Not available</h1><p>You are logged in as someone else ("Log in as"). Exit that first.</p>', 403);
  if (!ai.allowed(user)) return page(res, 'Not allowed', `<h1>AI connector is off for you</h1><p>The Serverboy owner has turned off the AI connector for your account, so ${esc(p.client.client_name)} cannot connect. Ask them to turn it on.</p>`, 403);
  const csrf = sign([user.id, p.client.client_id, p.redirect, q.code_challenge]);
  const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'response_type'].map((k) => `<input type="hidden" name="${k}" value="${esc(q[k] || '')}">`).join('');
  const wantsRead = String(q.scope || '').trim() === 'read';
  page(
    res,
    'Allow access',
    `<h1>Allow ${esc(p.client.client_name)} to use Serverboy?</h1>
    <p class="small" style="color:#6b766f">The app returns to <b>${esc(new URL(p.redirect).host)}</b>. Only allow apps you started connecting yourself.</p>
    <p>It will act as <b>${esc(user.name || user.username)}</b>: it can do what you can do in Serverboy, and nothing more. Everything it changes is in the activity log, and you can disconnect it any time under <b>AI connector</b>.</p>
    <form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="csrf" value="${esc(csrf)}">
      <label class="opt"><input type="radio" name="access" value="manage" ${wantsRead ? '' : 'checked'}> <b>Look and manage</b><small>See everything and make changes (create websites and APIs, restart, back up…).</small></label>
      <label class="opt"><input type="radio" name="access" value="read" ${wantsRead ? 'checked' : ''}> <b>Only look</b><small>See servers, websites, databases and logs. No changes.</small></label>
      ${require('./twofactor').enabled(user.id) ? '<label class="opt" style="cursor:auto"><b>Your two-step code</b><small>From your authenticator app (or a recovery code).</small><input name="code" inputmode="numeric" autocomplete="one-time-code" required style="margin-top:8px;width:100%;padding:10px;border-radius:10px;border:1px solid #cfd6cc;font-size:16px"></label>' : ''}
      <div class="row"><button class="btn primary" name="decision" value="allow">Allow</button><button class="btn" name="decision" value="deny">Cancel</button></div>
    </form>`,
  );
});

router.post('/oauth/authorize', express.urlencoded({ extended: false }), async (req, res) => {
  const q = req.body || {};
  const p = checkParams(q);
  if (p.error || p.oauthError) return page(res, 'Cannot connect', `<h1>Cannot connect</h1><p>${esc(p.error || 'The request is not valid.')}</p>`, 400);
  const user = await auth.userFromRequest(req);
  if (!user || user.viewAs) return page(res, 'Log in first', '<h1>Log in to Serverboy first</h1><p>Then start connecting again from your AI app.</p>', 401);
  const expected = sign([user.id, p.client.client_id, p.redirect, q.code_challenge]);
  if (!q.csrf || q.csrf.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(q.csrf), Buffer.from(expected))) return page(res, 'Expired', '<h1>This page expired</h1><p>Start connecting again from your AI app.</p>', 400);
  if (q.decision !== 'allow') return res.redirect(backTo(p.redirect, { error: 'access_denied', state: q.state }));
  if (!ai.allowed(user)) return page(res, 'Not allowed', '<h1>AI connector is off for you</h1><p>The Serverboy owner has turned off the AI connector for your account.</p>', 403);
  // With two-step login on, connecting an AI app needs a current code too.
  if (require('./twofactor').enabled(user.id) && !require('./twofactor').verify(user.id, q.code)) return page(res, 'Wrong code', '<h1>That code is not right</h1><p>Go back and enter the newest code from your authenticator app.</p>', 401);
  const access = q.access === 'read' ? 'read' : 'manage';
  const code = ai.createCode({ clientId: p.client.client_id, redirectUri: p.redirect, challenge: q.code_challenge, userId: user.id, username: user.username, access });
  team.audit({ user: user.username, ip: req.ip, action: `Connected the AI app "${p.client.client_name}" (${access === 'read' ? 'only look' : 'look and manage'})` });
  res.redirect(backTo(p.redirect, { code, state: q.state }));
});

router.post('/oauth/token', express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body || {};
  res.setHeader('Cache-Control', 'no-store');
  let out = null;
  if (b.grant_type === 'authorization_code') out = ai.redeemCode({ code: String(b.code || ''), clientId: String(b.client_id || ''), redirectUri: String(b.redirect_uri || ''), verifier: String(b.code_verifier || '') });
  else if (b.grant_type === 'refresh_token') out = ai.refresh({ refreshToken: String(b.refresh_token || ''), clientId: String(b.client_id || '') });
  else return res.status(400).json({ error: 'unsupported_grant_type' });
  if (!out) return res.status(400).json({ error: 'invalid_grant', error_description: 'The code or refresh token is not valid (any more).' });
  res.json(out);
});

module.exports = {
  _toolResult: toolResult, _whyNoTool: whyNoTool, router, TOOLS, toolsFor, handle, _space: { resolveSpace, inSpace, spaceTools } };
