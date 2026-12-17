(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const frame = $('site'), form = $('fields'), selector = $('screen');
  const names = new Map(Array.from(selector.options, o => [o.value, o.textContent]));
  const panels = '[data-modal-panel],[data-recruit-modal-panel]';
  const prices = ['smartphone','storage','nas-server'].map(key => 'index/forensic-price-' + key);
  const afterLogin = {
    'staff-auth-form':'staff-home', 'partner-auth-form':'partner-home', 'catalog-auth-form':'catalog-home',
    'recruit-admin-auth-form':'contact-admin-control', 'staff-forensics-auth-form':'staff-forensics-resources'
  };
  const files = new Map(), history = [], trail = [];
  let revision, pages, notice, previousNotice, base, current, doc, originals, root, selection;
  let busy = false, viewing = false, lastInput = null, timer;
  const page = () => current.split('/')[0];
  const blank = () => ({values:{}, order:{}, added:{}, deleted:[]});
  const patch = () => pages[page()] ??= blank();
  const snapshot = () => JSON.stringify({pages, notice});
  const changed = () => base !== undefined && snapshot() !== base;

  function element(type, text, css) {
    const el = document.createElement(type);
    if (css) el.className = css;
    if (text != null) el.textContent = text;
    return el;
  }
  function button(text, title, action, css) {
    const b = element('button', text, css);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', action);
    return b;
  }
  function message(text, error=false) {
    const el = $('message');
    el.textContent = text;
    el.classList.toggle('error', error);
    el.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => el.hidden = true, error ? 8000 : 2800);
  }
  function status() {
    const dirty = changed();
    $('state').textContent = busy ? '처리 중…' : dirty ? '저장 전' : viewing ? '미리보기' : '편집 중';
    $('state').classList.toggle('dirty', dirty);
    $('save').disabled = busy || !dirty;
    $('undo').disabled = busy || !history.length;
    $('back').disabled = busy || !trail.length;
    selector.disabled = $('preview').disabled = busy;
    document.body.classList.toggle('busy', busy);
    $('preview').setAttribute('aria-pressed', String(viewing));
    $('preview').querySelector('span').textContent = viewing ? '수정하기' : '미리보기';
  }
  function checkpoint(field=null) {
    if (!field || lastInput !== field) {
      history.push({current, state:snapshot(), scroll:form.scrollTop});
      if (history.length > 40) history.shift();
    }
    lastInput = field;
  }
  async function request(path, options={}) {
    const res = await fetch('/api/homepage' + path, {cache:'no-store', ...options});
    if (res.status === 401 || res.status === 403)
      throw Error('인증이 만료됐습니다. 새 탭에서 관리자 인증 후 이 창에서 다시 시도해 주세요.');
    const data = await res.json().catch(() => null);
    if (!res.ok || !data)
      throw Error(typeof data?.detail === 'string' ? data.detail : '처리하지 못했습니다. 입력 내용을 확인해 주세요.');
    return data;
  }
  async function task(fn) {
    if (busy) return;
    busy = true;
    status();
    try { await fn(); }
    catch (err) { message(err.message, true); }
    finally { busy = false; status(); }
  }
  const css = [
    'html{scroll-behavior:auto!important}body{margin:0}',
    '.home-modal,.recruit-modal{padding:0!important;position:static!important;display:block!important;opacity:1!important}',
    '.home-modal[hidden],.recruit-modal[hidden],.home-modal-backdrop,.recruit-modal-backdrop,[data-removed]{display:none!important}',
    '.home-modal-dialog,.recruit-modal-dialog{max-height:none!important;width:100%!important;transform:none!important;border:none!important;border-radius:0!important;padding:24px!important;box-shadow:none!important}',
    'html.edit [data-cne]:hover,html.edit .selected-field{outline:2px solid #3771f6!important;outline-offset:3px;border-radius:4px;cursor:text}',
    'html.edit a:hover,html.edit [data-modal-target]:hover,html.edit button:hover{cursor:pointer}',
    '.staff-resource-grid{display:grid;gap:12px;padding:12px}',
    '.staff-resource-card{display:flex;justify-content:space-between;padding:18px;color:#243452;text-decoration:none;border:1px solid #dfe6f0;border-radius:14px;font:15px sans-serif}'
  ].join('\n');

  async function load(id, refresh=false, scroll=0, focusItem=null) {
    if (!names.has(id)) return;
    const [key, panel] = id.split('/');
    const oldY = current === id ? doc?.documentElement.scrollTop || 0 : 0;
    if (!doc || page() !== key || refresh) {
      const result = await request('/preview/' + key, {
        method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(pages[key] || {})
      });
      originals = result.fields;
      // The sandbox never executes page scripts, submits forms, or follows downloads.
      const parser = new DOMParser();
      const source = parser.parseFromString(result.html, 'text/html');
      for (const img of source.images) {
        const file = files.get(img.getAttribute('src'));
        if (file) img.src = file.url;
        img.loading = 'lazy';
      }
      source.head.append(element('style',css));
      await new Promise(resolve => {
        frame.onload = resolve;
        frame.srcdoc = '<!doctype html>' + source.documentElement.outerHTML;
      });
      doc = frame.contentDocument;
      doc.addEventListener('click', handleClick, true);
      doc.addEventListener('submit', e => e.preventDefault(), true);
      doc.addEventListener('keydown', shortcut);
    }
    current = id;
    selector.value = id;
    lastInput = null;
    const modal = doc.querySelector('#home-modal,#recruit-modal');
    if (modal) {
      modal.hidden = !panel;
      modal.setAttribute('aria-hidden', String(!panel));
      for (const el of doc.body.children) {
        if (el !== modal && el.matches('.page-bg, main, header, footer')) el.hidden = !!panel;
      }
      for (const el of modal.querySelectorAll(panels)) {
        el.hidden = (el.dataset.modalPanel || el.dataset.recruitModalPanel) !== panel;
      }
      for (const el of modal.querySelectorAll('#homepage-edit-menu,#ledger-key-menu,#partner-delete')) el.hidden = false;
      doc.getElementById('ledger-key-menu')?.parentElement.classList.add('with-ledger-keys');
    }
    root = panel ? modal.querySelector('[data-modal-panel]:not([hidden]),[data-recruit-modal-panel]:not([hidden])') : doc.body;
    if (!root) throw Error('해당 화면을 찾지 못했습니다.');
    const bikeFilter = doc.querySelector('.bike-filter');
    if (bikeFilter) bikeFilter.hidden = false;
    const tab = doc.querySelector('.platform-tab.active,.platform-tab,.bike-filter [data-screen]');
    if (tab) selectPlatform(tab);
    doc.querySelectorAll('input[type=password]').forEach(input=>{input.readOnly=true;input.autocomplete='off';});
    const announcement = doc.getElementById('site-notice-content');
    if (announcement) announcement.textContent = notice;
    doc.documentElement.classList.toggle('edit', !viewing);
    doc.querySelectorAll('details').forEach(d => d.open = !viewing);
    $('title').textContent = names.get(id);
    $('trail').replaceChildren();
    $('tabs').replaceChildren();
    if (id !== 'index') {
      $('trail').append(button('메인 화면','메인 화면으로 이동', () => go('index')), '›');
      const group = selector.selectedOptions[0].parentElement.label;
      if (group) $('trail').append(group);
    }
    if (id.includes('forensic') && !id.includes('staff')) {
      prices.forEach((target,i) => $('tabs').append(button(
        ['스마트폰','저장매체','NAS / 서버'][i], names.get(target), () => go(target), target === id ? 'active' : ''
      )));
    }
    if (id === 'index/staff-forensics-resources') {
      $('tabs').append(button('다운로드 목록', '다운로드 목록 편집', () => go('staff_forensics_links')));
    }
    if (id === 'index') $('tabs').append(button('포렌식 가격표', '가격표 편집', () => go(prices[0])));
    if (!refresh) $('search').value = '';
    buildForm();
    form.scrollTop = scroll;
    doc.documentElement.scrollTop = oldY;
    if (focusItem) {
      $('search').value = '';
      filter();
      const row = form.querySelector('[data-member="' + focusItem + '"]');
      row?.scrollIntoView({block:'center'});
      const target = doc.querySelector('[data-item="' + focusItem + '"]');
      if (target) highlight(target);
    }
  }
  function go(id) {
    if (busy || !names.has(id) || id === current) return;
    task(async () => {
      const previous = current;
      await load(id);
      trail.push(previous);
    });
  }
  function destination(el) {
    const next = afterLogin[el.closest('button[type=submit]')?.form?.id];
    if (next) return 'index/' + next;
    const link = el.closest('[data-modal-target],[data-recruit-modal-target],a[href]');
    if (!link) return;
    const target = link.dataset.modalTarget || link.dataset.recruitModalTarget;
    if (target) return page() + '/' + target;
    const url = new URL(link.getAttribute('href'), location.origin);
    if (url.origin !== location.origin || link.getAttribute('href').startsWith('#')) return;
    if (url.pathname === '/staff/store-materials') return 'store_materials';
    if (url.searchParams.get('staff') === 'resources') return 'index/staff-resources';
    const name = url.pathname.slice(1).replace(/-/g,'_') || 'index';
    const withPanel = name + '/' + url.hash.slice(1);
    return names.has(withPanel) ? withPanel : name;
  }
  function selectPlatform(tab) {
    const isBike = tab.hasAttribute('data-screen');
    for (const control of doc.querySelectorAll(isBike ? '.bike-filter [data-screen]' : '.platform-tab')) {
      const active = control === tab;
      const panel = isBike ? doc.getElementById(control.dataset.screen) :
        doc.querySelector('.platform-panel[data-panel="' + control.dataset.platform + '"]');
      control.classList.toggle('active',active);
      control.setAttribute('aria-selected',String(active));
      if (panel) {
        panel.hidden = !active;
        panel.classList.toggle('active',active);
      }
    }
  }
  function handleClick(event) {
    const el = event.target;
    if (el.closest('summary') && viewing) return;
    const tab = el.closest('.platform-tab,[data-screen]');
    if (tab) {
      event.preventDefault();
      selectPlatform(tab);
      return;
    }
    event.preventDefault();
    if (busy) return;
    if (el.closest('[data-modal-close],[data-recruit-modal-close]')) return go(page());
    const id = destination(el);
    if (names.has(id)) return go(id);
    const href = el.closest('a')?.getAttribute('href');
    if (viewing) {
      if (href?.startsWith('#')) doc.getElementById(href.slice(1))?.scrollIntoView();
      return;
    }
    const node = el.closest('[data-cne],#site-notice-content');
    if (!node) return;
    $('search').value = '';
    filter();
    const key = node.id === 'site-notice-content' ? 'notice' : node.dataset.cne;
    const input = form.querySelector('[data-owner="' + key + '"]');
    if (input) {
      if (input.closest('details')) input.closest('details').open = true;
      input.scrollIntoView({block:'center'});
      input.focus({preventScroll:true});
    }
  }
  function highlight(node) {
    const panel = node.closest('.platform-panel,[id][hidden]');
    if (panel) {
      const tab = Array.from(doc.querySelectorAll('.platform-tab,[data-screen]')).find(b =>
        (b.dataset.platform && b.dataset.platform === panel.dataset.panel) ||
        (b.dataset.screen && b.dataset.screen === panel.id));
      if (tab) selectPlatform(tab);
    }
    selection?.classList.remove('selected-field');
    selection = node;
    node.classList.add('selected-field');
    node.scrollIntoView({block:'center',behavior:'instant'});
  }
  const labels = {H1:'대표 제목', H2:'제목', H3:'소제목', H4:'소제목', P:'본문', SMALL:'설명',
    STRONG:'강조 문구', TH:'열 제목', BUTTON:'버튼', A:'링크 문구', LI:'목록', SUMMARY:'펼침 제목',
    TITLE:'브라우저 제목', LABEL:'입력 항목', OPTION:'선택 항목', image:'이미지', alt:'이미지 설명',
    placeholder:'입력 안내', 'aria-label':'접근성 설명', title:'도움말', href:'연결 주소', content:'검색 설명', notice:'공지 내용'};
  const groupNames = {badge:'배지', menu:'메뉴', row:'항목', card:'카드', section:'섹션', list:'항목'};
  function refresh(focusItem) {
    const top = form.scrollTop;
    task(() => load(current,true,top,focusItem));
  }
  function changeValue(node, attr, key, value) {
    if (key === 'notice') {
      notice = node.textContent = value;
    } else {
      const data = patch().values;
      if (value === originals[key]) delete data[key];
      else data[key] = value;
      if (attr.startsWith('text')) {
        const nodes = Array.from(node.childNodes).filter(child => child.nodeType === 3 && child.data.trim());
        const text = nodes[Number(attr.slice(4))];
        if (text) {
          text.data = text.data.replace(/\S[\s\S]*\S|\S/, () => value || '\u200b');
          if (value.includes('\n')) node.style.whiteSpace = 'pre-line';
        }
      } else if (attr === 'image') {
        return refresh();
      } else if (attr === 'href') {
        if (!value) node.removeAttribute('href');
        else if (/^(https:\/\/|tel:|mailto:|#|\/(?!\/))/i.test(value)) node.setAttribute('href',value);
      } else node.setAttribute(attr, value);
    }
    status();
  }

  function field(node, key, container) {
    const attr = key.split('.')[1] || 'notice';
    const original = key === 'notice' ? previousNotice : originals[key];
    const value = key === 'notice' ? notice : pages[page()]?.values[key] ?? original;
    const field = element('div', null, 'field');
    const isImage = attr === 'image';
    const input = element(isImage ? 'input' : 'textarea');
    input.dataset.owner = node.dataset.cne || 'notice';
    const label = element('label');
    let caption = labels[attr] || labels[node.tagName] || '문구';
    if (node.getAttribute('property')?.startsWith('og:')) {
      caption = {'og:title':'공유 제목','og:description':'공유 설명','og:site_name':'공유 사이트 이름'}[node.getAttribute('property')] || caption;
    }
    if (node.dataset.feedback) {
      caption = {pending:'인증 대기',denied:'인증 실패',missing:'미입력 안내',offline:'연결 오류'}[node.dataset.feedback];
    }
    if (node.tagName === 'TD') {
      const headers = Array.from(node.closest('table').tHead?.rows || []);
      const index = node.cellIndex;
      const last = headers.at(-1);
      const col = last && index - (headers[0].cells.length - last.cells.length);
      caption = ((last && last.cells[col]) || headers[0]?.cells[index])?.textContent || '내용';
    }
    label.append(element('span',caption,'caption'),input);
    const actions = element('div',null,'actions');
    const reset = button('↶','기본값 복원', () => edit(original));
    const clear = button('삭제','이 내용 지우기', () => edit(''),'remove');
    const required = attr.startsWith('text') && node.matches(
      '[data-modal-target="contact-menu"],[data-modal-target="contact-admin-auth"],#recruit-admin-confirm,#homepage-edit-menu');
    function decorate(value) {
      reset.hidden = value === original;
      clear.hidden = !value || required;
      field.classList.toggle('changed',value !== original);
      if (!isImage) {
        input.rows = attr === 'notice' ? 7 : Math.min(7,Math.max(1,value.split('\n').length,Math.ceil(value.length/32)));
      }
      field.dataset.search = [caption, original, value].join(' ').toLowerCase();
    }
    function edit(next, typing=false) {
      if (busy) return;
      checkpoint(typing ? input : null);
      if (!isImage && !typing) input.value = next;
      decorate(next);
      changeValue(node,attr,key,next);
    }
    if (isImage) {
      input.type = 'file';
      input.accept = 'image/jpeg,image/png,image/webp';
      input.onchange = () => {
        const file = input.files[0];
        if (!file) return;
        if (file.size > 8*1024*1024) return message('이미지는 한 장에 8MB까지 등록할 수 있습니다.',true);
        const path = '/homepage/images/' + crypto.randomUUID().replace(/-/g,'');
        files.set(path, {file, url:URL.createObjectURL(file)});
        edit(path);
      };
    } else {
      input.value = value;
      input.maxLength = 20000;
      input.placeholder = original;
      input.oninput = () => edit(input.value,true);
      if (required) input.onblur = () => { if (!input.value.trim()) edit(original); };
    }
    decorate(value);
    input.onfocus = () => highlight(node);
    actions.append(reset,clear);
    field.append(label,actions);
    container.append(field);
  }

  function memberTitle(item, group, container) {
    const id = item.dataset.item;
    const deleted = item.hasAttribute('data-removed');
    const members = Array.from(group.children).filter(child => child.dataset.item);
    const visible = members.filter(child => !child.hasAttribute('data-removed'));
    const index = visible.indexOf(item);
    const caption = item.querySelector('h1,h2,h3,h4,strong,td')?.textContent || item.textContent;
    const title = element('div',null,'item-title' + (deleted ? ' deleted' : ''));
    title.dataset.member = id;
    title.append(element('strong',caption.trim().replace(/\s+/g,' ').slice(0,46) || groupNames[group.dataset.kind]));
    const actions = element('div',null,'actions');
    if (!deleted) {
      for (const delta of [-1,1]) {
        const other = visible[index+delta];
        const move = button(delta<0?'↑':'↓',delta<0?'위로 이동':'아래로 이동',() => {
          checkpoint();
          const keys = members.map(m=>m.dataset.item);
          keys[members.indexOf(item)] = other.dataset.item;
          keys[members.indexOf(other)] = id;
          patch().order[group.dataset.group] = keys;
          refresh(id);
        });
        move.disabled = !other;
        actions.append(move);
      }
    }
    // Keep the CONTACT entry available so a manager can always reopen this editor.
    if (!item.querySelector('[data-modal-target="contact-menu"]') && item.id !== 'staff-forensics-links') {
      actions.append(button(deleted?'복원':'삭제',deleted?'항목 복원':'항목 삭제',()=> {
        if (!deleted && !confirm('이 항목을 삭제할까요? 저장 후에도 이 목록에서 복원할 수 있습니다.')) return;
        checkpoint();
        patch().deleted = deleted ? patch().deleted.filter(key=>key!==id) : [...patch().deleted,id];
        refresh(id);
      },deleted?'':'remove'));
    }
    title.append(actions);
    container.append(title);
  }

  function buildForm() {
    form.replaceChildren();
    const extra = element('details');
    extra.append(element('summary','브라우저 제목 · 이미지 설명 · 접근성'));
    const fields = new Map();
    for (const name of Object.keys(originals)) {
      const id = name.split('.')[0];
      if (!fields.has(id)) fields.set(id,[]);
      fields.get(id).push(name);
    }
    const walk = (node, parent) => {
      if (node !== root && node.matches(panels)) return;
      if (node.dataset.item) {
        memberTitle(node,node.parentElement,parent);
        if (node.hasAttribute('data-removed')) return;
        if (node.tagName === 'TR') {
          const row = element('div',null,'row');
          row.style.setProperty('--columns',Math.min(4,node.cells.length));
          parent.append(row);
          parent = row;
        }
      }
      if (node.matches('h1,h2,h3,.price-subcard h4') && node.textContent.trim()) {
        parent.append(element('div',node.textContent.trim().slice(0,58),'group-name'));
      }
      if (node.id === 'site-notice-content') field(node,'notice',parent);
      if (node.id === 'staff-forensics-links') parent.append(button('다운로드 목록 열기 →','포렌식 다운로드 목록',()=>go('staff_forensics_links'),'jump'));
      for (const key of fields.get(node.dataset.cne) || []) {
        const secondary = node.closest('head') || /\.(aria-label|alt|title)$/.test(key);
        field(node,key,secondary?extra:parent);
      }
      for (const child of node.children) walk(child,parent);
      if (node.matches('a,[data-modal-target],[data-recruit-modal-target],button[type=submit]')) {
        const id = destination(node);
        if (names.has(id) && id !== current) parent.append(button(names.get(id)+' 열기  →',names.get(id)+' 이동',()=>go(id),'jump'));
      }
      if (node.dataset.group && node.id !== 'staff-forensics-links') {
        const label = groupNames[node.dataset.kind] + ' 추가';
        parent.append(button('＋ ' + label,label,()=> {
          checkpoint();
          const id = crypto.randomUUID().replace(/-/g,'').slice(0,16);
          (patch().added[node.dataset.group] ??= []).push(id);
          refresh(id);
        },'add'));
      }
    };
    walk(root,form);
    if (root === doc.body) walk(doc.head,extra);
    if (extra.childElementCount>1) form.append(extra);
    filter();
  }
  function filter() {
    const query = $('search').value.trim().toLowerCase();
    let count = 0;
    for (const field of form.querySelectorAll('.field')) {
      field.hidden = !!query && !field.dataset.search.includes(query);
      if (!field.hidden) count++;
    }
    for (const el of form.querySelectorAll('.item-title,.add,.jump,.group-name')) el.hidden = !!query;
    for (const el of form.querySelectorAll('.row')) el.hidden = !el.querySelector('.field:not([hidden])');
    const extra = form.querySelector('details');
    if (extra) {
      extra.hidden = !extra.querySelector('.field:not([hidden])');
      extra.open = !!query && !extra.hidden;
    }
    $('count').textContent = count + '개 항목';
  }

  function shortcut(e) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      $('save').click();
    }
  }
  document.addEventListener('keydown',shortcut);
  $('screen').onchange = () => {
    const next = selector.value;
    selector.value = current;
    go(next);
  };
  $('search').oninput = () => {filter();form.scrollTop=0;};
  $('back').onclick = () => task(async () => {
    await load(trail.at(-1));
    trail.pop();
  });
  $('undo').onclick = () => task(async () => {
    const last = history.pop();
    ({pages,notice} = JSON.parse(last.state));
    await load(last.current,true,last.scroll);
  });
  $('preview').onclick = () => task(async () => {
    viewing = !viewing;
    document.body.classList.toggle('preview',viewing);
    await load(current,true,form.scrollTop);
  });
  $('save').onclick = () => task(async () => {
    const payload = new FormData();
    const changes = {pages,revision};
    if (notice !== previousNotice) Object.assign(changes,{notice,previousNotice});
    payload.append('changes',JSON.stringify(changes));
    const images = new Set(Object.values(pages).flatMap(p => Object.entries(p.values)
      .filter(([k])=>k.endsWith('.image')).map(([,v])=>v)));
    for (const [path,{file}] of files) if (images.has(path)) payload.append('files',file,path.split('/').at(-1));
    const result = await request('',{method:'POST',body:payload});
    revision = result.revision;
    previousNotice = notice;
    history.length = 0;
    base = snapshot();
    for (const {url} of files.values()) URL.revokeObjectURL(url);
    files.clear();
    message('변경사항을 홈페이지에 저장했습니다.');
    await load(current,true,form.scrollTop);
  });
  window.addEventListener('beforeunload',event => {
    if (base && changed()) {event.preventDefault();event.returnValue='';}
  });
  task(async () => {
    const data = await request('');
    pages = Object.fromEntries(Object.entries(data.pages).map(([name,p])=>[name,{...blank(),...p}]));
    revision = data.revision;
    previousNotice = notice = data.notice;
    base = snapshot();
    await load('index');
  });
})();
