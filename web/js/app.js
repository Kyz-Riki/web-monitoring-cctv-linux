/**
 * app.js — Dashboard Main Logic (Server-Side)
 * Handles tabs, preset list, dynamic monitor control, camera CRUD, SSE sync, toasts, modals.
 */

var dashboardSSE = null;

/* ---- Toast ---- */
function showToast(message, type) {
  type = type || 'info';
  var container = document.getElementById('toast-container');
  var toast = document.createElement('div');
  toast.className = 'toast toast-' + type;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(function () {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.3s';
    setTimeout(function () { toast.remove(); }, 300);
  }, 3200);
}

/* ---- Utility ---- */
function escHtml(str) {
  var div = document.createElement('div');
  div.textContent = (str === null || str === undefined) ? '' : String(str);
  return div.innerHTML;
}

function escAttr(str) {
  return escHtml(str).replace(/"/g, '&quot;');
}

/* ---- Modals ---- */
function showConfirm(message) {
  return new Promise(function (resolve) {
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
      '<div class="modal-box">' +
        '<h3>Konfirmasi</h3>' +
        '<p>' + escHtml(message) + '</p>' +
        '<div class="modal-actions">' +
          '<button class="btn btn-secondary" id="modal-cancel">Batal</button>' +
          '<button class="btn btn-danger" id="modal-ok">Ya, Lanjutkan</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    overlay.querySelector('#modal-cancel').onclick = function () { overlay.remove(); resolve(false); };
    overlay.querySelector('#modal-ok').onclick = function () { overlay.remove(); resolve(true); };
  });
}

function showPrompt(message, defaultValue) {
  return new Promise(function (resolve) {
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
      '<div class="modal-box">' +
        '<h3>' + escHtml(message) + '</h3>' +
        '<input type="text" id="modal-input" value="' + escAttr(defaultValue || '') + '">' +
        '<div class="modal-actions">' +
          '<button class="btn btn-secondary" id="modal-cancel">Batal</button>' +
          '<button class="btn btn-primary" id="modal-ok">OK</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    var input = overlay.querySelector('#modal-input');
    input.focus();
    input.select();
    overlay.querySelector('#modal-cancel').onclick = function () { overlay.remove(); resolve(null); };
    overlay.querySelector('#modal-ok').onclick = function () { overlay.remove(); resolve(input.value); };
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { overlay.remove(); resolve(input.value); }
      if (e.key === 'Escape') { overlay.remove(); resolve(null); }
    });
  });
}

