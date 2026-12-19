/* 문서 불러오기: 한글(hwp·hwpx), 워드(docx), 텍스트(txt) 파일에서 글자를 꺼내고
   상담 회기별로 나눕니다. 모든 처리는 기기 안에서 이루어집니다. */
(function (global) {
  'use strict';

  // 한글 파일은 압축 데이터 뒤에 여분의 바이트가 붙어 있는 경우가 많습니다.
  // 크롬은 이때 오류를 내므로, 압축을 다 푼 뒤에 나는 오류는 무시합니다.
  async function inflateRaw(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter();
    w.write(u8).catch(() => {}); w.close().catch(() => {});
    const rd = ds.readable.getReader(); const parts = []; let n = 0;
    try { for (;;) { const { value, done } = await rd.read(); if (done) break; parts.push(value); n += value.length; } }
    catch (e) { if (!n) throw fail('format', '압축된 내용을 풀지 못했습니다.'); }
    const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  function utf16(u8) { let s = ''; for (let i = 0; i + 1 < u8.length; i += 2) s += String.fromCharCode(u8[i] | (u8[i + 1] << 8)); return s; }
  function fail(code, msg) { const e = new Error(msg); e.code = code; return e; }

  // 표의 한 줄을 "칸 | 칸" 형태로 만듭니다. "항목 | 내용" 두 칸짜리 줄은 내용 칸의 문단 나눔을 살립니다.
  function pushRow(dst, cellLines) {
    const filled = cellLines.map(a => a.map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean)).filter(a => a.length);
    if (!filled.length) return;
    if (filled.length === 2 && filled[1].length > 1) { dst.push(filled[0].join(' ') + ' | ' + filled[1][0]); filled[1].slice(1).forEach(l => dst.push(l)); return; }
    dst.push(filled.map(a => a.join(' ')).join(' | '));
  }

  /* ── 복합 문서(CFB) 읽기: HWP 5.0 파일의 껍데기 ── */
  function readCFB(buf) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf);
    const sig = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
    if (u8.length < 512 || sig.some((b, i) => u8[i] !== b)) throw fail('format', '복합 문서 형식이 아닙니다.');
    const ss = 1 << dv.getUint16(30, true), mss = 1 << dv.getUint16(32, true);
    const nFat = dv.getUint32(44, true), firstDir = dv.getUint32(48, true), cutoff = dv.getUint32(56, true);
    const firstMiniFat = dv.getUint32(60, true), nMiniFat = dv.getUint32(64, true);
    let difat = dv.getUint32(68, true); const nDifat = dv.getUint32(72, true);
    const END = 0xFFFFFFFA, off = s => (s + 1) * ss;
    const fatSecs = [];
    for (let i = 0; i < 109 && fatSecs.length < nFat; i++) { const v = dv.getUint32(76 + i * 4, true); if (v < END) fatSecs.push(v); }
    for (let k = 0; k < nDifat && difat < END; k++) {
      const o = off(difat);
      for (let i = 0; i < ss / 4 - 1 && fatSecs.length < nFat; i++) { const v = dv.getUint32(o + i * 4, true); if (v < END) fatSecs.push(v); }
      difat = dv.getUint32(o + ss - 4, true);
    }
    const per = ss / 4, fat = new Uint32Array(fatSecs.length * per);
    fatSecs.forEach((s, i) => { const o = off(s); for (let j = 0; j < per && o + j * 4 + 4 <= u8.length; j++) fat[i * per + j] = dv.getUint32(o + j * 4, true); });
    const chain = (start, table) => { const out = []; const seen = new Set(); let s = start; while (s < END && s < table.length && !seen.has(s)) { seen.add(s); out.push(s); s = table[s]; } return out; };
    const readChain = (start, size) => {
      const secs = chain(start, fat); const out = new Uint8Array(secs.length * ss);
      secs.forEach((s, i) => out.set(u8.subarray(off(s), Math.min(u8.length, off(s) + ss)), i * ss));
      return size != null ? out.subarray(0, Math.min(size, out.length)) : out;
    };
    const dirBytes = readChain(firstDir), ddv = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
    const entries = [];
    for (let i = 0; i + 128 <= dirBytes.length; i += 128) {
      const nl = ddv.getUint16(i + 64, true);
      entries.push({ name: utf16(dirBytes.subarray(i, i + Math.max(0, Math.min(64, nl) - 2))), type: dirBytes[i + 66], left: ddv.getUint32(i + 68, true), right: ddv.getUint32(i + 72, true), child: ddv.getUint32(i + 76, true), start: ddv.getUint32(i + 116, true), size: ddv.getUint32(i + 120, true) });
    }
    const root = entries[0]; if (!root) throw fail('format', '문서 구조를 읽지 못했습니다.');
    const mini = readChain(root.start, root.size);
    let miniFat = new Uint32Array(0);
    if (nMiniFat && firstMiniFat < END) { const b = readChain(firstMiniFat); miniFat = new Uint32Array(b.length / 4); const mdv = new DataView(b.buffer, b.byteOffset, b.byteLength); for (let i = 0; i < miniFat.length; i++) miniFat[i] = mdv.getUint32(i * 4, true); }
    const paths = {};
    const walk = (idx, prefix, depth) => {
      if (idx === 0xFFFFFFFF || idx >= entries.length || depth > 64) return;
      const e = entries[idx]; walk(e.left, prefix, depth + 1);
      const p = prefix ? prefix + '/' + e.name : e.name; paths[p] = e;
      if (e.type === 1) walk(e.child, p, depth + 1);
      walk(e.right, prefix, depth + 1);
    };
    walk(root.child, '', 0);
    return {
      paths,
      get(path) {
        const e = paths[path]; if (!e || e.type !== 2) return null;
        if (e.size < cutoff) {
          const secs = chain(e.start, miniFat); const out = new Uint8Array(secs.length * mss);
          secs.forEach((s, i) => out.set(mini.subarray(s * mss, s * mss + mss), i * mss));
          return out.subarray(0, e.size);
        }
        return readChain(e.start, e.size);
      }
    };
  }

  /* ── HWP 5.0 ── */
  const TAG = { PARA_HEADER: 66, PARA_TEXT: 67, CTRL_HEADER: 71, LIST_HEADER: 72, TABLE: 77 };
  function paraText(rec) {
    let s = '';
    for (let i = 0; i + 1 < rec.length;) {
      const c = rec[i] | (rec[i + 1] << 8);
      if (c >= 32) { s += String.fromCharCode(c); i += 2; continue; }
      if (c === 9) { s += '\t'; i += 16; }
      else if (c === 10) { s += '\n'; i += 2; }
      else if (c === 13) { i += 2; }
      else if (c === 24) { s += '-'; i += 2; }
      else if (c === 30 || c === 31) { s += ' '; i += 2; }
      else if (c === 0 || (c >= 25 && c <= 29)) { i += 2; }
      else i += 16;
    }
    return s;
  }
  function parseRecords(d, out) {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const stack = []; // 열려 있는 컨트롤: {id, level, table?}
    const closeTo = lvl => {
      while (stack.length && stack[stack.length - 1].level >= lvl) {
        const c = stack.pop();
        if (c.table) flushTable(c);
      }
    };
    const target = () => {
      for (let i = stack.length - 1; i >= 0; i--) {
        const c = stack[i];
        if (c.skip) return null;
        if (c.table && c.cell) return c.cell;
      }
      return out;
    };
    const flushTable = c => {
      const rows = [...c.rows.keys()].sort((a, b) => a - b);
      const dst = target() || out;
      for (const r of rows) {
        const cells = c.rows.get(r); const cols = [...cells.keys()].sort((a, b) => a - b);
        pushRow(dst, cols.map(k => cells.get(k)));
      }
    };
    let o = 0;
    while (o + 4 <= d.length) {
      const h = dv.getUint32(o, true); o += 4;
      const tag = h & 0x3FF, level = (h >>> 10) & 0x3FF; let size = (h >>> 20) & 0xFFF;
      if (size === 0xFFF) { if (o + 4 > d.length) break; size = dv.getUint32(o, true); o += 4; }
      const rec = d.subarray(o, o + size); o += size;
      if (tag === TAG.CTRL_HEADER) {
        closeTo(level);
        const id = rec.length >= 4 ? String.fromCharCode(rec[3], rec[2], rec[1], rec[0]) : '';
        const c = { id, level };
        if (id === 'tbl ') { c.table = true; c.rows = new Map(); c.cell = null; }
        if (id === 'head' || id === 'foot') c.skip = true;
        stack.push(c);
        continue;
      }
      // 컨트롤과 같거나 얕은 단계의 레코드가 나오면 그 컨트롤은 끝난 것입니다.
      closeTo(level);
      if (tag === TAG.TABLE) { const tc = stack[stack.length - 1]; if (tc && tc.table && level === tc.level + 1) tc.gotTable = true; continue; }
      if (tag === TAG.LIST_HEADER && rec.length >= 12) {
        const tc = stack.length && stack[stack.length - 1];
        // 표 정보(TABLE) 앞에 나오는 목록은 캡션이므로 칸으로 보지 않습니다.
        if (tc && tc.table && tc.gotTable && level === tc.level + 1) {
          const ldv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
          const col = ldv.getUint16(8, true), row = ldv.getUint16(10, true);
          if (!tc.rows.has(row)) tc.rows.set(row, new Map());
          const arr = []; tc.rows.get(row).set(col, arr); tc.cell = arr;
        }
        continue;
      }
      if (tag === TAG.PARA_TEXT) {
        const dst = target(); if (!dst) continue;
        const t = paraText(rec);
        t.split('\n').forEach(line => { if (line.trim()) dst.push(line); });
      }
    }
    closeTo(0);
  }
  async function parseHWP(buf) {
    const cfb = readCFB(buf);
    const fh = cfb.get('FileHeader');
    if (!fh || !String.fromCharCode(...fh.subarray(0, 17)).startsWith('HWP Document File')) throw fail('format', '한글 문서 형식이 아닙니다.');
    const flags = new DataView(fh.buffer, fh.byteOffset, fh.byteLength).getUint32(36, true);
    if (flags & 2) throw fail('password', '암호가 걸린 한글 파일입니다. 한글에서 암호를 풀고 다시 저장한 뒤 불러오세요.');
    if (flags & 4) throw fail('distribution', '배포용 문서로 저장된 한글 파일은 내용을 꺼낼 수 없습니다. 한글에서 일반 문서로 다시 저장한 뒤 불러오세요.');
    const compressed = !!(flags & 1);
    const lines = [];
    for (let i = 0; i < 500; i++) {
      let sec = cfb.get('BodyText/Section' + i); if (!sec) break;
      if (compressed) sec = await inflateRaw(sec);
      parseRecords(sec, lines);
    }
    if (!lines.length) { const pv = cfb.get('PrvText'); if (pv) utf16(pv).split(/\r?\n/).forEach(l => { if (l.trim()) lines.push(l.replace(/[<>]/g, '')); }); }
    return lines;
  }

  /* ── ZIP (hwpx, docx) ── */
  async function readZip(buf) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw fail('format', '압축 문서 형식이 아닙니다.');
    const n = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true);
    const files = {}; const dec = new TextDecoder();
    for (let k = 0; k < n && dv.getUint32(p, true) === 0x02014b50; k++) {
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
      files[dec.decode(u8.subarray(p + 46, p + 46 + nl))] = { method, csize, lo };
      p += 46 + nl + el + cl;
    }
    return {
      names: Object.keys(files),
      async get(name) {
        const f = files[name]; if (!f) return null;
        const start = f.lo + 30 + dv.getUint16(f.lo + 26, true) + dv.getUint16(f.lo + 28, true);
        const data = u8.subarray(start, start + f.csize);
        if (f.method === 0) return data;
        if (f.method === 8) return inflateRaw(data);
        throw fail('format', '지원하지 않는 압축 방식입니다.');
      },
      async text(name) { const b = await this.get(name); return b ? new TextDecoder().decode(b) : null; }
    };
  }
  function xmlLines(xml, tags) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw fail('format', '문서 내용을 해석하지 못했습니다.');
    const out = [];
    const para = p => {
      let text = ''; const tables = [];
      (function rec(n, inText) {
        for (const ch of n.childNodes) {
          if (ch.nodeType === 3) { if (inText) text += ch.nodeValue; continue; }
          if (ch.nodeType !== 1) continue;
          const ln = ch.localName;
          if (ln === tags.tbl) { tables.push(ch); continue; }
          if (tags.skip && tags.skip.includes(ln)) continue;
          if (ln === tags.tab) text += '\t';
          else if (ln === tags.br) text += '\n';
          rec(ch, inText || ln === tags.t);
        }
      })(p, false);
      return { text, tables };
    };
    const walk = (node, dst) => {
      for (const ch of node.children) {
        const ln = ch.localName;
        if (tags.skip && tags.skip.includes(ln)) continue;
        if (ln === tags.p) { const r = para(ch); r.text.split('\n').forEach(l => { if (l.trim()) dst.push(l); }); r.tables.forEach(t => table(t, dst)); }
        else if (ln === tags.tbl) table(ch, dst);
        else walk(ch, dst);
      }
    };
    const table = (t, dst) => {
      const rows = []; (function find(n) { for (const ch of n.children) { if (ch.localName === tags.tr) rows.push(ch); else if (ch.localName !== tags.tbl) find(ch); } })(t);
      for (const tr of rows) {
        const cells = []; (function find(n) { for (const ch of n.children) { if (ch.localName === tags.tc) cells.push(ch); else if (ch.localName !== tags.tr && ch.localName !== tags.tbl) find(ch); } })(tr);
        pushRow(dst, cells.map(tc => { const o = []; walk(tc, o); return o; }));
      }
    };
    walk(doc.documentElement, out);
    return out;
  }
  async function parseHWPX(buf) {
    const z = await readZip(buf);
    const secs = z.names.filter(n => /^Contents\/section\d+\.xml$/i.test(n)).sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
    if (!secs.length) throw fail('format', '한글(hwpx) 문서의 본문을 찾지 못했습니다.');
    const lines = [];
    for (const s of secs) lines.push(...xmlLines(await z.text(s), { p: 'p', t: 't', tbl: 'tbl', tr: 'tr', tc: 'tc', tab: 'tab', br: 'lineBreak', skip: ['header', 'footer'] }));
    return lines;
  }
  async function parseDOCX(buf) {
    const z = await readZip(buf); const x = await z.text('word/document.xml');
    if (!x) throw fail('format', '워드 문서의 본문을 찾지 못했습니다.');
    return xmlLines(x, { p: 'p', t: 't', tbl: 'tbl', tr: 'tr', tc: 'tc', tab: 'tab', br: 'br' });
  }
  function parseTXT(buf) {
    let t = new TextDecoder('utf-8').decode(buf);
    const bad = (t.match(/\uFFFD/g) || []).length;
    if (bad > 3) { try { t = new TextDecoder('euc-kr').decode(buf); } catch (e) {} }
    return t.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  }

  async function extract(file) {
    const buf = await file.arrayBuffer(); const u8 = new Uint8Array(buf);
    const name = file.name || ''; const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
    let kind, lines;
    if (u8[0] === 0xD0 && u8[1] === 0xCF) { kind = 'hwp'; lines = await parseHWP(buf); }
    else if (u8[0] === 0x50 && u8[1] === 0x4B) {
      const z = await readZip(buf);
      if (z.names.some(n => /^Contents\/section\d+\.xml$/i.test(n))) { kind = 'hwpx'; lines = await parseHWPX(buf); }
      else if (z.names.includes('word/document.xml')) { kind = 'docx'; lines = await parseDOCX(buf); }
      else throw fail('format', '한글, 워드, 텍스트 파일만 불러올 수 있습니다.');
    } else if (ext === 'txt' || ext === 'md' || ext === 'csv' || !ext) { kind = 'txt'; lines = parseTXT(buf); }
    else throw fail('format', '한글(hwp, hwpx), 워드(docx), 텍스트(txt) 파일만 불러올 수 있습니다.');
    lines = lines.map(l => l.replace(/[\u0000-\u0008\u000B-\u001F]/g, '').replace(/[ \u00A0]{2,}/g, ' ').trimEnd()).filter(l => l.trim());
    return { kind, name, lines, text: lines.join('\n') };
  }

  /* ── 회기별로 나누기 ── */
  // 줄 앞의 글머리 기호와 번호(■, ○, -, 1), 가. 등)를 떼고 봅니다. 날짜(24.03.05)의 앞자리는 떼지 않습니다.
  const BULLET_RE = /^[\s\u3000]*(?:[■□▣▪▫●○◎◇◆▶▷►•·※★☆*>\-\u2013\u2014]+|\(?\d{1,2}[.)](?!\s*\d)|\(?[가-하][.)]|[①-⑳])\s*/;
  const NO_START = /^[\[(<【]?\s*(?:제\s*)?(\d{1,3})\s*(회기|회차|차\s*상담|회\s*상담|차시|차|회)(?![가-힣])/;
  const NO_LABEL_RE = /^\s*(?:회기|회차|상담\s*회기)\s*(?:[|:：]\s*|\s+)(?:제\s*)?(\d{1,3})/;
  const DATE_LABEL_RE = /^\s*(?:상담\s*)?(?:일시|일자|날짜|상담일|면담일)\s*(?:[|:：]|\s)/;
  const DATE_RE = /(?<!\d)((?:19|20)\d{2}|\d{2})\s*(?:[.\-\/]|년)\s*(\d{1,2})\s*(?:[.\-\/]|월)\s*(\d{1,2})(?!\d)\s*\.?\s*일?/;
  const MD_RE = /(?<!\d)(\d{1,2})\s*월\s*(\d{1,2})\s*일/;
  const TIME_RE = /(오전|오후)?\s*(\d{1,2})\s*(?::|시)\s*(\d{2})?\s*분?/;
  const WEEKDAY_RE = /[(\[]\s*[월화수목금토일](?:요일)?\s*[)\]]|(?<![가-힣])[월화수목금토일]요일(?![가-힣])/g;
  // 회기 번호 뒤에 붙어도 제목으로 보는 낱말입니다. 예: "3회기 상담 기록", "제2차 면담 요약"
  const HEADER_WORDS = /^(상담|기록|일지|면담|요약|내용|보고|보고서|축어록|진행|개인|집단|부모|놀이|치료|놀이치료|미술치료|회기록|종결|접수|초기|면접|사례|및|시간|장소|상담실|분|대면|전화|화상|온라인|오전|오후)$/;
  const strip = s => String(s || '').replace(BULLET_RE, '');
  function findDate(s, year) {
    let m = s.match(DATE_RE);
    if (m) { let y = +m[1]; if (y < 100) y += 2000; const mo = +m[2], d = +m[3]; if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 1990 && y <= 2100) return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
    m = s.match(MD_RE);
    if (m && year) { const mo = +m[1], d = +m[2]; if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return `${year}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
    return '';
  }
  function findTime(s) {
    const rest = s.replace(new RegExp(DATE_RE, 'g'), ' ');
    const m = rest.match(TIME_RE); if (!m) return '';
    let h = +m[2]; const mi = m[3] ? +m[3] : 0;
    if (!/:|시/.test(m[0]) || h > 23 || mi > 59) return '';
    if (m[1] === '오후' && h < 12) h += 12; if (m[1] === '오전' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
  }
  const stripDT = s => s.replace(new RegExp(DATE_RE, 'g'), ' ').replace(new RegExp(MD_RE, 'g'), ' ').replace(new RegExp(TIME_RE, 'g'), ' ').replace(WEEKDAY_RE, ' ');
  function rowHeader(line, year) {
    const cells = line.split(' | ').map(c => strip(c).trim());
    let no = null, date = '', time = '';
    cells.forEach((c, i) => {
      const m = c.match(/^(?:제\s*)?(\d{1,3})\s*(?:회기|회차|회|차)$/); if (m && no == null) no = +m[1];
      if (/^(?:회기|회차|상담\s*회기)$/.test(c) && cells[i + 1]) { const n = cells[i + 1].match(/^(?:제\s*)?(\d{1,3})(?:\s*(?:회기|회차|회|차))?$/); if (n && no == null) no = +n[1]; }
      if (/^(?:상담\s*)?(?:일시|일자|날짜|상담일|면담일)$/.test(c) && cells[i + 1] && !date) { date = findDate(cells[i + 1], year); time = findTime(cells[i + 1]); }
    });
    if (no != null && !date) for (const c of cells) { const d = findDate(c, year); if (d) { date = d; time = findTime(c); break; } }
    return (no != null || date) ? { no, date, time } : null;
  }
  function headerInfo(line, year) {
    if (line.includes(' | ')) return rowHeader(line, year);
    const t = strip(line).trim();
    let m = t.match(NO_START);
    if (m && t.length <= 60) {
      const rest = stripDT(t.slice(m[0].length)).replace(/[^가-힣A-Za-z]+/g, ' ').trim();
      if (!rest || rest.split(/\s+/).every(w => HEADER_WORDS.test(w))) return { no: +m[1], date: findDate(t, year), time: findTime(t) };
    }
    m = t.match(NO_LABEL_RE);
    if (m) return { no: +m[1], date: findDate(t, year), time: findTime(t) };
    const date = findDate(t, year);
    if (date && t.length <= 80) {
      if (DATE_LABEL_RE.test(t)) return { no: null, date, time: findTime(t) };
      const startsWithDate = /^[\[(<【]?\s*(?:(?:19|20)\d{2}|\d{2})\s*(?:[.\-\/]|년)\s*\d{1,2}\s*(?:[.\-\/]|월)/.test(t) || /^[\[(<【]?\s*\d{1,2}\s*월\s*\d{1,2}\s*일/.test(t);
      if (startsWithDate) {
        // 날짜 뒤에 조사가 붙거나 문장이 이어지면 본문으로 봅니다. 예: "2024.3.1에 이사함"
        const dm = t.match(DATE_RE) || t.match(MD_RE);
        const after = dm ? t.slice(dm.index + dm[0].length).trim() : '';
        const rest = stripDT(after).replace(/[^가-힣A-Za-z]+/g, ' ').trim();
        const okWords = !rest || rest.split(/\s+/).every(w => HEADER_WORDS.test(w)) || rest.replace(/\s+/g, '').length <= 6;
        if (!/^(에|의|부터|까지|에서|경|쯤|이후|전|후|에는)/.test(after) && okWords) return { no: null, date, time: findTime(t) };
      }
    }
    return null;
  }
  const FIELD_RES = [
    ['observation', /^\s*(?:상담자\s*)?(?:소견|의견|평가|관찰|개입|분석|사례\s*개념화|슈퍼비전|상담자\s*개입)(?:\s*및\s*[가-힣]+)?\s*(?:[|:：]\s*|$)/],
    ['plan', /^\s*(?:다음\s*(?:회기\s*|상담\s*)?(?:계획|목표|방향|과제)|다음\s*(?:회기|상담)|향후\s*(?:계획|방향)|상담\s*(?:계획|방향)|계획|과제|숙제)(?:\s*및\s*[가-힣]+)?\s*(?:[|:：]\s*|$)/],
    ['content', /^\s*(?:상담\s*내용|주요\s*(?:상담\s*)?내용|회기\s*내용|내용|축어록|대화\s*내용|호소\s*내용|내담자\s*(?:반응|호소|진술)|회기\s*목표|오늘의\s*주제|주제)(?:\s*및\s*[가-힣]+)?\s*(?:[|:：]\s*|$)/]
  ];
  function splitFields(lines) {
    const f = { content: [], observation: [], plan: [] }; let cur = 'content'; let labeled = false;
    for (const line of lines) {
      const t = strip(line); let hit = null;
      for (const [k, re] of FIELD_RES) { const m = t.match(re); if (m) { hit = [k, t.slice(m[0].length)]; break; } }
      if (hit) { cur = hit[0]; labeled = true; if (hit[1].trim()) f[cur].push(hit[1].trim()); }
      else f[cur].push(line);
    }
    return { content: f.content.join('\n').trim(), observation: f.observation.join('\n').trim(), plan: f.plan.join('\n').trim(), labeled };
  }
  function guessYear(lines, fallback) {
    const cnt = {}; for (const l of lines) { const d = findDate(l); if (d) cnt[d.slice(0, 4)] = (cnt[d.slice(0, 4)] || 0) + 1; }
    const best = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
    return best ? +best[0] : fallback;
  }
  function splitSessions(lines, opts = {}) {
    const year = guessYear(lines, opts.year || new Date().getFullYear());
    const sessions = []; const preface = []; let cur = null;
    for (const line of lines) {
      const h = headerInfo(line, year);
      if (h) {
        if (cur && !cur.body.length && (!cur.no || !h.no || cur.no === h.no) && (!cur.date || !h.date || cur.date === h.date)) {
          cur.head.push(line); cur.no = cur.no || h.no; cur.date = cur.date || h.date; cur.time = cur.time || h.time; continue;
        }
        cur = { head: [line], body: [], no: h.no, date: h.date, time: h.time }; sessions.push(cur); continue;
      }
      if (cur) {
        if (!cur.date && cur.body.length < 4) { const d = findDate(line, year); if (d) { cur.date = d; cur.time = cur.time || findTime(line); } }
        cur.body.push(line);
      } else preface.push(line);
    }
    const out = sessions.filter(s => s.body.length || s.date).map(s => ({ ...s, ...splitFields(s.body), text: [...s.head, ...s.body].join('\n') }));
    return { year, preface, sessions: out };
  }
  const INFO_LABELS = [
    ['name', /^(?:이름|성명|내담자(?:\s*(?:명|이름|성명))?)$/],
    ['chiefComplaint', /^(?:주\s*호소(?:\s*문제)?|호소\s*문제|의뢰\s*사유|상담\s*신청\s*(?:사유|동기)|신청\s*동기)$/],
    ['family', /^(?:가족\s*관계|가족\s*사항|가족\s*구성|가족\s*배경|가계도)$/],
    ['goals', /^(?:상담\s*목표|목표)$/],
    ['referral', /^(?:의뢰\s*경로|의뢰처|내방\s*경로|접수\s*경로)$/],
    ['phone', /^(?:연락처|전화(?:번호)?|휴대(?:전화|폰)|핸드폰)$/]
  ];
  function infoValue(k, v) {
    v = String(v || '').trim(); if (!v) return '';
    if (k === 'phone') return /\d{2,4}[-\s)]*\d{3,4}[-\s]*\d{4}/.test(v) ? v.match(/[\d\-\s()+]{8,}/)[0].trim() : '';
    if (k === 'name') { const m = v.replace(/\(.*?\)/g, '').match(/^[가-힣]{2,5}$/); return m ? m[0] : ''; }
    return v;
  }
  function detectClientInfo(lines) {
    const out = {};
    const put = (label, value) => { for (const [k, re] of INFO_LABELS) { if (out[k] || !re.test(label)) continue; const v = infoValue(k, value); if (v) out[k] = v; } };
    for (const raw of lines) {
      const line = strip(raw);
      if (line.includes(' | ')) { const cells = line.split(' | ').map(c => strip(c).trim()); for (let i = 0; i + 1 < cells.length; i++) put(cells[i], cells[i + 1]); }
      else { const m = line.match(/^\s*([^:：]{1,12}?)\s*[:：]\s*(.+)$/); if (m) put(m[1].trim(), m[2]); }
    }
    // 제목 줄의 괄호 속 이름도 찾습니다. 예: "상담 기록 (이샘플)", "축어록 (박가상, 5회기)"
    if (!out.name) for (const raw of lines.slice(0, 3)) {
      if (!/상담|기록|일지|축어록|면담|사례/.test(raw)) continue;
      const m = raw.match(/[(\[]\s*([가-힣]{2,4})\s*(?:님)?\s*(?:[,·)\]]|$)/); if (m) { out.name = m[1]; break; }
    }
    return out;
  }

  global.DocImport = { extract, splitSessions, splitFields, detectClientInfo, findDate, _readCFB: readCFB };
})(typeof window !== 'undefined' ? window : globalThis);
