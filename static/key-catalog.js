(() => {
  'use strict';
  const panel = document.getElementById('key-catalog');
  const dialog = panel.closest('.home-modal-dialog');
  const get = name => document.getElementById('catalog-' + name);
  const table = get('table');
  const search = get('search');
  const editor = get('editor');
  const tabs = [...get('tabs').querySelectorAll('button')];
  const ruleList = get('rules');
  const norm = text => text.normalize('NFC').toLowerCase().replace(/\s+/g, '');
  let records = [];
  let category = '전체';
  let editing = null;
  let session;
  let scrollTop = 0;

  function node(parent, tag, text, className) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (className) el.className = className;
    parent.append(el);
    return el;
  }

  function message(text, error = false) {
    get('message').textContent = text;
    get('message').dataset.error = String(error);
  }

  function saving(busy) {
    for (const control of editor.elements) control.disabled = busy;
  }

  function clear() {
    session?.abort();
    records = [];
    category = '전체';
    editing = null;
    search.value = '';
    get('view').inert = false;
    get('add').disabled = true;
    get('archive').value = '';
    get('transfer').textContent = '';
    saving(false);
    ruleList.replaceChildren();
    editor.reset();
    editor.hidden = true;
    get('view').hidden = false;
    get('empty').hidden = get('reload').hidden = true;
    get('count').textContent = '';
    table.querySelectorAll('tbody').forEach(group => group.remove());
    for (const tab of tabs) {
      tab.querySelector('small').textContent = '';
      tab.setAttribute('aria-pressed', String(tab.dataset.category === category));
    }
    message('');
  }

  async function request(path, options = {}) {
    const signal = session.signal;
    const res = await fetch('/api/key-catalog' + path, {cache: 'no-store', signal, ...options});
    if (signal.aborted) return null;
    if (res.status === 401 || res.status === 403) {
      clear();
      message('권한이 없습니다', true);
      return null;
    }
    if (res.ok && path === '/backup') return res;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 409 && !path.startsWith('/restore')) get('reload').hidden = false;
      throw new Error(typeof data.detail === 'string' ? data.detail : '입력 내용을 확인해 주세요.');
    }
    return signal.aborted ? null : data;
  }

  async function load() {
    clear();
    session = new AbortController();
    const active = session;
    message('불러오는 중…');
    try {
      const data = await request('');
      if (!data) return;
      records = data.products;
      get('add').disabled = false;
      message('');
      render();
    } catch (error) {
      if (active.signal.aborted) return;
      message('목록을 불러오지 못했습니다.', true);
      get('reload').hidden = false;
    }
  }

  function render() {
    const needle = norm(search.value);
    const groups = document.createDocumentFragment();
    let count = 0;
    for (const tab of tabs) {
      const key = tab.dataset.category;
      tab.setAttribute('aria-pressed', String(category === key));
      tab.querySelector('small').textContent = records.filter(({product}) => key === '전체' || product.category === key).length;
    }
    for (const record of records) {
      const p = record.product;
      if (category !== '전체' && p.category !== category) continue;
      const matches = p.rules.map((rule,index) => ({rule,index})).filter(({rule}) =>
        norm([p.name,p.category,rule.feature,rule.key,rule.platform].join(' ')).includes(needle));
      if (!matches.length) continue;
      count++;
      const group = node(groups, 'tbody');
      for (const [position,{rule,index}] of matches.entries()) {
        const row = node(group, 'tr');
        if (position === 0) {
          const cell = node(row, 'th');
          cell.scope = 'rowgroup';
          cell.rowSpan = matches.length;
          node(cell, 'strong', p.name);
          const actions = node(cell, 'div', null, 'catalog-row-actions');
          const button = node(actions, 'button', '수정');
          button.type = 'button';
          button.setAttribute('aria-label', p.name + ' 수정');
          const remove = node(actions, 'button', '삭제', 'catalog-delete');
          remove.type = 'button';
          remove.setAttribute('aria-label', p.name + ' 삭제');
          remove.addEventListener('click', event => {
            event.stopPropagation();
            deleteProduct(record);
          });
        }
        node(row, 'td', rule.feature || '—');
        node(row, 'td', rule.key, 'catalog-key');
        node(row, 'td', rule.platform, 'catalog-platform');
        row.addEventListener('click', event => {
          if (window.getSelection()?.type === 'Range' && !event.target.closest('button')) return;
          edit(record, index);
        });
      }
    }
    table.querySelectorAll('tbody').forEach(group => group.remove());
    table.append(groups);
    get('count').textContent = '제품 ' + count + '개';
    get('empty').textContent = records.length ? '검색 결과가 없습니다.' : '등록된 항목이 없습니다.';
    get('scroll').hidden = count === 0;
    get('empty').hidden = count !== 0;
    get('scroll').scrollTop = 0;
  }

  function field(row, title, key, value, max) {
    const label = node(row, 'label', title);
    const input = node(label, key === 'key' ? 'textarea' : 'input');
    input.name = key;
    input.value = value;
    if (key === 'key') {
      input.rows = 1;
      label.className = 'catalog-format';
      label.dataset.value = value;
      input.addEventListener('input', () => { label.dataset.value = input.value; });
    }
    input.required = key !== 'feature';
    input.maxLength = max;
    input.autocomplete = 'off';
    return input;
  }

  function appendRule(rule = {feature:'',key:'',platform:''}) {
    const row = node(ruleList,'div',null,'catalog-rule');
    const feature = field(row,'기능 · 버전','feature',rule.feature,240);
    field(row,'인증키 형식','key',rule.key,512);
    field(row,'적용 플랫폼','platform',rule.platform,120);
    const remove = node(row,'button','행 빼기');
    remove.type = 'button';
    remove.onclick = () => {
      if (ruleList.childElementCount > 1) row.remove();
      else message('인증키 형식이 한 개 이상 필요합니다.', true);
    };
    return feature;
  }

  async function deleteProduct(record) {
    if (get('view').inert) return;
    const p = record.product;
    if (!confirm('‘' + p.name + '’ 항목과 인증키 형식 ' + p.rules.length + '개를 목록에서 삭제할까요?\n실제 발급된 인증키는 유지됩니다.')) return;
    const active = session;
    const top = get('scroll').scrollTop;
    get('view').inert = true;
    message('삭제 중…');
    try {
      const deleted = await request('/' + record.id + '?revision=' + record.revision, {method:'DELETE'});
      if (!deleted) return;
      records = records.filter(item => item.id !== deleted.id);
      render();
      get('scroll').scrollTop = top;
      message('삭제했습니다.');
    } catch (error) {
      if (!active.signal.aborted) message(error instanceof TypeError ? '연결을 확인해 주세요.' : error.message, true);
    } finally {
      if (active === session) get('view').inert = false;
    }
  }

  function edit(record, index = 0) {
    if (get('view').inert) return;
    editing = record;
    scrollTop = get('scroll').scrollTop;
    message('');
    get('editor-title').textContent = record ? '인증키 수정' : '인증키 추가';
    editor.elements.category.value = record?.product.category || '';
    editor.elements.productName.value = record?.product.name || '';
    ruleList.replaceChildren();
    if (record) record.product.rules.forEach(appendRule);
    else appendRule();
    get('view').hidden = true;
    editor.hidden = false;
    dialog.scrollTop = 0;
    if (record) ruleList.children[index].querySelector('input').focus();
    else editor.elements.category.focus();
  }

  function showList() {
    editing = null;
    editor.hidden = true;
    ruleList.replaceChildren();
    get('view').hidden = false;
    dialog.scrollTop = 0;
    get('scroll').scrollTop = scrollTop;
    message('');
  }

  editor.addEventListener('submit', async event => {
    event.preventDefault();
    if (editor.hidden || get('save').disabled) return;
    const rules = [...ruleList.children].map(row => Object.fromEntries(
      [...row.querySelectorAll('input,textarea')].map(input => [input.name, input.value.trim()])));
    const creating = !editing;
    const body = {category:editor.elements.category.value,
                  name:editor.elements.productName.value.trim(), rules};
    if (editing) body.revision = editing.revision;
    const active = session;
    saving(true);
    message('저장 중…');
    try {
      const updated = await request(creating ? '' : '/' + editing.id, {
        method:creating ? 'POST' : 'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
      });
      if (!updated) return;
      if (creating) {
        records.push(updated);
        search.value = '';
      } else records[records.indexOf(editing)] = updated;
      if (category !== '전체') category = updated.product.category;
      render();
      showList();
      if (creating) get('scroll').scrollTop = get('scroll').scrollHeight;
      message('저장했습니다.');
    } catch (error) {
      if (!active.signal.aborted) message(error instanceof TypeError ? '저장하지 못했습니다. 연결을 확인해 주세요.' : error.message, true);
    } finally {
      if (active === session) saving(false);
    }
  });

  function transferMessage(text, error = false) {
    get('transfer').textContent = text;
    get('transfer').dataset.error = String(error);
  }

  async function transfer(action) {
    if (get('view').inert || !session || session.signal.aborted) return;
    const active = session;
    get('view').inert = true;
    message('');
    try {
      await action(active.signal);
    } catch (error) {
      if (!active.signal.aborted) transferMessage(error instanceof TypeError
        ? '연결을 확인하고 목록을 다시 불러와 주세요.' : error.message, true);
    } finally {
      if (active === session) get('view').inert = false;
    }
  }

  get('backup').onclick = () => transfer(async signal => {
    transferMessage('가계부와 업로드 파일을 포함한 전체 DB 백업을 만드는 중…');
    const res = await request('/backup');
    if (!res) return;
    const blob = await res.blob();
    if (signal.aborted) return;
    const url = URL.createObjectURL(blob);
    const link = node(document.body, 'a');
    link.href = url;
    link.download = res.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/i)?.[1] || 'CodeNote-DB.zip';
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    transferMessage('전체 DB 백업을 내려받습니다. ZIP은 암호화되지 않으니 안전하게 보관해 주세요.');
  });

  get('restore').onclick = () => get('archive').click();
  get('archive').onchange = event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    transfer(async signal => {
      if (!file.size) throw new Error('빈 파일입니다.');
      let ticket = '';
      let preview;
      const partSize = 8 * 1024 * 1024;
      for (let offset = 0; offset < file.size; offset += partSize) {
        const end = Math.min(offset + partSize, file.size);
        const last = end === file.size;
        transferMessage('ZIP 전송 및 검사 중 · ' + Math.floor(offset / file.size * 100) + '%');
        const result = await request('/restore/upload?offset=' + offset + '&last=' + last, {
          method: 'POST', headers: {'Content-Type': 'application/octet-stream', 'X-Restore-Ticket': ticket},
          body: file.slice(offset, end)
        });
        if (!result || signal.aborted) return;
        ticket = result.ticket;
        preview = result.preview;
      }
      if (!ticket || !preview) throw new Error('백업 정보를 확인하지 못했습니다.');
      const n = preview.counts;
      const hasFolders = n.codenote_phone_files !== undefined;
      const confirmed = confirm([
        '백업에 포함된 자료를 복구할까요?', '',
        file.name, preview.created + ' (한국 시간)',
        '인증키 목록 ' + n.codenote_key_catalog + '개',
        hasFolders ? '협력사 파일·폴더 ' + n.codenote_partner_files + '개'
          : '협력사 파일 ' + n.codenote_partner_files + '개를 복구합니다. 현재 협력사 폴더는 삭제됩니다.',
        hasFolders ? '스마트폰 매니저 파일·폴더 ' + n.codenote_phone_files + '개'
          : '현재 스마트폰 매니저 자료는 유지됩니다.',
        '가계부 ' + n.codenote_ledger + '건(삭제 내역 포함) · 세이프박스 ' + n.codenote_ledger_safebox + '건',
        '가계부 승인키 ' + n.codenote_ledger_access_keys + '개 · 알림 기기 ' + n.codenote_ledger_devices + '대',
        '대기 알림 ' + n.codenote_ledger_notifications + '건 · 공지 및 인재채용 설정',
        n.codenote_homepage ? '홈페이지 편집 내용 · 이미지 ' + n.codenote_homepage_images + '개'
          : '이전 형식 백업입니다. 현재 홈페이지 편집 내용과 이미지는 유지됩니다.', '',
        '복구 대상은 백업 시점으로 돌아가며 이후 변경 사항은 사라집니다. 현재 자료를 보관하려면 취소 후 먼저 전체 ZIP 백업을 받으세요.'
      ].join('\n'));
      transferMessage(confirmed ? '전체 DB 복구 중… 창을 닫지 마세요.' : '복구를 취소했습니다.');
      const result = await request('/restore?confirm=' + confirmed, {
        method:'POST', headers:{'X-Restore-Ticket':ticket}
      });
      if (!result?.restored || signal.aborted) return;
      await load();
      if (!panel.hidden && !session.signal.aborted) transferMessage('전체 DB를 복구했습니다.');
    });
  };

  get('add').onclick = () => edit(null);
  get('add-rule').onclick = () => appendRule().focus();
  get('cancel').onclick = showList;
  get('reload').onclick = load;
  for (const tab of tabs) tab.onclick = () => {
    category = tab.dataset.category;
    message('');
    render();
  };
  search.addEventListener('input', () => { message(''); render(); });
  panel.addEventListener('catalog-open', load);
  panel.addEventListener('catalog-close', clear);
})();
