/**
 * wasabi-id47.js — 4.7 三端共用身份与配对模块（UMD，无依赖）
 *
 * 一份文件同时给：安卓 WebView / 鸿蒙 ArkWeb / PC WebView2。
 * - 设备身份：IndexedDB 存不可导出（extractable:false）P-256 私钥，公钥取 65 字节未压缩点
 * - 设备号：base32_nopad(SHA256(pub65)[:15]) → 24 字符 A-Z2-7（服务端独立复算）
 * - 签名：SHA-256 + ECDSA，输出 64 字节 r||s（P1363），不做 DER
 * - 配对：/link/pair/approve | list | revoke
 * - UI：配对面板（手机端）+ 大字配对码（PC 端）+ 错误码文案
 *
 * 三端签名格式已实测：安卓 WebCrypto / 鸿蒙 ArkWeb / PC CNG 全部 64 字节 r||s。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WasabiId47 = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = '5.0.0';
  var DB_NAME = 'diyai-id47';
  var DB_VER = 1;
  var STORE = 'kv';
  var KEY_SLOT = 'identity';
  var PAIR_LIMIT = 2;

  var B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

  var ERROR_TEXT = {
    ROOM_NOT_FOUND: '房间不存在或已过期，请让房主重新创建',
    BAD_KEY: '房间 key 不正确，请核对后重试',
    KEY_REQUIRED: '加入房间需要填写房间 key',
    KEY_INVALID: '房间 key 需为 4-32 位字母或数字（A-Z、0-9）',
    TRUST_DISABLED: '该功能已停用（当前为房间号 + key 模式）',
    NOT_PAIRED: '这台电脑还没有被任何手机授权',
    PAIR_EXPIRED: '配对码已过期，电脑会自动换一个新码',
    PAIR_CONSUMED: '这个配对码已经用过了',
    PAIR_BAD_CODE: '配对码不正确，请对着电脑屏幕重新输入',
    PAIR_LIMIT: '这台手机已经授权了 2 台电脑，请先移除一台',
    ID_INVALID: '设备号与公钥不匹配，连接被拒绝',
    BAD_SIG: '签名校验失败，连接被拒绝',
    CLIENT_OUTDATED: '客户端版本过旧，需要下载新版本',
    ROOM_FULL: '房间人数已满',
    RATE_LIMIT: '操作太频繁，请稍后再试',
    REPLACED: '这台设备在别处连上了，本端已被顶下线',
    SERVER_NO_CRYPTO: '服务端缺少签名组件，暂时无法连接',
    ROOM_CLOSED: '房间已被关闭'
  };

  function errText(code, fallback) {
    return ERROR_TEXT[code] || fallback || ('连接失败：' + code);
  }

  // ---------- 编解码 ----------

  function b64u(bytes) {
    var a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var s = '';
    for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b32nopad(bytes) {
    var a = bytes, bits = 0, val = 0, out = '';
    for (var i = 0; i < a.length; i++) {
      val = (val << 8) | a[i];
      bits += 8;
      while (bits >= 5) {
        out += B32[(val >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) out += B32[(val << (5 - bits)) & 31];
    return out;
  }

  async function sha256(bytes) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  }

  function randNonce() {
    var a = new Uint8Array(12);
    crypto.getRandomValues(a);
    return b64u(a);
  }

  function nowS() { return Math.floor(Date.now() / 1000); }

  function enc(s) { return new TextEncoder().encode(String(s)); }

  // ---------- IndexedDB ----------

  function openDb() {
    return new Promise(function (res, rej) {
      var rq = indexedDB.open(DB_NAME, DB_VER);
      rq.onupgradeneeded = function () {
        var db = rq.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { rej(rq.error); };
    });
  }

  function dbGet(db, key) {
    return new Promise(function (res, rej) {
      var rq = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { rej(rq.error); };
    });
  }

  function dbPut(db, key, val) {
    return new Promise(function (res, rej) {
      var tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(val, key);
      tx.oncomplete = function () { res(true); };
      tx.onerror = function () { rej(tx.error); };
      tx.onabort = function () { rej(tx.error || new Error('abort')); };
    });
  }

  // ---------- 身份 ----------

  var _id = null;

  /**
   * 确保本机身份存在。force=true 时重建（用于"清数据后换新身份"的自测）。
   * 返回 { id, pub, priv }：id 为 24 字符设备号，pub 为 b64url(65B)，priv 为 CryptoKey。
   */
  async function ensureIdentity(force) {
    if (_id && !force) return _id;
    var db = await openDb();
    var rec = null;
    if (!force) {
      try { rec = await dbGet(db, KEY_SLOT); } catch (e) { rec = null; }
    }
    if (rec && rec.priv && rec.pubRaw) {
      var pubBytes = new Uint8Array(rec.pubRaw);
      var digest = await sha256(pubBytes);
      _id = { id: b32nopad(digest.slice(0, 15)), pub: b64u(pubBytes), pubRaw: pubBytes, priv: rec.priv };
      db.close();
      return _id;
    }
    var kp;
    try {
      kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    } catch (e) {
      // 少数实现不支持非导出，退化为可导出（仍只存 CryptoKey，不落明文）
      kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    }
    var pubBuf = await crypto.subtle.exportKey('raw', kp.publicKey);
    var raw = new Uint8Array(pubBuf);
    await dbPut(db, KEY_SLOT, { priv: kp.privateKey, pubRaw: Array.prototype.slice.call(raw), createdAt: Date.now() });
    db.close();
    var dg = await sha256(raw);
    _id = { id: b32nopad(dg.slice(0, 15)), pub: b64u(raw), pubRaw: raw, priv: kp.privateKey };
    return _id;
  }

  async function getDeviceId() { return (await ensureIdentity()).id; }
  async function getPub() { return (await ensureIdentity()).pub; }

  /** 对字符串或字节签名，返回 b64url(64B) —— 即 P1363，不是 DER。 */
  async function sign(input) {
    var me = await ensureIdentity();
    var bytes = (typeof input === 'string') ? enc(input) : input;
    var sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, me.priv, bytes);
    return b64u(new Uint8Array(sig));
  }

  function normalizeKey(value) {
    return String(value == null ? '' : value).trim().toUpperCase();
  }

  /** 5.0 join 帧：必须带房间号与房间 key。kind: 'pc' | 'mobile'。 */
  async function joinFrame(room, kind, opts) {
    opts = opts || {};
    var me = await ensureIdentity();
    var ts = nowS();
    var nonce = randNonce();
    var rm = String(room || '').trim().toUpperCase();
    var key = normalizeKey(opts.key);
    var payload = 'join|' + kind + '|' + me.id + '|' + rm + '|' + key + '|' + ts + '|' + nonce;
    var sig = await sign(payload);
    var fr = {
      t: 'join', magic: opts.magic || '', room: rm, key: key, role: kind,
      id: me.id, pubkey: me.pub, ts: ts, nonce: nonce, sig: sig,
      clientVersion: opts.clientVersion || VERSION
    };
    if (opts.multi) fr.multi = true;
    if (opts.peerId) fr.peerId = opts.peerId;
    return fr;
  }

  /** 5.0 create 帧：房间号由服务器分配；key 可留空，由服务器生成。 */
  async function createFrame(kind, opts) {
    opts = opts || {};
    var me = await ensureIdentity();
    var ts = nowS();
    var nonce = randNonce();
    var key = normalizeKey(opts.key);
    var payload = 'create|' + kind + '|' + me.id + '|' + key + '|' + ts + '|' + nonce;
    var sig = await sign(payload);
    var fr = {
      t: 'create', magic: opts.magic || '', key: key, role: kind,
      id: me.id, pubkey: me.pub, ts: ts, nonce: nonce, sig: sig,
      clientVersion: opts.clientVersion || VERSION
    };
    if (opts.multi) fr.multi = true;
    if (opts.peerId) fr.peerId = opts.peerId;
    return fr;
  }

  // ---------- 配对 API ----------

  async function httpPost(base, path, body) {
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 10000) : null;
    try {
      var r = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined
      });
      var data = null;
      try { data = await r.json(); } catch (e) { data = {}; }
      return { status: r.status, data: data, timedOut: false, networkError: false };
    } catch (e) {
      var timedOut = !!(e && (e.name === 'AbortError' || /abort|timeout/i.test(String(e && e.message))));
      return { status: 0, data: {}, timedOut: timedOut, networkError: true, error: e };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function approve(base, codeRaw) {
    var me = await ensureIdentity();
    var code = String(codeRaw || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (code.length !== 8) throw new Error('配对码必须是 8 位（A-Z、2-7）');
    // 4.7.1（B 方案）：手机端不持有、也不提交 PC 公钥。
    // 服务端以 8 位码为唯一索引，反查「当初出码那台 PC」的公钥，客户端提交什么都不影响信任来源。
    // 签名域因此收窄为 pair|code|ts|nonce —— 不再绑公钥，因为手机根本无从得知公钥。
    var ts = nowS(), nonce = randNonce();
    var sig = await sign('pair|' + code + '|' + ts + '|' + nonce);
    return httpPost(base, '/link/pair/approve', {
      code: code, approver_pub: me.pub, approver_id: me.id,
      ts: ts, nonce: nonce, sig: sig
    });
  }

  async function list(base) {
    var me = await ensureIdentity();
    var ts = nowS(), nonce = randNonce();
    var sig = await sign('pairs|' + me.id + '|' + ts + '|' + nonce);
    var res = await httpPost(base, '/link/pair/list', {
      approver_pub: me.pub, approver_id: me.id, ts: ts, nonce: nonce, sig: sig
    });
    // 服务端字段名是 pcs；这里归一化成 items，UI 只认 items。
    var d = res.data || {};
    d.items = d.items || d.pcs || [];
    res.data = d;
    return res;
  }

  async function revoke(base, pcId, pcPub) {
    var me = await ensureIdentity();
    var ts = nowS(), nonce = randNonce();
    var payload = 'revoke|' + me.id + '|' + String(pcId).toUpperCase() + '|' + ts + '|' + nonce;
    var sig = await sign(payload);
    var body = {
      approver_pub: me.pub, approver_id: me.id, pc_id: String(pcId).toUpperCase(),
      ts: ts, nonce: nonce, sig: sig
    };
    if (pcPub) body.pc_pub = pcPub;
    return httpPost(base, '/link/pair/revoke', body);
  }

  // ---------- 工具 ----------

  function fmtTs(sec) {
    if (!sec) return '-';
    var d = new Date(Number(sec) * 1000);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function codeDisplay(code) {
    var s = String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (s.length !== 8) return s;
    return s.slice(0, 4) + '-' + s.slice(4);
  }

  // ---------- UI ----------

  var CSS = [
    '.id47-mask{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:99990;display:none;align-items:flex-end;justify-content:center}',
    '.id47-mask.on{display:flex}',
    '.id47-sheet{width:100%;max-width:520px;max-height:86vh;overflow:auto;background:#141821;color:#e8ecf3;border-radius:16px 16px 0 0;padding:18px 16px 24px;font:14px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}',
    '.id47-h{font-size:17px;font-weight:700;margin:0 0 14px}',
    '.id47-sub{color:#8b96a8;font-size:12px;margin:4px 0 10px}',
    '.id47-in{width:100%;box-sizing:border-box;background:#0e1219;border:1px solid #2a3242;color:#e8ecf3;border-radius:10px;padding:14px;font-size:22px;letter-spacing:6px;text-align:center;text-transform:uppercase}',
    '.id47-btn{width:100%;box-sizing:border-box;margin-top:12px;background:#3b82f6;color:#fff;border:0;border-radius:10px;padding:14px;font-size:16px;font-weight:600}',
    '.id47-btn.ghost{background:#1d2431;color:#c7d0de}',
    '.id47-btn.danger{background:#2a1b1e;color:#ff8a8a}',
    '.id47-card{background:#0e1219;border:1px solid #232b3a;border-radius:12px;padding:12px;margin-top:10px}',
    '.id47-row{display:flex;justify-content:space-between;gap:10px;margin:4px 0;font-size:13px}',
    '.id47-k{color:#8b96a8}',
    '.id47-tier{display:inline-block;background:#1b2432;color:#9fb3cc;border-radius:999px;padding:2px 10px;font-size:12px}',
    '.id47-code{font-size:38px;letter-spacing:8px;font-weight:800;text-align:center;margin:14px 0 6px;font-family:ui-monospace,Menlo,Consolas,monospace}',
    '.id47-cd{text-align:center;color:#8b96a8;font-size:13px}',
    '.id47-err{background:#2a1b1e;color:#ff9c9c;border-radius:10px;padding:10px 12px;margin-top:10px;font-size:13px}',
    '.id47-toast{position:fixed;left:50%;bottom:88px;transform:translateX(-50%);background:#1f2937;color:#fff;padding:10px 16px;border-radius:999px;font-size:13px;z-index:99999}'
  ].join('');

  function injectCss(doc) {
    if (doc.getElementById('id47-css')) return;
    var st = doc.createElement('style');
    st.id = 'id47-css';
    st.textContent = CSS;
    doc.head.appendChild(st);
  }

  function el(doc, tag, cls, text) {
    var n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function toast(doc, msg) {
    var t = el(doc, 'div', 'id47-toast', msg);
    doc.body.appendChild(t);
    setTimeout(function () { try { doc.body.removeChild(t); } catch (e) {} }, 2200);
  }

  /**
   * 手机端配对面板。
   * opts: { base:'http://host', onApproved(pcId), onRevoked(pcId) }
   */
  function mountMobilePanel(opts) {
    opts = opts || {};
    var doc = document;
    var base = opts.base || (location.origin.indexOf('http') === 0 ? location.origin : 'https://jiemoai.work');
    injectCss(doc);

    var mask = el(doc, 'div', 'id47-mask');
    var sheet = el(doc, 'div', 'id47-sheet');
    mask.appendChild(sheet);
    doc.body.appendChild(mask);

    var VIEW_MAIN = 'main', VIEW_CONFIRM = 'confirm';

    function render(view, payload) {
      sheet.innerHTML = '';
      if (view === VIEW_CONFIRM) return renderConfirm(payload);
      renderMain();
    }

    function renderMain() {
      sheet.appendChild(el(doc, 'div', 'id47-h', '配对与授权'));

      // --- 配对新电脑 ---
      sheet.appendChild(el(doc, 'div', 'id47-sub', '配对新电脑：输入电脑屏幕上显示的 8 位码'));
      var inp = el(doc, 'input', 'id47-in');
      inp.setAttribute('inputmode', 'text');
      inp.setAttribute('maxlength', '9');
      inp.setAttribute('placeholder', 'XXXX-XXXX');
      inp.addEventListener('input', function () {
        var v = inp.value.toUpperCase().replace(/[^A-Z2-7]/g, '').slice(0, 8);
        inp.value = v.length > 4 ? v.slice(0, 4) + '-' + v.slice(4) : v;
      });
      sheet.appendChild(inp);
      var go = el(doc, 'button', 'id47-btn', '下一步');
      go.addEventListener('click', function () {
        var code = inp.value.toUpperCase().replace(/[^A-Z2-7]/g, '');
        if (code.length !== 8) { toast(doc, '请输入完整的 8 位配对码'); return; }
        render(VIEW_CONFIRM, { code: code });
      });
      sheet.appendChild(go);

      // --- 已授权的电脑 ---
      var tier = el(doc, 'div', 'id47-sub', '已授权的电脑（名额 0/2）');
      sheet.appendChild(tier);
      var listBox = el(doc, 'div');
      sheet.appendChild(listBox);

      Id47.list(base).then(function (res) {
        var d = res.data || {};
        var items = d.items || [];
        tier.textContent = '已授权的电脑（名额 ' + items.length + '/' + PAIR_LIMIT + '）';
        if (!items.length) {
          listBox.appendChild(el(doc, 'div', 'id47-sub', '还没有授权任何电脑'));
          return;
        }
        items.forEach(function (it) {
          var card = el(doc, 'div', 'id47-card');
          var r1 = el(doc, 'div', 'id47-row');
          r1.appendChild(el(doc, 'span', 'id47-k', '设备号 ' + (it.pc_id_prefix6 || String(it.pc_id || '').slice(0, 6))));
          r1.appendChild(el(doc, 'span', '', it.revoked ? '已移除' : '有效'));
          card.appendChild(r1);
          var r2 = el(doc, 'div', 'id47-row');
          r2.appendChild(el(doc, 'span', 'id47-k', '配对时间 ' + fmtTs(it.added_ts)));
          r2.appendChild(el(doc, 'span', 'id47-k', '最近在线 ' + (it.last_seen ? fmtTs(it.last_seen) : '-')));
          card.appendChild(r2);
          var rm = el(doc, 'button', 'id47-btn danger', '移除这台电脑');
          rm.addEventListener('click', function () {
            Id47.revoke(base, it.pc_id).then(function (rr) {
              if (rr.status === 200 && (rr.data || {}).ok) {
                toast(doc, '已移除，该电脑需要重新配对');
                if (opts.onRevoked) opts.onRevoked(it.pc_id);
                render(VIEW_MAIN);
              } else {
                toast(doc, Id47.errText((rr.data || {}).code, '移除失败'));
              }
            }).catch(function () { toast(doc, '移除失败：网络错误'); });
          });
          card.appendChild(rm);
          listBox.appendChild(card);
        });
      }).catch(function () {
        tier.textContent = '已授权的电脑（名额 —/2）';
        listBox.appendChild(el(doc, 'div', 'id47-sub', '读取失败，请检查网络'));
      });
    }

    function renderConfirm(payload) {
      // 4.7.1 明确取舍：确认页只显示码本身，不显示设备类型 / 发起 IP / 发起时间。
      // B 方案下 approve 只提交 code，服务端按码反查公钥，手机侧拿不到任何 PC 侧元数据；
      // 要展示就得新增 lookup 端点，而 lookup 是一个可被枚举的查询面，代价大于收益。
      // 「码」本身即物理在场的唯一证据：码只出现在那台 PC 的屏幕上。
      sheet.appendChild(el(doc, 'div', 'id47-h', '确认授权'));
      sheet.appendChild(el(doc, 'div', 'id47-code', codeDisplay(payload.code)));
      sheet.appendChild(el(doc, 'div', 'id47-sub',
        '即将授权一台电脑，码 ' + codeDisplay(payload.code) + '。请确认这台电脑屏幕上显示的正是此码。'));
      var ok = el(doc, 'button', 'id47-btn', '确认授权');
      ok.addEventListener('click', function () {
        ok.disabled = true;
        Id47.approve(base, payload.code).then(function (res) {
          var d = res.data || {};
          if (res.status === 200 && d.ok) {
            toast(doc, '已授权，这台电脑正在重连');
            if (opts.onApproved) opts.onApproved(d.pc_id);
            render(VIEW_MAIN);
          } else {
            toast(doc, Id47.errText(d.code || d.why, '授权失败'));
            ok.disabled = false;
          }
        }).catch(function () { toast(doc, '授权失败：网络错误'); ok.disabled = false; });
      });
      sheet.appendChild(ok);
      var back = el(doc, 'button', 'id47-btn ghost', '取消');
      back.addEventListener('click', function () { render(VIEW_MAIN); });
      sheet.appendChild(back);
    }

    render(VIEW_MAIN);

    return {
      open: function (view, payload) { mask.classList.add('on'); render(view || VIEW_MAIN, payload); },
      close: function () { mask.classList.remove('on'); },
      refresh: function () { render(VIEW_MAIN); }
    };
  }

  /**
   * PC 端大字配对码。opts: { onExpired() }
   * 返回 { show(code, ttl), markExpired(), hide(), el }
   */
  function mountPcCode(container, opts) {
    opts = opts || {};
    var doc = document;
    injectCss(doc);
    container.innerHTML = '';
    var wrap = el(doc, 'div');
    var tip = el(doc, 'div', 'id47-sub', '用手机「管理电脑授权」输入此授权码');
    var codeEl = el(doc, 'div', 'id47-code', '----');
    var cd = el(doc, 'div', 'id47-cd', '');
    wrap.appendChild(tip); wrap.appendChild(codeEl); wrap.appendChild(cd);
    container.appendChild(wrap);

    var timer = null, left = 0;

    function tick() {
      left -= 1;
      if (left <= 0) {
        cd.textContent = '已过期，正在获取新码…';
        clearInterval(timer); timer = null;
        if (opts.onExpired) opts.onExpired();
        return;
      }
      var m = Math.floor(left / 60), s = left % 60;
      cd.textContent = '有效期 ' + m + ':' + (s < 10 ? '0' : '') + s;
    }

    return {
      show: function (code, ttl) {
        wrap.style.display = '';
        tip.textContent = '用手机「管理电脑授权」输入此授权码';
        codeEl.style.color = '';
        codeEl.textContent = codeDisplay(code);
        left = Number(ttl) || 300;
        cd.textContent = '有效期 ' + Math.floor(left / 60) + ':' + (left % 60 < 10 ? '0' : '') + (left % 60);
        if (timer) clearInterval(timer);
        timer = setInterval(tick, 1000);
      },
      markExpired: function () { if (timer) { clearInterval(timer); timer = null; } cd.textContent = '已过期，正在获取新码…'; },
      markSuccess: function (text) {
        if (timer) { clearInterval(timer); timer = null; }
        tip.textContent = '';
        codeEl.style.color = '#22c55e';
        codeEl.textContent = text || '授权成功';
        cd.textContent = '正在进入房间…';
      },
      hide: function () { if (timer) { clearInterval(timer); timer = null; } wrap.style.display = 'none'; },
      element: wrap
    };
  }

  var Id47 = {
    VERSION: VERSION,
    PAIR_LIMIT: PAIR_LIMIT,
    ERROR_TEXT: ERROR_TEXT,
    errText: errText,
    ensureIdentity: ensureIdentity,
    getDeviceId: getDeviceId,
    getPub: getPub,
    sign: sign,
    joinFrame: joinFrame,
    createFrame: createFrame,
    normalizeKey: normalizeKey,
    approve: approve,
    list: list,
    revoke: revoke,
    fmtTs: fmtTs,
    codeDisplay: codeDisplay,
    mountMobilePanel: mountMobilePanel,
    mountPcCode: mountPcCode,
    b64u: b64u,
    b32nopad: b32nopad
  };
  return Id47;
});
