// Projects: one main website, and a branch (a website of its own) for each team member, like
// git's main branch and feature branches. Members work in their own website, save, and send their
// changes to main; the owner looks at what changes and merges. Members bring main's newest changes
// into their website with "Update from main".
//
// Everything is real git, in one repository per project that lives outside the websites:
//   /var/lib/serverboy-projects/<id>/repo.git      main + one branch per member
//   /var/lib/serverboy-projects/<id>/project.json  name, branches (website, member), merge requests
// The work is done on the server by lib/projects.sh (as root, with a lock per project). Files git
// ignores (node_modules, .env, logs…) stay with each website: every website keeps its own .env.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ssh = require('./ssh');
const nginx = require('./nginx');
const backend = require('./site-backend');

const { q, HttpError } = ssh;
const BASE = process.env.SERVERBOY_PROJECTS_DIR || '/var/lib/serverboy-projects'; // overridable for tests
const SCRIPT = fs.readFileSync(path.join(__dirname, 'projects.sh'), 'utf8');
const SCRIPT_PATH = `${BASE}/.bin/projects-${crypto.createHash('sha1').update(SCRIPT).digest('hex').slice(0, 10)}.sh`;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const BRANCH_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DEFAULT_IGNORE = ['node_modules/', '.env', '.env.*', '*.log', 'logs/', '.npm/', '.cache/', '.DS_Store'];

const installed = new Set();
async function ensureScript(serverId) {
  const key = `${serverId}:${SCRIPT_PATH}`;
  if (installed.has(key)) return;
  const r = await ssh.exec(serverId, `test -f ${q(SCRIPT_PATH)} && echo yes`, { sudo: true });
  if (!r.stdout.includes('yes')) {
    await ssh.exec(serverId, `mkdir -p ${q(`${BASE}/.bin`)} && chmod 700 ${q(BASE)} ${q(`${BASE}/.bin`)}`, { sudo: true, check: true });
    await ssh.writeFile(serverId, SCRIPT_PATH, SCRIPT, { sudo: true });
  }
  installed.add(key);
}

const slug = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

function checkId(id) {
  if (!ID_RE.test(String(id || ''))) throw new HttpError(400, 'Not a project');
  return String(id);
}
function checkBranch(name) {
  const b = String(name || '');
  if (!BRANCH_RE.test(b)) throw new HttpError(400, 'Branch names: lowercase letters, numbers and -');
  return b;
}
const dirOf = (id) => `${BASE}/${checkId(id)}`;

// Run a command of projects.sh. Returns { code, out, lines }.
async function run(serverId, id, args, { env = {}, timeout = 10 * 60 * 1000, ok = [0] } = {}) {
  await ensureScript(serverId);
  const vars = Object.entries({ P: dirOf(id), ...env })
    .map(([k, v]) => `${k}=${q(String(v))}`)
    .join(' ');
  const r = await ssh.exec(serverId, `${vars} bash ${q(SCRIPT_PATH)} ${args.map((a) => q(String(a))).join(' ')}`, { sudo: true, timeout });
  if (!ok.includes(r.code)) {
    const err = (r.stderr.match(/ERROR: (.*)/s)?.[1] || r.stderr || r.stdout).trim().split('\n').slice(-12).join('\n');
    throw new HttpError(r.code === 3 ? 409 : 500, err || `Failed (exit code ${r.code})`);
  }
  return { code: r.code, out: r.stdout, lines: r.stdout.split('\n') };
}
const word = (res, key) => res.lines.find((l) => l.startsWith(`${key} `))?.slice(key.length + 1).trim() || null;

async function load(serverId, id) {
  const r = await ssh.exec(serverId, `cat ${q(`${dirOf(id)}/project.json`)} 2>/dev/null`, { sudo: true });
  if (r.code !== 0 || !r.stdout.trim()) throw new HttpError(404, `No project ${id}`);
  return JSON.parse(r.stdout);
}
async function store(serverId, p) {
  p.updatedAt = new Date().toISOString();
  await ssh.writeFile(serverId, `${dirOf(p.id)}/project.json`, JSON.stringify(p, null, 2), { sudo: true });
}

