(() => {
  const template = document.getElementById('ms-preview-template');
  if (!template || !window.HTMLDialogElement?.prototype.showModal) return;

  function openPreview(link, thumbnail) {
    const scrollPosition = {left: window.scrollX, top: window.scrollY, behavior: 'instant'};
    const dialog = template.content.querySelector('dialog').cloneNode(true);
    const panel = dialog.querySelector('.ms-viewer-panel');
    const image = panel.querySelector('img');
    const zoom = dialog.querySelector('.ms-viewer-zoom');
    const title = link.querySelector('small')?.textContent.trim()
      || link.querySelector('strong')?.textContent.trim() || '화면 미리보기';
    dialog.querySelector('#ms-viewer-title').textContent = title;
    dialog.classList.toggle('ms-viewer-phone', !!link.closest('.phone-shot'));
    image.alt = thumbnail.alt || title;

    function toggleZoom(event) {
      const rect = image.getBoundingClientRect();
      const enlarged = dialog.classList.toggle('is-zoomed');
      zoom.textContent = enlarged ? '축소' : '확대';
      if (enlarged && event.target === image) {
        // Keep the tapped part of the screenshot in view.
        const x = (event.clientX - rect.left) / rect.width;
        const y = (event.clientY - rect.top) / rect.height;
        panel.scrollLeft = x * image.clientWidth - panel.clientWidth / 2;
        panel.scrollTop = y * image.clientHeight - panel.clientHeight / 2;
      } else {
        panel.scrollTo(0, 0);
      }
    }

    zoom.addEventListener('click', toggleZoom);
    image.addEventListener('click', toggleZoom);
    image.addEventListener('error', () => {
      image.hidden = true;
      zoom.disabled = true;
      panel.querySelector('[role="alert"]').hidden = false;
    });
    dialog.querySelector('.ms-viewer-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      link.focus({preventScroll: true});
      window.scrollTo(scrollPosition);
    });
    image.src = thumbnail.currentSrc || thumbnail.src;
    document.body.append(dialog);
    dialog.showModal();
  }

  for (const link of document.querySelectorAll('.ms-page .pg-image-link[href]')) {
    const thumbnail = link.querySelector('img');
    // The homepage editor keeps a hidden image in the markup after removal.
    if (!thumbnail || thumbnail.style.display === 'none') {
      link.removeAttribute('href');
      continue;
    }
    link.setAttribute('aria-haspopup', 'dialog');
    link.addEventListener('click', event => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      openPreview(link, thumbnail);
    });
  }
})();