/* ---- Camera Add/Edit Modal ---- */
function openCameraModal(existingCamera) {
  var isEdit = !!existingCamera;
  var cam = existingCamera || {
    id: '',
    name: '',
    area: 'Area Depan',
    type: 'dahua_nvr',
    channel: '',
    stream_id: '',
    sources: [],
    raw_stream: null,
    enabled: true,
    description: ''
  };

  var existingAreas = ConfigManager.getAreas();
  var datalistOptions = existingAreas.map(function (a) {
    return '<option value="' + escAttr(a) + '">';
  }).join('');

  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML =
    '<div class="modal-box modal-wide">' +
      '<h3>' + (isEdit ? ('Edit Kamera: ' + escHtml(cam.name)) : 'Tambah Kamera Baru') + '</h3>' +
      '<div class="form-grid">' +
        '<div class="form-group">' +
          '<label>Nama Kamera *</label>' +
          '<input type="text" id="cam-name" value="' + escAttr(cam.name) + '" placeholder="Mis. Gerbang Utama">' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Area *</label>' +
          '<input type="text" id="cam-area" list="area-suggestions" value="' + escAttr(cam.area) + '" placeholder="Mis. Area Depan">' +
          '<datalist id="area-suggestions">' + datalistOptions + '</datalist>' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Tipe Kamera</label>' +
          '<select id="cam-type">' +
            '<option value="dahua_nvr"' + (cam.type === 'dahua_nvr' ? ' selected' : '') + '>Dahua NVR (RTSP)</option>' +
            '<option value="rtsp"' + (cam.type === 'rtsp' ? ' selected' : '') + '>RTSP Umum</option>' +
            '<option value="xiaomi_c302"' + (cam.type === 'xiaomi_c302' ? ' selected' : '') + '>Xiaomi C302</option>' +
            '<option value="custom"' + (cam.type === 'custom' ? ' selected' : '') + '>Custom / FFmpeg</option>' +
          '</select>' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Channel NVR (opsional)</label>' +
          '<input type="number" id="cam-channel" value="' + escAttr(cam.channel !== null && cam.channel !== undefined ? cam.channel : '') + '" placeholder="Kosongkan jika non-NVR">' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Stream ID (opsional saat tambah)</label>' +
          '<input type="text" id="cam-stream-id" value="' + escAttr(cam.stream_id) + '" placeholder="Otomatis mis. cam-044">' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Keterangan</label>' +
          '<input type="text" id="cam-desc" value="' + escAttr(cam.description || '') + '" placeholder="Opsional">' +
        '</div>' +
      '</div>' +
      '<div class="form-group mt-2">' +
        '<label>Stream Source URL (1 baris per source go2rtc)</label>' +
        '<textarea id="cam-sources" rows="3" placeholder="rtsp://user:pass@192.168.1.100:554/cam/realmonitor?channel=1&subtype=1#transport=tcp">' + escHtml((cam.sources || []).join('\n')) + '</textarea>' +
      '</div>' +
      '<div class="form-group mt-2" id="raw-stream-wrap">' +
        '<label>Raw Stream (opsional — mis. xiaomi:// untuk ditranscode lewat ffmpeg:)</label>' +
        '<div class="form-grid">' +
          '<input type="text" id="cam-raw-id" value="' + escAttr(cam.raw_stream ? cam.raw_stream.stream_id : '') + '" placeholder="Raw Stream ID (mis. cam-044-raw)">' +
          '<input type="text" id="cam-raw-src" value="' + escAttr(cam.raw_stream ? cam.raw_stream.source : '') + '" placeholder="xiaomi://USER:sg@IP?did=...&model=xiaomi.camera.c302n&subtype=sd">' +
        '</div>' +
      '</div>' +
      '<label class="checkbox-row mt-2">' +
        '<input type="checkbox" id="cam-enabled"' + (cam.enabled ? ' checked' : '') + '>' +
        '<span>Kamera Aktif (tampil di Layout Designer & Monitor)</span>' +
      '</label>' +
      '<div class="modal-actions mt-4">' +
        '<button class="btn btn-secondary" id="modal-cancel">Batal</button>' +
        '<button class="btn btn-primary" id="modal-save">' + (isEdit ? 'Simpan Perubahan' : 'Tambah Kamera') + '</button>' +
      '</div>' +
    '</div>';

  document.body.appendChild(overlay);

  var typeSelect = overlay.querySelector('#cam-type');
  var rawWrap = overlay.querySelector('#raw-stream-wrap');
  var streamIdInput = overlay.querySelector('#cam-stream-id');
  var sourcesInput = overlay.querySelector('#cam-sources');
  var rawIdInput = overlay.querySelector('#cam-raw-id');
  var rawSrcInput = overlay.querySelector('#cam-raw-src');

  function suggestNextCameraId() {
    var maxNum = 0;
    ConfigManager.getCameras().forEach(function (c) {
      var m = /^cam-(\d+)$/.exec(c.id || '');
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    });
    return 'cam-' + String(maxNum + 1).padStart(3, '0');
  }

  function applyXiaomiTemplateIfEmpty() {
    if (isEdit || typeSelect.value !== 'xiaomi_c302') return;
    var sid = streamIdInput.value.trim() || suggestNextCameraId();
    if (!streamIdInput.value.trim()) streamIdInput.value = sid;
    if (!rawIdInput.value.trim()) rawIdInput.value = sid + '-raw';
    if (!sourcesInput.value.trim()) sourcesInput.value = 'ffmpeg:' + rawIdInput.value.trim() + '#video=h264';
  }

  function toggleRawVisibility() {
    var showRaw = typeSelect.value === 'xiaomi_c302' || typeSelect.value === 'custom' || !!cam.raw_stream;
    rawWrap.style.display = showRaw ? 'block' : 'none';
    if (typeSelect.value === 'xiaomi_c302') {
      applyXiaomiTemplateIfEmpty();
    } else if (!isEdit && !rawSrcInput.value.trim()) {
      if (/^ffmpeg:cam-\d+-raw#video=h264$/.test(sourcesInput.value.trim())) sourcesInput.value = '';
      if (/^cam-\d+-raw$/.test(rawIdInput.value.trim())) rawIdInput.value = '';
    }
  }

  typeSelect.addEventListener('change', toggleRawVisibility);
  rawIdInput.addEventListener('input', function () {
    if (!isEdit && typeSelect.value === 'xiaomi_c302' && rawIdInput.value.trim()) {
      var curSrc = sourcesInput.value.trim();
      if (!curSrc || /^ffmpeg:[^\s#]+#video=h264$/.test(curSrc)) {
        sourcesInput.value = 'ffmpeg:' + rawIdInput.value.trim() + '#video=h264';
      }
    }
  });
  toggleRawVisibility();

  overlay.querySelector('#modal-cancel').onclick = function () { overlay.remove(); };
  overlay.querySelector('#modal-save').onclick = async function () {
    var name = overlay.querySelector('#cam-name').value.trim();
    var area = overlay.querySelector('#cam-area').value.trim() || 'Umum';
    var type = typeSelect.value;
    var chRaw = overlay.querySelector('#cam-channel').value.trim();
    var channel = chRaw === '' ? null : parseInt(chRaw, 10);
    var streamId = overlay.querySelector('#cam-stream-id').value.trim();
    var description = overlay.querySelector('#cam-desc').value.trim();
    var enabled = overlay.querySelector('#cam-enabled').checked;
    var sources = overlay.querySelector('#cam-sources').value
      .split(/\r?\n/)
      .map(function (s) { return s.trim(); })
      .filter(Boolean);

    var rawId = overlay.querySelector('#cam-raw-id').value.trim();
    var rawSrc = overlay.querySelector('#cam-raw-src').value.trim();
    var rawStream = (rawId && rawSrc) ? { stream_id: rawId, source: rawSrc } : null;

    if (!name) {
      showToast('Nama kamera wajib diisi', 'error');
      return;
    }

    var payload = {
      name: name,
      area: area,
      type: type,
      channel: isNaN(channel) ? null : channel,
      sources: sources,
      raw_stream: rawStream,
      enabled: enabled,
      description: description
    };
    if (streamId) payload.stream_id = streamId;

    try {
      var res;
      if (isEdit) {
        res = await ConfigManager.updateCamera(cam.id, payload);
        showToast('Kamera "' + name + '" diperbarui', 'success');
      } else {
        res = await ConfigManager.createCamera(payload);
        showToast('Kamera "' + name + '" ditambahkan', 'success');
      }
      if (res && res.go2rtc && res.go2rtc.synced === false && res.go2rtc.warning) {
        showToast(res.go2rtc.warning, 'info');
      }
      overlay.remove();
      populateCameraAreaFilter();
      renderCameraList();
      LayoutDesigner.refreshCameraCatalog();
    } catch (err) {
      showToast('Gagal menyimpan kamera: ' + err.message, 'error');
    }
  };
}

/* ---- Server Health Indicator ---- */
async function updateHealthBadge() {
  var srvBadge = document.getElementById('server-status-badge');
  var rtcBadge = document.getElementById('go2rtc-status-badge');
  if (!srvBadge || !rtcBadge) return;

  try {
    var resp = await fetch('/api/health', { cache: 'no-store' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    var data = await resp.json();

    srvBadge.className = 'badge badge-green';
    srvBadge.textContent = 'Server: Online (SSE ' + (data.sse_clients || 0) + ')';

    if (data.go2rtc_reachable) {
      rtcBadge.className = 'badge badge-green';
      rtcBadge.textContent = 'go2rtc: Connected';
    } else {
      rtcBadge.className = 'badge badge-yellow';
      rtcBadge.textContent = 'go2rtc: Offline';
    }
  } catch (e) {
    srvBadge.className = 'badge badge-red';
    srvBadge.textContent = 'Server: Terputus';
    rtcBadge.className = 'badge badge-gray';
    rtcBadge.textContent = 'go2rtc: ?';
  }
}

/* ---- Dashboard SSE Sync (multi-admin sync) ---- */
function connectDashboardSSE() {
  try {
    dashboardSSE = new EventSource('/api/events');
    dashboardSSE.onmessage = async function (ev) {
      if (!ev.data) return;
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || !msg.type) return;

      if (msg.type === 'cameras-updated') {
        await ConfigManager.refresh();
        populateCameraAreaFilter();
        renderCameraList();
        LayoutDesigner.refreshCameraCatalog();
      } else {
        await PresetManager.refresh();
        renderPresetList();
        renderMonitorControl();
      }
    };
  } catch (e) {}
}

/* ---- Tab Management ---- */
function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach(function (btn) {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-content').forEach(function (panel) {
    panel.classList.toggle('active', panel.id === 'tab-' + tabName);
  });

  if (tabName === 'presets') renderPresetList();
  if (tabName === 'monitors') renderMonitorControl();
  if (tabName === 'cameras') renderCameraList();
  if (tabName === 'designer') LayoutDesigner.refreshCameraCatalog();
}

/* ---- Preset List ---- */
function renderPresetList() {
  var container = document.getElementById('preset-list');
  if (!container) return;
  container.innerHTML = '';

  var presets = PresetManager.getPresets();
  var monitors = PresetManager.getMonitors();

  if (presets.length === 0) {
    container.innerHTML = '<div class="card text-muted">Belum ada preset. Buat preset baru di tab Layout Designer.</div>';
    return;
  }

  presets.forEach(function (preset) {
    var card = document.createElement('div');
    card.className = 'preset-card';

    var camCount = (preset.slots || []).length;

    var badgesHtml = '';
    monitors.forEach(function (mon, idx) {
      if (mon.active_preset_id === preset.id) {
        var cls = (idx % 2 === 0) ? 'badge-blue' : 'badge-green';
        badgesHtml += '<span class="badge ' + cls + '">' + escHtml(mon.name) + '</span>';
      }
    });

    var monitorButtonsHtml = monitors.map(function (mon) {
      return '<button class="btn btn-monitor btn-sm btn-apply-mon" data-mon-id="' + escAttr(mon.id) + '" title="Terapkan ke ' + escAttr(mon.name) + '">→ M' + escHtml(mon.id) + '</button>';
    }).join('');

    card.innerHTML =
      '<div class="preset-title">' + escHtml(preset.name) + '</div>' +
      '<div class="preset-info">' + preset.columns + '×' + preset.rows + ' grid · ' + camCount + ' kamera</div>' +
      '<div class="preset-badges">' + badgesHtml + '</div>' +
      '<div class="preset-actions">' +
        '<button class="btn btn-secondary btn-sm btn-edit" title="Edit di Layout Designer">Edit</button>' +
        '<button class="btn btn-secondary btn-sm btn-dup" title="Duplikasi">Duplikat</button>' +
        '<button class="btn btn-danger btn-sm btn-del" title="Hapus">Hapus</button>' +
        monitorButtonsHtml +
      '</div>';

    card.querySelector('.btn-edit').addEventListener('click', function () {
      LayoutDesigner.loadPreset(preset);
      switchTab('designer');
    });

    card.querySelector('.btn-dup').addEventListener('click', async function () {
      var name = await showPrompt('Nama preset baru:', preset.name + ' (copy)');
      if (name) {
        try {
          await PresetManager.duplicatePreset(preset.id, name);
          renderPresetList();
          renderMonitorControl();
          showToast('Preset diduplikasi di server', 'success');
        } catch (err) {
          showToast('Gagal duplikasi: ' + err.message, 'error');
        }
      }
    });

    card.querySelector('.btn-del').addEventListener('click', async function () {
      var ok = await showConfirm('Hapus preset "' + preset.name + '"?');
      if (ok) {
        try {
          await PresetManager.deletePreset(preset.id);
          renderPresetList();
          renderMonitorControl();
          showToast('Preset dihapus dari server', 'success');
        } catch (err) {
          showToast('Gagal menghapus preset: ' + err.message, 'error');
        }
      }
    });

    card.querySelectorAll('.btn-apply-mon').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var monId = this.dataset.monId;
        var mon = PresetManager.getMonitorById(monId);
        try {
          await PresetManager.setMonitorPresetId(monId, preset.id);
          renderPresetList();
          renderMonitorControl();
          showToast('"' + preset.name + '" diterapkan ke ' + (mon ? mon.name : ('Monitor ' + monId)), 'success');
        } catch (err) {
          showToast('Gagal menerapkan preset: ' + err.message, 'error');
        }
      });
    });

    container.appendChild(card);
  });
}