async function list(serverId) {
  const r = await ssh.exec(serverId, `for f in ${BASE}/*/project.json; do [ -f "$f" ] && { cat "$f"; echo; echo '\x1e'; }; done 2>/dev/null; true`, { sudo: true });
  return r.stdout
    .split('\x1e')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      try {
        return JSON.parse(s);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// The folder of a website that becomes the working copy: /var/www/<site> (the whole site, so a
// backend next to public_html is in it too).
async function folderOf(serverId, site) {
  const { sites } = await nginx.listSites(serverId);
  const s = sites.find((x) => x.name === site);
  if (!s) throw new HttpError(404, `No website ${site}`);
  if (!s.root) throw new HttpError(400, `${site} has no folder of its own (it only forwards to an app), so it cannot be part of a project`);
  return backend.siteHome(site, s.root);
}

function branchOf(p, name) {
  if (name === 'main') return { name: 'main', site: p.mainSite, main: true };
  const b = p.branches.find((x) => x.name === name);
  if (!b) throw new HttpError(404, `The project ${p.name} has no branch ${name}`);
  return b;
}
const inProject = (p, site) => p.mainSite === site || p.branches.some((b) => b.site === site);

async function create(serverId, { name, mainSite, ignore }, by) {
  const title = String(name || '').trim().slice(0, 60);
  if (!title) throw new HttpError(400, 'Give the project a name');
  const id = slug(title) || `project-${crypto.randomBytes(3).toString('hex')}`;
  checkId(id);
  const others = await list(serverId);
  if (others.some((p) => p.id === id)) throw new HttpError(409, `There is already a project called ${title}`);
  const taken = others.find((p) => inProject(p, mainSite));
  if (taken) throw new HttpError(409, `${mainSite} is already in the project ${taken.name}`);
  const folder = await folderOf(serverId, mainSite);
  const ign = cleanIgnore(ignore);
  const res = await run(serverId, id, ['init', folder, `First version of ${mainSite}`], { env: { AUTHOR: by, IGNORE: ign.join('\n') } });
  const p = { id, name: title, mainSite, ignore: ign, branches: [], requests: [], createdAt: new Date().toISOString(), createdBy: by, first: word(res, 'SAVED') };
  await store(serverId, p);
  return p;
}

function cleanIgnore(list) {
  const lines = (Array.isArray(list) ? list : String(list || '').split('\n')).map((l) => String(l).trim()).filter(Boolean);
  const out = lines.length ? lines : DEFAULT_IGNORE;
  if (out.some((l) => l.length > 200 || /[\0\r]/.test(l))) throw new HttpError(400, 'Each ignore line: up to 200 characters');
  return out.slice(0, 100);
}

async function setIgnore(serverId, id, ignore) {
  const p = await load(serverId, id);
  p.ignore = cleanIgnore(ignore);
  await run(serverId, id, ['ignore'], { env: { IGNORE: p.ignore.join('\n') } });
  await store(serverId, p);
  return p;
}

// A member's website becomes a branch. start "main": it gets main's files (its own files are kept
// in the history); "keep": its files stay and are its first change.
async function addBranch(serverId, id, { site, user, userId, name, start = 'main' }, by) {
  const p = await load(serverId, id);
  const others = await list(serverId);
  const taken = others.find((x) => inProject(x, site));
  if (taken) throw new HttpError(409, `${site} is already in the project ${taken.name}`);
  const b = checkBranch(name || slug(user || site.split('.')[0].replace(/^dev-/, '')));
  if (b === 'main' || p.branches.some((x) => x.name === b)) throw new HttpError(409, `There is already a branch ${b}`);
  const folder = await folderOf(serverId, site);
  const mode = start === 'keep' ? 'keep' : 'main';
  await run(serverId, id, ['branch', b, folder, mode, `${b}: the website's files when it joined`], { env: { AUTHOR: by } });
  const entry = { name: b, site, user: user || null, ...(userId ? { userId: String(userId) } : {}), start: mode, createdAt: new Date().toISOString(), createdBy: by };
  p.branches.push(entry);
  await store(serverId, p);
  return { project: p, branch: entry };
}

async function removeBranch(serverId, id, name) {
  const p = await load(serverId, id);
  const b = branchOf(p, checkBranch(name));
  if (b.main) throw new HttpError(400, 'main cannot be removed');
  await run(serverId, id, ['unbranch', b.name]);
  p.branches = p.branches.filter((x) => x.name !== b.name);
  for (const r of p.requests) if (r.branch === b.name && r.status === 'open') r.status = 'closed';
  await store(serverId, p);
  return p;
}

// What changed in a branch's website since it was last saved, and how it compares to main.
async function status(serverId, p, name) {
  const b = branchOf(p, name);
  const folder = await folderOf(serverId, b.site);
  const res = await run(serverId, p.id, ['status', b.name, folder]);
  const changes = res.lines
    .filter((l) => l.startsWith('CHANGE '))
    .map((l) => {
      const code = l.slice(7, 9);
      return { file: l.slice(10), change: code === '??' ? 'new' : code.includes('D') ? 'deleted' : 'changed' };
    });
  const [behind, ahead] = (word(res, 'COUNTS') || '0 0').split(/\s+/).map(Number);
  return { branch: b.name, site: b.site, unsaved: changes, tip: word(res, 'TIP'), ahead, behind, merging: b.merging || null };
}

async function save(serverId, id, name, message, by) {
  const p = await load(serverId, id);
  const b = branchOf(p, name);
  const folder = await folderOf(serverId, b.site);
  const msg = String(message || '').trim().slice(0, 300) || `Saved by ${by}`;
  const args = ['save', b.name, folder, msg];
  const env = { AUTHOR: by };
  if (b.merging) {
    args.push(b.merging.commit);
    env.CONFLICT_FILES = b.merging.files.join(' ');
  }
  const res = await run(serverId, id, args, { env });
  const saved = word(res, 'SAVED');
  if (b.merging && saved) {
    delete b.merging;
    await store(serverId, p);
  }
  return { saved: Boolean(saved), commit: saved || word(res, 'UNCHANGED') };
}

// main's newest changes into a member's branch. Conflicts are written into their website with
// marks; they fix them and save.
async function updateFromMain(serverId, id, name, by) {
  const p = await load(serverId, id);
  const b = branchOf(p, name);
  if (b.main) throw new HttpError(400, 'This is main');
  if (b.merging) throw new HttpError(409, `Finish the update first: fix the conflict marks in ${b.merging.files.join(', ')} and save.`);
  const before = (await save(serverId, id, b.name, `${b.name}: saved before updating from main`, by)).commit;
  const folder = await folderOf(serverId, b.site);
  const res = await run(serverId, id, ['update', b.name, folder, `Update ${b.name} from main`], { env: { AUTHOR: by } });
  const conflicts = res.lines.filter((l) => l.startsWith('CONFLICT ')).map((l) => l.slice(9));
  if (word(res, 'MERGING')) {
    const fresh = await load(serverId, id);
    branchOf(fresh, b.name).merging = { commit: word(res, 'MERGING'), files: conflicts, at: new Date().toISOString() };
    await store(serverId, fresh);
    return { result: 'conflicts', conflicts };
  }
  const commit = word(res, 'MERGED') || word(res, 'UPTODATE');
  const backendResult = word(res, 'MERGED') ? await afterChange(serverId, id, b.site, before, commit, by).catch((e) => ({ error: e.message })) : null;
  return { result: word(res, 'UPTODATE') ? 'up to date' : 'updated', commit, backend: backendResult };
}

async function request(serverId, id, name, { title, note }, by) {
  const p = await load(serverId, id);
  const b = branchOf(p, name);
  if (b.main) throw new HttpError(400, 'main is where changes go');
  if (b.merging) throw new HttpError(409, `Finish the update from main first: fix the conflict marks in ${b.merging.files.join(', ')} and save.`);
  const s = await save(serverId, id, b.name, String(title || '').trim() || `${b.name}: ready for main`, by);
  const st = await status(serverId, p, b.name);
  if (!st.ahead) throw new HttpError(400, 'There is nothing new to send: this branch has no changes that main does not have yet.');
  const fresh = await load(serverId, id);
  const open = fresh.requests.find((r) => r.branch === b.name && r.status === 'open');
  if (open) {
    Object.assign(open, { head: s.commit, title: String(title || '').trim().slice(0, 120) || open.title, note: String(note || '').slice(0, 4000) || open.note, updatedAt: new Date().toISOString() });
  } else {
    fresh.requests.push({
      id: crypto.randomBytes(4).toString('hex'),
      branch: b.name,
      site: b.site,
      title: String(title || '').trim().slice(0, 120) || `Changes from ${b.name}`,
      note: String(note || '').slice(0, 4000),
      by,
      head: s.commit,
      status: 'open',
      createdAt: new Date().toISOString(),
    });
  }
  await store(serverId, fresh);
  return fresh.requests.find((r) => r.branch === b.name && r.status === 'open');
}

function parseDiff(out) {
  const lines = out.split('\n');
  const files = [];
  let i = 0;
  let range = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('RANGE ')) range = l.slice(6).split(' ');
    else if (l.startsWith('STAT ')) {
      const [add, del, ...f] = l.slice(5).split('\t');
      files.push({ file: f.join('\t'), added: add === '-' ? null : Number(add), removed: del === '-' ? null : Number(del), binary: add === '-' });
    } else if (l === 'PATCH') break;
  }
  const patch = lines.slice(i + 1).join('\n');
  return { base: range?.[0] || null, head: range?.[1] || null, files, patch, cut: patch.length >= 400000 };
}

