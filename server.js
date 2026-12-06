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
/* Запасные модели. Если выбранная перегружена (503), исчерпала бесплатный
   лимит (429) или недоступна (404/500), прокси пробует следующую по списку. */
const FALLBACKS = ['gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'];
const RETRY = new Set([404, 429, 500, 503]);
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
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

    /* Сколько ждать. Сайт ждёт ответа 3 минуты (часть уходит на пробуждение
       Render), поэтому сам прокси укладывается в 100 с: первую модель ждёт
       до 45 с, запасные — до 30 с, и переключается, а не висит. */
    const t0 = Date.now();
    const BUDGET = 100000;
    const left = () => BUDGET - (Date.now() - t0);

    /* «Обдумывание» у моделей Gemini 3 сильно замедляет ответ под нагрузкой.
       Для разбора фото оно почти ничего не даёт, поэтому ставим низкий уровень.
       Если модель такую настройку не примет (400) — повтор без неё. */
    const ownThinking = !!(payload.generationConfig && payload.generationConfig.thinkingConfig);
    function config(m, think) {
      const g = Object.assign({}, payload.generationConfig);
      if (think && !ownThinking) {
        if (m.indexOf('gemini-3') === 0)   g.thinkingConfig = { thinkingLevel: 'low' };
        if (m.indexOf('gemini-2.5') === 0) g.thinkingConfig = { thinkingBudget: 0 };
      }
      return g;
    }

    async function ask(m, cap, think) {
      const ms = Math.min(cap, left());
      if (ms < 5000) return { status: 504, text: '' };
      try {
        const r = await fetch(`${UPSTREAM}/v1beta/models/${m}:generateContent`, {
          method: 'POST',
          headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: payload.contents, generationConfig: config(m, think) }),
          signal: AbortSignal.timeout(ms)
        });
        return { status: r.status, text: await r.text() };
      } catch (e) {
        const slow = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
        return { status: slow ? 504 : 502, text: '', err: e && e.message };
      }
    }

    /* очередь попыток: выбранная модель (при коротком сбое 503 — ещё раз
       через 2 с), затем запасные */
    const chain = [model, model].concat(FALLBACKS.filter(m => m !== model));
    let r = null, last = null;
    for (let i = 0; i < chain.length && left() > 5000; i++) {
      const m = chain[i];
      if (i === 1 && !(last && (last.status === 503 || last.status === 500))) continue;
      if (i > 0) await sleep(i === 1 ? 2000 : 500);
      let a = await ask(m, i < 2 ? 45000 : 30000, true);
      if (a.status === 400 && !ownThinking) a = await ask(m, 30000, false);
      console.log('try', i + 1, m, '→', a.status, Math.round((Date.now() - t0) / 1000) + 's');
      last = a;
      if (!RETRY.has(a.status) && a.status !== 504 && a.status !== 502) { r = a; break; }
    }

    if (r) {
      res.writeHead(r.status, Object.assign(
        { 'Content-Type': 'application/json; charset=utf-8' }, cors(origin)));
      return res.end(r.text);
    }
    /* все попытки не удались: отдаём понятную причину */
    if (last && last.text) {
      res.writeHead(last.status, Object.assign(
        { 'Content-Type': 'application/json; charset=utf-8' }, cors(origin)));
      return res.end(last.text);
    }
    send(res, 504, { error: { message:
      'Модели Google сейчас перегружены и не ответили вовремя. Повторите через минуту.' +
      (last && last.err && last.status === 502 ? ' (' + last.err + ')' : '') } }, origin);
  });
});

server.listen(PORT, () => console.log('SITE MEMORY proxy on :' + PORT));
