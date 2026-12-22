// Projects: one main website + a branch website per team member (lib/projects.js).
// The owner creates projects, adds branches, merges and goes back on main. A member works on the
// branch of a website they may change: save, update from main, send to main, go back.
const express = require('express');
const projects = require('../lib/projects');
const jobs = require('../lib/jobs');
const scope = require('../lib/scope');
const team = require('../lib/team');
const { HttpError } = require('../lib/ssh');

const router = express.Router({ mergeParams: true });
const sid = (req) => req.params.id;
const by = (req) => req.user.username;
const audit = (req, action) => team.audit({ user: req.user.username, ip: req.ip, action });
const ownerOnly = (req, what) => {
  if (!req.user.isOwner) throw new HttpError(403, `Only the owner can ${what}. Send your changes to main and the owner merges them.`);
};
const canSee = (req, site) => scope.canSeeSite(req.user, sid(req), site);
const canEdit = (req, site) => scope.siteLevel(req.user, sid(req), site) === 'edit';

// What a person sees of a project: the owner everything; a member main and their own branches.
function shape(req, p) {
  const mine = (b) => req.user.isOwner || canSee(req, b.site);
  const branches = p.branches.filter(mine);
  const names = new Set(branches.map((b) => b.name));
  return {
    id: p.id,
    name: p.name,
    mainSite: p.mainSite,
    ignore: p.ignore,
    createdAt: p.createdAt,
    createdBy: p.createdBy,
    branches: branches.map((b) => ({ ...b, canEdit: req.user.isOwner || canEdit(req, b.site) })),
    requests: p.requests.filter((r) => req.user.isOwner || names.has(r.branch)).slice(-100).reverse(),
    isOwner: Boolean(req.user.isOwner),
  };
}

async function project(req) {
  const p = await projects.load(sid(req), req.params.pid);
  if (!req.user.isOwner && !p.branches.some((b) => canSee(req, b.site)) && !canSee(req, p.mainSite)) throw new HttpError(404, 'No such project');
  return p;
}

// A branch the person may change (main: the owner only).
function branchFor(req, p, name, need = 'edit') {
  const b = projects.branchOf(p, name);
  if (b.main) {
    if (need === 'edit') ownerOnly(req, 'change main directly');
    return b;
  }
  if (!req.user.isOwner) {
    if (need === 'edit' && !canEdit(req, b.site)) throw new HttpError(403, `You may not change ${b.site}`);
    if (!canSee(req, b.site)) throw new HttpError(404, `No branch ${name}`);
  }
  return b;
}

// A message to the owner or a member (best effort, never fails the action).
function tell(to, subject, body) {
  (async () => {
    if (!team.isConfigured() || !to?.length) return;
    const now = new Date();
    await (await team.getDb()).collection('messages').insertOne({ fromId: 'serverboy', fromName: 'Serverboy', to, subject, body, level: 'normal', createdAt: now, lastAt: now, readBy: [], replies: [] });
  })().catch(() => {});
}
const memberIds = (b) => (b?.userId ? [String(b.userId)] : []);

function backendJob(req, site, after) {
  if (!after?.install) return after;
  return { install: true, job: jobs.create(sid(req), `Backend for ${site}: new packages`, after.steps) };
}

router.get('/projects', async (req, res) => {
  const all = await projects.list(sid(req));
  res.json({
    projects: all.filter((p) => req.user.isOwner || canSee(req, p.mainSite) || p.branches.some((b) => canSee(req, b.site))).map((p) => shape(req, p)),
    canCreate: Boolean(req.user.isOwner),
  });
});

router.post('/projects', async (req, res) => {
  ownerOnly(req, 'create projects');
  const p = await projects.create(sid(req), { name: req.body?.name, mainSite: String(req.body?.mainSite || ''), ignore: req.body?.ignore }, by(req));
  audit(req, `Created the project ${p.name} (main: ${p.mainSite})`);
  res.json(shape(req, p));
});

router.get('/projects/:pid', async (req, res) => {
  res.json(shape(req, await project(req)));
});

router.delete('/projects/:pid', async (req, res) => {
  ownerOnly(req, 'delete projects');
  const p = await project(req);
  await projects.remove(sid(req), p.id);
  audit(req, `Deleted the project ${p.name} (its websites and their files stay)`);
  res.json({ ok: true });
});

router.put('/projects/:pid/ignore', async (req, res) => {
  ownerOnly(req, 'change what a project ignores');
  const p = await projects.setIgnore(sid(req), (await project(req)).id, req.body?.ignore);
  audit(req, `Changed what the project ${p.name} ignores`);
  res.json(shape(req, p));
});

router.post('/projects/:pid/branches', async (req, res) => {
  ownerOnly(req, 'add branches');
  const p = await project(req);
  const b = req.body || {};
  let user = null;
  if (b.userId) {
    const u = (await team.listUsers().catch(() => [])).find((x) => String(x.id) === String(b.userId));
    if (!u) throw new HttpError(400, 'Unknown team member');
    user = u;
  }
  const r = await projects.addBranch(sid(req), p.id, { site: String(b.site || ''), user: user?.username || null, userId: user?.id, name: b.name, start: b.start }, by(req));
  if (user) {
    tell([String(user.id)], `You have a branch in ${p.name}`, `Your website ${r.branch.site} is now the branch "${r.branch.name}" of the project ${p.name} (main: ${p.mainSite}).\n\n${r.branch.start === 'main' ? 'It now has main\'s files (your earlier files are kept in its history). ' : ''}Work in your website as usual, then open Projects → ${p.name}: Save, Update from main, and Send to main when it is ready.`);
  }
  audit(req, `Added ${r.branch.site} to the project ${p.name} as the branch ${r.branch.name}${r.branch.start === 'main' ? ' (started from main)' : ' (kept its files)'}`);
  res.json(shape(req, await projects.load(sid(req), p.id)));
});

