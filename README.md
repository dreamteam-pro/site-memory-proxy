# site-memory-proxy

Прокси к Gemini для сайта SITE MEMORY AI (команда 4WARD). Хранит ключ на сервере, чтобы его не было видно в коде сайта.

Render → New → Web Service → этот репозиторий
- Runtime: Node · Build Command: `npm install` · Start Command: `npm start` · Instance: Free
- Environment:
  - `GEMINI_KEY` — ключ из aistudio.google.com (Secret)
  - `ALLOWED_ORIGINS` — `https://site-memory-ai.onrender.com,https://dreamteam-pro.github.io`

Проверка: открыть адрес сервиса в браузере → `"ok":true,"keyConfigured":true`.