// What a branch (or a request) would bring to main: from where they split, like a pull request.
async function diff(serverId, id, base, head) {
  return parseDiff((await run(serverId, id, ['diff', base, head])).out);
}

async function merge(serverId, id, requestId, by) {
  const p = await load(serverId, id);
  const r = p.requests.find((x) => x.id === requestId);
  if (!r || r.status !== 'open') throw new HttpError(404, 'No open merge request with that id');
  const b = branchOf(p, r.branch);
  // Changes made right in the main website are saved first, so they are merged, not lost.
  const before = (await save(serverId, id, 'main', 'Changes made directly in the main website', by)).commit;
  const folder = await folderOf(serverId, p.mainSite);
  const res = await run(serverId, id, ['merge', b.name, folder, `Merge ${b.name}: ${r.title}`], { env: { AUTHOR: by }, ok: [0, 3] });
  if (res.code === 3) {
    const conflicts = res.lines.filter((l) => l.startsWith('CONFLICT ')).map((l) => l.slice(9));
    return { result: 'conflicts', conflicts, message: `${b.name} and main both changed the same lines in ${conflicts.join(', ')}. Nothing was changed. ${b.name} should click "Update from main", pick what stays in those files, save, and send again.` };
  }
  const fresh = await load(serverId, id);
  const fr = fresh.requests.find((x) => x.id === requestId);
  Object.assign(fr, { status: 'merged', mergedAt: new Date().toISOString(), mergedBy: by, commit: word(res, 'MERGED') || word(res, 'UPTODATE') });
  await store(serverId, fresh);
  const after = word(res, 'MERGED') ? await afterChange(serverId, id, p.mainSite, before, fr.commit, by).catch((e) => ({ error: e.message })) : null;
  return { result: 'merged', commit: fr.commit, request: fr, backend: after };
}

