// Bulk upload queue shared by the video, audio and image upload modals.
// One file at a time: a failure marks that file and the queue moves on.
// The page supplies uploadOne(file, item, onProgress) returning a promise;
// progress is a 0..1 fraction for that file.
(function () {
  function fmtBytes(n) {
    if (!Number.isFinite(n) || n < 0) return '-';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function create(opts) {
    var input = opts.input;
    var dropzone = opts.dropzone;
    var list = opts.list;
    var overall = opts.overall;       // wrapper element or null
    var overallBar = opts.overallBar;
    var overallLabel = opts.overallLabel;
    var titleWrap = opts.titleWrap || null;
    var maxSize = opts.maxSize || Infinity;
    var acceptExt = opts.acceptExt || null; // array of lowercase extensions
    var items = [];
    var running = false;
    var cancelled = false;

    function extOf(name) {
      var i = name.lastIndexOf('.');
      return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
    }

    function render() {
      list.innerHTML = '';
      items.forEach(function (item, idx) {
        var li = document.createElement('li');
        li.className = 'bulk-item is-' + item.status;

        var main = document.createElement('div');
        main.className = 'bulk-item-main';
        var name = document.createElement('span');
        name.className = 'bulk-item-name';
        name.textContent = item.file.name;
        name.title = item.file.name;
        var meta = document.createElement('span');
        meta.className = 'bulk-item-meta';
        meta.textContent = fmtBytes(item.file.size) + (item.note ? ' · ' + item.note : '');
        main.appendChild(name);
        main.appendChild(meta);
        li.appendChild(main);

        var barWrap = document.createElement('div');
        barWrap.className = 'bulk-item-bar';
        var bar = document.createElement('div');
        bar.className = 'bulk-item-bar-fill';
        bar.style.width = Math.round(item.progress * 100) + '%';
        barWrap.appendChild(bar);
        li.appendChild(barWrap);

        var state = document.createElement('span');
        state.className = 'bulk-item-state';
        state.textContent =
          item.status === 'done' ? 'Selesai' :
          item.status === 'error' ? 'Gagal' :
          item.status === 'uploading' ? Math.round(item.progress * 100) + '%' :
          item.status === 'invalid' ? 'Tidak valid' : 'Menunggu';
        li.appendChild(state);

        if (!running && item.status !== 'done') {
          var rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'bulk-item-remove';
          rm.setAttribute('aria-label', 'Hapus ' + item.file.name + ' dari daftar');
          rm.title = 'Hapus dari daftar';
          rm.textContent = '×';
          rm.addEventListener('click', function () {
            items.splice(idx, 1);
            render();
            if (opts.onChange) opts.onChange(items);
          });
          li.appendChild(rm);
        }
        list.appendChild(li);
      });
      list.hidden = items.length === 0;
      if (titleWrap) {
        // Custom title only makes sense for a single file.
        var single = items.length <= 1;
        titleWrap.hidden = !single;
        var titleInput = titleWrap.querySelector('input');
        if (titleInput) titleInput.disabled = !single;
      }
      updateOverall();
    }

    function updateOverall() {
      if (!overall) return;
      var total = 0, done = 0;
      items.forEach(function (item) {
        if (item.status === 'invalid') return;
        total += item.file.size;
        done += item.status === 'done' ? item.file.size : item.file.size * item.progress;
      });
      var pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
      if (overallBar) overallBar.style.width = pct + '%';
      if (overallLabel) {
        var okCount = items.filter(function (i) { return i.status === 'done'; }).length;
        var failCount = items.filter(function (i) { return i.status === 'error' || i.status === 'invalid'; }).length;
        overallLabel.textContent = items.length === 0 ? '' :
          pct + '% · ' + fmtBytes(done) + ' / ' + fmtBytes(total) +
          ' · ' + okCount + ' selesai' + (failCount ? ' · ' + failCount + ' gagal' : '');
      }
      overall.hidden = items.length === 0;
    }

    function addFiles(fileList) {
      Array.prototype.forEach.call(fileList || [], function (file) {
        var dupe = items.some(function (i) {
          return i.file.name === file.name && i.file.size === file.size &&
            i.file.lastModified === file.lastModified && i.status !== 'done';
        });
        if (dupe) return;
        var item = { file: file, status: 'waiting', progress: 0, note: '' };
        if (acceptExt && acceptExt.indexOf(extOf(file.name)) === -1) {
          item.status = 'invalid';
          item.note = 'format tidak didukung';
        } else if (file.size > maxSize) {
          item.status = 'invalid';
          item.note = 'melebihi ' + fmtBytes(maxSize);
        } else if (file.size === 0) {
          item.status = 'invalid';
          item.note = 'file kosong';
        }
        items.push(item);
      });
      render();
      if (opts.onChange) opts.onChange(items);
    }

    input.addEventListener('change', function () {
      addFiles(input.files);
      input.value = '';
    });

    if (dropzone) {
      ['dragenter', 'dragover'].forEach(function (ev) {
        dropzone.addEventListener(ev, function (e) {
          e.preventDefault();
          dropzone.classList.add('is-dragover');
        });
      });
      ['dragleave', 'drop'].forEach(function (ev) {
        dropzone.addEventListener(ev, function (e) {
          e.preventDefault();
          dropzone.classList.remove('is-dragover');
        });
      });
      dropzone.addEventListener('drop', function (e) {
        if (e.dataTransfer) addFiles(e.dataTransfer.files);
      });
    }

    async function run(uploadOne) {
      if (running) return { ok: 0, failed: 0, cancelled: false };
      running = true;
      cancelled = false;
      render();
      var ok = 0, failed = 0;
      for (var i = 0; i < items.length; i++) {
        var item = items[i];
        if (item.status === 'done' || item.status === 'invalid') {
          if (item.status === 'invalid') failed++;
          continue;
        }
        if (cancelled) break;
        item.status = 'uploading';
        item.progress = 0;
        item.note = '';
        render();
        try {
          await uploadOne(item.file, item, function (frac) {
            item.progress = Math.max(0, Math.min(1, frac));
            render();
          });
          item.status = 'done';
          item.progress = 1;
          ok++;
        } catch (err) {
          if (cancelled || (err && err.message === 'aborted')) {
            item.status = 'waiting';
            item.progress = 0;
            render();
            break;
          }
          item.status = 'error';
          item.note = (err && err.message) ? err.message : 'gagal';
          failed++;
        }
        render();
      }
      running = false;
      render();
      return { ok: ok, failed: failed, cancelled: cancelled };
    }

    return {
      addFiles: addFiles,
      run: run,
      render: render,
      items: function () { return items; },
      isRunning: function () { return running; },
      cancel: function () { cancelled = true; },
      reset: function () { items = []; cancelled = false; render(); },
      fmtBytes: fmtBytes,
    };
  }

  window.BulkUpload = { create: create, fmtBytes: fmtBytes };
})();