router.delete('/projects/:pid/branches/:b', async (req, res) => {
  ownerOnly(req, 'remove branches');
  const p = await projects.removeBranch(sid(req), (await project(req)).id, req.params.b);
  audit(req, `Removed the branch ${req.params.b} from the project ${p.name} (the website and its files stay)`);
  res.json(shape(req, p));
});

router.get('/projects/:pid/branches/:b/status', async (req, res) => {
  const p = await project(req);
  branchFor(req, p, req.params.b, 'view');
  res.json(await projects.status(sid(req), p, req.params.b));
});

router.post('/projects/:pid/branches/:b/save', async (req, res) => {
  const p = await project(req);
  const b = branchFor(req, p, req.params.b);
  const r = await projects.save(sid(req), p.id, b.name, req.body?.message, by(req));
  if (r.saved) audit(req, `Saved ${b.name} in the project ${p.name}`);
  res.json(r);
});

router.post('/projects/:pid/branches/:b/update', async (req, res) => {
  const p = await project(req);
  const b = branchFor(req, p, req.params.b);
  const r = await projects.updateFromMain(sid(req), p.id, b.name, by(req));
  r.backend = backendJob(req, b.site, r.backend);
  audit(req, `Updated ${b.name} from main in the project ${p.name}: ${r.result}`);
  res.json(r);
});

router.post('/projects/:pid/branches/:b/request', async (req, res) => {
  const p = await project(req);
  const b = branchFor(req, p, req.params.b);
  const r = await projects.request(sid(req), p.id, b.name, req.body || {}, by(req));
  audit(req, `Sent ${b.name} to main in the project ${p.name}: ${r.title}`);
  tell(['owner'], `${p.name}: ${b.name} wants to merge`, `${by(req)} sent "${r.title}" from ${b.site} to main (${p.mainSite}).${r.note ? `\n\n${r.note}` : ''}\n\nOpen Projects → ${p.name} to see the changes and merge them.`);
  res.json(r);
});

router.get('/projects/:pid/branches/:b/diff', async (req, res) => {
  const p = await project(req);
  const b = branchFor(req, p, req.params.b, 'view');
  res.json(await projects.diff(sid(req), p.id, 'main', b.name));
});

router.get('/projects/:pid/branches/:b/history', async (req, res) => {
  const p = await project(req);
  const b = branchFor(req, p, req.params.b, 'view');
  res.json(await projects.history(sid(req), p.id, b.name, req.query.count));
});

router.post('/projects/:pid/branches/:b/restore', async (req, res) => {
  const p = await project(req);
  const b = branchFor(req, p, req.params.b);
  const r = await projects.restore(sid(req), p.id, b.name, String(req.body?.commit || ''), by(req));
  r.backend = backendJob(req, b.site, r.backend);
  audit(req, `Went back to ${String(req.body?.commit).slice(0, 7)} on ${b.name} in the project ${p.name}`);
  res.json(r);
});

router.get('/projects/:pid/requests/:rid/diff', async (req, res) => {
  const p = await project(req);
  const r = p.requests.find((x) => x.id === req.params.rid);
  if (!r) throw new HttpError(404, 'No such merge request');
  branchFor(req, p, r.branch, 'view');
  // Open: what it brings now. Merged: what it brought.
  res.json(r.status === 'merged' && r.commit ? await projects.diff(sid(req), p.id, `${r.commit}^1`, r.commit) : await projects.diff(sid(req), p.id, 'main', r.branch));
});

router.post('/projects/:pid/requests/:rid/merge', async (req, res) => {
  ownerOnly(req, 'merge into main');
  const p = await project(req);
  const r = await projects.merge(sid(req), p.id, req.params.rid, by(req));
  const rq = p.requests.find((x) => x.id === req.params.rid);
  const b = p.branches.find((x) => x.name === rq?.branch);
  if (r.result === 'merged') {
    r.backend = backendJob(req, p.mainSite, r.backend);
    audit(req, `Merged ${rq.branch} into main in the project ${p.name}: ${rq.title}`);
    tell(memberIds(b), `${p.name}: merged into main`, `"${rq.title}" from ${rq.branch} is now in main (${p.mainSite}).`);
  } else {
    tell(memberIds(b), `${p.name}: conflicts with main`, `"${rq.title}" could not be merged: you and main changed the same lines in ${r.conflicts.join(', ')}.\n\nOpen Projects → ${p.name} → Update from main, pick what stays in those files (remove the <<<<<<< ======= >>>>>>> marks), save, and send it again.`);
  }
  res.json(r);
});

router.post('/projects/:pid/requests/:rid/close', async (req, res) => {
  const p = await project(req);
  const rq = p.requests.find((x) => x.id === req.params.rid);
  if (!rq) throw new HttpError(404, 'No such merge request');
  if (!req.user.isOwner) branchFor(req, p, rq.branch);
  const r = await projects.close(sid(req), p.id, req.params.rid, by(req));
  audit(req, `Closed the merge request "${r.title}" in the project ${p.name}`);
  if (req.user.isOwner) tell(memberIds(p.branches.find((x) => x.name === r.branch)), `${p.name}: request closed`, `The owner closed "${r.title}" without merging it.${req.body?.reason ? `\n\n${String(req.body.reason).slice(0, 2000)}` : ''}`);
  res.json(r);
});

module.exports = router;