/* ---- Monitor Control ---- */
function renderMonitorControl() {
  var container = document.getElementById('monitor-cards');
  if (!container) return;
  container.innerHTML = '';

  var monitors = PresetManager.getMonitors();
  var presets = PresetManager.getPresets();

  monitors.forEach(function (mon) {
    var card = document.createElement('div');
    card.className = 'monitor-card';

    var activePreset = mon.active_preset_id ? PresetManager.getPresetById(mon.active_preset_id) : null;
    var activeLabel = activePreset
      ? activePreset.name
      : (mon.active_preset_id ? 'Preset tidak ditemukan' : 'Belum dipilih');

    var directUrl = window.location.origin + '/monitor.html?id=' + encodeURIComponent(mon.id);

    var optionsHtml = '<option value="">— Pilih Preset —</option>';
    presets.forEach(function (p) {
      var selected = (p.id === mon.active_preset_id) ? ' selected' : '';
      optionsHtml += '<option value="' + escAttr(p.id) + '"' + selected + '>' +
        escHtml(p.name) + ' (' + p.columns + '×' + p.rows + ')</option>';
    });

    var deleteBtnHtml = (mon.id !== '1' && mon.id !== '2')
      ? '<button class="btn btn-danger btn-sm btn-del-monitor" title="Hapus monitor">Hapus</button>'
      : '';

    card.innerHTML =
      '<div class="monitor-card-head">' +
        '<h3>🖥️ ' + escHtml(mon.name) + '</h3>' +
        deleteBtnHtml +
      '</div>' +
      '<div class="monitor-preset-name">' + escHtml(activeLabel) + '</div>' +
      '<select class="monitor-select">' + optionsHtml + '</select>' +
      '<div class="monitor-actions">' +
        '<button class="btn btn-primary btn-apply">Terapkan</button>' +
        '<button class="btn btn-success btn-open">🔲 Buka Monitoring</button>' +
      '</div>' +
      '<div class="monitor-url-row">' +
        '<code class="monitor-url" title="' + escAttr(directUrl) + '">' + escHtml(directUrl) + '</code>' +
        '<button class="btn btn-secondary btn-sm btn-copy-url">Salin URL</button>' +
      '</div>';

    card.querySelector('.btn-apply').addEventListener('click', async function () {
      var presetId = card.querySelector('.monitor-select').value;
      if (!presetId) {
        showToast('Pilih preset terlebih dahulu', 'error');
        return;
      }
      try {
        await PresetManager.setMonitorPresetId(mon.id, presetId);
        renderMonitorControl();
        renderPresetList();
        showToast('Preset diterapkan ke ' + mon.name + ' (tersinkron real-time)', 'success');
      } catch (err) {
        showToast('Gagal menerapkan preset: ' + err.message, 'error');
      }
    });

    card.querySelector('.btn-open').addEventListener('click', function () {
      openMonitor(mon.id);
    });

    card.querySelector('.btn-copy-url').addEventListener('click', function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(directUrl).then(function () {
          showToast('URL ' + mon.name + ' disalin', 'success');
        }).catch(function () {
          showPrompt('Salin URL monitor:', directUrl);
        });
      } else {
        showPrompt('Salin URL monitor:', directUrl);
      }
    });

    var delBtn = card.querySelector('.btn-del-monitor');
    if (delBtn) {
      delBtn.addEventListener('click', async function () {
        var ok = await showConfirm('Hapus ' + mon.name + '?');
        if (!ok) return;
        try {
          await PresetManager.deleteMonitor(mon.id);
          renderMonitorControl();
          renderPresetList();
          showToast(mon.name + ' dihapus', 'success');
        } catch (err) {
          showToast('Gagal menghapus monitor: ' + err.message, 'error');
        }
      });
    }

    container.appendChild(card);
  });
}

