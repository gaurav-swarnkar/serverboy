// Messages: the owner writes to one person, several or everyone; members read, reply, and can
// write to the owner.  #/messages, #/messages/<id>, #/messages/new[/<personId>]
import { api, esc, toast, run, confirmDialog, loadingHtml, errorHtml, fmtDate, session } from '../ui.js';
import { avatarHtml } from './people.js';
import { refreshUnread } from '../updates.js';

// Survives moving between conversations (each click re-renders the page).
const ui = { tab: null, filter: 'all', q: '', picked: new Set() };
const TABS = [
  ['people', 'People'],
  ['system', 'Serverboy alerts'],
];

export async function render(el, { rest }) {
  const owner = session.user.isOwner;
  el.innerHTML = `<div class="page-head"><div><h1>Messages</h1><div class="sub">${owner ? 'Write to one person, a few, or the whole team. Serverboy\'s alerts have their own tab.' : 'Messages from the owner. You can reply, or write to the owner.'}</div></div>
    <div class="row"><a class="btn btn-primary" href="#/messages/new">${owner ? '✉ New message' : '✉ Message the owner'}</a></div></div>
    <div id="msg-body">${loadingHtml()}</div>`;
  const body = el.querySelector('#msg-body');
  let list;
  let people;
  try {
    [list, people] = await Promise.all([api('/messages'), api('/people')]);
  } catch (err) {
    body.innerHTML = errorHtml(err);
    return;
  }
  refreshUnread();
  const byId = new Map(people.people.map((p) => [p.id, p]));
  const selected = rest[0] && rest[0] !== 'new' ? rest[0] : null;
  const composing = rest[0] === 'new';
  const open = list.find((m) => m.id === selected);
  const hasSystem = list.some((m) => m.system);
  // Open the tab of the conversation being read; else the last tab, else where the unread ones are.
  if (open) ui.tab = open.system ? 'system' : 'people';
  if (!ui.tab || (ui.tab === 'system' && !hasSystem && !owner)) ui.tab = !list.some((m) => !m.system && m.unread) && list.some((m) => m.system && m.unread) ? 'system' : 'people';
  const ids = new Set(list.map((m) => m.id));
  for (const id of ui.picked) if (!ids.has(id)) ui.picked.delete(id);

  const inTab = (m) => (ui.tab === 'system' ? m.system : !m.system);
  const matches = (m) => {
    if (ui.filter === 'unread' && !m.unread) return false;
    if (ui.filter === 'starred' && !m.starred) return false;
    if (!ui.q) return true;
    const hay = [m.subject, m.body, m.from.name, ...(m.to === 'all' ? ['everyone'] : m.to.map((t) => t.name)), ...m.replies.map((r) => `${r.fromName} ${r.body}`)].join(' ').toLowerCase();
    return ui.q
      .toLowerCase()
      .split(/\s+/)
      .every((w) => hay.includes(w));
  };
  const visible = () => list.filter((m) => inTab(m) && matches(m));
  const count = (tab) => list.filter((m) => (tab === 'system' ? m.system : !m.system) && m.unread).length;
  const showTabs = owner || hasSystem;

  body.innerHTML = `<div class="grid msg-layout">
      <div class="card flush msg-pane">
        ${showTabs ? `<div class="tabs msg-tabs">${TABS.map(([id, label]) => `<button class="${ui.tab === id ? 'active' : ''}" data-tab="${id}">${label}${count(id) ? ` <span class="badge accent">${count(id)}</span>` : ''}</button>`).join('')}</div>` : ''}
        <div class="msg-tools">
          <input type="search" id="msg-q" placeholder="Search messages…" value="${esc(ui.q)}">
          <select id="msg-filter" title="Show">${[
            ['all', 'All'],
            ['unread', 'Unread'],
            ['starred', 'Starred'],
          ]
            .map(([v, l]) => `<option value="${v}" ${ui.filter === v ? 'selected' : ''}>${l}</option>`)
            .join('')}</select>
        </div>
        <div class="msg-bulk" id="msg-bulk"></div>
        <div class="msg-list" id="msg-list"></div>
      </div>
      <div id="msg-main"></div>
    </div>`;
  const listEl = body.querySelector('#msg-list');
  const bulkEl = body.querySelector('#msg-bulk');

  const item = (m) => `<div class="msg-item ${m.id === selected ? 'active' : ''} ${m.unread ? 'unread' : ''} ${ui.picked.has(m.id) ? 'picked' : ''}" data-id="${esc(m.id)}">
      <input type="checkbox" class="msg-pick" data-id="${esc(m.id)}" ${ui.picked.has(m.id) ? 'checked' : ''} title="Select" aria-label="Select">
      <a class="msg-link" href="#/messages/${m.id}">
        ${m.system ? `<span class="msg-sys ${m.level === 'important' ? 'bad' : 'ok'}" title="${m.level === 'important' ? 'Problem' : 'Fixed / information'}">${m.level === 'important' ? '!' : '✓'}</span>` : avatarHtml(byId.get(m.from.id) || { name: m.from.name }, 32)}
        <div class="grow" style="min-width:0">
          <div class="row" style="gap:6px"><b class="grow msg-subject">${esc(m.subject)}</b>${!m.system && m.level === 'important' ? '<span class="badge warn">important</span>' : ''}</div>
          <div class="small muted msg-meta">${m.system ? esc(firstLine(m.replies.length ? m.replies[m.replies.length - 1].body : m.body)) : `${esc(m.from.name)} → ${m.to === 'all' ? 'everyone' : esc(m.to.map((t) => t.name).join(', '))}`}${m.replies.length ? ` · ${m.replies.length} ${m.system ? 'update' : 'repl'}${m.replies.length === 1 ? (m.system ? '' : 'y') : m.system ? 's' : 'ies'}` : ''}</div>
        </div>
      </a>
      <div class="msg-side">
        <span class="small muted" style="white-space:nowrap">${fmtDate(m.lastAt).replace(/,? \d{4}/, '')}</span>
        <button class="msg-star ${m.starred ? 'on' : ''}" data-star="${esc(m.id)}" title="${m.starred ? 'Unstar' : 'Star'}" aria-label="Star">${m.starred ? '★' : '☆'}</button>
      </div>
    </div>`;

  function drawList() {
    const v = visible();
    listEl.innerHTML =
      v.map(item).join('') ||
      `<div class="empty">${ui.q || ui.filter !== 'all' ? 'Nothing matches.' : ui.tab === 'system' ? 'No alerts from Serverboy.' : 'No messages yet.'}</div>`;
    drawBulk();
  }
  function drawBulk() {
    const v = visible();
    const picked = v.filter((m) => ui.picked.has(m.id));
    const all = v.length && picked.length === v.length;
    const unreadHere = v.filter((m) => m.unread).length;
    bulkEl.innerHTML = picked.length
      ? `<label class="check"><input type="checkbox" id="msg-all" ${all ? 'checked' : ''}> <b>${picked.length}</b>&nbsp;selected</label>
         <button class="btn-sm" data-bulk="read">Mark read</button>
         <button class="btn-sm" data-bulk="unread">Mark unread</button>
         <button class="btn-sm" data-bulk="${picked.every((m) => m.starred) ? 'unstar' : 'star'}">${picked.every((m) => m.starred) ? 'Unstar' : 'Star'}</button>
         <button class="btn-sm btn-danger" data-bulk="delete">Delete</button>
         <button class="btn-sm" data-bulk="clear" title="Clear the selection">✕</button>`
      : `<label class="check" title="Select all shown"><input type="checkbox" id="msg-all" ${v.length ? '' : 'disabled'}> Select all</label>
         <span class="grow"></span>
         ${unreadHere ? '<button class="btn-sm" data-bulk="allread">Mark all read</button>' : ''}`;
    const box = bulkEl.querySelector('#msg-all');
    if (box) box.indeterminate = picked.length > 0 && !all;
  }

  async function bulk(action, chosen) {
    if (!chosen.length) return;
    if (action === 'delete') {
      const people = chosen.filter((m) => !m.system).length;
      const msg = owner
        ? `Delete ${chosen.length} conversation(s)?${people ? ` ${people} of them are with people and are deleted for everyone in them.` : ''}${chosen.some((m) => m.system) ? ' Problems that still exist stay on the server dashboard.' : ''}`
        : `Delete ${chosen.length} conversation(s) for you? Others still have them; a new reply brings a conversation back.`;
      if (!(await confirmDialog(msg, { danger: true, confirmLabel: 'Delete' }))) return;
    }
    const r = await run(null, () => api('/messages/bulk', { method: 'POST', body: { action, ids: chosen.map((m) => m.id) } }));
    if (!r) return;
    const set = new Set(chosen.map((m) => m.id));
    if (action === 'delete') {
      list = list.filter((m) => !set.has(m.id));
      for (const id of set) ui.picked.delete(id);
      toast(`Deleted ${r.count} conversation(s)`, 'ok');
      if (selected && set.has(selected)) return void (location.hash = '#/messages');
    } else {
      for (const m of list) {
        if (!set.has(m.id)) continue;
        if (action === 'read' || action === 'unread') m.unread = action === 'unread';
        else m.starred = action === 'star';
      }
    }
    refreshUnread();
    drawTabs();
    drawList();
  }
  function drawTabs() {
    body.querySelectorAll('.msg-tabs button').forEach((b) => {
      const id = b.dataset.tab;
      b.classList.toggle('active', id === ui.tab);
      b.innerHTML = `${TABS.find((t) => t[0] === id)[1]}${count(id) ? ` <span class="badge accent">${count(id)}</span>` : ''}`;
    });
  }

  body.querySelector('.msg-pane').addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('.msg-tabs button')) {
      ui.tab = t.closest('button').dataset.tab;
      ui.picked.clear();
      drawTabs();
      return drawList();
    }
    const star = t.closest('[data-star]');
    if (star) {
      const m = list.find((x) => x.id === star.dataset.star);
      return bulk(m.starred ? 'unstar' : 'star', [m]);
    }
    const b = t.closest('[data-bulk]');
    if (!b) return;
    const v = visible();
    const a = b.dataset.bulk;
    if (a === 'clear') {
      ui.picked.clear();
      return drawList();
    }
    if (a === 'allread') return bulk('read', v.filter((m) => m.unread));
    bulk(
      a,
      v.filter((m) => ui.picked.has(m.id)),
    );
  });
  let lastPick = null;
  body.querySelector('.msg-pane').addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'msg-filter') {
      ui.filter = t.value;
      return drawList();
    }
    if (t.id === 'msg-all') {
      const v = visible();
      if (t.checked) v.forEach((m) => ui.picked.add(m.id));
      else v.forEach((m) => ui.picked.delete(m.id));
      return drawList();
    }
    if (t.classList.contains('msg-pick')) {
      const v = visible();
      const id = t.dataset.id;
      // Shift-click selects the range since the last one ticked.
      if (t._shift && lastPick) {
        const [a, b] = [v.findIndex((m) => m.id === lastPick), v.findIndex((m) => m.id === id)].sort((x, y) => x - y);
        if (a >= 0) v.slice(a, b + 1).forEach((m) => (t.checked ? ui.picked.add(m.id) : ui.picked.delete(m.id)));
      }
      if (t.checked) ui.picked.add(id);
      else ui.picked.delete(id);
      lastPick = id;
      t.closest('.msg-item').classList.toggle('picked', t.checked);
      return t._shift ? drawList() : drawBulk();
    }
  });
  // Remember Shift on the click that changes a checkbox (the change event does not carry it).
  listEl.addEventListener('click', (e) => {
    if (e.target.classList.contains('msg-pick')) e.target._shift = e.shiftKey;
  });
  let typing;
  body.querySelector('#msg-q').addEventListener('input', (e) => {
    clearTimeout(typing);
    typing = setTimeout(() => {
      ui.q = e.target.value.trim();
      drawList();
    }, 150);
  });
  drawList();

  const main = body.querySelector('#msg-main');
  if (composing) compose(main, people, rest[1]);
  else if (selected) thread(main, open, byId, people);
  else main.innerHTML = `<div class="card empty">${list.length ? 'Choose a message on the left. Tick several to mark them read, star or delete them together (Shift-click ticks a range).' : owner ? 'Send your first message with ✉ New message.' : 'No messages yet.'}</div>`;
}

