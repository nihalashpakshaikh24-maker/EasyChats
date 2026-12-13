/* =========================================================================
   LOCAL AI STUDIO v2
   PART 1 of 3 — core: utils, storage, providers, streaming, markdown
   ========================================================================= */

const LS_CONV = 'las_conversations_v1';
const LS_SET  = 'las_settings_v1';
const IDB_NAME = 'las_fs';
const IDB_STORE = 'handles';
const BACKUP_FILE = 'las-backup.json';
const ONBOARD_DONE = 'las_onboarding_done_v1';

/* ------------------------------------------------------------------ utils */
const $ = id => document.getElementById(id);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function fmtDate(ts){
  const d = new Date(ts), now = new Date();
  const time = d.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'});
  if(d.toDateString() === now.toDateString()) return time;
  const y = new Date(now); y.setDate(y.getDate()-1);
  if(d.toDateString() === y.toDateString()) return 'Yesterday ' + time;
  return d.toLocaleDateString([], {day:'2-digit', month:'short'}) + ' ' + time;
}

/* --------------------------------------------------------- IndexedDB (dir) */
function idbOpen(){
  return new Promise((res, rej) => {
    const r = indexedDB.open(IDB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(IDB_STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbSet(k, v){
  try{
    const db = await idbOpen();
    const tx = db.transaction(IDB_STORE,'readwrite');
    tx.objectStore(IDB_STORE).put(v, k);
  }catch(e){}
}
async function idbGet(k){
  try{
    const db = await idbOpen();
    return await new Promise((res,rej)=>{
      const tx = db.transaction(IDB_STORE,'readonly');
      const rq = tx.objectStore(IDB_STORE).get(k);
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  }catch(e){ return null; }
}
async function idbDel(k){
  try{
    const db = await idbOpen();
    const tx = db.transaction(IDB_STORE,'readwrite');
    tx.objectStore(IDB_STORE).delete(k);
  }catch(e){}
}

/* --------------------------------------------------------------- settings */
const DEFAULT_SETTINGS = {
  provider: 'groq',
  keys:     { groq:'', gemini:'' },
  models:   { groq:'', gemini:'' },
  modelLists:{ groq:[], gemini:[] },
  temperature: 0.7,
};

let settings = (() => {
  try{
    const raw = JSON.parse(localStorage.getItem(LS_SET) || '{}');
    return {
      ...DEFAULT_SETTINGS, ...raw,
      keys:       {...DEFAULT_SETTINGS.keys, ...(raw.keys||{})},
      models:     {...DEFAULT_SETTINGS.models, ...(raw.models||{})},
      modelLists: {...DEFAULT_SETTINGS.modelLists, ...(raw.modelLists||{})},
    };
  }catch(e){ return structuredClone(DEFAULT_SETTINGS); }
})();

function saveSettings(){
  localStorage.setItem(LS_SET, JSON.stringify(settings));
  scheduleBackup();
}

/* ---------------------------------------------------------- conversations */
let convs = [];
try{ convs = JSON.parse(localStorage.getItem(LS_CONV) || '[]'); }catch(e){ convs = []; }
if(!Array.isArray(convs)) convs = [];
let currentId = convs.length ? convs[0].id : null;

function newConversation(){
  const c = {
    id: uid(), title: 'New chat', mode: 'chat',
    createdAt: Date.now(), updatedAt: Date.now(), messages: [],
  };
  convs.unshift(c);
  currentId = c.id;
  saveConvs();
  renderConvList();
  openConversation(c.id);
  return c;
}
function currentConv(){ return convs.find(c => c.id === currentId); }

function saveConvs(){
  convs.sort((a,b) => b.updatedAt - a.updatedAt);
  localStorage.setItem(LS_CONV, JSON.stringify(convs));
  scheduleBackup();
}

function deleteConversation(id){
  convs = convs.filter(c => c.id !== id);
  if(currentId === id) currentId = convs[0]?.id || null;
  saveConvs();
  if(!convs.length) newConversation();
  else { renderConvList(); openConversation(currentId); }
}

function autoTitle(text){
  let t = text.replace(/\s+/g,' ').trim();
  t = t.replace(/^(please\s+)?(can you\s+)?(create|make|build|write|generate|give me|show me)\s+/i, '');
  if(t.length > 44) t = t.slice(0, 44).trim() + '…';
  return t.charAt(0).toUpperCase() + t.slice(1) || 'New chat';
}

/* ------------------------------------------------------------ provider API */
const PROVIDERS = {
  groq: {
    label: 'Groq',
    chatUrl: 'https://api.groq.com/openai/v1/chat/completions',
    headers: key => ({ 'Content-Type':'application/json', 'Authorization': 'Bearer ' + key }),
    async listModels(key){
      const r = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { 'Authorization': 'Bearer ' + key }
      });
      const j = await r.json().catch(()=>({}));
      if(!r.ok) throw new Error(j?.error?.message || ('HTTP ' + r.status));
      return (j.data || []).map(m => m.id).sort();
    }
  },
  gemini: {
    label: 'Google Gemini',
    chatUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    headers: key => ({ 'Content-Type':'application/json', 'Authorization': 'Bearer ' + key }),
    async listModels(key){
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=200`);
      const j = await r.json().catch(()=>({}));
      if(!r.ok) throw new Error(j?.error?.message || ('HTTP ' + r.status));
      return (j.models || [])
        .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map(m => m.name.replace(/^models\//, ''))
        .sort();
    }
  }
};

/* ---------------------------------------------------- smart model picking */
function scoreModel(id){
  const s = id.toLowerCase();
  let score = 0;

  if(/(whisper|tts|embed|embedding|moderation|guard|rerank|aqa|imagen|veo|image-generation|audio)/.test(s)) return -9999;
  if(/vision-only/.test(s)) return -9999;

  if(/^gemini/.test(s)){
    if(/3\.\d/.test(s)) score += 130;
    if(/2\.5/.test(s)) score += 100;
    if(/2\.0/.test(s)) score += 70;
    if(/1\.5/.test(s)) score += 40;
    if(/pro/.test(s)) score += 45;
    if(/flash/.test(s)) score += 28;
    if(/lite/.test(s)) score -= 25;
    if(/exp|preview/.test(s)) score -= 12;
    return score;
  }

  const known = [
    [/gpt-oss-120b/, 140], [/gpt-oss-20b/, 118],
    [/qwen3-32b/, 132],    [/qwen-?3/, 120],
    [/kimi-k2/, 128],
    [/deepseek-r1-distill-llama-70b/, 122],
    [/deepseek-r1-distill-70b/, 120],
    [/deepseek-r1/, 108],
    [/llama-4-maverick/, 115], [/llama-4-scout/, 95],
    [/llama-3\.3-70b/, 105],   [/llama-3\.1-70b/, 92],
    [/qwen/, 85], [/mixtral/, 45], [/gemma2?-9b/, 40],
  ];
  let matched = false;
  for(const [re, pts] of known){ if(re.test(s)){ score += pts; matched = true; break; } }
  if(!matched) score += 30;

  const sizeMatch = s.match(/(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/);
  if(sizeMatch){
    const b = parseFloat(sizeMatch[1]);
    if(b >= 100) score += 18;
    else if(b >= 60) score += 12;
    else if(b >= 30) score += 6;
    else if(b <= 8)  score -= 22;
  }
  if(/instant/.test(s)) score -= 30;
  if(/instruct|chat/.test(s)) score += 3;
  if(/preview|exp/.test(s)) score -= 8;

  return score;
}

function pickBestModel(list){
  let best = null, bestScore = -Infinity;
  for(const id of list){
    const sc = scoreModel(id);
    if(sc > bestScore){ bestScore = sc; best = id; }
  }
  return best;
}

/* --------------------------------------------------------------- streaming */
async function streamChat({ messages, onDelta, signal }){
  const provider = PROVIDERS[settings.provider];
  const key = settings.keys[settings.provider];
  const model = settings.models[settings.provider];

  if(!key) throw new Error('No API key set. Open Settings and paste your ' + provider.label + ' API key.');
  if(!model) throw new Error('No model selected. Open Settings → Load models.');

  const res = await fetch(provider.chatUrl, {
    method: 'POST',
    headers: provider.headers(key),
    signal,
    body: JSON.stringify({ model, messages, stream: true, temperature: settings.temperature })
  });

  if(!res.ok){
    let msg = 'HTTP ' + res.status;
    try{
      const j = await res.json();
      msg = j?.error?.message || j?.message || JSON.stringify(j).slice(0, 500);
    }catch(e){
      try{ msg = (await res.text()).slice(0, 500); }catch(_){}
    }
    throw new Error(msg);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';

  while(true){
    const { done, value } = await reader.read();
    if(done) break;
    buf += dec.decode(value, { stream: true });

    const lines = buf.split('\n');
    buf = lines.pop();

    for(const line of lines){
      const t = line.trim();
      if(!t || !t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if(payload === '[DONE]') return;
      try{
        const j = JSON.parse(payload);
        const txt = j.choices?.[0]?.delta?.content;
        if(txt) onDelta(txt);
      }catch(e){}
    }
  }
}

/* ------------------------------------------------------- markdown renderer */
function inlineMd(s){
  let h = escapeHtml(s);
  h = h.replace(/`([^`\n]+)`/g, '<code class="inline">$1</code>');
  h = h.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  h = h.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return h;
}

function mdToHtml(text){
  const lines = text.split('\n');
  let html = '', inUl = false, inOl = false, para = [];

  const flushPara = () => {
    if(para.length){
      html += '<p>' + inlineMd(para.join('\n')).replace(/\n/g, '<br>') + '</p>';
      para = [];
    }
  };
  const closeLists = () => {
    if(inUl){ html += '</ul>'; inUl = false; }
    if(inOl){ html += '</ol>'; inOl = false; }
  };

  for(const line of lines){
    let m;
    if(/^\s*$/.test(line)){ flushPara(); closeLists(); continue; }

    if(m = line.match(/^(#{1,6})\s+(.*)$/)){
      flushPara(); closeLists();
      const lvl = Math.min(m[1].length, 4);
      html += `<h${lvl}>${inlineMd(m[2])}</h${lvl}>`;
      continue;
    }
    if(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)){
      flushPara(); closeLists(); html += '<hr>'; continue;
    }
    if(m = line.match(/^\s*[-*+]\s+(.*)$/)){
      flushPara();
      if(inOl){ html += '</ol>'; inOl = false; }
      if(!inUl){ html += '<ul>'; inUl = true; }
      html += '<li>' + inlineMd(m[1]) + '</li>';
      continue;
    }
    if(m = line.match(/^\s*\d+[.)]\s+(.*)$/)){
      flushPara();
      if(inUl){ html += '</ul>'; inUl = false; }
      if(!inOl){ html += '<ol>'; inOl = true; }
      html += '<li>' + inlineMd(m[1]) + '</li>';
      continue;
    }
    if(m = line.match(/^\s*&gt;\s?(.*)$/) || line.match(/^\s*>\s?(.*)$/)){
      flushPara(); closeLists();
      html += '<blockquote>' + inlineMd(m[1]) + '</blockquote>';
      continue;
    }
    para.push(line);
  }
  flushPara(); closeLists();
  return html;
}

function splitParts(src){
  const parts = [];
  const fence = /```([^\n]*)\n([\s\S]*?)```/g;
  let last = 0, m;

  while((m = fence.exec(src))){
    if(m.index > last) parts.push({ type:'md', text: src.slice(last, m.index) });
    parts.push({ type:'code', info: (m[1] || '').trim(), code: m[2].replace(/\n$/, '') });
    last = m.index + m[0].length;
  }

  const rest = src.slice(last);
  const open = rest.indexOf('```');
  if(open !== -1){
    if(open > 0) parts.push({ type:'md', text: rest.slice(0, open) });
    const after = rest.slice(open + 3);
    const nl = after.indexOf('\n');
    const info = nl === -1 ? after : after.slice(0, nl);
    const code = nl === -1 ? '' : after.slice(nl + 1);
    parts.push({ type:'code', info: info.trim(), code, open: true });
  }else if(rest){
    parts.push({ type:'md', text: rest });
  }
  return parts;
}

function renderMessageContent(text){
  return splitParts(text).map(p => {
    if(p.type === 'md') return mdToHtml(p.text);
    const info = p.info || '';
    let label = 'code';
    if(info && !info.startsWith('file:') && !info.startsWith('mkdir:')) label = info;
    return `<div class="codeblock">
      <div class="cb-head">
        <span class="cb-lang">${escapeHtml(label || 'text')}</span>
        <div class="cb-spacer"></div>
        <button class="cb-btn copy-btn">⧉ Copy</button>
      </div>
      <pre><code>${escapeHtml(p.code)}</code></pre>
    </div>`;
  }).join('');
}











































/* ------------------------------------------------------------- ZIP writer */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for(let n = 0; n < 256; n++){
    let c = n;
    for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(u8){
  let c = 0xFFFFFFFF;
  for(let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZip(files){
  const enc = new TextEncoder();
  const chunks = [], central = [];
  let offset = 0;
  const d = new Date();
  const dosTime = ((d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)) & 0xFFFF;
  const dosDate = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;

  for(const f of files){
    const nameBytes = enc.encode(f.path);
    const data = enc.encode(f.content ?? '');
    const crc = crc32(data);

    const lh = new Uint8Array(30 + nameBytes.length);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true); dv.setUint16(6, 0, true); dv.setUint16(8, 0, true);
    dv.setUint16(10, dosTime, true); dv.setUint16(12, dosDate, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, data.length, true); dv.setUint32(22, data.length, true);
    dv.setUint16(26, nameBytes.length, true); dv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    chunks.push(lh, data);
    central.push({ nameBytes, crc, size: data.length, offset });
    offset += lh.length + data.length;
  }

  const cdChunks = [];
  let cdSize = 0;
  for(const c of central){
    const h = new Uint8Array(46 + c.nameBytes.length);
    const dv = new DataView(h.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(4, 20, true); dv.setUint16(6, 20, true);
    dv.setUint16(8, 0, true); dv.setUint16(10, 0, true);
    dv.setUint16(12, dosTime, true); dv.setUint16(14, dosDate, true);
    dv.setUint32(16, c.crc, true);
    dv.setUint32(20, c.size, true); dv.setUint32(24, c.size, true);
    dv.setUint16(28, c.nameBytes.length, true);
    dv.setUint16(30, 0, true); dv.setUint16(32, 0, true);
    dv.setUint16(34, 0, true); dv.setUint16(36, 0, true);
    dv.setUint32(38, 0, true); dv.setUint32(42, c.offset, true);
    h.set(c.nameBytes, 46);
    cdChunks.push(h);
    cdSize += h.length;
  }

  const eocd = new Uint8Array(22);
  const dv = new DataView(eocd.buffer);
  dv.setUint32(0, 0x06054b50, true);
  dv.setUint16(8, central.length, true);
  dv.setUint16(10, central.length, true);
  dv.setUint32(12, cdSize, true);
  dv.setUint32(16, offset, true);

  return new Blob([...chunks, ...cdChunks, eocd], { type: 'application/zip' });
}

/* -------------------------------------------------------------- file ops  */
function safeRelPath(p){
  let s = String(p).replace(/\\/g, '/').trim();
  s = s.replace(/^\.?\//, '').replace(/^\/+/, '');
  const segs = s.split('/').filter(x => x && x !== '.');
  if(segs.some(x => x === '..')) return null;
  return segs.join('/');
}

async function writeFileToDir(root, relPath, content){
  const parts = relPath.split('/');
  const fileName = parts.pop();
  let dir = root;
  for(const seg of parts) dir = await dir.getDirectoryHandle(seg, { create: true });
  const fh = await dir.getFileHandle(fileName, { create: true });
  const w = await fh.createWritable();
  await w.write(content ?? '');
  await w.close();
}

async function makeDir(root, relPath){
  const parts = relPath.split('/').filter(Boolean);
  let dir = root;
  for(const seg of parts) dir = await dir.getDirectoryHandle(seg, { create: true });
}

function extractFiles(text){
  const re = /```(file|mkdir):([^\n`]+)\n([\s\S]*?)```/g;
  const out = [];
  let m;
  while((m = re.exec(text))){
    const kind = m[1];
    const path = safeRelPath(m[2].trim());
    if(!path) continue;
    out.push({ kind, path, content: kind === 'file' ? m[3].replace(/\n$/, '') : null });
  }
  return out;
}

/* -------------------------------------------------------------- prompts */
const CHAT_SYSTEM = `You are a helpful, precise AI assistant living inside a local chat app.

- Answer questions clearly and concisely.
- When you write code, ALWAYS put it in fenced code blocks with the correct language tag (e.g. \`\`\`python).
- Give complete, runnable code when asked for code. Avoid "..." placeholders.
- Use markdown for structure: headings, bullet lists, bold, inline code.
- If you are unsure, say so instead of inventing facts.`;

function agentSystemPrompt(folderName){
  return `You are an autonomous coding agent running inside a local desktop app. The user talks to you like a normal chat, but you ALSO have the power to create real files and folders on their computer.

TARGET WORKSPACE: ${folderName || '(no folder selected yet — the user will pick one)'}

## HOW TO CREATE FILES

Whenever the user asks you to build, create, scaffold, write or modify a project or files, you MUST emit the file contents using this EXACT format:

\`\`\`file:relative/path/to/file.ext
<the complete file content goes here>
\`\`\`

To create an empty folder:

\`\`\`mkdir:relative/path
\`\`\`

## STRICT RULES

1. Paths are ALWAYS relative to the workspace root. Never use absolute paths, never use "..".
2. Always output the COMPLETE file content. Never write "// rest of the code" or "..." placeholders.
3. One code fence per file. Never nest a file fence inside another code fence.
4. Include every file the project needs: source files, config, package.json / requirements.txt, README.md, .gitignore, etc.
5. After all file blocks, add a short summary (2-5 bullet points) of what you created and how to run it.
6. If the user is just chatting, asking a question, or asking for a small snippet to copy — DO NOT use file blocks. Just answer normally in a regular fenced code block.
7. If a request is ambiguous, make sensible modern defaults and state your assumptions briefly.
8. Write clean, production-quality, working code. Add brief comments where useful.
9. Prefer well-known, stable libraries.

Remember: \`\`\`file:path = creates a real file. \`\`\`mkdir:path = creates a real folder.`;
}

/* ================================================================ DOM REFS */
const messagesEl  = $('messages');
const convListEl  = $('convList');
const titleInput  = $('titleInput');
const inputEl     = $('input');
const btnSend     = $('btnSend');
const hintEl      = $('hint');
const modelSelect = $('modelSelect');
const codePane    = $('codePane');
const cpActions   = $('cpActions');
const cpFiles     = $('cpFiles');
const cpViewer    = $('cpViewer');

let busy = false;
let abortCtrl = null;
let dirHandle = null;
let pendingHandle = null;
let streamingContentEl = null;
let backupTimer = null;

const selectedFileByConv = {};

/* ================================================================ RENDER */
function renderConvList(){
  convListEl.innerHTML = '';
  convs.sort((a,b) => b.updatedAt - a.updatedAt);
  for(const c of convs){
    const el = document.createElement('div');
    el.className = 'conv-item' + (c.id === currentId ? ' active' : '');
    el.innerHTML = `
      <div class="ci-main">
        <div class="ci-title">${escapeHtml(c.title)}</div>
        <div class="ci-date">${fmtDate(c.updatedAt)}${c.mode === 'agent' ? ' · 🤖' : ''}</div>
      </div>
      <button class="ci-del" title="Delete">✕</button>`;
    el.querySelector('.ci-main').addEventListener('click', () => openConversation(c.id));
    el.querySelector('.ci-del').addEventListener('click', e => {
      e.stopPropagation();
      if(confirm(`Delete "${c.title}"?`)) deleteConversation(c.id);
    });
    convListEl.appendChild(el);
  }
}

function openConversation(id){
  currentId = id;
  const c = currentConv();
  if(!c) return;
  titleInput.value = c.title;
  setModeUI(c.mode || 'chat');
  renderConvList();
  renderMessages();
  updateCodePanel();
  updateHint();
}

function setModeUI(mode){
  document.querySelectorAll('#modeToggle button').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === mode);
  });
}

function buildMsgEl(m){
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + m.role;

  const av = document.createElement('div');
  av.className = 'avatar';
  av.textContent = m.role === 'user' ? 'YOU' : 'AI';

  const content = document.createElement('div');
  content.className = 'content';

  if(m.error){
    content.innerHTML = `<div class="err-box">⚠️ ${escapeHtml(m.content)}</div>`;
  }else if(m.role === 'user'){
    content.innerHTML = escapeHtml(m.content).replace(/\n/g, '<br>');
  }else{
    content.innerHTML = renderMessageContent(m.content || '');
  }

  wrap.appendChild(av);
  wrap.appendChild(content);

  return wrap;
}

function renderMessages(){
  const c = currentConv();
  messagesEl.innerHTML = '';

  if(!c || c.messages.length === 0){
    messagesEl.innerHTML = `
      <div class="welcome">
        <h1>⚡ Local AI Studio</h1>
        <p>
          Everything runs in your browser. Your API key is stored only in <b>localStorage</b> on this machine.<br><br>
          Open <span class="kbd">⚙️ Settings</span>, paste a <b>Groq</b> or <b>Gemini</b> key and hit
          <span class="kbd">Load models</span> — the best free coding model is picked automatically.<br><br>
          Switch to <b>🤖 Agent</b> mode and ask it to build a project — files show up in the
          <b>Workspace</b> panel on the right, Cursor-style.
        </p>
      </div>`;
    return;
  }

  for(const m of c.messages) messagesEl.appendChild(buildMsgEl(m));
  scrollToBottom(true);
}

function scrollToBottom(force){
  const near = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 220;
  if(force || near) messagesEl.scrollTop = messagesEl.scrollHeight;
}

/* ============================================================ CODE PANEL */
function updateCodePanel(){
  const c = currentConv();
  cpActions.innerHTML = '';
  cpFiles.innerHTML = '';
  cpViewer.innerHTML = '';

  let filesMsg = null;
  if(c){
    for(let i = c.messages.length - 1; i >= 0; i--){
      const m = c.messages[i];
      if(m.role === 'assistant' && m.files && m.files.length){ filesMsg = m; break; }
    }
  }

  if(!filesMsg){
    cpFiles.style.display = 'none';
    cpViewer.innerHTML = `
      <div class="cp-empty">
        <div class="cp-empty-icon">📁</div>
        <div class="cp-empty-title">No files yet</div>
        <div class="cp-empty-text">
          Switch to <b>Agent mode</b> and ask the AI to build a project —
          files will appear here like a Cursor workspace.
        </div>
      </div>`;
    return;
  }

  const applyBtn = document.createElement('button');
  applyBtn.className = 'ap-btn primary';
  applyBtn.textContent = dirHandle ? '✅ Apply' : '📁 Choose & apply';
  applyBtn.onclick = async () => {
    applyBtn.disabled = true;
    const old = applyBtn.textContent;
    applyBtn.textContent = '⏳ Writing…';
    try{
      if(!dirHandle){
        const ok = await pickFolder();
        if(!ok) throw new Error('No folder selected');
      }
      for(const f of filesMsg.files){
        if(f.kind === 'mkdir') await makeDir(dirHandle, f.path);
        else await writeFileToDir(dirHandle, f.path, f.content);
      }
      applyBtn.textContent = '✔ Applied';
      const st = document.createElement('span');
      st.className = 'ap-status';
      st.textContent = `→ ${dirHandle.name}/`;
      cpActions.appendChild(st);
      setTimeout(() => {
        applyBtn.disabled = false;
        applyBtn.textContent = old;
      }, 1800);
    }catch(err){
      applyBtn.disabled = false;
      applyBtn.textContent = old;
      alert('Failed to write files: ' + err.message);
    }
  };

  const zipBtn = document.createElement('button');
  zipBtn.className = 'ap-btn';
  zipBtn.textContent = '⬇ ZIP';
  zipBtn.title = 'Download as ZIP';
  zipBtn.onclick = () => {
    const files = filesMsg.files.filter(f => f.kind === 'file')
      .map(f => ({ path: f.path, content: f.content }));
    if(!files.length){ alert('No files to zip.'); return; }
    const blob = buildZip(files);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = (currentConv()?.title || 'project').replace(/[^\w\-]+/g, '_').slice(0, 40) + '.zip';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };

  cpActions.appendChild(applyBtn);
  cpActions.appendChild(zipBtn);

  cpFiles.style.display = '';
  const files = filesMsg.files;
  let selectedPath = selectedFileByConv[currentId];
  if(!selectedPath || !files.some(f => f.path === selectedPath && f.kind === 'file')){
    selectedPath = files.find(f => f.kind === 'file')?.path || null;
    selectedFileByConv[currentId] = selectedPath;
  }

  for(const f of files){
    const row = document.createElement('div');
    row.className = 'cp-file' + (f.kind === 'file' && f.path === selectedPath ? ' active' : '');
    row.innerHTML = `<span class="ico">${f.kind === 'mkdir' ? '📁' : '📄'}</span><span class="path">${escapeHtml(f.path)}</span>`;
    row.onclick = () => {
      if(f.kind === 'mkdir') return;
      selectedFileByConv[currentId] = f.path;
      updateCodePanel();
    };
    cpFiles.appendChild(row);
  }

  const file = files.find(f => f.kind === 'file' && f.path === selectedPath);
  if(!file){
    cpViewer.innerHTML = `<div class="cp-empty"><div class="cp-empty-text">Select a file to preview.</div></div>`;
    return;
  }
  const pre = document.createElement('pre');
  pre.textContent = file.content || '';
  cpViewer.appendChild(pre);
}











































/* ============================================================= SETTINGS UI */
const overlay = $('overlay');
const apiKeyEl = $('apiKey');
const keyStatus = $('keyStatus');
const modelListEl = $('modelList');
const modelStatus = $('modelStatus');
const tempEl = $('temp');
const tempVal = $('tempVal');
const folderStatus = $('folderStatus');
const folderLine = $('folderLine');

/* ------------------------------------------------------ provider notes */
const PROVIDER_NOTES = {
  groq: `
    <h4>🦙 Groq — free API key</h4>
    <p>Get yours at <a href="https://console.groq.com/keys" target="_blank" rel="noopener">console.groq.com/keys</a> — sign in with Google, no credit card needed.</p>
    <div class="kv"><span>Large model requests</span><b>≈ 1,000 / day</b></div>
    <div class="kv"><span>8B model requests</span><b>≈ 14,400 / day</b></div>
    <div class="kv"><span>Rate limit</span><b>≈ 30 req / min</b></div>
    <div class="kv"><span>Best for coding</span><b>gpt-oss-120b, qwen3-32b, kimi-k2</b></div>
    <div class="kv"><span>Best for daily chat</span><b>llama-3.3-70b, llama-3.1-8b</b></div>
    <div class="tip">💡 Each model has its own limit. If one runs out, just switch to another in the topbar dropdown — the app never stops you.</div>
  `,
  gemini: `
    <h4>✨ Google Gemini — free API key</h4>
    <p>Get yours at <a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noopener">aistudio.google.com/app/apikey</a> — sign in with your Google account.</p>
    <div class="kv"><span>Requests per minute</span><b>≈ 10–15 RPM</b></div>
    <div class="kv"><span>Requests per day</span><b>≈ 500–1,500 / day</b></div>
    <div class="kv"><span>Best for coding</span><b>gemini-2.5-pro, gemini-3-pro</b></div>
    <div class="kv"><span>Best for daily chat</span><b>gemini-2.5-flash, gemini-2.0-flash</b></div>
    <div class="tip">💡 Exact limits vary per model &amp; project. Check Google AI Studio for your project's live quota.</div>
  `,
};

/* -------------------------------------------------------- backup to folder */
function scheduleBackup(){
  if(!dirHandle) return;
  clearTimeout(backupTimer);
  backupTimer = setTimeout(saveBackup, 800);
}

async function saveBackup(){
  if(!dirHandle) return;
  try{
    const fh = await dirHandle.getFileHandle(BACKUP_FILE, { create: true });
    const w = await fh.createWritable();
    await w.write(JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      settings: {
        provider:    settings.provider,
        keys:        settings.keys,
        models:      settings.models,
        modelLists:  settings.modelLists,
        temperature: settings.temperature,
      },
      conversations: convs,
    }, null, 2));
    await w.close();
  }catch(e){
    console.warn('Backup failed:', e);
  }
}

async function restoreFromFolder(handle){
  try{
    const fh = await handle.getFileHandle(BACKUP_FILE);
    const file = await fh.getFile();
    const text = await file.text();
    const data = JSON.parse(text);
    if(!data || typeof data !== 'object') return { ok:false, reason:'Invalid backup file.' };

    if(data.settings){
      settings = {
        ...DEFAULT_SETTINGS,
        ...data.settings,
        keys:       {...DEFAULT_SETTINGS.keys,       ...(data.settings.keys || {})},
        models:     {...DEFAULT_SETTINGS.models,     ...(data.settings.models || {})},
        modelLists: {...DEFAULT_SETTINGS.modelLists, ...(data.settings.modelLists || {})},
      };
      localStorage.setItem(LS_SET, JSON.stringify(settings));
    }
    if(Array.isArray(data.conversations) && data.conversations.length){
      convs = data.conversations;
      currentId = convs[0].id;
      localStorage.setItem(LS_CONV, JSON.stringify(convs));
    }
    return { ok:true, count:(data.conversations || []).length };
  }catch(e){
    return { ok:false, reason:'No backup file (las-backup.json) found in this folder.' };
  }
}

/* -------------------------------------------------------- settings modal */
function openSettings(){
  overlay.classList.add('show');
  renderProviderTabs();
  apiKeyEl.value = settings.keys[settings.provider] || '';
  tempEl.value = settings.temperature;
  tempVal.textContent = Number(settings.temperature).toFixed(2);
  fillModelList();
  refreshFolderStatus();
}
function closeSettings(){
  overlay.classList.remove('show');
  saveSettings();
  updateHint();
}
$('btnSettings').addEventListener('click', openSettings);
$('btnCloseSettings').addEventListener('click', closeSettings);
overlay.addEventListener('click', e => { if(e.target === overlay) closeSettings(); });

function renderProviderTabs(){
  document.querySelectorAll('#provTabs button').forEach(b => {
    b.classList.toggle('active', b.dataset.prov === settings.provider);
  });
  $('keyLabel').textContent = PROVIDERS[settings.provider].label + ' API key';
  apiKeyEl.placeholder = settings.provider === 'groq' ? 'gsk_...' : 'AIza...';
  keyStatus.textContent = '';
  modelStatus.textContent = '';
  const box = $('provInfoBox');
  if(box) box.innerHTML = PROVIDER_NOTES[settings.provider] || '';
}

document.querySelectorAll('#provTabs button').forEach(b => {
  b.addEventListener('click', () => {
    settings.provider = b.dataset.prov;
    saveSettings();
    renderProviderTabs();
    apiKeyEl.value = settings.keys[settings.provider] || '';
    fillModelList();
    updateHint();
    updateModelSelectInHeader();
  });
});

$('btnReveal').addEventListener('click', () => {
  const isPw = apiKeyEl.type === 'password';
  apiKeyEl.type = isPw ? 'text' : 'password';
  $('btnReveal').textContent = isPw ? 'Hide' : 'Show';
});
apiKeyEl.addEventListener('input', () => {
  settings.keys[settings.provider] = apiKeyEl.value.trim();
  saveSettings();
});
tempEl.addEventListener('input', () => {
  settings.temperature = parseFloat(tempEl.value);
  tempVal.textContent = settings.temperature.toFixed(2);
  saveSettings();
});

$('btnLoadModels').addEventListener('click', async () => {
  const key = apiKeyEl.value.trim();
  if(!key){ keyStatus.textContent = '⚠️ Paste your API key first.'; keyStatus.className = 'status err'; return; }
  settings.keys[settings.provider] = key;
  saveSettings();

  modelStatus.textContent = '⏳ Fetching available models…';
  modelStatus.className = 'status';
  $('btnLoadModels').disabled = true;

  try{
    const list = await PROVIDERS[settings.provider].listModels(key);
    if(!list.length) throw new Error('No models returned');

    settings.modelLists[settings.provider] = list;
    const best = pickBestModel(list);
    settings.models[settings.provider] = best;
    saveSettings();

    fillModelList();
    updateModelSelectInHeader();
    updateHint();

    keyStatus.textContent = '✓ Key works';
    keyStatus.className = 'status ok';
    modelStatus.textContent = `✓ ${list.length} models found · auto-picked "${best}"`;
    modelStatus.className = 'status ok';
  }catch(err){
    keyStatus.textContent = '✗ ' + err.message;
    keyStatus.className = 'status err';
    modelStatus.textContent = '';
  }finally{
    $('btnLoadModels').disabled = false;
  }
});

function fillModelList(){
  const list = settings.modelLists[settings.provider] || [];
  const selected = settings.models[settings.provider];
  modelListEl.innerHTML = '';
  if(!list.length){
    modelListEl.innerHTML = '<option value="">— load models first —</option>';
    return;
  }
  const best = pickBestModel(list);
  for(const id of list){
    const o = document.createElement('option');
    o.value = id;
    o.textContent = id + (id === best ? '  ⭐ recommended' : '');
    if(id === selected) o.selected = true;
    modelListEl.appendChild(o);
  }
}
modelListEl.addEventListener('change', () => {
  settings.models[settings.provider] = modelListEl.value;
  saveSettings();
  updateModelSelectInHeader();
  updateHint();
});

function updateModelSelectInHeader(){
  const list = settings.modelLists[settings.provider] || [];
  const selected = settings.models[settings.provider];
  modelSelect.innerHTML = '';
  if(!list.length){
    const o = document.createElement('option');
    o.value = ''; o.textContent = 'No model';
    modelSelect.appendChild(o);
    return;
  }
  for(const id of list){
    const o = document.createElement('option');
    o.value = id;
    o.textContent = id.length > 26 ? id.slice(0, 24) + '…' : id;
    o.title = id;
    if(id === selected) o.selected = true;
    modelSelect.appendChild(o);
  }
}

/* ------------------------------------------------------------- folder pick */
async function pickFolder(){
  if(!window.showDirectoryPicker){
    alert('Your browser does not support the File System Access API.\n\nUse Chrome, Edge or Brave — or use the ZIP button instead.');
    return false;
  }
  try{
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    dirHandle = handle;
    await idbSet('dirHandle', handle);
    refreshFolderStatus();
    updateHint();
    updateCodePanel();
    saveBackup();
    return true;
  }catch(e){ return false; }
}

async function refreshFolderStatus(){
  if(dirHandle){
    folderStatus.textContent = '📁 ' + dirHandle.name;
    folderStatus.className = 'status ok';
    folderLine.textContent = '📁 ' + dirHandle.name;
  }else if(pendingHandle){
    folderStatus.innerHTML = `⚠️ Folder "<b>${escapeHtml(pendingHandle.name)}</b>" needs permission again. <a href="#" id="reconnectLink" style="color:#4356d6">Reconnect</a>`;
    folderStatus.className = 'status err';
    folderLine.textContent = '📁 (not connected)';
    const link = $('reconnectLink');
    if(link){
      link.onclick = async e => {
        e.preventDefault();
        try{
          const perm = await pendingHandle.requestPermission({ mode: 'readwrite' });
          if(perm === 'granted'){
            dirHandle = pendingHandle; pendingHandle = null;
            refreshFolderStatus(); updateHint(); updateCodePanel();
          }
        }catch(err){}
      };
    }
  }else{
    folderStatus.textContent = 'No folder selected.';
    folderStatus.className = 'status';
    folderLine.textContent = '📁 No folder selected';
  }
}

$('btnPickFolder').addEventListener('click', async () => { await pickFolder(); });
$('btnClearFolder').addEventListener('click', async () => {
  dirHandle = null; pendingHandle = null;
  await idbDel('dirHandle');
  refreshFolderStatus();
  updateHint();
  updateCodePanel();
});

/* ================================================================ SENDING */
async function sendMessage(){
  if(busy) return;
  const text = inputEl.value.trim();
  if(!text) return;
  const c = currentConv();
  if(!c) return;

  if(!settings.keys[settings.provider] || !settings.models[settings.provider]){
    openSettings();
    return;
  }

  inputEl.value = '';
  inputEl.style.height = 'auto';
  updateSendButton();

  const firstUser = !c.messages.some(m => m.role === 'user');
  c.messages.push({ role:'user', content: text, ts: Date.now() });
  if(firstUser && (c.title === 'New chat' || !c.title)){
    c.title = autoTitle(text);
    titleInput.value = c.title;
  }
  c.updatedAt = Date.now();
  saveConvs(); renderConvList(); renderMessages();

  const assistantMsg = { role:'assistant', content:'', ts: Date.now() };
  c.messages.push(assistantMsg);

  const el = buildMsgEl(assistantMsg);
  messagesEl.appendChild(el);
  streamingContentEl = el.querySelector('.content');
  streamingContentEl.innerHTML = '<span class="typing"></span>';
  scrollToBottom(true);

  const sys = c.mode === 'agent'
    ? agentSystemPrompt(dirHandle?.name)
    : CHAT_SYSTEM;

  const apiMessages = [
    { role: 'system', content: sys },
    ...c.messages.slice(0, -1).map(m => ({ role: m.role, content: m.content }))
  ];

  busy = true;
  abortCtrl = new AbortController();
  updateSendButton();

  try{
    await streamChat({
      messages: apiMessages,
      signal: abortCtrl.signal,
      onDelta: d => {
        assistantMsg.content += d;
        streamingContentEl.innerHTML = renderMessageContent(assistantMsg.content);
        scrollToBottom();
      }
    });
  }catch(err){
    if(err.name === 'AbortError'){
      assistantMsg.content += '\n\n_⏹ Stopped._';
    }else{
      assistantMsg.error = true;
      assistantMsg.content = 'Request failed: ' + err.message;
    }
  }finally{
    busy = false;
    abortCtrl = null;
    updateSendButton();

    if(!assistantMsg.error && c.mode === 'agent'){
      const files = extractFiles(assistantMsg.content);
      if(files.length) assistantMsg.files = files;
    }
    c.updatedAt = Date.now();
    saveConvs(); renderConvList(); renderMessages(); updateCodePanel(); updateHint();
  }
}

function updateSendButton(){
  if(busy){
    btnSend.textContent = '■';
    btnSend.classList.add('stop');
    btnSend.disabled = false;
    btnSend.title = 'Stop';
  }else{
    btnSend.textContent = '➤';
    btnSend.classList.remove('stop');
    btnSend.disabled = !inputEl.value.trim();
    btnSend.title = 'Send';
  }
}

function updateHint(){
  const c = currentConv();
  if(!c) return;
  if(c.mode === 'agent'){
    hintEl.textContent = dirHandle
      ? `🤖 Agent mode — files will be written to "${dirHandle.name}/"`
      : '🤖 Agent mode — pick a workspace folder in Settings, or use the ZIP button after generation.';
  }else{
    const p = PROVIDERS[settings.provider].label;
    hintEl.textContent = settings.models[settings.provider]
      ? `${p} · ${settings.models[settings.provider]}`
      : 'No model selected — open Settings.';
  }
}

/* ================================================================= EVENTS */
btnSend.addEventListener('click', () => {
  if(busy){ abortCtrl?.abort(); return; }
  sendMessage();
});

inputEl.addEventListener('input', () => {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 210) + 'px';
  updateSendButton();
});
inputEl.addEventListener('keydown', e => {
  if(e.key === 'Enter' && !e.shiftKey){
    e.preventDefault();
    if(!busy) sendMessage();
  }
});

messagesEl.addEventListener('click', e => {
  const btn = e.target.closest('.copy-btn');
  if(!btn) return;
  const block = btn.closest('.codeblock');
  const code = block.querySelector('code').textContent;
  navigator.clipboard.writeText(code).then(() => {
    btn.textContent = '✓ Copied';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = '⧉ Copy'; btn.classList.remove('copied'); }, 1500);
  }).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = code; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    btn.textContent = '✓ Copied';
    setTimeout(() => { btn.textContent = '⧉ Copy'; }, 1500);
  });
});

$('btnNew').addEventListener('click', () => newConversation());
$('btnToggleSide').addEventListener('click', () => $('sidebar').classList.toggle('hidden'));
$('btnToggleCode').addEventListener('click', () => codePane.classList.toggle('hidden'));

titleInput.addEventListener('input', () => {
  const c = currentConv();
  if(!c) return;
  c.title = titleInput.value || 'Untitled';
  saveConvs(); renderConvList();
});

document.querySelectorAll('#modeToggle button').forEach(b => {
  b.addEventListener('click', () => {
    const c = currentConv();
    if(!c) return;
    c.mode = b.dataset.mode;
    setModeUI(c.mode);
    saveConvs(); renderConvList(); updateHint();
    inputEl.placeholder = c.mode === 'agent'
      ? 'Describe the project you want me to build…'
      : 'Message the model…  (Shift+Enter for new line)';
  });
});

modelSelect.addEventListener('change', () => {
  const val = modelSelect.value;
  if(!val) return;
  settings.models[settings.provider] = val;
  saveSettings(); updateHint();
});

/* =========================================================== ABOUT & TERMS */
$('btnAbout').addEventListener('click', () => $('aboutOverlay').classList.add('show'));
$('btnTerms').addEventListener('click', () => $('termsOverlay').classList.add('show'));
$('btnCloseAbout').addEventListener('click', () => $('aboutOverlay').classList.remove('show'));
$('btnCloseTerms').addEventListener('click', () => $('termsOverlay').classList.remove('show'));
$('aboutOverlay').addEventListener('click', e => { if(e.target === $('aboutOverlay')) $('aboutOverlay').classList.remove('show'); });
$('termsOverlay').addEventListener('click', e => { if(e.target === $('termsOverlay')) $('termsOverlay').classList.remove('show'); });

/* =============================================================== ONBOARDING */
function isOnboardingDone(){ return localStorage.getItem(ONBOARD_DONE) === '1'; }
function markOnboardingDone(){ localStorage.setItem(ONBOARD_DONE, '1'); }

function showOnboarding(){
  $('onboardOverlay').classList.add('show');
  $('onboardStep1').style.display = '';
  $('onboardStep2').style.display = 'none';
  $('onboardStep2').innerHTML = '';
}
function hideOnboarding(){ $('onboardOverlay').classList.remove('show'); }

document.querySelectorAll('.onboard-choice').forEach(btn => {
  btn.addEventListener('click', () => {
    if(btn.dataset.choice === 'returning') showReturningFlow();
    else showNewUserFlow();
  });
});

function showReturningFlow(){
  $('onboardStep1').style.display = 'none';
  const s2 = $('onboardStep2');
  s2.style.display = '';
  s2.innerHTML = `
    <h2>📂 Restore your data</h2>
    <p class="sub">Select the folder you used before. We'll scan it for <code>${BACKUP_FILE}</code> and restore your keys, chats, and settings.</p>
    <div class="note">💡 This is the same folder you picked last time — not a new one.</div>
    <button class="ap-btn primary" id="obRestoreBtn" style="width:100%;padding:12px;margin-top:6px">📂 Select backup folder</button>
    <div id="obRestoreStatus" class="status"></div>
    <div class="modal-foot" style="margin-top:18px">
      <button class="ap-btn" id="obBack">← Back</button>
    </div>
  `;
  $('obBack').onclick = showOnboarding;

  $('obRestoreBtn').onclick = async () => {
    const status = $('obRestoreStatus');
    status.className = 'status';
    status.textContent = 'Opening folder picker…';
    try{
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      status.textContent = 'Scanning for backup…';
      dirHandle = handle;
      await idbSet('dirHandle', handle);
      const res = await restoreFromFolder(handle);
      if(res.ok){
        markOnboardingDone();
        status.className = 'status ok';
        status.textContent = `✓ Restored ${res.count} conversation(s). Loading…`;
        setTimeout(() => { hideOnboarding(); initApp(); }, 900);
      }else{
        status.className = 'status err';
        status.innerHTML = `✗ ${escapeHtml(res.reason)}<br><br>
          <button class="ap-btn" id="obStartFresh">Start fresh instead</button>`;
        $('obStartFresh').onclick = showNewUserFlow;
      }
    }catch(e){
      if(e.name === 'AbortError'){ status.textContent = ''; return; }
      status.className = 'status err';
      status.textContent = '✗ ' + e.message;
    }
  };
}

function showNewUserFlow(){
  $('onboardStep1').style.display = 'none';
  const s2 = $('onboardStep2');
  s2.style.display = '';
  s2.innerHTML = `
    <h2>✨ Set up your API key</h2>
    <p class="sub">Pick a provider and paste your API key. Both are <b>100% free</b> — the best coding model will be auto-picked.</p>
    <div class="prov-tabs" id="obProvTabs">
      <button data-prov="groq" class="active">🦙 Groq</button>
      <button data-prov="gemini">✨ Google Gemini</button>
    </div>
    <div class="prov-info" id="obProvInfo"></div>
    <div class="field">
      <label>API key</label>
      <div class="row">
        <input type="password" id="obApiKey" placeholder="gsk_..." autocomplete="off" spellcheck="false" />
        <button class="ap-btn" id="obReveal" style="min-width:64px">Show</button>
      </div>
    </div>
    <button class="ap-btn primary" id="obValidate" style="width:100%;padding:11px">🔄 Validate &amp; load models</button>
    <div id="obKeyStatus" class="status"></div>
    <div class="modal-foot" style="margin-top:18px">
      <button class="ap-btn" id="obBack1">← Back</button>
      <button class="ap-btn primary" id="obContinue" disabled>Continue →</button>
    </div>
  `;

  let obProv = settings.provider || 'groq';
  const renderProv = () => {
    document.querySelectorAll('#obProvTabs button').forEach(b => {
      b.classList.toggle('active', b.dataset.prov === obProv);
    });
    $('obProvInfo').innerHTML = PROVIDER_NOTES[obProv] || '';
    $('obApiKey').placeholder = obProv === 'groq' ? 'gsk_...' : 'AIza...';
  };
  renderProv();

  document.querySelectorAll('#obProvTabs button').forEach(b => {
    b.onclick = () => { obProv = b.dataset.prov; renderProv(); $('obKeyStatus').textContent = ''; };
  });

  $('obReveal').onclick = () => {
    const el = $('obApiKey');
    const isPw = el.type === 'password';
    el.type = isPw ? 'text' : 'password';
    $('obReveal').textContent = isPw ? 'Hide' : 'Show';
  };

  $('obBack1').onclick = showOnboarding;

  $('obValidate').onclick = async () => {
    const key = $('obApiKey').value.trim();
    const st = $('obKeyStatus');
    if(!key){ st.className = 'status err'; st.textContent = '⚠️ Paste your API key first.'; return; }

    st.className = 'status'; st.textContent = '⏳ Validating…';
    $('obValidate').disabled = true;

    try{
      const list = await PROVIDERS[obProv].listModels(key);
      if(!list.length) throw new Error('No models returned');

      const best = pickBestModel(list);
      settings.provider = obProv;
      settings.keys[obProv] = key;
      settings.modelLists[obProv] = list;
      settings.models[obProv] = best;
      localStorage.setItem(LS_SET, JSON.stringify(settings));

      st.className = 'status ok';
      st.textContent = `✓ Key works! ${list.length} models found · auto-picked "${best}"`;
      $('obContinue').disabled = false;
    }catch(err){
      st.className = 'status err';
      st.textContent = '✗ ' + err.message;
    }finally{
      $('obValidate').disabled = false;
    }
  };

  $('obContinue').onclick = showFolderStep;
}

function showFolderStep(){
  const s2 = $('onboardStep2');
  s2.style.display = '';
  s2.innerHTML = `
    <h2>📁 One last thing — pick a folder</h2>
    <p class="sub">This is where your projects will be created, and a tiny <code>${BACKUP_FILE}</code> file will live here. It backs up your keys &amp; chats — so if you ever clear your browser data, you can restore everything by picking this folder again.</p>
    <div class="note">
      <b>Why is this required?</b><br>
      Browsers can wipe localStorage at any time. Your folder is your safety net — nothing important is ever lost.
    </div>
    <button class="ap-btn primary" id="obFolderBtn" style="width:100%;padding:12px;margin-top:6px">📂 Choose workspace folder</button>
    <div id="obFolderStatus" class="status"></div>
  `;

  $('obFolderBtn').onclick = async () => {
    const st = $('obFolderStatus');
    try{
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      dirHandle = handle;
      await idbSet('dirHandle', handle);
      await saveBackup();
      markOnboardingDone();
      st.className = 'status ok';
      st.textContent = '✓ All set! Loading your studio…';
      setTimeout(() => { hideOnboarding(); initApp(); }, 700);
    }catch(e){
      if(e.name === 'AbortError') return;
      st.className = 'status err';
      st.textContent = '✗ ' + e.message;
    }
  };
}

/* ================================================================ BOOTSTRAP */
let _appInitialized = false;

async function initApp(){
  if(_appInitialized) return;
  _appInitialized = true;

  if(!convs.length) newConversation();
  else currentId = convs[0].id;

  updateModelSelectInHeader();

  const h = await idbGet('dirHandle');
  if(h){
    try{
      const perm = await h.queryPermission({ mode: 'readwrite' });
      if(perm === 'granted') dirHandle = h;
      else pendingHandle = h;
    }catch(e){}
  }
  refreshFolderStatus();

  const c = currentConv();
  setModeUI(c?.mode || 'chat');
  inputEl.placeholder = (c?.mode === 'agent')
    ? 'Describe the project you want me to build…'
    : 'Message the model…  (Shift+Enter for new line)';

  openConversation(currentId);
  renderConvList();
  updateSendButton();
  updateHint();

  if(dirHandle) saveBackup();

  if(!settings.keys[settings.provider] || !settings.models[settings.provider]){
    setTimeout(openSettings, 400);
  }
}

async function boot(){
  const legacyUser = !isOnboardingDone() &&
                     (convs.length > 0 || settings.keys[settings.provider]);
  if(legacyUser) markOnboardingDone();

  if(!isOnboardingDone()){
    showOnboarding();
    return;
  }
  await initApp();
}

boot();

/* =========================================================================
   v2 MOBILE SUPPORT — drawer, backdrop, tap-to-expand code pane
   ========================================================================= */

const isMobile = () => window.matchMedia('(max-width: 760px)').matches;
const sidebarEl = $('sidebar');
const backdropEl = $('sidebarBackdrop');

if(isMobile()) sidebarEl.classList.add('hidden');

backdropEl.addEventListener('click', () => {
  sidebarEl.classList.add('hidden');
  document.body.classList.remove('drawer-open');
});

new MutationObserver(() => {
  if(!isMobile()){
    document.body.classList.remove('drawer-open');
    return;
  }
  document.body.classList.toggle('drawer-open', !sidebarEl.classList.contains('hidden'));
}).observe(sidebarEl, { attributes: true, attributeFilter: ['class'] });

$('convList').addEventListener('click', e => {
  if(!isMobile()) return;
  if(e.target.closest('.ci-del')) return;
  if(e.target.closest('.conv-item')){
    setTimeout(() => {
      sidebarEl.classList.add('hidden');
      document.body.classList.remove('drawer-open');
      codePane.classList.remove('expanded');
    }, 80);
  }
});

['btnAbout', 'btnTerms', 'btnSettings'].forEach(id => {
  const el = $(id);
  if(el) el.addEventListener('click', () => {
    if(!isMobile()) return;
    sidebarEl.classList.add('hidden');
    document.body.classList.remove('drawer-open');
  });
});

document.querySelector('.cp-head').addEventListener('click', e => {
  if(!isMobile()) return;
  if(e.target.closest('button')) return;
  codePane.classList.toggle('expanded');
});

let lastMobile = isMobile();
window.addEventListener('resize', () => {
  const nowMobile = isMobile();
  if(nowMobile === lastMobile) return;

  if(nowMobile){
    sidebarEl.classList.add('hidden');
    document.body.classList.remove('drawer-open');
    codePane.classList.remove('hidden');
    codePane.classList.remove('expanded');
  }else{
    sidebarEl.classList.remove('hidden');
    document.body.classList.remove('drawer-open');
    codePane.classList.remove('expanded');
  }
  lastMobile = nowMobile;
});