/**
 * presets.js — Server-Side Preset & Monitor Manager
 * Stores presets and monitor assignments on the FastAPI backend (no localStorage).
 */
window.PresetManager = (function () {
  var _presets = [];
  var _monitors = [];

  async function _request(url, options) {
    var resp = await fetch(url, Object.assign({ cache: 'no-store' }, options || {}));
    var data = null;
    try { data = await resp.json(); } catch (e) {}
    if (!resp.ok) {
      var msg = (data && data.detail) ? data.detail : ('HTTP ' + resp.status);
      throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    return data;
  }

  async function init() {
    await refresh();
  }

  async function refresh() {
    var results = await Promise.all([
      _request('/api/presets'),
      _request('/api/monitors')
    ]);
    _presets = (results[0] && results[0].presets) || [];
    _monitors = (results[1] && results[1].monitors) || [];
  }

  /* ---- Presets ---- */
  function getPresets() {
    return _presets;
  }

  function getPresetById(id) {
    return _presets.find(function (p) { return p.id === id; }) || null;
  }

  async function savePreset(preset, isNew) {
    var exists = !isNew && preset.id && !!getPresetById(preset.id);
    var saved;
    if (exists) {
      saved = await _request('/api/presets/' + encodeURIComponent(preset.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: preset.name,
          columns: preset.columns,
          rows: preset.rows,
          slots: preset.slots || []
        })
      });
      var idx = _presets.findIndex(function (p) { return p.id === saved.id; });
      if (idx >= 0) _presets[idx] = saved;
      else _presets.push(saved);
    } else {
      saved = await _request('/api/presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: preset.id || undefined,
          name: preset.name,
          columns: preset.columns,
          rows: preset.rows,
          slots: preset.slots || []
        })
      });
      _presets.push(saved);
    }
    return saved;
  }

  async function deletePreset(id) {
    var res = await _request('/api/presets/' + encodeURIComponent(id), {
      method: 'DELETE'
    });
    _presets = _presets.filter(function (p) { return p.id !== id; });
    // Clear active preset locally on affected monitors
    _monitors.forEach(function (m) {
      if (m.active_preset_id === id) m.active_preset_id = null;
    });
    return res;
  }

  async function duplicatePreset(id, newName) {
    var copy = await _request('/api/presets/' + encodeURIComponent(id) + '/duplicate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName || null })
    });
    _presets.push(copy);
    return copy;
  }

  function exportPresets() {
    var a = document.createElement('a');
    a.href = '/api/presets/export';
    a.download = 'cctv-presets-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  async function importPresets(jsonString) {
    var parsed = JSON.parse(jsonString);
    var res = await _request('/api/presets/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed)
    });
    await refresh();
    return res;
  }

  /* ---- Monitors ---- */
  function getMonitors() {
    return _monitors;
  }

  function getMonitorById(monitorId) {
    return _monitors.find(function (m) { return String(m.id) === String(monitorId); }) || null;
  }

  function getMonitorPresetId(monitorId) {
    var mon = getMonitorById(monitorId);
    return (mon && mon.active_preset_id) ? mon.active_preset_id : null;
  }

  async function setMonitorPresetId(monitorId, presetId) {
    var updated = await _request('/api/monitors/' + encodeURIComponent(monitorId), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active_preset_id: presetId || null })
    });
    var idx = _monitors.findIndex(function (m) { return String(m.id) === String(monitorId); });
    if (idx >= 0) _monitors[idx] = updated;
    else _monitors.push(updated);
    return updated;
  }

  async function createMonitor(name) {
    var created = await _request('/api/monitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name })
    });
    _monitors.push(created);
    return created;
  }

  async function deleteMonitor(monitorId) {
    var res = await _request('/api/monitors/' + encodeURIComponent(monitorId), {
      method: 'DELETE'
    });
    _monitors = _monitors.filter(function (m) { return String(m.id) !== String(monitorId); });
    return res;
  }

  return {
    init: init,
    refresh: refresh,
    getPresets: getPresets,
    getPresetById: getPresetById,
    savePreset: savePreset,
    deletePreset: deletePreset,
    duplicatePreset: duplicatePreset,
    exportPresets: exportPresets,
    importPresets: importPresets,
    getMonitors: getMonitors,
    getMonitorById: getMonitorById,
    getMonitorPresetId: getMonitorPresetId,
    setMonitorPresetId: setMonitorPresetId,
    createMonitor: createMonitor,
    deleteMonitor: deleteMonitor
  };
})();