const firstLine = (t) => String(t || '').split('\n').find((l) => l.trim()) || '';

function compose(main, people, toId) {
  const owner = session.user.isOwner;
  const others = people.people.filter((p) => p.id !== people.me && !p.disabled);
  main.innerHTML = `<form class="card" id="msg-form">
    <h3 style="margin-top:0">${owner ? 'New message' : 'Message to the owner'}</h3>
    ${
      owner
        ? `<div class="field"><span>To</span>
        <label class="check"><input type="radio" name="toMode" value="all" ${toId ? '' : 'checked'}> Everyone (${others.length})</label>
        <label class="check"><input type="radio" name="toMode" value="some" ${toId ? 'checked' : ''}> Chosen people</label>
        <div id="msg-people" class="msg-people ${toId ? '' : 'hidden'}">${others
          .map((p) => `<label class="check msg-person">${avatarHtml(p, 24)}<input type="checkbox" value="${esc(p.id)}" ${p.id === toId ? 'checked' : ''}> ${esc(p.name)} <span class="muted small">${esc(p.profile?.title || p.role)}</span></label>`)
          .join('')}</div></div>`
        : ''
    }
    <label class="field"><span>Subject</span><input name="subject" maxlength="150" required></label>
    <label class="field"><span>Message</span><textarea name="body" rows="7" maxlength="10000" required></textarea></label>
    ${owner ? '<label class="check"><input type="checkbox" name="important"> Important (highlighted for everyone)</label>' : ''}
    <div class="row"><button class="btn-primary">Send</button><a class="btn" href="#/messages">Cancel</a></div>
  </form>`;
  const f = main.querySelector('#msg-form');
  f.addEventListener('change', (e) => {
    if (e.target.name === 'toMode') main.querySelector('#msg-people').classList.toggle('hidden', e.target.value !== 'some');
  });
  f.addEventListener('submit', async () => {
    let to = null;
    if (owner) {
      to = f.toMode.value === 'all' ? 'all' : [...main.querySelectorAll('#msg-people input:checked')].map((i) => i.value);
      if (Array.isArray(to) && !to.length) return toast('Tick at least one person', 'error');
    }
    const r = await run(f.querySelector('button'), () => api('/messages', { method: 'POST', body: { to, subject: f.subject.value, body: f.body.value, level: f.important?.checked ? 'important' : 'normal' } }), 'Message sent');
    if (r) location.hash = `#/messages/${r.id}`;
  });
}