function openMonitor(mId) {
  window.open('monitor.html?id=' + encodeURIComponent(mId), 'cctv_monitor_' + mId,
    'width=1280,height=720,menubar=no,toolbar=no,location=no,status=no');
}

async function handleAddMonitor() {
  var nextNum = PresetManager.getMonitors().length + 1;
  var name = await showPrompt('Nama monitor baru:', 'Monitor ' + nextNum);
  if (!name || !name.trim()) return;
  try {
    await PresetManager.createMonitor(name.trim());
    renderMonitorControl();
    renderPresetList();
    showToast('Monitor "' + name.trim() + '" ditambahkan', 'success');
  } catch (err) {
    showToast('Gagal menambah monitor: ' + err.message, 'error');
  }
}

/* ---- Camera List ---- */
var TYPE_LABELS = {
  dahua_nvr: 'Dahua NVR',
  rtsp: 'RTSP',
  xiaomi_c302: 'Xiaomi C302',
  custom: 'Custom'
};

function renderCameraList() {
  var tbody = document.getElementById('camera-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  var areaFilter = document.getElementById('camera-area-filter');
  var searchInput = document.getElementById('camera-search');
  var area = areaFilter ? areaFilter.value : '';
  var search = searchInput ? searchInput.value.toLowerCase() : '';

  var cameras = ConfigManager.getCameras();
  if (area) cameras = cameras.filter(function (c) { return c.area === area; });
  if (search) cameras = cameras.filter(function (c) {
    return c.name.toLowerCase().includes(search) ||
           c.area.toLowerCase().includes(search) ||
           c.id.toLowerCase().includes(search) ||
           (c.stream_id || '').toLowerCase().includes(search);
  });

  cameras.forEach(function (cam, idx) {
    var tr = document.createElement('tr');
    var typeLabel = TYPE_LABELS[cam.type] || cam.type || 'RTSP';
    var chText = (cam.channel !== null && cam.channel !== undefined) ? cam.channel : '—';

    tr.innerHTML =
      '<td>' + (idx + 1) + '</td>' +
      '<td>' + escHtml(cam.name) + '</td>' +
      '<td><span class="badge badge-gray">' + escHtml(cam.area) + '</span></td>' +
      '<td><span class="badge badge-blue">' + escHtml(typeLabel) + '</span></td>' +
      '<td>' + escHtml(chText) + '</td>' +
      '<td><code>' + escHtml(cam.stream_id) + '</code></td>' +
      '<td>' + (cam.enabled
        ? '<span class="badge badge-green">Aktif</span>'
        : '<span class="badge badge-red">Nonaktif</span>') +
      '</td>' +
      '<td>' +
        '<div class="action-group">' +
          '<button class="btn btn-secondary btn-sm btn-cam-edit">Edit</button>' +
          '<button class="btn btn-secondary btn-sm btn-cam-toggle">' + (cam.enabled ? 'Nonaktifkan' : 'Aktifkan') + '</button>' +
          '<button class="btn btn-danger btn-sm btn-cam-del">Hapus</button>' +
        '</div>' +
      '</td>';

    tr.querySelector('.btn-cam-edit').addEventListener('click', function () {
      openCameraModal(cam);
    });

    tr.querySelector('.btn-cam-toggle').addEventListener('click', async function () {
      try {
        var res = await ConfigManager.updateCamera(cam.id, { enabled: !cam.enabled });
        showToast(
          'Kamera "' + cam.name + '" ' + (!cam.enabled ? 'diaktifkan' : 'dinonaktifkan'),
          'success'
        );
        if (res && res.go2rtc && res.go2rtc.synced === false && res.go2rtc.warning) {
          showToast(res.go2rtc.warning, 'info');
        }
        renderCameraList();
        LayoutDesigner.refreshCameraCatalog();
      } catch (err) {
        showToast('Gagal mengubah status kamera: ' + err.message, 'error');
      }
    });

    tr.querySelector('.btn-cam-del').addEventListener('click', async function () {
      var ok = await showConfirm('Hapus kamera "' + cam.name + '" (' + cam.stream_id + ')?');
      if (!ok) return;
      try {
        await ConfigManager.deleteCamera(cam.id);
        showToast('Kamera "' + cam.name + '" dihapus', 'success');
        populateCameraAreaFilter();
        renderCameraList();
        LayoutDesigner.refreshCameraCatalog();
      } catch (err) {
        showToast('Gagal menghapus kamera: ' + err.message, 'error');
      }
    });

    tbody.appendChild(tr);
  });
}

var _cameraFilterBound = false;
function populateCameraAreaFilter() {
  var select = document.getElementById('camera-area-filter');
  if (!select) return;
  var prev = select.value;
  select.innerHTML = '<option value="">Semua Area</option>';
  ConfigManager.getAreas().forEach(function (area) {
    var opt = document.createElement('option');
    opt.value = area;
    opt.textContent = area;
    select.appendChild(opt);
  });
  if (prev) select.value = prev;

  if (!_cameraFilterBound) {
    _cameraFilterBound = true;
    select.addEventListener('change', renderCameraList);
    var searchInput = document.getElementById('camera-search');
    if (searchInput) searchInput.addEventListener('input', renderCameraList);
  }
}

/* ---- Import / Export ---- */
function handleExport() {
  PresetManager.exportPresets();
  showToast('Preset berhasil diexport dari server', 'success');
}

function handleImport() {
  var input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';
  input.addEventListener('change', function () {
    var file = input.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = async function () {
      try {
        var res = await PresetManager.importPresets(reader.result);
        renderPresetList();
        renderMonitorControl();
        showToast((res.imported || 0) + ' preset berhasil diimport ke server', 'success');
      } catch (e) {
        showToast('Gagal import: ' + e.message, 'error');
      }
    };
    reader.readAsText(file);
  });
  input.click();
}

/* ---- App Init ---- */
document.addEventListener('DOMContentLoaded', async function () {
  try {
    await ConfigManager.init({ admin: true });
    await PresetManager.init();
  } catch (err) {
    console.error('Failed to load server config:', err);
    showToast('Gagal memuat konfigurasi dari server: ' + err.message, 'error');
    return;
  }

  // Tabs
  document.querySelectorAll('.tab-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      switchTab(this.dataset.tab);
    });
  });

  // Init layout designer
  LayoutDesigner.init();

  // Populate camera area filter
  populateCameraAreaFilter();

  // Buttons
  document.getElementById('btn-open-all').addEventListener('click', function () {
    PresetManager.getMonitors().forEach(function (m) { openMonitor(m.id); });
  });
  document.getElementById('btn-add-monitor').addEventListener('click', handleAddMonitor);
  document.getElementById('btn-add-camera').addEventListener('click', function () {
    openCameraModal(null);
  });
  document.getElementById('btn-export').addEventListener('click', handleExport);
  document.getElementById('btn-import').addEventListener('click', handleImport);

  // SSE sync & health polling
  connectDashboardSSE();
  updateHealthBadge();
  setInterval(updateHealthBadge, 15000);

  // Load first tab
  switchTab('presets');
});
