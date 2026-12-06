/* SITE MEMORY AI — прокси к Gemini для Render.

   Зачем он нужен. Ключ Gemini нельзя класть в код сайта: всё, что лежит
   в JavaScript страницы, видно любому посетителю. Поэтому страница шлёт
   запрос сюда без ключа, а сервер добавляет ключ из переменной окружения
   и пересылает запрос в Google.

   Переменные окружения на Render:
     GEMINI_KEY       — ключ из aistudio.google.com   (тип Secret)
     ALLOWED_ORIGINS  — адреса сайта через запятую, например
                        https://site-memory-ai.onrender.com,https://dreamteam-pro.github.io

   Зависимостей нет: только встроенные модули Node.                         */

const http = require('http');

const PORT    = process.env.PORT || 10000;
const KEY     = process.env.GEMINI_KEY || '';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

/* Модели, которые разрешено дёргать через этот прокси */
const MODELS = new Set(['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash',
                        'gemini-3.1-flash-lite', 'gemini-2.5-flash']);
const FALLBACK = 'gemini-3.5-flash';   /* если Google не знает модель (404) — повтор с этой */
const UPSTREAM = process.env.GEMINI_UPSTREAM || 'https://generativelanguage.googleapis.com';
const MAX_BODY = 8 * 1024 * 1024;   /* 8 МБ: снимок в base64 плюс запрос */

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : 'null',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function send(res, status, obj, origin) {
  res.writeHead(status, Object.assign(
    { 'Content-Type': 'application/json; charset=utf-8' }, cors(origin)));
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin || '';

  /* проверка живости: откройте адрес прокси в браузере */
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      service: 'SITE MEMORY AI proxy',
      ok: true,
      keyConfigured: Boolean(KEY),
      allowedOrigins: ORIGINS
    }));
  }

  if (req.method === 'OPTIONS') { res.writeHead(204, cors(origin)); return res.end(); }
  if (req.method !== 'POST')    return send(res, 405, { error: { message: 'Only POST' } }, origin);

  if (!KEY)                     return send(res, 500, { error: { message: 'GEMINI_KEY is not set on the server' } }, origin);
  if (!ORIGINS.length)          return send(res, 500, { error: { message: 'ALLOWED_ORIGINS is not set on the server' } }, origin);
  if (!ORIGINS.includes(origin))return send(res, 403, { error: { message: 'Origin not allowed: ' + (origin || 'empty') } }, origin);

  let size = 0;
  const chunks = [];
  req.on('data', c => {
    size += c.length;
    if (size > MAX_BODY) { send(res, 413, { error: { message: 'Request too large' } }, origin); req.destroy(); return; }
    chunks.push(c);
  });

  req.on('end', async () => {
    if (res.writableEnded) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return send(res, 400, { error: { message: 'Bad JSON' } }, origin); }

    const model = MODELS.has(body.model) ? body.model : 'gemini-3.5-flash';
    if (!Array.isArray(body.contents) || !body.contents.length) {
      return send(res, 400, { error: { message: 'contents required' } }, origin);
    }

    /* в Google уходит только нужное, а не весь присланный объект */
    const payload = {
      contents: body.contents,
      generationConfig: body.generationConfig || {}
    };

    const ask = m => fetch(
      `${UPSTREAM}/v1beta/models/${m}:generateContent`,
      { method: 'POST',
        headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload) });

    try {
      let r = await ask(model);
      if (r.status === 404 && model !== FALLBACK) r = await ask(FALLBACK);
      const text = await r.text();
      res.writeHead(r.status, Object.assign(
        { 'Content-Type': 'application/json; charset=utf-8' }, cors(origin)));
      res.end(text);
    } catch (e) {
      send(res, 502, { error: { message: 'Upstream request failed: ' + (e && e.message) } }, origin);
    }
  });
});

server.listen(PORT, () => console.log('SITE MEMORY proxy on :' + PORT));