async function thread(main, m, byId, people) {
  if (!m) {
    main.innerHTML = '<div class="card empty">This message no longer exists.</div>';
    return;
  }
  const total = m.to === 'all' ? people.people.filter((p) => !p.disabled && p.id !== m.from.id).length : m.to.length;
  const bubble = (fromId, fromName, text, at) => `<div class="msg-bubble ${fromId === people.me ? 'mine' : ''}">
      ${avatarHtml(byId.get(fromId) || { name: fromName }, 32)}
      <div class="grow" style="min-width:0"><div class="small"><b>${esc(fromName)}</b> <span class="muted">${fmtDate(at)}</span></div><div class="msg-text">${esc(text)}</div></div>
    </div>`;
  main.innerHTML = `<div class="card">
      <div class="row"><h2 class="grow" style="margin:0">${esc(m.subject)}</h2>${m.level === 'important' ? '<span class="badge warn">important</span>' : ''}<button class="btn-sm" id="msg-unread" title="Show it as unread again">Mark unread</button><button class="btn-sm btn-danger" id="msg-del">Delete</button></div>
      <div class="small muted" style="margin:4px 0 12px">To ${m.to === 'all' ? 'everyone' : esc(m.to.map((t) => t.name).join(', '))}${m.from.id === people.me ? ` · read by ${m.readCount} of ${total}` : ''}</div>
      ${bubble(m.from.id, m.from.name, m.body, m.createdAt)}
      ${m.replies.map((r) => bubble(r.fromId, r.fromName, r.body, r.at)).join('')}
      ${m.system ? '<p class="small muted" style="margin-top:12px">Sent by Serverboy. Its reminders and the "Fixed" message are added here.</p>' : `<form id="msg-reply" style="margin-top:12px"><textarea name="body" rows="3" placeholder="Write a reply…" required></textarea><div class="row" style="margin-top:6px"><button class="btn-primary">Reply</button></div></form>`}
    </div>`;
  if (m.unread) {
    api(`/messages/${m.id}/read`, { method: 'POST' })
      .then(() => {
        document.querySelector(`.msg-item[href="#/messages/${m.id}"]`)?.classList.remove('unread');
        refreshUnread();
      })
      .catch(() => {});
  }
  main.querySelector('#msg-reply')?.addEventListener('submit', async (e) => {
    const f = e.target;
    const ok = await run(f.querySelector('button'), () => api(`/messages/${m.id}/reply`, { method: 'POST', body: { body: f.body.value } }), 'Reply sent');
    if (ok) window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  main.querySelector('#msg-unread').addEventListener('click', async () => {
    const ok = await run(null, () => api('/messages/bulk', { method: 'POST', body: { action: 'unread', ids: [m.id] } }), 'Marked unread');
    if (ok) {
      refreshUnread();
      location.hash = '#/messages';
    }
  });
  main.querySelector('#msg-del')?.addEventListener('click', async () => {
    if (!(await confirmDialog(session.user.isOwner ? (m.system ? 'Delete this alert conversation?' : 'Delete this conversation for everyone?') : 'Delete this conversation for you? Others still have it; a new reply brings it back.', { danger: true, confirmLabel: 'Delete' }))) return;
    const ok = await run(null, () => api(`/messages/${m.id}`, { method: 'DELETE' }), 'Deleted');
    if (ok) location.hash = '#/messages';
  });
}
