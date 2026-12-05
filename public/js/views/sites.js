import { api, esc, toast, run, modal, confirmDialog, formDialog, showJob, onAction, loadingHtml, errorHtml, can, hasAll } from '../ui.js';

export async function render(el, { server }) {
  const base = `/servers/${server.id}`;
  let sites = [];

  el.innerHTML = `
    <div class="page-head">
      <div><h1>Websites</h1><div class="sub">Host domains with Nginx: static sites, PHP sites, or a proxy to a Node app. Free SSL included.</div></div>
      ${hasAll('sites') ? '<button class="btn-primary" data-action="add">+ Add website</button>' : ''}
    </div>
    <div class="notice">New websites start in <b>test mode</b>: visitors see "Coming soon" and search engines stay away. Your team opens it with the preview link. ${can('owner') ? 'Click <b>Make live</b> when it is ready.' : 'The owner makes it live.'}</div>
    <div class="notice">Before adding a domain, create an <b>A record</b> at your domain registrar pointing to <span class="mono">${esc(server.host)}</span>, and allow ports <b>80</b> and <b>443</b> in the Azure VM's Networking settings.</div>
    <div class="card flush"><div id="list">${loadingHtml()}</div></div>
    ${hasAll('sites') ? '<div class="card flush" style="margin-top:14px" id="trash-card" hidden><div class="card-head"><h3 style="margin:0">Recently deleted</h3><span class="small muted">Kept for 30 days. Restore brings back the settings, test mode, the API folder and (if they were deleted) the files.</span></div><div id="trash"></div></div>' : ''}`;

  const list = el.querySelector('#list');
  const fmtWhen = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let trash = [];
  async function loadTrash() {
    const card = el.querySelector('#trash-card');
    if (!card) return;
    try {
      trash = await api(`${base}/sites/trash`);
    } catch {
      trash = [];
    }
    card.hidden = !trash.length;
    el.querySelector('#trash').innerHTML = `<div class="table-wrap"><table><thead><tr><th>Website</th><th>Deleted</th><th>With it</th><th></th></tr></thead><tbody>${trash
      .map(
        (t, i) => `<tr><td><b>${esc(t.name)}</b><div class="small muted">${esc((t.serverNames || []).join(', '))}</div></td>
        <td class="small">${fmtWhen(t.deletedAt)}${t.by ? ` by ${esc(t.by)}` : ''}<div class="muted">kept until ${fmtWhen(t.keepUntil)}</div></td>
        <td class="small">${[t.files ? 'its files' : t.root ? 'files were kept in place' : `app ${esc(t.proxy || '')}`, t.apiServers?.length ? `API folder (${t.apiServers.map(esc).join(', ')})` : '', t.ssl ? 'HTTPS' : '', t.testMode ? 'test mode' : ''].filter(Boolean).join(' · ')}</td>
        <td class="actions"><button class="btn-sm btn-primary" data-action="restore" data-i="${i}">Restore</button><button class="btn-sm btn-danger" data-action="forget" data-i="${i}">Delete for good</button></td></tr>`,
      )
      .join('')}</tbody></table></div>`;
  }

  const previewUrl = (s) => `${s.ssl ? 'https' : 'http'}://${s.serverNames[0]}/__serverboy-preview?t=${s.previewToken}`;

  async function load() {
    try {
      const r = await api(`${base}/sites`);
      if (!r.installed) {
        list.innerHTML = `<div class="empty">Nginx is not installed yet. <a href="#/s/${server.id}/apps">Install it from the App Store</a>.</div>`;
        return;
      }
      sites = r.sites;
      list.innerHTML = `<div class="table-wrap"><table>
        <thead><tr><th>Site</th><th>Serves</th><th>Status</th><th>SSL</th><th></th></tr></thead>
        <tbody>${sites
          .map(
            (s, i) => `<tr>
            <td><b>${esc(s.name)}</b>${s.serverboy ? ' <span class="badge accent" title="This address serves Serverboy. It is protected: it cannot be deleted, disabled, put in test mode or edited here.">🛡 Serverboy itself</span>' : ''}<div class="small muted">${s.serverNames.map(esc).join(', ')}</div></td>
            <td class="mono small">${s.proxy ? `→ ${esc(s.proxy)}` : esc(s.root || '')}</td>
            <td>${!s.enabled ? '<span class="badge">disabled</span>' : s.testMode ? '<span class="badge warn" title="Only people with the preview link can see it">test mode</span>' : '<span class="badge ok">live</span>'}</td>
            <td>${s.ssl ? '<span class="badge ok">https</span>' : s.access === 'view' ? '<span class="badge">no SSL</span>' : `<span class="badge" title="Works over http. HTTPS is optional.">http</span> <button class="btn-sm" data-action="ssl" data-i="${i}" title="Optional: a free certificate from Let's Encrypt">Add HTTPS</button>`}</td>
            <td class="actions">
              ${s.serverNames[0] && s.serverNames[0] !== '_' ? (s.testMode ? `<a class="btn btn-sm" href="${esc(previewUrl(s))}" target="_blank" rel="noopener" title="Opens the site with the preview link">Preview</a><button class="btn-sm" data-action="copyPreview" data-i="${i}" title="Copy the preview link to share">⧉ Link</button>` : `<a class="btn btn-sm" href="${s.ssl ? 'https' : 'http'}://${esc(s.serverNames[0])}" target="_blank" rel="noopener">Visit</a>`) : ''}
              ${s.testMode && can('owner') && s.enabled ? `<button class="btn-sm btn-primary" data-action="goLive" data-i="${i}">Make live</button>` : ''}
              ${!s.serverboy && !s.testMode && s.access !== 'view' && s.enabled && s.serverNames[0] !== '_' ? `<button class="btn-sm" data-action="testMode" data-i="${i}" title="Hide it behind the preview link again">Test mode</button>` : ''}
              ${s.root ? `<button class="btn-sm" data-action="files" data-root="${esc(s.root)}">Files</button>` : ''}
              ${s.root && !s.serverboy && s.root.startsWith(`/var/www/${s.name}`) ? `<button class="btn-sm" data-action="backend" data-i="${i}" title="Run the Node.js backend in this website's folder">${s.proxy ? '⚙ Backend' : 'Backend'}</button>` : ''}
              <button class="btn-sm" data-action="config" data-i="${i}">Config</button>
              ${s.serverboy ? '' : s.access === 'view' ? '<span class="badge">view only</span>' : `<button class="btn-sm" data-action="toggle" data-i="${i}">${s.enabled ? 'Disable' : 'Enable'}</button>`}
              ${hasAll('sites') && !s.serverboy ? `<button class="btn-sm btn-danger" data-action="remove" data-i="${i}">Delete</button>` : ''}
            </td></tr>`,
          )
          .join('')}
        ${sites.length ? '' : '<tr><td colspan="5" class="empty">No websites yet</td></tr>'}
        </tbody></table></div>`;
    } catch (err) {
      list.innerHTML = errorHtml(err);
    }
  }

  // The website's Node.js backend: runs isolated (its own user, sees only this website's folder).
  function backendDialog(s) {
    const url = `${base}/sites/${encodeURIComponent(s.name)}/backend`;
    const editable = s.access !== 'view';
    const m = modal({ title: `Backend of ${s.name}`, wide: true, body: loadingHtml(), actions: [{ label: 'Close' }] });
    const setupForm = (b) => {
      const sug = b.suggested || {};
      return `<form id="be-form">
        <label class="field"><span>Start command</span><input name="startCmd" value="${esc(b.startCmd || sug.startCmd || '')}" placeholder="npm start"><small>${b.configured ? '' : sug.packageJson ? 'Found a package.json: its packages are installed first (npm).' : 'No package.json in the website folder.'}</small></label>
        <div class="grid" style="grid-template-columns:1fr 1fr;gap:12px">
          <label class="field"><span>Send to the backend</span><select name="where"><option value="/" ${!b.path || b.path === '/' ? 'selected' : ''}>The whole website</option><option value="path" ${b.path && b.path !== '/' ? 'selected' : ''}>Only one path (the rest stays as files)</option></select></label>
          <label class="field"><span>Path</span><input name="path" value="${esc(b.path && b.path !== '/' ? b.path : '/api')}" placeholder="/api"></label>
          <label class="field"><span>Folder inside the website (optional)</span><input name="folder" placeholder="backend" value="${esc(b.dir && b.folder && b.dir !== b.folder ? b.dir.slice(b.folder.length + 1) : '')}"><small>Leave empty when server.js is at the top</small></label>
          <label class="field"><span>Port (optional)</span><input name="port" type="number" value="" placeholder="${esc(b.port || 'automatic')}"><small>Only if the code cannot use <span class="mono">process.env.PORT</span></small></label>
        </div>
        <div class="row"><button class="btn-primary">${b.configured ? 'Reinstall and restart' : 'Install and start'}</button></div>
      </form>`;
    };
    const draw = async () => {
      const b = await api(url);
      if (!b.possible) {
        m.body.innerHTML = `<div class="notice">A backend runs from the website's own folder (/var/www/${esc(s.name)}). This website's folder is ${esc(b.folder || 'not set')}.</div>`;
        return;
      }
      const state = b.configured ? (b.running ? (b.listening ? '<span class="badge ok">running</span>' : '<span class="badge warn">starting / not listening</span>') : `<span class="badge bad">${esc(b.state || 'stopped')}</span>`) : '<span class="badge">not set up</span>';
      m.body.innerHTML = `
        <div class="notice small">Runs the Node.js app in this website's folder as its own user: no sudo, and it sees only <span class="mono">/var/www/${esc(s.name)}</span>. It gets its port in <span class="mono">PORT</span>. Database logins for its <span class="mono">.env</span>: Databases → New login (MySQL) or Users (MongoDB).</div>
        <div class="row" style="margin:10px 0">${state}
          ${b.configured ? `<span class="small muted grow">${esc(b.startCmd)} · port ${b.port} · ${b.path === '/' ? 'whole website' : esc(b.path)} · <a href="${esc(b.address)}" target="_blank" rel="noopener">${esc(b.address)}</a></span>` : '<span class="grow"></span>'}
          ${b.configured && editable ? `${b.running ? '<button class="btn-sm" data-be="restart">Restart</button><button class="btn-sm" data-be="stop">Stop</button>' : '<button class="btn-sm btn-primary" data-be="start">Start</button>'}` : ''}
          ${b.configured ? '<button class="btn-sm" data-be="logs">Logs</button>' : ''}
          ${b.configured && editable ? '<button class="btn-sm btn-danger" data-be="remove">Remove</button>' : ''}
        </div>
        <pre class="log hidden" id="be-logs" style="max-height:40vh"></pre>
        ${editable ? `<details ${b.configured ? '' : 'open'} style="margin-top:10px"><summary><b>${b.configured ? 'Change and reinstall' : 'Set up'}</b></summary>${setupForm(b)}</details>` : ''}`;
      const f = m.body.querySelector('#be-form');
      f?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = { startCmd: f.startCmd.value.trim(), path: f.where.value === '/' ? '/' : f.path.value.trim(), folder: f.folder.value.trim(), port: f.port.value ? Number(f.port.value) : undefined };
        const job = await run(f.querySelector('button'), () => api(url, { method: 'POST', body }));
        if (job?.id) {
          m.close?.();
          showJob(server.id, job, { onDone: load });
        }
      });
    };
    m.body.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-be]')?.dataset.be;
      if (!a) return;
      if (a === 'logs') {
        const pre = m.body.querySelector('#be-logs');
        pre.classList.remove('hidden');
        pre.textContent = 'Loading…';
        try {
          pre.textContent = (await api(`${url}/logs?lines=300`)).logs;
          pre.scrollTop = pre.scrollHeight;
        } catch (err) {
          pre.textContent = err.message;
        }
        return;
      }
      if (a === 'remove') {
        if (!(await confirmDialog(`Stop and remove the backend of ${s.name}? The website serves its files again. The files (and node_modules) are kept.`, { danger: true, confirmLabel: 'Remove' }))) return;
        if (await run(e.target, () => api(url, { method: 'DELETE' }), 'Backend removed')) load();
        return draw();
      }
      if (await run(e.target, () => api(`${url}/${a}`, { method: 'POST' }), { start: 'Started', stop: 'Stopped', restart: 'Restarted' }[a])) draw();
    });
    draw().catch((err) => (m.body.innerHTML = errorHtml(err)));
  }

  onAction(el, {
    add: async () => {
      const created = await formDialog({
        title: 'Add website',
        fields: [
          { name: 'domain', label: 'Domain', placeholder: 'example.com', required: true },
          { name: 'www', label: 'Also serve www.<domain>', type: 'checkbox', value: true },
          {
            name: 'type',
            label: 'Type',
            type: 'select',
            value: 'static',
            options: [
              ['static', 'Static website (HTML/CSS/JS files)'],
              ['spa', 'Single-page app (React/Vue/Angular build)'],
              ['php', 'PHP website (WordPress, Laravel…)'],
              ['proxy', 'Reverse proxy to an app port (Node.js, Python…)'],
            ],
          },
          { name: 'port', label: 'App port (reverse proxy only)', type: 'number', placeholder: '3000' },
          { name: 'root', label: 'Document root (optional)', placeholder: '/var/www/<domain>/public_html' },
          { name: 'aliases', label: 'Extra domains (optional)', placeholder: 'app.example.com other.com' },
          { name: 'https', label: 'Also get a free HTTPS certificate now (optional: the website works without it, and you can add it later)', type: 'checkbox', value: false },
          { name: 'email', label: 'Email for certificate renewal notices (only with HTTPS)', type: 'email', placeholder: 'you@example.com' },
        ],
        submitLabel: 'Create website',
        submit: (v) => {
          if (v.https && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v.email || '').trim())) throw new Error('Enter an email for the HTTPS certificate, or untick HTTPS.');
          const { https, email, ...body } = v;
          return api(`${base}/sites`, { method: 'POST', body }).then((site) => ({ ...site, https, email }));
        },
      });
      if (created?.https) {
        // Optional, after the website exists: if the certificate fails, the website still works over http.
        api(`${base}/sites/${encodeURIComponent(created.domain)}/ssl`, { method: 'POST', body: { email: created.email.trim() } })
          .then((job) => showJob(server.id, job, { onDone: load }))
          .catch((err) => toast(`${created.domain} works over http; the HTTPS certificate was not started: ${err.message}`, 'error'));
      }
      if (created) {
        toast(`Website ${created.domain} created in test mode. Use Preview to see it.${created.apis?.routes ? ` Its API folder is back: ${created.apis.routes} API route(s) from ${created.apis.servers.join(', ')}.` : ''}`, 'ok', created.apis?.routes ? 9000 : undefined);
        load();
      }
    },
    backend: ({ i }) => backendDialog(sites[i]),
    files: ({ root }) => {
      sessionStorage.setItem(`sb-files-${server.id}`, root);
      location.hash = `#/s/${server.id}/files`;
    },
    ssl: async ({ i }) => {
      const s = sites[i];
      const v = await formDialog({
        title: `Free HTTPS for ${s.name} (optional)`,
        intro: `The website already works over http; HTTPS is optional. The domain's DNS must already point to <span class="mono">${esc(server.host)}</span>. Certificates renew automatically.`,
        fields: [{ name: 'email', label: 'Your email (for renewal notices)', type: 'email', required: true }],
        submitLabel: 'Get certificate',
        submit: (values) => api(`${base}/sites/${encodeURIComponent(s.name)}/ssl`, { method: 'POST', body: values }),
      });
      if (v?.id) showJob(server.id, v, { onDone: load });
    },
    config: async ({ i }) => {
      const s = sites[i];
      let content;
      try {
        content = (await api(`${base}/sites/${encodeURIComponent(s.name)}/config`)).content;
      } catch (err) {
        return toast(err.message, 'error');
      }
      const body = document.createElement('div');
      const editable = can('owner') && !s.serverboy;
      body.innerHTML = `<textarea spellcheck="false" style="width:100%;height:60vh;white-space:pre" ${editable ? '' : 'readonly'}></textarea><p class="small muted">${
        s.serverboy
          ? 'Read-only: this site serves Serverboy itself, so it is protected from changes here.'
          : can('owner')
          ? 'Saved changes are tested with <span class="mono">nginx -t</span> and rolled back automatically if invalid.'
          : 'Read-only: only the owner can edit raw Nginx configuration.'
      }</p>`;
      body.querySelector('textarea').value = content;
      modal({
        title: `Nginx config: ${s.name}`,
        wide: true,
        body,
        actions: editable ? [
          { label: 'Cancel' },
          {
            label: 'Save & reload',
            className: 'btn-primary',
            onClick: async () => {
              await api(`${base}/sites/${encodeURIComponent(s.name)}/config`, { method: 'PUT', body: { content: body.querySelector('textarea').value } });
              toast('Config saved and Nginx reloaded', 'ok');
              load();
            },
          },
        ] : [{ label: 'Close' }],
      });
    },
    copyPreview: ({ i }) => {
      const url = previewUrl(sites[i]);
      navigator.clipboard?.writeText(url).then(() => toast('Preview link copied. Anyone with it can see the site.', 'ok')).catch(() => modal({ title: 'Preview link', body: `<pre class="log">${esc(url)}</pre>`, actions: [{ label: 'Close' }] }));
    },
    goLive: async ({ i }, btn) => {
      const s = sites[i];
      if (!(await confirmDialog(`Make ${s.name} live? Everyone on the internet can see it, and search engines may list it.`, { confirmLabel: 'Make live' }))) return;
      const ok = await run(btn, () => api(`${base}/sites/${encodeURIComponent(s.name)}/test-mode`, { method: 'POST', body: { on: false } }), `${s.name} is live`);
      if (ok) load();
    },
    testMode: async ({ i }, btn) => {
      const s = sites[i];
      const warn = s.proxy ? ' This site forwards to an app or API: anything that calls it (websites, mobile apps) stops working until it is live again.' : '';
      if (!(await confirmDialog(`Put ${s.name} back in test mode? Visitors see "Coming soon" until it is made live again.${warn}`, { danger: Boolean(s.proxy), confirmLabel: 'Test mode' }))) return;
      const ok = await run(btn, () => api(`${base}/sites/${encodeURIComponent(s.name)}/test-mode`, { method: 'POST', body: { on: true } }), `${s.name} is in test mode`);
      if (ok) load();
    },
    toggle: async ({ i }, btn) => {
      const s = sites[i];
      await run(btn, () => api(`${base}/sites/${encodeURIComponent(s.name)}/toggle`, { method: 'POST', body: { enabled: !s.enabled } }));
      load();
    },
    remove: async ({ i }) => {
      const s = sites[i];
      // What goes offline with it: the APIs in its API folder.
      const apiServers = await api(`${base}/mongo/apis`).then((l) => l.filter((x) => x.site === s.name && !x.copyOf)).catch(() => []);
      const apiCount = apiServers.reduce((n, x) => n + (x.apis || []).length, 0);
      const v = await formDialog({
        title: `Delete ${s.name}?`,
        intro: `The website goes offline right away.${apiCount ? ` <b>Its API folder goes offline too: ${apiCount} API(s) from ${apiServers.map((x) => esc(x.name)).join(', ')}.</b> The APIs and their data are kept.` : ''} It stays in <b>Recently deleted</b> for 30 days, where you can restore it with its settings${apiCount ? ' and API folder' : ''}.`,
        fields: [
          { name: 'deleteFiles', label: `Also delete the website files (/var/www/${s.name}); they are kept in Recently deleted too`, type: 'checkbox' },
          { name: 'confirm', label: `Type the website name to confirm: ${s.name}`, placeholder: s.name, required: true },
        ],
        submitLabel: 'Delete website',
        submit: async (x) => {
          if (String(x.confirm || '').trim().toLowerCase() !== s.name.toLowerCase()) throw new Error(`Type ${s.name} to confirm`);
          return api(`${base}/sites/${encodeURIComponent(s.name)}`, { method: 'DELETE', body: { deleteFiles: Boolean(x.deleteFiles) } });
        },
      });
      if (!v) return;
      toast(`${s.name} deleted. Restore it from Recently deleted (30 days).`, 'ok', 8000);
      load();
      loadTrash();
    },
    restore: async ({ i }, btn) => {
      const t = trash[i];
      const exists = sites.some((x) => x.name === t.name);
      if (exists && !(await confirmDialog(`A website called ${t.name} exists again. Restore the deleted one and replace it? The current one goes to Recently deleted, so you can switch back.`, { confirmLabel: 'Restore and replace' }))) return;
      const r = await run(btn, () => api(`${base}/sites/trash/${encodeURIComponent(t.id)}/restore`, { method: 'POST', body: { replace: exists } }));
      if (!r) return;
      toast(`${t.name} is back${r.apis?.routes ? ` with its API folder (${r.apis.routes} API route(s))` : ''}${r.apis?.error ? `. The API routes need attention: ${r.apis.error}` : ''}.`, r.apis?.error ? 'error' : 'ok', 9000);
      load();
      loadTrash();
    },
    forget: async ({ i }) => {
      const t = trash[i];
      if (!(await confirmDialog(`Delete ${t.name} for good? Its settings${t.files ? ' and files' : ''} cannot be restored after this.`, { danger: true, confirmLabel: 'Delete for good' }))) return;
      if (await run(null, () => api(`${base}/sites/trash/${encodeURIComponent(t.id)}`, { method: 'DELETE' }), 'Deleted for good')) loadTrash();
    },
  });

  load();
  loadTrash();
}
