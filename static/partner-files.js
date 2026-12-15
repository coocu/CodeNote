(() => {
  'use strict';
  const get = name => document.getElementById('partner-' + name);
  const tools = get('tools');
  const panel = tools.closest('[data-modal-panel]');
  const picker = get('picker');
  const upload = get('upload');
  const retry = get('retry');
  const download = get('download');
  const remove = get('delete');
  const list = get('list');
  const all = get('all');
  const feedback = get('feedback');
  const progress = get('progress');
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

  function report(title, fraction, done = false) {
    const percent = done ? 100 : Math.min(99, Math.floor(100 * fraction));
    get('transfer').textContent = title;
    get('percent').textContent = percent + '%';
    get('meter').value = percent;
    progress.hidden = false;
  }

  function updateSelection() {
    const count = list.querySelectorAll('input:checked').length;
    all.checked = count > 0 && count === list.childElementCount;
    all.indeterminate = count > 0 && !all.checked;
    download.disabled = !count || Boolean(operation);
    remove.disabled = remove.hidden || download.disabled;
    get('count').textContent = count + ' / ' + list.childElementCount + '개 선택';
  }

  function showList(visible) {
    get('files').hidden = !visible;
    if (!visible) list.replaceChildren();
    updateSelection();
  }

  tools.addEventListener('partner-login', event => {
    operation?.abort();
    operation = null;
    canUpload = event.detail.canUpload === true;
    remove.hidden = true;
    get('drop').hidden = !canUpload;
    picker.value = '';
    tools.classList.remove('dragging');
    showList(false);
    refreshFiles();
  });

  function checkStatus(status) {
    if (status === 401) {
      remove.hidden = true;
      showList(false);
      throw new Error('인증불가');
    }
    if (status === 403) {
      remove.hidden = true;
      throw new Error(denied);
    }
    if (status < 200 || status >= 300) throw new Error('파일을 처리하지 못했습니다.');
  }

  async function request(path, signal, options = {}) {
    const res = await fetch('/api/partner/' + path, {cache: 'no-store', signal, ...options});
    if (signal.aborted) throw signal.reason;
    if (res.status === 409 && path === 'delete') {
      await loadFiles(signal);
      throw new Error('파일 목록이 변경되었습니다. 다시 선택해 주세요.');
    }
    checkStatus(res.status);
    return res;
  }

  // XMLHttpRequest exposes upload bytes as well as download progress.
  async function transfer(path, body, signal, onProgress) {
    const downloading = path === 'download';
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, {once: true});
    try {
      await new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const target = downloading ? xhr : xhr.upload;
        target.onprogress = event => {
          if (signal.aborted || (downloading && xhr.status !== 200)) return;
          const total = event.total || (downloading && Number(xhr.getResponseHeader('Content-Length')));
          if (total) onProgress(Math.min(1, event.loaded / total));
        };
        xhr.open('POST', '/api/partner/' + path);
        if (downloading) {
          xhr.setRequestHeader('Content-Type', 'application/json');
          xhr.responseType = 'blob';
        }
        xhr.onload = resolve;
        xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
        xhr.onerror = xhr.ontimeout = () => reject(new Error('연결을 확인해 주세요.'));
        xhr.send(body);
      });
      if (signal.aborted) throw signal.reason;
      checkStatus(xhr.status);
      return xhr;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async function run(action) {
    if (operation) return;
    const task = new AbortController();
    operation = task;
    upload.disabled = download.disabled = remove.disabled = true;
    retry.hidden = progress.hidden = true;
    get('files').inert = true;
    say('');
    try {
      await action(task.signal);
    } catch (error) {
      if (!task.signal.aborted) {
        progress.hidden = true;
        retry.hidden = false;
        say(error instanceof TypeError ? '연결을 확인해 주세요.' : error.message, true);
      }
    } finally {
      if (operation === task) {
        operation = null;
        upload.disabled = false;
        get('files').inert = false;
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
    const {files, canDelete} = await res.json();
    if (signal.aborted) return;
    remove.hidden = canDelete !== true;
    list.replaceChildren();
    for (const file of files) {
      const row = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = file.id;
      box.dataset.filename = file.filename;
      const name = document.createElement('span');
      name.textContent = file.filename;
      const info = document.createElement('small');
      info.textContent = fileSize(file.size_bytes) + ' · ' + dates.format(new Date(file.uploaded_at));
      name.append(info);
      row.append(box, name);
      list.append(row);
    }
    showList(files.length > 0);
    list.scrollTop = 0;
    say(files.length ? '' : '등록된 파일이 없습니다.');
  }

  function refreshFiles() {
    run(async signal => {
      say('불러오는 중…');
      await loadFiles(signal);
    });
  }

  function sendFiles(files) {
    if (!canUpload) return say(denied, true);
    if (!files.length) return;
    run(async signal => {
      const total = files.reduce((sum, file) => sum + file.size, 0);
      let sent = 0;
      for (const [index, file] of files.entries()) {
        if (signal.aborted) return;
        const title = '업로드 중 (' + (index + 1) + '/' + files.length + ') · ' + file.name;
        const update = fraction => {
          const ratio = total ? (sent + file.size * fraction) / total : (index + fraction) / files.length;
          report(fraction === 1 ? '서버 저장 중 · ' + file.name : title, ratio);
        };
        update(0);
        const body = new FormData();
        body.append('file', file);
        await transfer('files', body, signal, update);
        sent += file.size;
      }
      if (signal.aborted) return;
      report('업로드 완료', 1, true);
      await loadFiles(signal);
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

  retry.addEventListener('click', refreshFiles);
  list.addEventListener('change', updateSelection);
  all.addEventListener('change', () => {
    for (const box of list.querySelectorAll('input')) box.checked = all.checked;
    updateSelection();
  });
  remove.addEventListener('click', () => {
    if (remove.hidden || operation) return;
    const selected = Array.from(list.querySelectorAll('input:checked'));
    if (!selected.length) return;
    const target = selected.length === 1 ? '‘' + selected[0].dataset.filename + '’' : '선택한 파일 ' + selected.length + '개';
    if (!window.confirm(target + '를 삭제할까요?\n삭제한 파일은 복구할 수 없습니다.')) return;
    run(async signal => {
      say('삭제 중…');
      const res = await request('delete', signal, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ids: selected.map(box => box.value)})
      });
      const {deleted} = await res.json();
      if (signal.aborted) return;
      for (const box of selected) box.closest('label').remove();
      showList(list.childElementCount > 0);
      say('파일 ' + deleted + '개를 삭제했습니다.' + (list.childElementCount ? '' : ' 등록된 파일이 없습니다.'));
    });
  });
  download.addEventListener('click', () => run(async signal => {
    const selected = Array.from(list.querySelectorAll('input:checked'));
    if (!selected.length) return;
    report('다운로드 준비 중', 0);
    const body = JSON.stringify({ids: selected.map(box => box.value)});
    const res = await transfer('download', body, signal, fraction => report('다운로드 중', fraction));
    if (signal.aborted) return;
    const url = URL.createObjectURL(res.response);
    const link = document.createElement('a');
    link.href = url;
    const encoded = res.getResponseHeader('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i);
    link.download = encoded ? decodeURIComponent(encoded[1]) : '코드노트 협력사 자료';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    report('다운로드 완료', 1, true);
  }));
})();
