// Shared frontend helpers: API client, escaping, modals, toasts, job viewer, formatters.

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// The Serverboy build this tab runs (set by updates.js). Sent with requests so the owner can
// see who still has to refresh after an update.
export const clientInfo = { build: '' };

// A "Log in as" tab has its own session token, kept only in this tab (sessionStorage).
const VIEW_AS_KEY = 'sb-view-as';
export function viewAsToken() {
  try {
    return sessionStorage.getItem(VIEW_AS_KEY) || '';
  } catch {
    return '';
  }
}
export function setViewAsToken(token) {
  try {
    if (token) sessionStorage.setItem(VIEW_AS_KEY, token);
    else sessionStorage.removeItem(VIEW_AS_KEY);
  } catch {
    /* private mode */
  }
}
// Plain links (downloads) and the terminal socket can't send headers: add the token to the URL.
export function withViewAs(url) {
  const t = viewAsToken();
  return t ? `${url}${url.includes('?') ? '&' : '?'}sbs=${encodeURIComponent(t)}` : url;
}

export async function api(path, { method = 'GET', body, form } = {}) {
  const opts = { method, headers: { 'x-serverboy': '1' } };
  if (clientInfo.build) opts.headers['x-serverboy-client'] = clientInfo.build;
  if (viewAsToken()) opts.headers['x-serverboy-session'] = viewAsToken();
  if (form) opts.body = form;
  else if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, opts);
  const build = res.headers.get('x-serverboy-build');
  if (build && clientInfo.build && build !== clientInfo.build) window.dispatchEvent(new CustomEvent('sb:build', { detail: build }));
  if (res.status === 401 && path !== '/login') {
    if (viewAsToken()) {
      setViewAsToken('');
      window.dispatchEvent(new Event('sb:view-as-ended'));
      throw new Error('The "Log in as" session has ended.');
    }
    window.dispatchEvent(new Event('sb:logout'));
    throw new Error('Your session expired. Please log in again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

export function toast(message, type = 'info', ms = 4500) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? ms * 2 : ms);
}

// Wrap an async action: disables the button while running and shows errors as toasts.
export async function run(button, fn, successMessage) {
  const prev = button?.disabled;
  if (button) button.disabled = true;
  try {
    const result = await fn();
    if (successMessage) toast(successMessage, 'ok');
    return result;
  } catch (err) {
    toast(err.message, 'error');
    return undefined;
  } finally {
    if (button) button.disabled = prev;
  }
}