async function close(serverId, id, requestId, by) {
  const p = await load(serverId, id);
  const r = p.requests.find((x) => x.id === requestId);
  if (!r || r.status !== 'open') throw new HttpError(404, 'No open merge request with that id');
  Object.assign(r, { status: 'closed', closedAt: new Date().toISOString(), closedBy: by });
  await store(serverId, p);
  return r;
}

async function history(serverId, id, name, count = 50) {
  const p = await load(serverId, id);
  const b = branchOf(p, name);
  const res = await run(serverId, id, ['log', b.name, Math.min(Math.max(Number(count) || 50, 1), 500)]);
  return res.lines.filter(Boolean).map((l) => {
    const [commit, author, date, parents, ...msg] = l.split('\t');
    return { commit, author, date, merge: parents.split(' ').filter(Boolean).length > 1, message: msg.join('\t') };
  });
}

// Go back: a new saved state with the files of an earlier one (nothing in the history is lost).
async function restore(serverId, id, name, commit, by) {
  const p = await load(serverId, id);
  const b = branchOf(p, name);
  if (!/^[0-9a-f]{7,40}$/.test(String(commit || ''))) throw new HttpError(400, 'Give the saved state (commit) to go back to');
  const before = (await save(serverId, id, b.name, 'Saved before going back', by)).commit;
  const folder = await folderOf(serverId, b.site);
  const res = await run(serverId, id, ['restore', b.name, folder, commit, `${b.name}: back to ${commit.slice(0, 7)}`], { env: { AUTHOR: by } });
  const now = word(res, 'RESTORED');
  return { commit: now, backend: await afterChange(serverId, id, b.site, before, now, by).catch((e) => ({ error: e.message })) };
}

async function remove(serverId, id) {
  checkId(id);
  await load(serverId, id);
  await ssh.exec(serverId, `rm -rf -- ${q(dirOf(id))}`, { sudo: true, check: true });
  return { ok: true };
}

// After a website's files changed: its backend (if it has one) restarts, or installs its packages
// again when package.json changed. Returns steps for a job when an install is needed.
const PACKAGE_FILES = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json)$/;
async function afterChange(serverId, id, site, from, to, by) {
  const st = await backend.status(serverId, site).catch(() => null);
  if (!st?.configured || !from || !to || from === to) return null;
  const changed = (await run(serverId, id, ['diff', from, to])).lines.filter((l) => l.startsWith('STAT ')).map((l) => l.split('\t').slice(2).join('\t'));
  if (changed.some((f) => PACKAGE_FILES.test(f))) {
    const { steps } = await backend.plan(serverId, site, {}, by);
    return { install: true, steps };
  }
  await backend.action(serverId, site, 'restart');
  return { restarted: true };
}

// The project (and branch) a website belongs to.
function findSite(projects, site) {
  for (const p of projects) {
    if (p.mainSite === site) return { project: p, branch: branchOf(p, 'main') };
    const b = p.branches.find((x) => x.site === site);
    if (b) return { project: p, branch: b };
  }
  return null;
}

module.exports = { BASE, DEFAULT_IGNORE, list, load, create, setIgnore, addBranch, removeBranch, status, save, updateFromMain, request, diff, merge, close, history, restore, remove, findSite, branchOf, _parseDiff: parseDiff, _script: SCRIPT };
