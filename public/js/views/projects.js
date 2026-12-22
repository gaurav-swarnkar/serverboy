// Projects: one main website and a branch website per team member (like git's main branch and
// feature branches). Members save their work, update from main and send it to main; the owner
// sees the changes and merges them.
import { api, esc, toast, run, modal, confirmDialog, formDialog, showJob, onAction, loadingHtml, errorHtml, can } from '../ui.js';

const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export async function render(el, { server }) {
  const base = `/servers/${server.id}/projects`;
  const owner = can('owner');
  let data = { projects: [] };
  const statusCache = new Map();

  el.innerHTML = `
    <div class="page-head">
      <div><h1>Projects</h1><div class="sub">One main website, and a branch website for each team member.</div></div>
      ${owner ? '<button class="btn-primary" data-action="create">+ New project</button>' : ''}
    </div>
    <div class="notice">Like GitHub: <b>main</b> is the real website. Each member works in <b>their own website</b> (their branch), clicks <b>Save</b>, and <b>Send to main</b> when it is ready. ${owner ? 'You see exactly what changes and click <b>Merge</b>.' : 'The owner sees the changes and merges them.'} <b>Update from main</b> brings everyone else's merged work into a branch. Each website keeps its own <span class="mono">.env</span> and <span class="mono">node_modules</span>; databases are not merged.</div>
    <div id="list">${loadingHtml()}</div>`;
  const list = el.querySelector('#list');

  async function load() {
    try {
      data = await api(base);
    } catch (err) {
      list.innerHTML = errorHtml(err);
      return;
    }
    draw();
  }

  function draw() {
    if (!data.projects.length) {
      list.innerHTML = `<div class="card"><div class="empty">${owner ? 'No projects yet. <b>New project</b>: pick the main website, then add each member\'s website as a branch.' : 'You are not in a project yet. The owner adds your website to a project.'}</div></div>`;
      return;
    }
    list.innerHTML = data.projects.map(projectCard).join('');
    for (const p of data.projects) {
      for (const b of [{ name: 'main', site: p.mainSite, main: true }, ...p.branches]) loadStatus(p, b);
    }
  }

  function projectCard(p) {
    const open = p.requests.filter((r) => r.status === 'open');
    const done = p.requests.filter((r) => r.status !== 'open').slice(0, 8);
    const rows = [{ name: 'main', site: p.mainSite, main: true, canEdit: owner }, ...p.branches];
    return `<div class="card flush project" style="margin-bottom:16px">
      <div class="card-head">
        <div class="grow"><h3 style="margin:0">${esc(p.name)}</h3><div class="small muted">main: <b>${esc(p.mainSite)}</b> · ${plural(p.branches.length, 'branch', 'branches')}</div></div>
        ${owner ? `<button class="btn-sm btn-primary" data-action="addBranch" data-p="${esc(p.id)}">+ Add branch</button><button class="btn-sm" data-action="settings" data-p="${esc(p.id)}">Settings</button>` : ''}
      </div>
      ${
        open.length
          ? `<div class="pr-list"><div class="small muted" style="padding:10px 16px 0"><b>Waiting for main</b></div><div class="table-wrap"><table><tbody>${open
              .map(
                (r) => `<tr><td><b>${esc(r.title)}</b><div class="small muted">${esc(r.branch)} → main · ${esc(r.by)} · ${when(r.updatedAt || r.createdAt)}</div>${r.note ? `<div class="small" style="white-space:pre-wrap;margin-top:4px">${esc(r.note)}</div>` : ''}</td>
                <td class="actions"><button class="btn-sm" data-action="reqDiff" data-p="${esc(p.id)}" data-r="${esc(r.id)}">See changes</button>${owner ? `<button class="btn-sm btn-primary" data-action="merge" data-p="${esc(p.id)}" data-r="${esc(r.id)}">Merge</button>` : ''}<button class="btn-sm" data-action="closeReq" data-p="${esc(p.id)}" data-r="${esc(r.id)}">Close</button></td></tr>`,
              )
              .join('')}</tbody></table></div></div>`
          : ''
      }
      <div class="table-wrap"><table>
        <thead><tr><th>Branch</th><th>Website</th><th>State</th><th></th></tr></thead>
        <tbody>${rows
          .map(
            (b) => `<tr data-row="${esc(p.id)}:${esc(b.name)}">
              <td><b>${b.main ? 'main' : esc(b.name)}</b>${b.main ? ' <span class="badge ok">the real website</span>' : b.user ? `<div class="small muted">${esc(b.user)}</div>` : ''}</td>
              <td class="small"><a href="http://${esc(b.site)}" target="_blank" rel="noopener">${esc(b.site)}</a></td>
              <td class="small" data-state>…</td>
              <td class="actions" data-acts></td></tr>`,
          )
          .join('')}</tbody></table></div>
      ${
        done.length
          ? `<details style="padding:8px 16px 12px"><summary class="small muted">Earlier requests</summary><div class="small">${done
              .map((r) => `<div style="margin-top:6px"><span class="badge ${r.status === 'merged' ? 'ok' : ''}">${esc(r.status)}</span> <b>${esc(r.title)}</b> <span class="muted">${esc(r.branch)} · ${esc(r.by)} · ${when(r.mergedAt || r.closedAt || r.createdAt)}</span> <a href="#" data-action="reqDiff" data-p="${esc(p.id)}" data-r="${esc(r.id)}">changes</a></div>`)
              .join('')}</div></details>`
          : ''
      }
    </div>`;
  }

  async function loadStatus(p, b) {
    const row = list.querySelector(`tr[data-row="${CSS.escape(`${p.id}:${b.name}`)}"]`);
    if (!row) return;
    const canEdit = b.main ? owner : b.canEdit;
    let st;
    try {
      st = await api(`${base}/${p.id}/branches/${b.name}/status`);
    } catch (err) {
      row.querySelector('[data-state]').innerHTML = `<span class="badge bad" title="${esc(err.message)}">error</span>`;
      return;
    }
    statusCache.set(`${p.id}:${b.name}`, st);
    const bits = [];
    if (st.merging) bits.push(`<span class="badge bad">fix conflicts</span> in ${st.merging.files.map((f) => `<span class="mono">${esc(f)}</span>`).join(', ')}, then Save`);
    if (st.unsaved.length) bits.push(`<span class="badge warn" title="${esc(st.unsaved.slice(0, 30).map((c) => `${c.change}: ${c.file}`).join('\n'))}">${plural(st.unsaved.length, 'unsaved change')}</span>`);
    if (!b.main && st.ahead) bits.push(`<span class="badge accent">${plural(st.ahead, 'save')} not in main</span>`);
    if (!b.main && st.behind) bits.push(`<span class="badge">main has ${plural(st.behind, 'new change')}</span>`);
    if (!bits.length) bits.push(b.main ? '<span class="muted">all saved</span>' : '<span class="muted">same as main</span>');
    row.querySelector('[data-state]').innerHTML = bits.join(' ');
    const k = `data-p="${esc(p.id)}" data-b="${esc(b.name)}"`;
    const acts = [];
    if (canEdit) {
      acts.push(`<button class="btn-sm ${st.unsaved.length ? 'btn-primary' : ''}" data-action="save" ${k}>Save</button>`);
      if (!b.main) {
        acts.push(`<button class="btn-sm" data-action="update" ${k} ${st.behind && !st.merging ? '' : 'disabled'} title="Bring main's newest changes into this website">Update from main</button>`);
        acts.push(`<button class="btn-sm ${st.ahead || st.unsaved.length ? 'btn-primary' : ''}" data-action="send" ${k} ${(st.ahead || st.unsaved.length) && !st.merging ? '' : 'disabled'}>Send to main</button>`);
      }
    }
    if (!b.main) acts.push(`<button class="btn-sm" data-action="diff" ${k}>Changes</button>`);
    acts.push(`<button class="btn-sm" data-action="history" ${k}>History</button>`);
    if (owner && !b.main) acts.push(`<button class="btn-sm btn-ghost" data-action="removeBranch" ${k} title="Take this website out of the project (it keeps its files)">✕</button>`);
    row.querySelector('[data-acts]').innerHTML = acts.join('');
  }

  const projectOf = (id) => data.projects.find((p) => p.id === id);
  const refresh = async (p) => {
    const fresh = await api(`${base}/${p.id}`);
    data.projects = data.projects.map((x) => (x.id === p.id ? fresh : x));
    draw();
  };
  const afterBackend = (r) => {
    if (r?.backend?.job) showJob(server.id, r.backend.job);
    else if (r?.backend?.restarted) toast('Its backend was restarted.', 'success');
    else if (r?.backend?.error) toast(`The backend: ${r.backend.error}`, 'error', 9000);
  };

  function diffView(d, title) {
    const body = document.createElement('div');
    const lines = d.patch.split('\n');
    const html = lines
      .map((l) => {
        const cls = l.startsWith('diff --git') ? 'd-file' : l.startsWith('@@') ? 'd-hunk' : l.startsWith('+') && !l.startsWith('+++') ? 'd-add' : l.startsWith('-') && !l.startsWith('---') ? 'd-del' : '';
        return `<div class="${cls}">${esc(l) || ' '}</div>`;
      })
      .join('');
    body.innerHTML = d.files.length
      ? `<div class="small" style="margin-bottom:10px">${plural(d.files.length, 'file')} · <span class="d-plus">+${d.files.reduce((n, f) => n + (f.added || 0), 0)}</span> <span class="d-minus">−${d.files.reduce((n, f) => n + (f.removed || 0), 0)}</span></div>
        <div class="table-wrap" style="margin-bottom:12px"><table><tbody>${d.files.map((f) => `<tr><td class="mono small">${esc(f.file)}</td><td class="small">${f.binary ? 'file' : `<span class="d-plus">+${f.added}</span> <span class="d-minus">−${f.removed}</span>`}</td></tr>`).join('')}</tbody></table></div>
        <div class="diff">${html}</div>${d.cut ? '<p class="small muted">Only the first part is shown.</p>' : ''}`
      : '<div class="empty">No changes.</div>';
    modal({ title, wide: true, body, actions: [{ label: 'Close' }] });
  }

  async function historyView(p, b) {
    const body = document.createElement('div');
    body.innerHTML = loadingHtml();
    const canEdit = b === 'main' ? owner : p.branches.find((x) => x.name === b)?.canEdit;
    modal({ title: `History of ${b} (${p.name})`, wide: true, body, actions: [{ label: 'Close' }] });
    try {
      const h = await api(`${base}/${p.id}/branches/${b}/history`);
      body.innerHTML = `<div class="table-wrap"><table><tbody>${h
        .map(
          (c, i) => `<tr><td><b>${esc(c.message)}</b>${c.merge ? ' <span class="badge accent">merge</span>' : ''}<div class="small muted">${esc(c.author)} · ${when(c.date)} · <span class="mono">${c.commit.slice(0, 7)}</span></div></td>
          <td class="actions">${canEdit && i > 0 ? `<button class="btn-sm" data-back="${c.commit}">Go back to this</button>` : i === 0 ? '<span class="small muted">now</span>' : ''}</td></tr>`,
        )
        .join('')}</tbody></table></div>`;
      body.addEventListener('click', async (e) => {
        const commit = e.target.closest('[data-back]')?.dataset.back;
        if (!commit) return;
        if (!(await confirmDialog(`${b === 'main' ? p.mainSite : p.branches.find((x) => x.name === b).site} gets the files it had at ${commit.slice(0, 7)}. This is saved as a new step, so you can come back to now from History.`, { title: 'Go back?', confirmLabel: 'Go back' }))) return;
        await run(e.target, async () => {
          const r = await api(`${base}/${p.id}/branches/${b}/restore`, { method: 'POST', body: { commit } });
          afterBackend(r);
          document.querySelectorAll('.modal-backdrop').forEach((m) => m.remove());
          await refresh(p);
        }, 'Done: the website has those files again.');
      });
    } catch (err) {
      body.innerHTML = errorHtml(err);
    }
  }

  onAction(el, {
    create: async () => {
      const sites = (await api(`/servers/${server.id}/sites`)).sites.filter((s) => s.root && !s.serverboy && s.name !== 'default');
      const used = new Set(data.projects.flatMap((p) => [p.mainSite, ...p.branches.map((b) => b.site)]));
      const free = sites.filter((s) => !used.has(s.name));
      if (!free.length) return toast('Every website with its own folder is already in a project.', 'error');
      await formDialog({
        title: 'New project',
        intro: 'The main website\'s files become the first version of <b>main</b>. Nothing in it changes.',
        submitLabel: 'Create',
        fields: [
          { name: 'name', label: 'Project name', placeholder: 'My shop' },
          { name: 'mainSite', label: 'Main website (the real one)', type: 'select', options: free.map((s) => s.name) },
        ],
        submit: async (v) => {
          await api(base, { method: 'POST', body: v });
          toast(`Project ${v.name} created. Now add each member's website as a branch.`, 'success', 7000);
          await load();
        },
      });
    },
    addBranch: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const [sites, people] = await Promise.all([api(`/servers/${server.id}/sites`), api('/people').catch(() => [])]);
      const used = new Set(data.projects.flatMap((x) => [x.mainSite, ...x.branches.map((b) => b.site)]));
      const free = sites.sites.filter((s) => s.root && !s.serverboy && s.name !== 'default' && !used.has(s.name));
      if (!free.length) return toast('No free website: add the member\'s website first (Websites → Add website), then come back.', 'error', 7000);
      const members = (Array.isArray(people) ? people : people.people || []).filter((x) => !x.isOwner);
      await formDialog({
        title: `Add a branch to ${p.name}`,
        intro: 'A branch is a member\'s own website. They work there, save, and send their changes to main.',
        submitLabel: 'Add branch',
        fields: [
          { name: 'site', label: 'Their website', type: 'select', options: free.map((s) => s.name) },
          { name: 'userId', label: 'Team member (gets a message)', type: 'select', options: [['', '— nobody —'], ...members.map((m) => [m.id, `${m.name} (${m.username})`])] },
          { name: 'name', label: 'Branch name (optional)', placeholder: 'from the member or website, e.g. priya' },
          {
            name: 'start',
            label: 'Start',
            type: 'select',
            value: 'main',
            options: [
              ['main', 'From main: their website gets main\'s files (its current files are kept in History)'],
              ['keep', 'Keep their files: what is different from main becomes their first change'],
            ],
          },
        ],
        submit: async (v) => {
          await api(`${base}/${p.id}/branches`, { method: 'POST', body: v });
          toast('Branch added.', 'success');
          await load();
        },
      });
    },
    settings: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const body = document.createElement('div');
      body.innerHTML = `<label class="field"><span>Never copied between websites (one per line, like .gitignore)</span><textarea name="ignore" rows="8" class="mono">${esc(p.ignore.join('\n'))}</textarea><small>Each website keeps its own copy of these: settings (.env), installed packages, logs, uploads you list here.</small></label>
        <hr><p class="small muted">Delete the project: the websites and their files stay as they are; only the history and requests go.</p><button class="btn-sm btn-danger" data-del>Delete project</button>`;
      const m = modal({
        title: `${p.name}: settings`,
        body,
        actions: [
          { label: 'Cancel' },
          {
            label: 'Save',
            className: 'btn-primary',
            onClick: async () => {
              await api(`${base}/${p.id}/ignore`, { method: 'PUT', body: { ignore: body.querySelector('textarea').value } });
              toast('Saved.', 'success');
              await load();
            },
          },
        ],
      });
      body.querySelector('[data-del]').onclick = async (e) => {
        if (!(await confirmDialog(`Delete the project ${p.name}? Its websites keep their files; the history and merge requests are deleted.`, { danger: true, confirmLabel: 'Delete' }))) return;
        await run(e.target, async () => {
          await api(`${base}/${p.id}`, { method: 'DELETE' });
          m.close();
          await load();
        }, 'Project deleted.');
      };
    },
    save: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const b = btn.dataset.b;
      const st = statusCache.get(`${p.id}:${b}`);
      await formDialog({
        title: `Save ${b}`,
        intro: st?.merging ? 'This finishes the update from main. The files with conflicts must not have <span class="mono">&lt;&lt;&lt;&lt;&lt;&lt;&lt;</span> marks anymore.' : `${st ? plural(st.unsaved.length, 'changed file') : 'Your changes'}. Saving keeps this state in the history.`,
        submitLabel: 'Save',
        fields: [{ name: 'message', label: 'What did you change?', placeholder: 'New about page' }],
        submit: async (v) => {
          const r = await api(`${base}/${p.id}/branches/${b}/save`, { method: 'POST', body: v });
          toast(r.saved ? 'Saved.' : 'Nothing changed since the last save.', r.saved ? 'success' : 'info');
          await refresh(p);
        },
      });
    },
    update: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const b = btn.dataset.b;
      if (!(await confirmDialog(`main's newest changes come into ${p.branches.find((x) => x.name === b).site}. Your work is saved first and stays. If you and main changed the same lines, those files get both versions with marks, and you pick what stays.`, { title: 'Update from main?', confirmLabel: 'Update' }))) return;
      await run(btn, async () => {
        const r = await api(`${base}/${p.id}/branches/${b}/update`, { method: 'POST' });
        if (r.result === 'conflicts') {
          modal({
            title: 'Pick what stays',
            body: `<p>You and main changed the same lines in:</p><ul>${r.conflicts.map((f) => `<li class="mono">${esc(f)}</li>`).join('')}</ul><p>In each file you will find:</p><pre class="mono small">&lt;&lt;&lt;&lt;&lt;&lt;&lt; ${esc(b)}\nyour lines\n=======\nmain's lines\n&gt;&gt;&gt;&gt;&gt;&gt;&gt; main</pre><p>Keep what should stay (or combine them), remove the three mark lines, and click <b>Save</b>.</p>`,
            actions: [{ label: 'OK' }],
          });
        } else {
          toast(r.result === 'up to date' ? 'Already up to date.' : 'Updated: main\'s changes are in your website.', 'success');
          afterBackend(r);
        }
        await refresh(p);
      });
    },
    send: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const b = btn.dataset.b;
      const open = p.requests.find((r) => r.branch === b && r.status === 'open');
      await formDialog({
        title: `Send ${b} to main`,
        intro: open ? 'You already have a request open: it is updated with your newest saved work.' : 'Your work is saved, and the owner gets a request to merge it into main.',
        submitLabel: 'Send',
        fields: [
          { name: 'title', label: 'Title', value: open?.title || '', placeholder: 'New about page and contact form' },
          { name: 'note', label: 'Note for the owner (optional)', type: 'textarea', rows: 3, value: open?.note || '' },
        ],
        submit: async (v) => {
          await api(`${base}/${p.id}/branches/${b}/request`, { method: 'POST', body: v });
          toast('Sent. The owner sees it under "Waiting for main".', 'success');
          await refresh(p);
        },
      });
    },
    diff: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      await run(btn, async () => diffView(await api(`${base}/${p.id}/branches/${btn.dataset.b}/diff`), `What ${btn.dataset.b} would bring to main (saved work)`));
    },
    reqDiff: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const r = p.requests.find((x) => x.id === btn.dataset.r);
      await run(btn, async () => diffView(await api(`${base}/${p.id}/requests/${r.id}/diff`), `${r.title} (${r.branch} → main)`));
    },
    history: (_d, btn) => historyView(projectOf(btn.dataset.p), btn.dataset.b),
    merge: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const r = p.requests.find((x) => x.id === btn.dataset.r);
      if (!(await confirmDialog(`"${r.title}" from ${r.branch} goes into main: ${p.mainSite} gets these changes now.\n\nChanges made right in ${p.mainSite} are saved first and kept. You can go back from main's History.`, { title: 'Merge into main?', confirmLabel: 'Merge' }))) return;
      await run(btn, async () => {
        const m = await api(`${base}/${p.id}/requests/${r.id}/merge`, { method: 'POST' });
        if (m.result === 'conflicts') {
          modal({ title: 'Not merged: conflicts', body: `<p>${esc(m.message)}</p><p class="small muted">Nothing changed on main. ${esc(r.branch)} got a message about it.</p>`, actions: [{ label: 'OK' }] });
        } else {
          toast(`Merged into main: ${p.mainSite} has the changes.`, 'success', 6000);
          afterBackend(m);
        }
        await refresh(p);
      });
    },
    closeReq: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const r = p.requests.find((x) => x.id === btn.dataset.r);
      await formDialog({
        title: `Close "${r.title}" without merging?`,
        submitLabel: 'Close request',
        fields: [{ name: 'reason', label: 'Why (they get a message)', type: 'textarea', rows: 3 }],
        submit: async (v) => {
          await api(`${base}/${p.id}/requests/${r.id}/close`, { method: 'POST', body: v });
          await refresh(p);
        },
      });
    },
    removeBranch: async (_d, btn) => {
      const p = projectOf(btn.dataset.p);
      const b = p.branches.find((x) => x.name === btn.dataset.b);
      if (!(await confirmDialog(`Take ${b.site} out of ${p.name}? The website and its files stay as they are; its branch history is removed.`, { danger: true, confirmLabel: 'Remove branch' }))) return;
      await run(btn, async () => {
        await api(`${base}/${p.id}/branches/${b.name}`, { method: 'DELETE' });
        await load();
      }, 'Branch removed.');
    },
  });

  load();
}