export function modal({ title, body = '', actions = [], wide = false, onClose }) {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><h2>${esc(title)}</h2><button class="btn-ghost" data-close aria-label="Close">✕</button></div>
      <div class="modal-body"></div>
      ${actions.length ? '<div class="modal-foot"></div>' : ''}
    </div>`;
  const bodyEl = backdrop.querySelector('.modal-body');
  if (typeof body === 'string') bodyEl.innerHTML = body;
  else bodyEl.append(body);
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  // Esc closes only the top window (a job log opened from a dialog closes back to the dialog).
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    const all = document.querySelectorAll('.modal-backdrop');
    if (all[all.length - 1] === backdrop) close();
  };
  document.addEventListener('keydown', onKey);
  backdrop.querySelector('[data-close]').onclick = close;
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  const foot = backdrop.querySelector('.modal-foot');
  for (const a of actions) {
    const b = document.createElement('button');
    b.textContent = a.label;
    b.className = a.className || '';
    b.onclick = async () => {
      if (!a.onClick) return close();
      b.disabled = true;
      try {
        const keepOpen = await a.onClick({ body: bodyEl, close, button: b });
        if (keepOpen !== false) close();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        b.disabled = false;
      }
    };
    foot.append(b);
  }
  document.body.append(backdrop);
  backdrop.querySelector('input, textarea, select')?.focus();
  return { el: backdrop, body: bodyEl, close };
}

export function confirmDialog(message, { title = 'Are you sure?', confirmLabel = 'Confirm', danger = false } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    modal({
      title,
      body: `<p style="margin:0;white-space:pre-wrap">${esc(message)}</p>`,
      onClose: () => !answered && resolve(false),
      actions: [
        { label: 'Cancel' },
        {
          label: confirmLabel,
          className: danger ? 'btn-primary btn-danger-fill' : 'btn-primary',
          onClick: () => {
            answered = true;
            resolve(true);
          },
        },
      ],
    });
  });
}

// fields: [{ name, label, type, value, placeholder, help, options, required }]
export function formHtml(fields) {
  return fields
    .map((f) => {
      if (f.type === 'checkbox') {
        return `<label class="check"><input type="checkbox" name="${f.name}" ${f.value ? 'checked' : ''}> ${esc(f.label)}</label>`;
      }
      let input;
      if (f.type === 'select') {
        input = `<select name="${f.name}">${f.options.map((o) => {
          const [v, l] = Array.isArray(o) ? o : [o, o];
          return `<option value="${esc(v)}" ${String(v) === String(f.value) ? 'selected' : ''}>${esc(l)}</option>`;
        }).join('')}</select>`;
      } else if (f.type === 'textarea') {
        input = `<textarea name="${f.name}" rows="${f.rows || 5}" placeholder="${esc(f.placeholder || '')}">${esc(f.value || '')}</textarea>`;
      } else {
        input = `<input name="${f.name}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}" placeholder="${esc(f.placeholder || '')}" ${f.required ? 'required' : ''} autocomplete="${f.type === 'password' ? 'new-password' : 'off'}">`;
      }
      return `<label class="field"><span>${esc(f.label)}</span>${input}${f.help ? `<small>${f.help}</small>` : ''}</label>`;
    })
    .join('');
}

export function formValues(root) {
  const out = {};
  for (const el of root.querySelectorAll('input[name], select[name], textarea[name]')) {
    out[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return out;
}

// Show a form in a modal; resolves to submit() result, or null if cancelled.
export function formDialog({ title, fields, submitLabel = 'Save', intro = '', wide = false, submit }) {
  return new Promise((resolve) => {
    let done = false;
    modal({
      title,
      wide,
      body: `${intro ? `<div class="notice">${intro}</div>` : ''}<form>${formHtml(fields)}</form>`,
      onClose: () => !done && resolve(null),
      actions: [
        { label: 'Cancel' },
        {
          label: submitLabel,
          className: 'btn-primary',
          onClick: async ({ body }) => {
            const values = formValues(body);
            const result = submit ? await submit(values) : values;
            done = true;
            resolve(result ?? values);
          },
        },
      ],
    });
  });
}

// Live log viewer for a background job. Resolves when the modal closes with the final status.
export function showJob(serverId, job, { onDone } = {}) {
  const body = document.createElement('div');
  body.innerHTML = `
    <div class="row" style="margin-bottom:10px"><span class="job-status"></span><span class="muted small">You can close this window; the task keeps running. See Tasks.</span></div>
    <pre class="log"></pre>`;
  const pre = body.querySelector('pre');
  const statusEl = body.querySelector('.job-status');
  let offset = 0;
  let stopped = false;
  let notified = false;
  const m = modal({ title: job.title, body, wide: true, actions: [{ label: 'Close' }], onClose: () => (stopped = true) });

  const tick = async () => {
    if (stopped) return;
    try {
      const j = await api(`/servers/${serverId}/jobs/${job.id}?offset=${offset}`);
      const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
      if (j.restart) pre.textContent = j.log;
      else pre.textContent += j.log;
      offset = j.offset;
      if (atBottom) pre.scrollTop = pre.scrollHeight;
      statusEl.innerHTML = statusBadge(j.status);
      if (j.status !== 'running') {
        if (!notified) {
          notified = true;
          toast(`${j.title}: ${j.status === 'success' ? 'finished' : 'failed'}`, j.status === 'success' ? 'ok' : 'error');
          onDone?.(j);
        }
        return;
      }
    } catch (err) {
      statusEl.innerHTML = `<span class="badge bad">${esc(err.message)}</span>`;
    }
    setTimeout(tick, 1000);
  };
  tick();
  return m;
}

export function statusBadge(status) {
  const map = { running: 'accent', success: 'ok', failed: 'bad', active: 'ok', online: 'ok', inactive: '', failed_: 'bad', stopped: 'warn', errored: 'bad' };
  const cls = map[status] ?? '';
  const icon = status === 'running' ? '<span class="spinner" style="width:10px;height:10px;border-width:2px"></span> ' : '';
  return `<span class="badge ${cls}">${icon}${esc(status)}</span>`;
}

export function fmtBytes(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtDuration(seconds) {
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

export function fmtDate(ms) {
  if (!ms) return '–';
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export const loadingHtml = (text = 'Loading…') => `<div class="loading"><span class="spinner"></span>${esc(text)}</div>`;

export function errorHtml(err) {
  return `<div class="notice bad"><strong>Something went wrong.</strong><br><span style="white-space:pre-wrap">${esc(err.message || err)}</span></div>`;
}

// Delegate clicks on [data-action] elements to handlers[action](dataset, element).
// Calling it again on the same root replaces the previous handlers (views re-render in place).
export function onAction(root, handlers) {
  if (root._sbOnAction) root.removeEventListener('click', root._sbOnAction);
  root._sbOnAction = (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || !root.contains(el)) return;
    const handler = handlers[el.dataset.action];
    if (handler) {
      e.preventDefault();
      handler(el.dataset, el, e);
    }
  };
  root.addEventListener('click', root._sbOnAction);
}

export function randomPassword(len = 20) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return [...bytes].map((b) => chars[b % chars.length]).join('');
}

// The logged-in user (set by app.js from /api/me). The server enforces permissions; this only
// hides buttons the user could not use anyway.
export const session = { user: null };

export function can(permission) {
  const u = session.user;
  if (!u) return false;
  if (u.isOwner) return true;
  if (permission === 'owner') return false;
  return !permission || u.permissions.includes(permission);
}

// Whether the user may use every website / database ('sites' | 'databases'), not just chosen ones.
export function hasAll(kind) {
  const u = session.user;
  return Boolean(u) && (u.isOwner || !Array.isArray(u.scope?.[kind]));
}

// A floating panel next to a button (menus, the "Needs attention" list). Closes on a click
// outside, Esc or scrolling the page. Only one is open at a time.
export function popover(anchor, el, { className = '', onClose } = {}) {
  document.querySelectorAll('.popover').forEach((m) => m._close?.());
  el.classList.add('popover', ...className.split(' ').filter(Boolean));
  document.body.append(el);
  const place = () => {
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    el.style.position = 'fixed';
    el.style.right = 'auto';
    el.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
    el.style.top = `${r.bottom + 6 + h > window.innerHeight - 8 && r.top - h - 6 > 8 ? r.top - h - 6 : r.bottom + 6}px`;
  };
  place();
  const onDoc = (e) => !el.contains(e.target) && !anchor.contains(e.target) && close();
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    close();
    anchor.focus();
  };
  const onScroll = (e) => !el.contains(e.target) && close();
  anchor.setAttribute('aria-expanded', 'true');
  function close() {
    el.remove();
    anchor.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onDoc, true);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', close);
    onClose?.();
  }
  el._close = close;
  setTimeout(() => {
    document.addEventListener('mousedown', onDoc, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
  });
  return { close, place };
}

// What the person chose to ignore, per browser: { [scope]: { [id]: time } }. An id should
// change when the problem changes (for example it names the APIs), so a new problem shows again.
const IGNORED_KEY = 'sb-ignored';
function ignoredOf(scope) {
  try {
    return JSON.parse(localStorage.getItem(IGNORED_KEY) || '{}')[scope] || {};
  } catch {
    return {};
  }
}
function setIgnored(scope, id, on) {
  try {
    const all = JSON.parse(localStorage.getItem(IGNORED_KEY) || '{}');
    all[scope] = all[scope] || {};
    if (on) all[scope][id] = Date.now();
    else delete all[scope][id];
    localStorage.setItem(IGNORED_KEY, JSON.stringify(all));
  } catch {
    /* private window: ignoring lasts until the page reloads */
  }
}

// "Needs attention" button for a page header: a count, coloured by the worst item, that opens a
// list where each item can be fixed (its actions) or ignored; ignored ones stay one click away.
//   items: [{ id, level: 'bad'|'warn'|'info', title, detail?, actions?: [{ label, onClick, primary?, danger? }] }]
// Returns the button (to put in the page), or null when there is nothing at all.
const LEVELS = { bad: 0, warn: 1, info: 2 };
export function attentionButton(scope, items) {
  if (!items.length) return null;
  const memo = {};
  const ignored = () => Object.assign(ignoredOf(scope), memo);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-sm attn-btn';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  let panel = null;
  const sorted = [...items].sort((a, b) => LEVELS[a.level] - LEVELS[b.level]);
  const paint = () => {
    const ign = ignored();
    const open = sorted.filter((i) => !ign[i.id]);
    const worst = open[0]?.level;
    btn.className = `btn-sm attn-btn ${worst ? `attn-${worst}` : 'attn-none'}`;
    btn.innerHTML = open.length ? `<span class="attn-dot"></span>${open.length} to check` : '✓ All checked';
    btn.title = open.length ? 'Things on this page that need attention' : `${sorted.length} ignored item(s)`;
  };
  const draw = (showIgnored) => {
    const ign = ignored();
    const open = sorted.filter((i) => !ign[i.id]);
    const hidden = sorted.filter((i) => ign[i.id]);
    const row = (it, isIgnored) => {
      const li = document.createElement('li');
      li.className = `attn-item attn-${it.level}${isIgnored ? ' ignored' : ''}`;
      li.innerHTML = `<div class="attn-title">${it.title}</div>${it.detail ? `<div class="attn-detail">${it.detail}</div>` : ''}<div class="attn-acts"></div>`;
      const acts = li.querySelector('.attn-acts');
      for (const a of isIgnored ? [] : it.actions || []) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `btn-sm ${a.primary ? 'btn-primary' : ''} ${a.danger ? 'btn-danger' : ''}`;
        b.textContent = a.label;
        b.onclick = () => {
          panel?.close();
          a.onClick();
        };
        acts.append(b);
      }
      const t = document.createElement('button');
      t.type = 'button';
      t.className = 'btn-sm btn-ghost attn-ignore';
      t.textContent = isIgnored ? 'Show again' : 'Ignore';
      t.title = isIgnored ? 'Count it again' : 'Hide it in this browser until it changes';
      t.onclick = () => {
        if (isIgnored) delete memo[it.id];
        else memo[it.id] = Date.now();
        setIgnored(scope, it.id, !isIgnored);
        paint();
        fill(showIgnored);
      };
      acts.append(t);
      return li;
    };
    const box = document.createElement('div');
    box.innerHTML = `<div class="attn-head"><b>Needs attention</b><span class="muted small">${open.length ? `${open.length} open` : 'Nothing open'}</span></div>`;
    const ul = document.createElement('ul');
    ul.className = 'attn-list';
    open.forEach((it) => ul.append(row(it, false)));
    if (!open.length) ul.innerHTML = '<li class="attn-empty">All checked. Ignored items are below.</li>';
    box.append(ul);
    if (hidden.length) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn-ghost btn-sm attn-more';
      more.textContent = showIgnored ? `Hide ignored (${hidden.length})` : `Show ignored (${hidden.length})`;
      more.onclick = () => fill(!showIgnored);
      box.append(more);
      if (showIgnored) {
        const ul2 = document.createElement('ul');
        ul2.className = 'attn-list';
        hidden.forEach((it) => ul2.append(row(it, true)));
        box.append(ul2);
      }
    }
    return box;
  };
  function fill(showIgnored) {
    if (!panel) return;
    panel.el.replaceChildren(draw(showIgnored));
    panel.place();
  }
  btn.onclick = () => {
    if (panel) return panel.close();
    const el = document.createElement('div');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Needs attention');
    const p = popover(btn, el, { className: 'attn-panel', onClose: () => (panel = null) });
    panel = { el, place: p.place, close: p.close };
    fill(false);
    el.querySelector('button')?.focus();
  };
  paint();
  return btn;
}

// A small popup menu next to a button: items [{ label, onClick, href, danger, disabled, title }] or
// 'divider' / { head: 'text' }. Closes on a click outside, Esc, scrolling or choosing an item.
export function popMenu(anchor, items) {
  const m = document.createElement('div');
  m.className = 'menu pop-menu';
  m.setAttribute('role', 'menu');
  for (const it of items.filter(Boolean)) {
    if (it === 'divider') {
      m.append(document.createElement('hr'));
      continue;
    }
    if (it.head) {
      const h = document.createElement('div');
      h.className = 'menu-head';
      h.textContent = it.head;
      m.append(h);
      continue;
    }
    const a = document.createElement('a');
    a.href = it.href || '#';
    a.textContent = it.label;
    a.setAttribute('role', 'menuitem');
    if (it.title) a.title = it.title;
    if (it.danger) a.classList.add('danger');
    if (it.disabled) a.classList.add('disabled');
    a.onclick = (e) => {
      if (it.disabled) return e.preventDefault();
      if (!it.href) e.preventDefault();
      close();
      it.onClick?.();
    };
    m.append(a);
  }
  const { close } = popover(anchor, m);
  m.querySelector('a:not(.disabled)')?.focus();
  return { close };
}
