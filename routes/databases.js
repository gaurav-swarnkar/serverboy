// MariaDB/MySQL and MongoDB management, run on the server through the mysql / mongosh CLIs.
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const ssh = require('../lib/ssh');
const store = require('../lib/store');
const jobs = require('../lib/jobs');
const { mongosh, mongoshCommand } = require('../lib/mongosh');
const { parseImport, ParseError } = require('../lib/import-parse');
const scope = require('../lib/scope');

const { q, HttpError } = ssh;
const protect = require('../lib/db-protect');
const router = express.Router({ mergeParams: true });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 * 1024 } });

// MongoDB operations on one database for anyone who may use it (POST /mongo/operation).
const MONGO_READ_OPS = ['find', 'findOne', 'count', 'distinct', 'aggregate', 'listIndexes'];
const MONGO_WRITE_OPS = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'createIndex', 'dropIndex', 'createCollection', 'setValidation', 'dropCollection', 'renameCollection'];

// Which database each route touches, and the access level it needs (see lib/scope.js).
// 'all' = only for users who may use every database.
const DB_RULES = [
  ['POST', /^\/mysql\/databases$/, () => ['mysql', null, 'all']],
  ['DELETE', /^\/mysql\/databases\/([^/]+)$/, () => ['mysql', null, 'all']],
  ['GET', /^\/mysql\/databases\/([^/]+)\/(tables|export)(\/.*)?$/, (m) => ['mysql', m[1], 'view']],
  ['POST', /^\/mysql\/databases\/([^/]+)\/import$/, (m) => ['mysql', m[1], 'edit']],
  // A new login for a database they may change: also for team members limited to some databases.
  ['POST', /^\/mysql\/users$/, (m, b) => (b.database ? ['mysql', b.database, 'edit'] : ['mysql', null, 'all'])],
  ['*', /^\/mysql\/(users|query)$/, () => ['mysql', null, 'all']],
  ['DELETE', /^\/mongo\/databases\/([^/]+)$/, () => ['mongo', null, 'all']],
  ['POST', /^\/mongo\/databases\/([^/]+)\/import(\/prepare)?$/, (m) => ['mongo', m[1], 'edit']],
  ['GET', /^\/mongo\/databases\/([^/]+)\/collections\/[^/]+\/export$/, (m) => ['mongo', m[1], 'view']],
  ['GET', /^\/mongo\/databases\/([^/]+)\/collections$/, (m) => ['mongo', m[1], 'view']],
  ['*', /^\/mongo\/databases\/([^/]+)\/collections(\/[^/]+)?$/, (m) => ['mongo', m[1], 'edit']],
  ['POST', /^\/mongo\/find$/, (m, b) => ['mongo', b.db, 'view']],
  ['POST', /^\/mongo\/(insert|update|delete)$/, (m, b) => ['mongo', b.db, 'edit']],
  // Any operation on one database: reading needs view, everything else edit (see MONGO_OPS).
  ['POST', /^\/mongo\/operation$/, (m, b) => ['mongo', b.db, MONGO_READ_OPS.includes(b.op) ? 'view' : 'edit']],
  ['*', /^\/mongo\/users$/, (m, b, method) => (method === 'GET' ? null : ['mongo', b.db, 'edit'])],
];

// Serverboy's own team database (logins with password hashes, roles, activity) is for the owner
// only, even for team members who may use every database.
router.use((req, res, next) => {
  if (req.user.isOwner) return next();
  const team = protect.teamDbName();
  if (!team) return next();
  const m = req.path.match(/^\/mongo\/databases\/([^/]+)/);
  const name = m ? decodeURIComponent(m[1]) : /^\/mongo\/(find|insert|update|delete|operation)$/.test(req.path) ? String(req.body?.db || '') : null;
  if (name === team) throw new HttpError(403, "This is Serverboy's own database. Only the owner can open it.");
  next();
});

router.use((req, res, next) => {
  for (const [method, re, rule] of DB_RULES) {
    const m = req.path.match(re);
    if (!m || (method !== '*' && method !== req.method)) continue;
    const r = rule(m, req.body || {}, req.method);
    if (r) {
      const [engine, name, need] = r;
      if (need === 'all') scope.requireDb(req, engine, null, 'all');
      else scope.requireDb(req, engine, decodeURIComponent(String(name || '')), need);
    }
    break;
  }
  next();
});

// MongoDB filters from team members must not run JavaScript on the database server.
function noJsOperators(req, text) {
  if (!req.user.isOwner && /"\$(where|function|accumulator)"\s*:/.test(String(text || ''))) {
    throw new HttpError(400, 'JavaScript operators ($where, $function) are not allowed');
  }
}

