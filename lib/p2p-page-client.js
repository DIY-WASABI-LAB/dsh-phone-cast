/* Browser-side P2P mesh endpoint for dsh-phone-cast (served on the loopback origin). */
(function () {
  'use strict';
  var logEl = document.getElementById('log');
  var CHUNK = 32 * 1024;
  var MAX_BUFFERED = 1024 * 1024;
  var link = null;
  var linkKey = '';
  var pending = Object.create(null);
  var reportSeq = 0;
  var lastState = 'starting';
  var lastError = '';
  var pairCode = '';
  var retryAt = 0;
  var connecting = false;
  var pairSince = 0;
  var lastPairCode = '';
  var lastWaitProbeAt = 0;
  var lastReconnectAttemptAt = 0;
  var lastRawState = '';
  var rawStateSince = 0;
  var modelPolls = 0;
  var chatCalls = 0;
  var peerNames = Object.create(null);
  var wrappedProxyPort = 0;
  var signalingToken = '';
  var NativeWebSocket = window.WebSocket;

  function installSignalingProxy(proxyPort, token) {
    if (!proxyPort || typeof NativeWebSocket !== 'function') return;
    signalingToken = String(token || '');
    if (wrappedProxyPort === proxyPort) return;
    wrappedProxyPort = proxyPort;
    function ProxiedWebSocket(url, protocols) {
      var mapped = String(url);
      try {
        var parsed = new URL(mapped);
        if (parsed.protocol === 'wss:' && /(^|\.)jiemoai\.(work|bond)$/i.test(parsed.hostname)) {
          mapped = 'ws://127.0.0.1:' + proxyPort + '/ws?target=' + encodeURIComponent(parsed.href)
            + '&token=' + encodeURIComponent(signalingToken);
        }
      } catch (e) {}
      return protocols === undefined ? new NativeWebSocket(mapped) : new NativeWebSocket(mapped, protocols);
    }
    ProxiedWebSocket.prototype = NativeWebSocket.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) { try { ProxiedWebSocket[k] = NativeWebSocket[k]; } catch (e) {} });
    window.WebSocket = ProxiedWebSocket;
  }

  function log() {
    try {
      var args = Array.prototype.slice.call(arguments);
      if (logEl) logEl.textContent = (new Date().toISOString() + ' ' + args.join(' ') + '\n' + logEl.textContent).slice(0, 3000);
    } catch (e) {}
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function base64(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      var sub = bytes.subarray(i, Math.min(bytes.length, i + 0x8000));
      out += String.fromCharCode.apply(null, sub);
    }
    return btoa(out);
  }
  function byteLen(text) { return new TextEncoder().encode(String(text || '')).length; }
  function keyOf(cfg) { return [cfg.room, cfg.key, cfg.peerId, (cfg.endpoints || []).join(',')].join('|'); }
  function statusLabel(raw) {
    var value = String(raw || '');
    if (value === 'connected') return 'joined';
    if (value === 'signaling' || value === 'waiting' || value === 'negotiating') return 'reconnecting';
    if (value === 'offline') return 'offline';
    return value || 'unknown';
  }

  function report(patch) {
    var nextPair = patch.pairCode != null ? patch.pairCode : pairCode;
    if (nextPair && nextPair !== lastPairCode) {
      lastPairCode = nextPair;
      pairSince = Date.now();
    } else if (!nextPair) {
      lastPairCode = '';
      pairSince = 0;
    }
    var body = {
      state: patch.state || lastState,
      peers: patch.peers || (link ? link.peers() : []),
      pairCode: nextPair,
      lastError: patch.lastError != null ? patch.lastError : lastError,
      stats: { models: modelPolls, chats: chatCalls, peerNames: peerNames },
    };
    lastState = body.state;
    pairCode = body.pairCode;
    lastError = body.lastError;
    return fetch('/p2p/report', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).catch(function () {});
  }

  async function sendFrame(pid, frame) {
    if (!link) return false;
    var deadline = Date.now() + 20000;
    while (link && Date.now() < deadline) {
      var buffered = 0;
      try { buffered = Number(link.bufferedAmount(pid)) || 0; } catch (e) { buffered = 0; }
      if (buffered <= MAX_BUFFERED) break;
      await sleep(15);
    }
    if (!link) return false;
    try {
      var ok = link.sendTo(pid, frame);
      if (ok === false) await sleep(15);
      return ok !== false;
    } catch (e) {
      log('send failed', e && e.message ? e.message : e);
      return false;
    }
  }

  async function sendResponse(pid, id, status, headers, text) {
    var bytes = new TextEncoder().encode(String(text || ''));
    await sendFrame(pid, { app: 'diyai-p2p', kind: 'res', id: id, status: status, headers: headers || {}, bodySize: bytes.length });
    var offset = 0;
    while (offset < bytes.length) {
      var part = bytes.subarray(offset, Math.min(bytes.length, offset + CHUNK));
      await sendFrame(pid, { app: 'diyai-p2p', kind: 'res-chunk', id: id, seq: offset, data: base64(part) });
      offset += part.length;
    }
    await sendFrame(pid, { app: 'diyai-p2p', kind: 'res-end', id: id });
  }

  async function callLocalChat(openAiBody, pid) {
    var resp;
    try {
      resp = await fetch('/p2p/chat', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-p2p-peer': String(pid || '') }, body: JSON.stringify(openAiBody),
      });
    } catch (e) {
      return { status: 502, body: JSON.stringify({ error: { code: 'gateway_unreachable', message: e && e.message ? e.message : String(e) } }) };
    }
    var data = null;
    try { data = await resp.json(); } catch (e) {}
    if (!resp.ok || !data || data.ok === false) {
      var err = (data && data.error) || { code: 'http_' + resp.status, message: 'local endpoint HTTP ' + resp.status };
      return { status: resp.status || 500, body: JSON.stringify({ error: err }) };
    }
    return { status: 200, body: JSON.stringify({ text: data.text }) };
  }

  async function finalizeRequest(entry) {
    if (!entry || entry.done) return;
    entry.done = true;
    delete pending[entry.id];
    var pathName = String(entry.path || '').split('?')[0];
    try {
      if (pathName === '/api/models' && entry.method === 'GET') {
        modelPolls += 1;
        var models = { object: 'list', data: [{ id: 's4:dsh-screen', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'deepseek-harness' }] };
        await sendResponse(entry.peer, entry.id, 200, { 'content-type': 'application/json' }, JSON.stringify(models));
        report({});
        return;
      }
      if (pathName === '/api/chat' && entry.method === 'POST') {
        var payload;
        try { payload = JSON.parse(entry.body || '{}'); } catch (e) {
          await sendResponse(entry.peer, entry.id, 400, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 'bad_json', message: 'invalid JSON body' } }));
          return;
        }
        chatCalls += 1;
        var result = await callLocalChat(payload, entry.peer);
        await sendResponse(entry.peer, entry.id, result.status, { 'content-type': 'application/json' }, result.body);
        report({});
        return;
      }
      await sendResponse(entry.peer, entry.id, 404, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
    } catch (e) {
      log('finalize error', e && e.message ? e.message : e);
      try { await sendResponse(entry.peer, entry.id, 500, { 'content-type': 'application/json' }, JSON.stringify({ error: { code: 'endpoint_error', message: e && e.message ? e.message : String(e) } })); } catch (e2) {}
    }
  }

  function handlePeerMessage(pid, data) {
    if (!data || typeof data !== 'object') return;
    if (data.app === 'diyai-peer') {
      if (data.kind === 'name' && data.name) {
        peerNames[pid] = String(data.name).slice(0, 80);
        report({});
      }
      return;
    }
    if (data.app !== 'diyai-p2p' || typeof data.kind !== 'string') return;
    if (data.kind === 'req') {
      var id = String(data.id || '');
      if (!id) return;
      pending[id] = {
        id: id, peer: pid, path: String(data.path || ''), method: String(data.method || 'GET').toUpperCase(),
        headers: data.headers || {}, bodySize: Number(data.bodySize) || 0, body: '', nextSeq: 0, done: false,
      };
      if (!pending[id].bodySize) {
        // Some peers omit an empty req-end; wait one tick for req-end first.
      }
      return;
    }
    if (data.kind === 'req-chunk') {
      var entry = pending[String(data.id || '')];
      if (!entry || entry.peer !== pid) return;
      var seq = data.seq == null ? entry.nextSeq : Number(data.seq);
      if (seq !== entry.nextSeq) {
        delete pending[entry.id];
        sendFrame(pid, { app: 'diyai-p2p', kind: 'res-error', id: entry.id, code: 'bad_seq', error: 'request chunk out of order' });
        return;
      }
      var part = String(data.data == null ? '' : data.data);
      entry.body += part;
      entry.nextSeq += byteLen(part);
      return;
    }
    if (data.kind === 'req-end') {
      var endEntry = pending[String(data.id || '')];
      if (endEntry && endEntry.peer === pid) finalizeRequest(endEntry);
      return;
    }
    if (data.kind === 'cancel') {
      var c = pending[String(data.id || '')];
      if (c && c.peer === pid) delete pending[c.id];
      return;
    }
  }

  async function connectWithConfig(cfg) {
    var key = keyOf(cfg);
    if (connecting || (link && key === linkKey)) return;
    connecting = true;
    try {
      if (link) { try { link.close(); } catch (e) {} link = null; linkKey = ''; }
      pending = Object.create(null);
      if (!window.WasabiLinkPC || !window.WasabiId47) {
        await report({ state: 'error', lastError: 'P2P SDK 未加载' });
        return;
      }
      if (!cfg.endpoints || !cfg.endpoints.length) {
        await report({ state: 'error', lastError: cfg.endpointsError || '信令线路清单为空' });
        return;
      }
      installSignalingProxy(Number(cfg.proxyPort) || 0, String(cfg.proxyToken || ''));
      log('joining', cfg.room, cfg.peerId);
      var pc = window.WasabiLinkPC.create({
        endpoints: cfg.endpoints,
        action: 'join',
        room: cfg.room,
        key: cfg.key,
        peerId: cfg.peerId || 'DSH-PLUGIN',
        mode: 'mesh',
        autoReconnect: true,
      });
      link = pc;
      linkKey = key;
      pc.on('state', function (ev) {
        if (link !== pc) return;
        report({ state: ev && ev.status ? statusLabel(ev.status) : 'state' });
      });
      pc.on('joined', function (ev) {
        if (link !== pc) return;
        log('joined', ev && ev.room ? ev.room : cfg.room);
        report({ state: 'joined', lastError: '', pairCode: '' });
      });
      pc.on('peer-list', function () { if (link === pc) report({}); });
      pc.on('peer-open', function (ev) {
        if (link !== pc) return;
        var pid = ev && ev.peerId;
        log('peer-open', pid);
        if (pid) {
          try { pc.sendTo(pid, { app: 'diyai-peer', kind: 'name', name: 'DSH插件' }); } catch (e) {}
        }
        report({ state: 'joined', lastError: '' });
      });
      pc.on('peer-gone', function (ev) {
        if (link !== pc) return;
        var gone = ev && ev.peerId;
        if (gone) delete peerNames[gone];
        Object.keys(pending).forEach(function (id) { if (pending[id] && pending[id].peer === gone) delete pending[id]; });
        report({});
      });
      pc.on('peer-message', function (ev) {
        if (link !== pc) return;
        if (ev && ev.peerId) handlePeerMessage(ev.peerId, ev.data);
      });
      pc.on('error', function (ev) {
        if (link !== pc) return;
        var code = ev && ev.code ? String(ev.code) : '';
        var msg = ev && ev.error ? (ev.error.message || String(ev.error)) : (ev && ev.reason) || code || 'P2P error';
        if (code === 'NOT_PAIRED') {
          var codeText = ev && (ev.pair_code || ev.pairCode) ? String(ev.pair_code || ev.pairCode) : '';
          log('NOT_PAIRED', codeText);
          report({ state: 'waiting_pair', pairCode: codeText, lastError: '等待手机授权' });
          return;
        }
        log('error', code, msg);
        var fatal = ev && (ev.type === 'link-fatal' || ev.code === 'ID_FAIL' || ev.code === 'CLIENT_OUTDATED' || code === 'ID_FAIL');
        report({ state: fatal ? 'error' : 'degraded', lastError: (code ? code + ': ' : '') + msg });
      });
      pc.on('fatal', function (ev) {
        if (link !== pc) return;
        report({ state: 'error', lastError: String((ev && (ev.code || ev.reason || ev.message)) || 'fatal') });
      });
      pc.on('close', function (ev) {
        if (link !== pc) return;
        if (ev && ev.peerId) {
          // DataChannel 断开不等于信令链路关闭：SDK 会沿用同一 RTCPeerConnection
          // 在 1.2s 后重建通道并 ICE restart，这里只同步链路真实状态，不能写成 closed。
          setTimeout(function () {
            if (link !== pc) return;
            report({ state: statusLabel(pc.state()), lastError: '' });
          }, 0);
          return;
        }
        report({ state: 'closed', lastError: String((ev && (ev.code || ev.reason)) || '') });
      });
    } catch (e) {
      log('connect failed', e && e.message ? e.message : e);
      report({ state: 'error', lastError: e && e.message ? e.message : String(e) });
    } finally {
      connecting = false;
    }
  }

  async function tick() {
    try {
      var resp = await fetch('/p2p/config', { cache: 'no-store' });
      var cfg = await resp.json();
      if (!cfg || !cfg.enabled) {
        if (link) { try { link.close(); } catch (e) {} link = null; linkKey = ''; }
        if (lastState !== 'disabled') await report({ state: 'disabled', lastError: '', peers: [], pairCode: '' });
        return;
      }
      var wanted = keyOf(cfg);
      if (Date.now() < retryAt) return;
      if (!link || wanted !== linkKey) {
        await connectWithConfig(cfg);
      } else if (lastState === 'waiting_pair' && Date.now() - (lastWaitProbeAt || 0) > 5000 && typeof link.reconnect === 'function') {
        // SDK deliberately stays disconnected after NOT_PAIRED; poll by reconnecting so the
        // moment the phone approves this PC we receive the joined frame. The server keeps the
        // same pending code while it is valid and rotates it on expiry.
        lastWaitProbeAt = Date.now();
        try { link.reconnect(); } catch (e) {}
      } else {
        var rawState = '';
        try { rawState = link.state(); } catch (e) {}
        if (rawState !== lastRawState) {
          lastRawState = rawState;
          rawStateSince = Date.now();
        }
        // 防御 SDK reconnect-giveup / 信令断线后卡死：offline 时主动 reconnect 清零退避计数；
        // negotiating 长时间无结果也强制重入房；closed 是实例终态，释放实例后让下一轮重建实例。
        if (rawState === 'closed') {
          try { link.close(); } catch (e) {}
          link = null;
          linkKey = '';
          lastRawState = '';
          return;
        }
        var now = Date.now();
        if (rawState === 'offline' && now - lastReconnectAttemptAt > 5000) {
          lastReconnectAttemptAt = now;
          log('watchdog reconnect', rawState);
          try { link.reconnect(); } catch (e) {}
        } else if (rawState === 'negotiating' && rawStateSince && now - rawStateSince > 15000 && now - lastReconnectAttemptAt > 5000) {
          lastReconnectAttemptAt = now;
          rawStateSince = now;
          log('watchdog reconnect stalled', rawState);
          try { link.reconnect(); } catch (e) {}
        } else if (rawState && lastState === 'closed' && rawState !== 'closed') {
          report({ state: statusLabel(rawState), lastError: '' });
        }
      }
    } catch (e) {
      await report({ state: 'error', lastError: 'config fetch failed: ' + (e && e.message ? e.message : String(e)) });
    }
  }

  tick();
  setInterval(tick, 3000);
})();