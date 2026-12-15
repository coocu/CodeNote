(() => {
  'use strict';
  const get = name => document.getElementById('partner-' + name);
  const tools = get('tools');
  const panel = tools.closest('[data-modal-panel]');
  const picker = get('picker');
  const upload = get('upload');
  const browse = get('browse');
  const download = get('download');
  const list = get('list');
  const all = get('all');
  const feedback = get('feedback');
  const denied = '권한이 없습니다';
  const dates = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'short'
  });
  let canUpload = false;
  let operation = null;

  function say(text, error = false) {
    feedback.textContent = text;
    feedback.dataset.error = String(error);
  }

  function updateSelection() {
    const count = list.querySelectorAll('input:checked').length;
    all.checked = count > 0 && count === list.childElementCount;
    all.indeterminate = count > 0 && !all.checked;
    download.disabled = !count || Boolean(operation);
    download.textContent = count ? '선택 다운로드 (' + count + ')' : '선택 다운로드';
  }

  function showList(visible) {
    get('files').hidden = !visible;
    browse.setAttribute('aria-expanded', String(visible));
    if (!visible) list.replaceChildren();
    updateSelection();
  }

  tools.addEventListener('partner-login', event => {
    operation?.abort();
    operation = null;
    canUpload = event.detail.canUpload === true;
    upload.disabled = browse.disabled = false;
    get('drop').hidden = !canUpload;
    picker.value = '';
    tools.classList.remove('dragging');
    showList(false);
    say('');
  });

  async function request(path, signal, options = {}) {
    const res = await fetch('/api/partner/' + path, {cache: 'no-store', signal, ...options});
    if (res.status === 401) {
      showList(false);
      throw new Error('인증불가');
    }
    if (res.status === 403) throw new Error(denied);
    if (!res.ok) throw new Error('파일을 처리하지 못했습니다.');
    return res;
  }

  async function run(action) {
    if (operation) return;
    const task = new AbortController();
    operation = task;
    upload.disabled = browse.disabled = download.disabled = true;
    say('');
    try {
      await action(task.signal);
    } catch (error) {
      if (!task.signal.aborted) say(error instanceof TypeError ? '연결을 확인해 주세요.' : error.message, true);
    } finally {
      if (operation === task) {
        operation = null;
        upload.disabled = browse.disabled = false;
        updateSelection();
      }
    }
  }

  function fileSize(size) {
    if (size < 1024) return size + ' B';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
    return (size / (1024 * 1024)).toFixed(1) + ' MB';
  }

  async function loadFiles(signal) {
    const res = await request('files', signal);
    const {files} = await res.json();
    if (signal.aborted) return;
    list.replaceChildren();
    for (const file of files) {
      const row = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = file.id;
      const name = document.createElement('span');
      name.textContent = file.filename;
      const info = document.createElement('small');
      info.textContent = fileSize(file.size_bytes) + ' · ' + dates.format(new Date(file.uploaded_at));
      name.append(info);
      row.append(box, name);
      list.append(row);
    }
    showList(files.length > 0);
    say(files.length ? '' : '등록된 파일이 없습니다.');
  }

  function sendFiles(files) {
    if (!canUpload) return say(denied, true);
    if (!files.length) return;
    run(async signal => {
      for (const [index, file] of files.entries()) {
        if (signal.aborted) return;
        say(file.name + ' · 업로드 중 (' + (index + 1) + '/' + files.length + ')');
        const body = new FormData();
        body.append('file', file);
        await request('files', signal, {method: 'POST', body});
      }
      if (!get('files').hidden) await loadFiles(signal);
      if (!signal.aborted) say('승인');
    });
  }

  upload.addEventListener('click', () => {
    if (!canUpload) return say(denied, true);
    picker.click();
  });
  picker.addEventListener('change', () => {
    const files = Array.from(picker.files);
    picker.value = '';
    sendFiles(files);
  });
  panel.addEventListener('dragover', event => {
    event.preventDefault();
    if (canUpload && !operation) tools.classList.add('dragging');
  });
  panel.addEventListener('dragleave', event => {
    if (!panel.contains(event.relatedTarget)) tools.classList.remove('dragging');
  });
  panel.addEventListener('drop', event => {
    event.preventDefault();
    tools.classList.remove('dragging');
    if (!operation) sendFiles(Array.from(event.dataTransfer.files));
  });

  browse.addEventListener('click', () => run(async signal => {
    say('불러오는 중…');
    await loadFiles(signal);
  }));
  list.addEventListener('change', updateSelection);
  all.addEventListener('change', () => {
    for (const box of list.querySelectorAll('input')) box.checked = all.checked;
    updateSelection();
  });
  download.addEventListener('click', () => run(async signal => {
    const selected = Array.from(list.querySelectorAll('input:checked'));
    if (!selected.length) return;
    say('다운로드 준비 중…');
    const res = await request('download', signal, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ids: selected.map(box => box.value)})
    });
    const blob = await res.blob();
    if (signal.aborted) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const encoded = res.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i);
    link.download = encoded ? decodeURIComponent(encoded[1]) : '코드노트 협력사 자료';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say('');
  }));
})();