const IDENT_RE = /^[A-Za-z0-9_]{1,64}$/;
const MONGO_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function ident(name, what = 'name') {
  if (!IDENT_RE.test(String(name || ''))) throw new HttpError(400, `Invalid ${what}: use letters, numbers and _ only`);
  return String(name);
}

function sqlString(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function hostValue(host) {
  const h = String(host || 'localhost');
  if (!/^[A-Za-z0-9.%_:-]{1,255}$/.test(h)) throw new HttpError(400, 'Invalid host');
  return h;
}

// ======================= MariaDB / MySQL =======================

function unescapeBatch(v) {
  if (v === 'NULL') return null;
  return v.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t', 0: '\0', '\\': '\\' })[c] ?? c);
}

function parseBatch(out) {
  const lines = out.split('\n').filter((l) => l.length);
  if (!lines.length) return { columns: [], rows: [] };
  const columns = lines[0].split('\t');
  const rows = lines.slice(1).map((l) => l.split('\t').map(unescapeBatch));
  return { columns, rows };
}

async function mysql(serverId, sql, db) {
  const r = await ssh.exec(
    serverId,
    `command -v mysql >/dev/null || { echo "MariaDB/MySQL is not installed. Install it from the App Store." >&2; exit 1; }
mysql --batch ${db ? `-D ${q(db)} ` : ''}-e ${q(sql)}`,
    { sudo: true, check: true, timeout: 5 * 60 * 1000 },
  );
  return r.stdout;
}

router.get('/mysql/databases', async (req, res) => {
  const out = await mysql(
    req.params.id,
    `SELECT s.schema_name AS name, COALESCE(SUM(t.data_length + t.index_length), 0) AS size, COUNT(t.table_name) AS tables
     FROM information_schema.schemata s LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name
     GROUP BY s.schema_name ORDER BY s.schema_name`,
  );
  const { rows } = parseBatch(out);
  res.json(
    rows
      .filter(([name]) => scope.canSeeDb(req.user, req.params.id, 'mysql', name))
      .map(([name, size, tables]) => {
        const p = protect.classify('mysql', name);
        return { name, size: Number(size), tables: Number(tables), system: Boolean(p), protected: p, access: scope.dbLevel(req.user, req.params.id, 'mysql', name) };
      }),
  );
});

// Browse a table without writing SQL (the only way for users limited to specific databases,
// because the SQL console runs as the database root user).
router.get('/mysql/databases/:name/tables/:table/rows', async (req, res) => {
  const name = ident(req.params.name, 'database name');
  const table = ident(req.params.table, 'table name');
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const result = parseBatch(await mysql(req.params.id, `SELECT * FROM \`${name}\`.\`${table}\` LIMIT ${limit} OFFSET ${offset}`));
  res.json({ ...result, totalRows: result.rows.length, truncated: false, limit, offset });
});

router.post('/mysql/databases', async (req, res) => {
  const name = ident(req.body?.name, 'database name');
  let sql = `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`;
  if (req.body?.user) {
    const user = ident(req.body.user, 'user name');
    const password = String(req.body.password || '');
    if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
    sql += ` CREATE USER IF NOT EXISTS ${sqlString(user)}@'localhost' IDENTIFIED BY ${sqlString(password)};
GRANT ALL PRIVILEGES ON \`${name}\`.* TO ${sqlString(user)}@'localhost'; FLUSH PRIVILEGES;`;
  }
  await mysql(req.params.id, sql);
  res.json({ ok: true });
});

router.delete('/mysql/databases/:name', async (req, res) => {
  const name = ident(req.params.name, 'database name');
  protect.assertWritable('mysql', name);
  await mysql(req.params.id, `DROP DATABASE \`${name}\`;`);
  res.json({ ok: true });
});

router.get('/mysql/databases/:name/tables', async (req, res) => {
  const name = ident(req.params.name, 'database name');
  const out = await mysql(
    req.params.id,
    `SELECT table_name, table_rows, data_length + index_length, engine FROM information_schema.tables WHERE table_schema = ${sqlString(name)} ORDER BY table_name`,
  );
  res.json(parseBatch(out).rows.map(([table, rows, size, engine]) => ({ name: table, rows: Number(rows), size: Number(size), engine })));
});

router.get('/mysql/users', async (req, res) => {
  const out = await mysql(req.params.id, 'SELECT User, Host FROM mysql.user ORDER BY User, Host');
  res.json(parseBatch(out).rows.map(([user, host]) => ({ user, host })));
});

router.post('/mysql/users', async (req, res) => {
  const user = ident(req.body?.user, 'user name');
  const host = hostValue(req.body?.host);
  const password = String(req.body?.password || '');
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  // Team members limited to some databases only make new logins (never change an existing one).
  if (!scope.isAll(req.user, 'databases')) {
    const found = parseBatch(await mysql(req.params.id, `SELECT COUNT(*) FROM mysql.user WHERE User = ${sqlString(user)};`)).rows[0]?.[0];
    if (Number(found)) throw new HttpError(409, `A database login called ${user} exists already. Choose another name.`);
  }
  let sql = `CREATE USER IF NOT EXISTS ${sqlString(user)}@${sqlString(host)} IDENTIFIED BY ${sqlString(password)};
ALTER USER ${sqlString(user)}@${sqlString(host)} IDENTIFIED BY ${sqlString(password)};`;
  if (req.body?.database) {
    const db = ident(req.body.database, 'database name');
    sql += ` GRANT ALL PRIVILEGES ON \`${db}\`.* TO ${sqlString(user)}@${sqlString(host)};`;
  }
  await mysql(req.params.id, `${sql} FLUSH PRIVILEGES;`);
  res.json({ ok: true });
});

router.delete('/mysql/users', async (req, res) => {
  const user = String(req.body?.user || '');
  if (!user || user === 'root' || user === 'mysql' || user === 'mariadb.sys') throw new HttpError(400, 'Refusing to drop this user');
  ident(user, 'user name');
  const host = hostValue(req.body?.host);
  await mysql(req.params.id, `DROP USER ${sqlString(user)}@${sqlString(host)};`);
  res.json({ ok: true });
});

router.post('/mysql/query', async (req, res) => {
  const db = req.body?.database ? ident(req.body.database, 'database name') : null;
  const sql = String(req.body?.sql || '').trim();
  if (!sql) throw new HttpError(400, 'Enter a SQL query');
  const out = await mysql(req.params.id, sql, db);
  const result = parseBatch(out);
  const limit = 1000;
  res.json({ ...result, rows: result.rows.slice(0, limit), totalRows: result.rows.length, truncated: result.rows.length > limit });
});

router.get('/mysql/databases/:name/export', async (req, res) => {
  const name = ident(req.params.name, 'database name');
  const stream = await ssh.execStream(
    req.params.id,
    `set -o pipefail; mysqldump --single-transaction --routines --triggers --events ${q(name)} | gzip`,
    { sudo: true },
  );
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${name}-${stamp}.sql.gz"`);
  stream.pipe(res);
  res.on('close', () => stream.close());
});

router.post('/mysql/databases/:name/import', upload.single('file'), async (req, res) => {
  const name = ident(req.params.name, 'database name');
  protect.assertWritable('mysql', name);
  if (!req.file) throw new HttpError(400, 'Choose a .sql or .sql.gz file');
  const tmp = `/tmp/.serverboy-import-${crypto.randomBytes(6).toString('hex')}`;
  const s = await ssh.sftp(req.params.id);
  await new Promise((resolve, reject) => s.writeFile(tmp, req.file.buffer, { mode: 0o600 }, (e) => (e ? reject(e) : resolve())));
  res.json(
    jobs.create(req.params.id, `Import into ${name}`, [
      { label: `Importing ${req.file.originalname} into ${name}`, cmd: `set -o pipefail; zcat -f ${q(tmp)} | mysql ${q(name)}; rc=$?; rm -f ${q(tmp)}; exit $rc`, sudo: true },
    ]),
  );
});

// ======================= MongoDB =======================

function mongoName(name, what) {
  if (!MONGO_NAME_RE.test(String(name || ''))) throw new HttpError(400, `Invalid ${what}`);
  return String(name);
}


// Is MariaDB / MySQL installed? (The Databases page only shows engines that are.)
router.get('/mysql/status', async (req, res) => {
  const r = await ssh.exec(
    req.params.id,
    `{ command -v mariadbd || command -v mysqld || [ -x /usr/sbin/mariadbd ] || [ -x /usr/sbin/mysqld ]; } >/dev/null 2>&1 && echo installed
{ systemctl is-active mariadb 2>/dev/null || systemctl is-active mysql 2>/dev/null; } | grep -qx active && echo running`,
  );
  res.json({ installed: r.stdout.includes('installed'), running: r.stdout.includes('running') });
});

router.get('/mongo/status', async (req, res) => {
  const r = await ssh.exec(
    req.params.id,
    `command -v mongod >/dev/null && echo installed
systemctl is-active mongod 2>/dev/null
grep -Eq '^\\s*authorization:\\s*enabled' /etc/mongod.conf 2>/dev/null && echo auth`,
  );
  const server = store.getServer(req.params.id);
  res.json({
    installed: r.stdout.includes('installed'),
    running: /^active$/m.test(r.stdout),
    authEnabled: r.stdout.includes('auth'),
    hasCredentials: Boolean(server.mongoUri),
  });
});

router.get('/mongo/databases', async (req, res) => {
  const result = await mongosh(req.params.id, 'out(db.adminCommand({ listDatabases: 1 }).databases);');
  res.json(
    result
      .filter((d) => scope.canSeeDb(req.user, req.params.id, 'mongo', d.name))
      .filter((d) => req.user.isOwner || d.name !== protect.teamDbName())
      .map((d) => {
        const p = protect.classify('mongo', d.name);
        return { name: d.name, size: d.sizeOnDisk, system: Boolean(p), protected: p, access: scope.dbLevel(req.user, req.params.id, 'mongo', d.name) };
      }),
  );
});

router.delete('/mongo/databases/:db', async (req, res) => {
  const dbName = mongoName(req.params.db, 'database name');
  protect.assertWritable('mongo', dbName);
  await mongosh(req.params.id, `out(db.getSiblingDB(${JSON.stringify(dbName)}).dropDatabase());`);
  res.json({ ok: true });
});

router.get('/mongo/databases/:db/collections', async (req, res) => {
  const dbName = mongoName(req.params.db, 'database name');
  const result = await mongosh(
    req.params.id,
    `const d = db.getSiblingDB(${JSON.stringify(dbName)});
out(d.getCollectionInfos({}, { nameOnly: true }).map((c) => {
  let count = null;
  try { count = d.getCollection(c.name).estimatedDocumentCount(); } catch (e) {}
  return { name: c.name, type: c.type, count };
}));`,
  );
  const dbProtected = protect.classify('mongo', dbName);
  res.json(result.map((c) => ({ ...c, protected: dbProtected ? dbProtected.reason : protect.collectionReason(c.name) })));
});

router.post('/mongo/databases/:db/collections', async (req, res) => {
  const dbName = mongoName(req.params.db, 'database name');
  const col = mongoName(req.body?.name, 'collection name');
  protect.assertWritable('mongo', dbName, col);
  await mongosh(req.params.id, `out(db.getSiblingDB(${JSON.stringify(dbName)}).createCollection(${JSON.stringify(col)}));`);
  res.json({ ok: true });
});

router.delete('/mongo/databases/:db/collections/:col', async (req, res) => {
  const dbName = mongoName(req.params.db, 'database name');
  const col = mongoName(req.params.col, 'collection name');
  protect.assertWritable('mongo', dbName, col);
  await mongosh(req.params.id, `out(db.getSiblingDB(${JSON.stringify(dbName)}).getCollection(${JSON.stringify(col)}).drop());`);
  res.json({ ok: true });
});

// ---------- import / export a collection ----------

// Parsed uploads waiting for the user to confirm: token -> { serverId, db, path, count, user, at }.
const pendingImports = new Map();
const IMPORT_MAX = 200 * 1024 * 1024;

// Step 1: upload and check the file. The documents are staged on the server (one Extended JSON
// document per line, readable only by the SSH user) and a preview is returned.
router.post('/mongo/databases/:db/import/prepare', upload.single('file'), async (req, res) => {
  const dbName = mongoName(req.params.db, 'database name');
  protect.assertWritable('mongo', dbName, req.body?.collection);
  if (!req.file) throw new HttpError(400, 'Choose a .json, .bson or .csv file');
  if (req.file.size > IMPORT_MAX) throw new HttpError(400, 'The file is larger than 200 MB. Use mongoimport in the terminal for very large files.');
  let parsed;
  try {
    parsed = parseImport(req.file.buffer, req.file.originalname, { types: req.body?.types !== 'false' });
  } catch (err) {
    if (err instanceof ParseError) throw new HttpError(400, err.message);
    throw err;
  }
  for (const [t, p] of pendingImports) if (Date.now() - p.at > 60 * 60 * 1000) pendingImports.delete(t);
  const token = crypto.randomBytes(12).toString('hex');
  const remote = `/tmp/.serverboy-import-${token}.ndjson`;
  const s = await ssh.sftp(req.params.id);
  const data = Buffer.from(`${parsed.docs.map((d) => JSON.stringify(d)).join('\n')}\n`);
  await new Promise((resolve, reject) => s.writeFile(remote, data, { mode: 0o600 }, (e) => (e ? reject(e) : resolve())));
  await ssh.exec(req.params.id, "find /tmp -maxdepth 1 -name '.serverboy-import-*' -mmin +120 -delete 2>/dev/null; true");
  pendingImports.set(token, { serverId: req.params.id, db: dbName, path: remote, count: parsed.docs.length, user: req.user.username, at: Date.now() });
  const existing = await mongosh(
    req.params.id,
    `const d = db.getSiblingDB(${JSON.stringify(dbName)});
out(d.getCollectionInfos({}, { nameOnly: true }).map((c) => ({ name: c.name, count: d.getCollection(c.name).estimatedDocumentCount() })));`,
  ).catch(() => []);
  res.json({ token, format: parsed.format, count: parsed.docs.length, fields: parsed.fields.slice(0, 60), sample: parsed.docs.slice(0, 3), collections: existing });
});

// Step 2: insert the staged documents (optionally replacing the collection's contents).
router.post('/mongo/databases/:db/import', async (req, res) => {
  const dbName = mongoName(req.params.db, 'database name');
  const col = mongoName(req.body?.collection, 'collection name');
  protect.assertWritable('mongo', dbName, col);
  const p = pendingImports.get(String(req.body?.token || ''));
  if (!p || p.serverId !== req.params.id || p.db !== dbName || p.user !== req.user.username) throw new HttpError(400, 'This upload has expired. Choose the file again.');
  pendingImports.delete(req.body.token);
  const replace = req.body?.mode === 'replace';
  const result = await mongosh(
    req.params.id,
    `const fs = require('fs');
const c = db.getSiblingDB(${JSON.stringify(dbName)}).getCollection(${JSON.stringify(col)});
const lines = fs.readFileSync(${JSON.stringify(p.path)}, 'utf8').split('\\n').filter((l) => l.trim());
try { fs.unlinkSync(${JSON.stringify(p.path)}); } catch (e) {}
${replace ? 'c.deleteMany({});' : ''}
const before = c.countDocuments();
const errors = [];
let failed = 0;
for (let i = 0; i < lines.length; i += 1000) {
  const batch = lines.slice(i, i + 1000).map((l) => EJSON.parse(l, { relaxed: false }));
  try {
    c.insertMany(batch, { ordered: false });
  } catch (e) {
    const we = e.writeErrors || (e.result && e.result.writeErrors) || [];
    failed += we.length || 0;
    for (const w of we.slice(0, 5 - errors.length)) errors.push(String(w.errmsg || w.err?.errmsg || w.message || w).slice(0, 200));
    if (!we.length) { errors.push(String(e.message).slice(0, 300)); break; }
  }
}
out({ inserted: c.countDocuments() - before, failed, errors, total: c.countDocuments() });`,
    undefined,
    { timeout: 15 * 60 * 1000 },
  );
  res.json({ ...result, replaced: replace });
});

// Download a collection as a JSON array (Extended JSON keeps ObjectIds and dates).
router.get('/mongo/databases/:db/collections/:col/export', async (req, res) => {
  const dbName = mongoName(req.params.db, 'database name');
  const col = mongoName(req.params.col, 'collection name');
  const js = `const cur = db.getSiblingDB(${JSON.stringify(dbName)}).getCollection(${JSON.stringify(col)}).find();
print('[');
let first = true;
while (cur.hasNext()) { const line = EJSON.stringify(cur.next(), null, 0, { relaxed: true }); print((first ? '' : ',') + line); first = false; }
print(']');`;
  const stream = await ssh.execStream(req.params.id, mongoshCommand(req.params.id, js));
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="${dbName}.${col}-${stamp}.json"`);
  stream.pipe(res);
  res.on('close', () => stream.close());
});

// Same, for changes: refuses protected databases and system collections.
function writableCollectionRef(body) {
  protect.assertWritable('mongo', mongoName(body?.db, 'database name'), mongoName(body?.collection, 'collection name'));
  return collectionRef(body);
}

function collectionRef(body) {
  const dbName = mongoName(body?.db, 'database name');
  const col = mongoName(body?.collection, 'collection name');
  return `db.getSiblingDB(${JSON.stringify(dbName)}).getCollection(${JSON.stringify(col)})`;
}

// JSON / Extended JSON text from the UI is parsed inside mongosh with EJSON.parse.
function ejson(text, fallback = '{}') {
  return `EJSON.parse(${JSON.stringify(String(text || '').trim() || fallback)})`;
}

router.post('/mongo/find', async (req, res) => {
  noJsOperators(req, req.body?.filter);
  noJsOperators(req, req.body?.sort);
  const coll = collectionRef(req.body);
  const limit = Math.min(Math.max(Number(req.body?.limit) || 20, 1), 500);
  const skip = Math.max(Number(req.body?.skip) || 0, 0);
  const result = await mongosh(
    req.params.id,
    `const c = ${coll};
const filter = ${ejson(req.body?.filter)};
out({ total: c.countDocuments(filter), docs: c.find(filter).sort(${ejson(req.body?.sort)}).skip(${skip}).limit(${limit}).toArray() });`,
  );
  res.json(result);
});

router.post('/mongo/insert', async (req, res) => {
  const coll = writableCollectionRef(req.body);
  const result = await mongosh(req.params.id, `out(${coll}.insertOne(${ejson(req.body?.document)}));`);
  res.json(result);
});

router.post('/mongo/update', async (req, res) => {
  const coll = writableCollectionRef(req.body);
  const result = await mongosh(
    req.params.id,
    `const doc = ${ejson(req.body?.document)};
out(${coll}.replaceOne({ _id: doc._id }, doc));`,
  );
  res.json(result);
});

router.post('/mongo/delete', async (req, res) => {
  noJsOperators(req, req.body?.filter);
  const coll = writableCollectionRef(req.body);
  const filterText = String(req.body?.filter || '').trim();
  if (!filterText || filterText === '{}') throw new HttpError(400, 'A filter is required to delete documents');
  const result = await mongosh(req.params.id, `out(${coll}.${req.body?.many ? 'deleteMany' : 'deleteOne'}(${ejson(filterText)}));`);
  res.json(result);
});

// One operation on a MongoDB collection: what an app needs (and what a team member with edit access
// to the database may do). Everything stays inside that database: no JavaScript ($where,
// $function), and $out / $merge only into the same database.
router.post('/mongo/operation', async (req, res) => {
  const b = req.body || {};
  const op = String(b.op || '');
  if (![...MONGO_READ_OPS, ...MONGO_WRITE_OPS].includes(op)) throw new HttpError(400, `op must be one of ${[...MONGO_READ_OPS, ...MONGO_WRITE_OPS].join(', ')}`);
  const dbName = mongoName(b.db, 'database name');
  const col = mongoName(b.collection, 'collection name');
  const write = MONGO_WRITE_OPS.includes(op);
  if (write) protect.assertWritable('mongo', dbName, col);
  const J = (v, fallback) => {
    const text = v === undefined || v === null || v === '' ? fallback : typeof v === 'string' ? v : JSON.stringify(v);
    noJsOperators(req, text);
    return ejson(text, fallback);
  };
  const c = `db.getSiblingDB(${JSON.stringify(dbName)}).getCollection(${JSON.stringify(col)})`;
  const limit = Math.min(Math.max(Number(b.limit) || 50, 1), 1000);
  const skip = Math.max(Number(b.skip) || 0, 0);
  const opts = J(b.options, '{}');
  const emptyFilter = (f) => !f || (typeof f === 'string' ? !f.trim() || f.trim() === '{}' : typeof f === 'object' && !Object.keys(f).length);
  let js;
  switch (op) {
    case 'find':
      js = `const f = ${J(b.filter, '{}')}; out({ total: ${c}.countDocuments(f), docs: ${c}.find(f, ${J(b.projection, '{}')}).sort(${J(b.sort, '{}')}).skip(${skip}).limit(${limit}).toArray() });`;
      break;
    case 'findOne':
      js = `out(${c}.findOne(${J(b.filter, '{}')}, ${J(b.projection, '{}')}));`;
      break;
    case 'count':
      js = `out({ count: ${c}.countDocuments(${J(b.filter, '{}')}) });`;
      break;
    case 'distinct':
      if (!b.field) throw new HttpError(400, 'Give the field');
      js = `out(${c}.distinct(${JSON.stringify(String(b.field))}, ${J(b.filter, '{}')}));`;
      break;
    case 'aggregate': {
      const pipeline = typeof b.pipeline === 'string' ? b.pipeline : JSON.stringify(b.pipeline || []);
      // $out / $merge write: they need edit access and must stay in this database.
      if (/"\$(out|merge)"/.test(pipeline)) {
        scope.requireDb(req, 'mongo', dbName, 'edit');
        if (/"\$(out|merge)"\s*:\s*\{[^}]*"db"\s*:/.test(pipeline)) throw new HttpError(400, '$out / $merge can only write into the same database');
      }
      js = `out(${c}.aggregate(${J(pipeline, '[]')}).toArray().slice(0, ${limit}));`;
      break;
    }
    case 'listIndexes':
      js = `out(${c}.getIndexes());`;
      break;
    case 'insertOne':
      js = `out(${c}.insertOne(${J(b.document, '{}')}));`;
      break;
    case 'insertMany':
      js = `out(${c}.insertMany(${J(b.documents, '[]')}, { ordered: false }));`;
      break;
    case 'updateOne':
    case 'updateMany':
      if (b.update === undefined) throw new HttpError(400, 'Give the update, like {"$set": {"name": "x"}}');
      if (op === 'updateMany' && emptyFilter(b.filter) && b.all !== true) throw new HttpError(400, 'An empty filter changes every document: send "all": true to mean it');
      js = `out(${c}.${op}(${J(b.filter, '{}')}, ${J(b.update, '{}')}, ${opts}));`;
      break;
    case 'replaceOne':
      js = `out(${c}.replaceOne(${J(b.filter, '{}')}, ${J(b.document, '{}')}, ${opts}));`;
      break;
    case 'deleteOne':
    case 'deleteMany':
      if (emptyFilter(b.filter) && !(op === 'deleteMany' && b.all === true)) throw new HttpError(400, op === 'deleteMany' ? 'An empty filter deletes every document: send "all": true to mean it' : 'Give a filter for the document to delete');
      js = `out(${c}.${op}(${J(b.filter, '{}')}));`;
      break;
    case 'createIndex':
      if (b.keys === undefined) throw new HttpError(400, 'Give the index keys, like {"email": 1}');
      js = `out({ index: ${c}.createIndex(${J(b.keys, '{}')}, ${opts}) });`;
      break;
    case 'dropIndex':
      if (!b.name || b.name === '_id_') throw new HttpError(400, 'Give the index name (not _id_)');
      js = `out(${c}.dropIndex(${JSON.stringify(String(b.name))}));`;
      break;
    case 'createCollection': {
      // Optionally with JSON Schema validation (options.validator) and indexes in the same call.
      const indexes = (Array.isArray(b.indexes) ? b.indexes : []).map((ix) => `${c}.createIndex(${J(ix?.keys, '{}')}, ${J(ix?.options, '{}')})`);
      if ((b.indexes || []).some((ix) => !ix?.keys || !Object.keys(ix.keys).length)) throw new HttpError(400, 'Each index needs keys, like {"keys": {"email": 1}, "options": {"unique": true}}');
      js = `const d = db.getSiblingDB(${JSON.stringify(dbName)}); if (d.getCollectionNames().includes(${JSON.stringify(col)})) throw new Error('The collection ' + ${JSON.stringify(col)} + ' already exists (use setValidation / createIndex to change it)'); d.createCollection(${JSON.stringify(col)}, ${opts}); out({ ok: 1, created: ${JSON.stringify(col)}, indexes: [${indexes.join(', ')}] });`;
      break;
    }
    case 'setValidation': {
      // JSON Schema validation on an existing collection (collMod): only these three settings.
      const v = b.options && typeof b.options === 'object' ? b.options : {};
      const cmd = { collMod: col };
      if (v.validator !== undefined) cmd.validator = v.validator;
      if (v.validationLevel !== undefined) {
        if (!['off', 'strict', 'moderate'].includes(v.validationLevel)) throw new HttpError(400, 'validationLevel: off, strict or moderate');
        cmd.validationLevel = v.validationLevel;
      }
      if (v.validationAction !== undefined) {
        if (!['error', 'warn'].includes(v.validationAction)) throw new HttpError(400, 'validationAction: error or warn');
        cmd.validationAction = v.validationAction;
      }
      if (Object.keys(cmd).length === 1) throw new HttpError(400, 'Give options.validator (e.g. {"$jsonSchema": {...}}), validationLevel or validationAction');
      js = `out(db.getSiblingDB(${JSON.stringify(dbName)}).runCommand(${J(cmd, '{}')}));`;
      break;
    }
    case 'dropCollection':
      if (b.confirm !== col) throw new HttpError(400, `Dropping deletes the collection and all its documents: send "confirm": "${col}" to mean it`);
      js = `out({ dropped: ${c}.drop() });`;
      break;
    case 'renameCollection': {
      const to = mongoName(b.to, 'new collection name');
      protect.assertWritable('mongo', dbName, to);
      js = `out(${c}.renameCollection(${JSON.stringify(to)}));`;
      break;
    }
  }
  res.json(await mongosh(req.params.id, js));
});

router.get('/mongo/users', async (req, res) => {
  const result = await mongosh(req.params.id, 'out(db.adminCommand({ usersInfo: { forAllDBs: true } }).users);');
  res.json(
    result
      .filter((u) => scope.canSeeDb(req.user, req.params.id, 'mongo', u.db))
      .map((u) => ({ user: u.user, db: u.db, roles: u.roles.map((r) => `${r.role}@${r.db}`) })),
  );
});

router.post('/mongo/users', async (req, res) => {
  const dbName = mongoName(req.body?.db, 'database name');
  const user = mongoName(req.body?.user, 'user name');
  const password = String(req.body?.password || '');
  const role = String(req.body?.role || 'readWrite');
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  if (!['read', 'readWrite', 'dbAdmin', 'dbOwner'].includes(role)) throw new HttpError(400, 'Invalid role');
  await mongosh(
    req.params.id,
    `out(db.getSiblingDB(${JSON.stringify(dbName)}).createUser({ user: ${JSON.stringify(user)}, pwd: ${JSON.stringify(password)}, roles: [{ role: ${JSON.stringify(role)}, db: ${JSON.stringify(dbName)} }] }));`,
  );
  const encUser = encodeURIComponent(user);
  const encPass = encodeURIComponent(password);
  res.json({ ok: true, connectionString: `mongodb://${encUser}:${encPass}@127.0.0.1:27017/${dbName}?authSource=${dbName}` });
});

router.delete('/mongo/users', async (req, res) => {
  const dbName = mongoName(req.body?.db, 'database name');
  const user = mongoName(req.body?.user, 'user name');
  await mongosh(req.params.id, `out(db.getSiblingDB(${JSON.stringify(dbName)}).dropUser(${JSON.stringify(user)}));`);
  res.json({ ok: true });
});

// Turn on MongoDB authentication: create an admin user, enable auth, restart, and remember the credentials.
router.post('/mongo/secure', async (req, res) => {
  const serverId = req.params.id;
  const user = mongoName(req.body?.user || 'admin', 'user name');
  const password = String(req.body?.password || '');
  if (password.length < 12) throw new HttpError(400, 'Use an admin password of at least 12 characters');
  const uri = `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:27017/?authSource=admin`;
  res.json(
    jobs.create(serverId, 'Secure MongoDB (enable authentication)', [
      {
        label: `Creating admin user "${user}"`,
        fn: async (log) => {
          await mongosh(
            serverId,
            `out(db.getSiblingDB('admin').createUser({ user: ${JSON.stringify(user)}, pwd: ${JSON.stringify(password)}, roles: [{ role: 'root', db: 'admin' }] }));`,
          );
          log('Admin user created.\n');
        },
      },
      {
        label: 'Enabling authorization in /etc/mongod.conf',
        sudo: true,
        cmd: `set -e
cp /etc/mongod.conf /etc/mongod.conf.bak-serverboy
if grep -Eq '^\\s*authorization:' /etc/mongod.conf; then
  sed -i -E 's/^(\\s*)authorization:.*/\\1authorization: enabled/' /etc/mongod.conf
elif grep -Eq '^security:' /etc/mongod.conf; then
  sed -i -E 's/^security:.*/security:\\n  authorization: enabled/' /etc/mongod.conf
else
  sed -i -E 's/^#\\s*security:\\s*$//' /etc/mongod.conf
  printf '\\nsecurity:\\n  authorization: enabled\\n' >> /etc/mongod.conf
fi
grep -A1 '^security:' /etc/mongod.conf`,
      },
      { label: 'Restarting mongod', cmd: 'systemctl restart mongod && sleep 3 && systemctl is-active mongod', sudo: true },
      {
        label: 'Verifying login with the new admin user',
        fn: async (log) => {
          await mongosh(serverId, "out(db.adminCommand({ connectionStatus: 1 }).authInfo);", uri);
          store.updateServer(serverId, { mongoUri: uri });
          log('Authentication works. Serverboy will use these credentials from now on.\n');
        },
      },
    ]),
  );
});

// Save (or clear) the MongoDB login Serverboy uses for this server. Given a user + password it
// builds the connection string itself (so special characters are encoded) and checks it works.
router.post('/mongo/credentials', async (req, res) => {
  let uri = String(req.body?.uri ?? '').trim();
  const user = String(req.body?.user ?? '').trim();
  if (!uri && user) {
    const authDb = mongoName(req.body?.authDb || 'admin', 'authentication database');
    uri = `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(String(req.body?.password ?? ''))}@127.0.0.1:27017/?authSource=${authDb}`;
  }
  if (uri && !/^mongodb(\+srv)?:\/\//.test(uri)) throw new HttpError(400, 'Must start with mongodb://');
  if (uri) {
    try {
      await mongosh(req.params.id, 'out(db.adminCommand({ listDatabases: 1, nameOnly: true }).ok);', uri);
    } catch (err) {
      throw new HttpError(400, `These credentials did not work, nothing was saved:\n${err.message}`);
    }
  }
  store.updateServer(req.params.id, { mongoUri: uri });
  res.json({ ok: true });
});

module.exports = router;
