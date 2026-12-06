// bot.js — «Режиссёр»: Telegram-бот с Tool Calling через Groq
// Node.js 18+, telegraf, groq-sdk, node-fetch, sharp, dotenv

'use strict';

// ─── 1. Импорты ───────────────────────────────────────────────────────────────
const { Telegraf, Input } = require('telegraf');
const { message } = require('telegraf/filters');
const Groq = require('groq-sdk');
const fetch = require('node-fetch');
const http = require('http');
require('dotenv').config();

let sharp = null;
try {
  sharp = require('sharp');
  sharp.cache(false);
  sharp.concurrency(1); // Render free = 512 MB RAM, не разгоняем потоки
} catch (e) {
  console.error('sharp не загрузился, картинки пойдут как есть:', e.message);
}

// ─── 2. Env ───────────────────────────────────────────────────────────────────
const { BOT_TOKEN, GROQ_API_KEY, CHANNEL_ID, SERPER_KEY } = process.env;
if (!BOT_TOKEN || !GROQ_API_KEY) {
  console.error('Нет BOT_TOKEN или GROQ_API_KEY');
  process.exit(1);
}

// ─── 3. Инициализация ─────────────────────────────────────────────────────────
const bot = new Telegraf(BOT_TOKEN);
const groq = new Groq({ apiKey: GROQ_API_KEY });
const MODEL = 'openai/gpt-oss-20b';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

// ─── 4. Память диалога ────────────────────────────────────────────────────────
const histories = {};   // { chatId: [messages] }
const cache = {};       // { hash: { text, ts } } — кэш ответов Groq
const CACHE_TTL = 30 * 60 * 1000; // 30 минут
function cacheKey(text) { return text.trim().toLowerCase().slice(0, 200); }
const lastPhoto = {};   // { chatId: { buffer, filename, source } }
const draftPost = {};   // { chatId: { text, channel } } — черновик поста
const MAX_HISTORY = 16;

function getHistory(chatId) {
  if (!histories[chatId]) histories[chatId] = [];
  return histories[chatId];
}

// Groq падает с 400, если вернуть ему поле reasoning — вычищаем всё лишнее
function cleanMsg(msg) {
  const out = { role: msg.role };
  const c = msg.content == null ? null : msg.content;
  out.content = (typeof c === 'string' && c.length > 2000) ? c.slice(0, 2000) + '…' : c;
  if (msg.tool_calls && msg.tool_calls.length) {
    out.tool_calls = msg.tool_calls.map(function (tc) {
      return {
        id: tc.id,
        type: 'function',
        function: { name: tc.function.name, arguments: tc.function.arguments },
      };
    });
  }
  if (msg.role === 'tool') {
    out.tool_call_id = msg.tool_call_id;
    out.name = msg.name;
    out.content = String(msg.content == null ? '' : msg.content);
  }
  return out;
}

function pushHistory(chatId, msg) {
  const h = getHistory(chatId);
  h.push(cleanMsg(msg));
  // Режем только по границе реплики юзера, иначе рвём пару tool_calls → tool
  while (h.length > MAX_HISTORY) {
    h.shift();
    while (h.length && h[0].role !== 'user') h.shift();
  }
}

// ─── 5. Утилиты текста ────────────────────────────────────────────────────────

// Убираем markdown, чтобы Telegram показывал обычный текст
function stripMarkdown(s) {
  if (!s) return '';
  let t = String(s);
  t = t.replace(/```[\s\S]*?```/g, function (m) {
    return m.replace(/```\w*\n?/g, '').replace(/```/g, '');
  });
  t = t.replace(/`([^`]+)`/g, '$1');
  t = t.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  t = t.replace(/__([^_]+)__/g, '$1');
  t = t.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1$2');
  t = t.replace(/(^|[\s(])_([^_\n]+)_/g, '$1$2');
  t = t.replace(/~~([^~]+)~~/g, '$1');
  t = t.replace(/^#{1,6}\s+/gm, '');
  t = t.replace(/^\s*[-*+]\s+/gm, '— ');
  t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
  t = t.replace(/^>\s?/gm, '');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

async function sendPlain(ctx, text) {
  const clean = stripMarkdown(text);
  if (!clean) return;
  for (let i = 0; i < clean.length; i += 4000) {
    await ctx.reply(clean.slice(i, i + 4000));
  }
}

// Приводим любую картинку к JPEG, который Telegram примет
async function normalizeImage(buffer) {
  if (!sharp) return { buffer: buffer, filename: 'image.jpg' };
  try {
    const meta = await sharp(buffer).metadata();
    let pipe = sharp(buffer, { failOn: 'none', density: 200 });
    // SVG и всё нестандартное — растеризуем
    if (meta.format === 'svg' || !meta.width) {
      pipe = sharp(buffer, { density: 200 }).resize({ width: 1024 });
    } else {
      pipe = pipe.resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true });
    }
    const out = await pipe.flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer();
    return { buffer: out, filename: 'image.jpg' };
  } catch (e) {
    console.error('normalizeImage:', e.message);
    return { buffer: buffer, filename: 'image.jpg' };
  }
}

// Отправка фото с гарантией доставки
async function sendPhotoSafe(telegram, chatId, img, caption) {
  const norm = await normalizeImage(img.buffer);
  const cap = caption ? stripMarkdown(caption).slice(0, 1024) : undefined;
  try {
    return await telegram.sendPhoto(chatId, Input.fromBuffer(norm.buffer, norm.filename), cap ? { caption: cap } : {});
  } catch (e) {
    console.error('sendPhoto failed, шлю документом:', e.message);
    return await telegram.sendDocument(chatId, Input.fromBuffer(norm.buffer, norm.filename), cap ? { caption: cap } : {});
  }
}

// ─── 6. Поиск картинок ────────────────────────────────────────────────────────

const JUNK_DOMAINS = /freepik|shutterstock|dreamstime|istockphoto|depositphotos|alamy|123rf|vecteezy|pngtree|pinterest|gettyimages|stocksy|adobestock/i;

// Скачиваем и проверяем, что это реальная картинка
async function downloadImage(url) {
  const res = await fetch(url, {
    timeout: 20000,
    headers: { 'User-Agent': UA, 'Accept': 'image/*,*/*;q=0.8' },
    size: 12 * 1024 * 1024,
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const ct = res.headers.get('content-type') || '';
  if (!/^image\//i.test(ct)) throw new Error('content-type ' + ct);
  const buffer = await res.buffer();
  if (buffer.length < 3000) throw new Error('файл слишком мал');
  return buffer;
}

// Релевантность: хотя бы одно значимое слово запроса есть в заголовке/URL
function isRelevant(query, title, url) {
  const words = String(query).toLowerCase()
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .split(/\s+/)
    .filter(function (w) { return w.length >= 3; });
  if (!words.length) return true;
  const hay = (String(title || '') + ' ' + String(url || '')).toLowerCase();
  let hits = 0;
  for (const w of words) if (hay.indexOf(w) !== -1) hits++;
  return hits >= 1;
}

// Источник 0: Serper.dev — Google Images, 2500 бесплатных запросов
async function searchSerper(q, fresh) {
  if (!SERPER_KEY) throw new Error('нет SERPER_KEY');
  const body = { q: q, gl: 'us', hl: 'en', num: 30 };
  if (fresh) body.tbs = 'qdr:m';
  const res = await fetch('https://google.serper.dev/images', {
    method: 'POST',
    timeout: 25000,
    headers: { 'X-API-KEY': SERPER_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('serper HTTP ' + res.status);
  const data = await res.json();
  const rows = data.images || [];
  return rows.map(function (r) {
    return { url: r.imageUrl, title: r.title || '', page: r.link || '' };
  }).filter(function (r) { return r.url && /^https?:\/\//i.test(r.url); });
}
// Источник 1: Bing async — отдаёт готовую разметку без браузера
async function searchBing(q) {
  const params = new URLSearchParams({
    q: q, async: '1', first: '1', count: '35',
    mkt: 'en-US', adlt: 'strict',
  });
  const res = await fetch('https://www.bing.com/images/async?' + params.toString(), {
    timeout: 20000,
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
  });
  if (!res.ok) throw new Error('bing HTTP ' + res.status);
  const html = await res.text();
  const out = [];
  const re = /\sm="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null && out.length < 30) {
    let raw = m[1];
    if (raw.indexOf('{') !== 0 && raw.indexOf('&quot;') !== 0) continue;
    const json = raw
      .replace(/&quot;/g, '"').replace(/&#34;/g, '"')
      .replace(/&amp;/g, '&').replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    try {
      const o = JSON.parse(json);
      if (o.murl && /^https?:\/\//i.test(o.murl)) {
        out.push({ url: o.murl, title: o.t || '', page: o.purl || '' });
      }
    } catch (e) { /* битый блоб */ }
  }
  return out;
}

// Источник 2: DuckDuckGo i.js — нужен vqd-токен со страницы поиска
async function searchDDG(q) {
  const pageUrl = 'https://duckduckgo.com/?q=' + encodeURIComponent(q) + '&iax=images&ia=images';
  const page = await fetch(pageUrl, {
    timeout: 20000,
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  const body = await page.text();
  let vqd = null;
  const patterns = [/vqd="([^"]+)"/, /vqd='([^']+)'/, /vqd=([\d-]+)/];
  for (const p of patterns) {
    const mm = p.exec(body);
    if (mm && mm[1]) { vqd = mm[1]; break; }
  }
  if (!vqd) throw new Error('DDG: нет vqd');

  const params = new URLSearchParams({
    l: 'us-en', o: 'json', q: q, vqd: vqd, p: '1', ct: 'AT',
  });
  const res = await fetch('https://duckduckgo.com/i.js?' + params.toString(), {
    timeout: 20000,
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'en-US,en;q=0.5',
      'Referer': 'https://duckduckgo.com/',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    },
  });
  if (!res.ok) throw new Error('DDG HTTP ' + res.status);
  const data = await res.json();
  const rows = (data && data.results) || [];
  return rows.slice(0, 30).map(function (r) {
    return { url: r.image, title: r.title || '', page: r.url || '' };
  }).filter(function (r) { return r.url && /^https?:\/\//i.test(r.url); });
}

// Источник 3: Wikimedia Commons — официальный API без ключа
async function searchCommons(q) {
  const params = new URLSearchParams({
    action: 'query', generator: 'search',
    gsrsearch: q + ' filetype:bitmap', gsrnamespace: '6', gsrlimit: '15',
    prop: 'imageinfo', iiprop: 'url|mime|size', iiurlwidth: '1200',
    format: 'json', origin: '*',
  });
  const res = await fetch('https://commons.wikimedia.org/w/api.php?' + params.toString(), {
    timeout: 20000,
    headers: { 'User-Agent': 'RezhisserBot/1.0 (Telegram bot)' },
  });
  if (!res.ok) throw new Error('commons HTTP ' + res.status);
  const data = await res.json();
  const pages = Object.values((data && data.query && data.query.pages) || {});
  const out = [];
  for (const p of pages) {
    const ii = p.imageinfo && p.imageinfo[0];
    if (!ii) continue;
    const u = ii.thumburl || ii.url;
    if (!u) continue;
    out.push({ url: u, title: String(p.title || '').replace(/^File:/, ''), page: ii.descriptionurl || u });
  }
  return out;
}

async function findImage(args) {
  const q = String((args && args.query) || '').trim();
  if (!q) return { type: 'text', content: 'Пустой запрос.' };

  const fresh = !!(args && args.fresh);
  const sources = [
    { name: 'serper-fresh', fn: function (q) { return searchSerper(q, true); } },
    { name: 'serper-all', fn: function (q) { return searchSerper(q, false); } },
    { name: 'bing', fn: searchBing },
    { name: 'ddg', fn: searchDDG },
    { name: 'commons', fn: searchCommons },
  ];

  let candidates = [];
  for (const s of sources) {
    try {
      const rows = await s.fn(q);
      console.log('SEARCH', s.name, 'нашёл', rows.length);
      if (rows.length) { candidates = rows; break; }
    } catch (e) {
      console.error('SEARCH', s.name, 'упал:', e.message);
    }
  }

  if (!candidates.length) {
    return { type: 'text', content: 'Поиск не дал результатов по запросу: ' + q };
  }

  // Сначала релевантные и не со стоковых помоек
  const good = candidates.filter(function (c) {
    return !JUNK_DOMAINS.test(c.url) && isRelevant(q, c.title, c.url);
  });
  const ok = candidates.filter(function (c) { return !JUNK_DOMAINS.test(c.url); });
  const order = good.length ? good : (ok.length ? ok : candidates);

  for (const c of order.slice(0, 8)) {
    try {
      const buf = await downloadImage(c.url);
      console.log('IMAGE OK', c.url.slice(0, 90));
      return {
        type: 'photo',
        buffer: buf,
        filename: 'found.jpg',
        source: c.page || c.url,
        title: c.title,
      };
    } catch (e) {
      console.error('IMG FAIL', c.url.slice(0, 70), e.message);
    }
  }

  return { type: 'text', content: 'Нашёл ссылки, но скачать не вышло. Попробуй другой запрос или generateImage.' };
}

// ─── 7. Генерация картинки ────────────────────────────────────────────────────
async function generateImage(args) {
  const prompt = String((args && args.prompt) || '').trim();
  if (!prompt) return { type: 'text', content: 'Пустой промпт.' };
  try {
    const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt)
      + '?width=1024&height=1024&model=flux&nologo=true';
    const res = await fetch(url, { timeout: 90000 });
    if (res.status === 429) return { type: 'text', content: 'Слишком часто, подожди 15 секунд' };
    if (!res.ok) return { type: 'text', content: 'Pollinations вернул ' + res.status };
    const ct = res.headers.get('content-type') || '';
    if (!/^image\//i.test(ct)) return { type: 'text', content: 'Картинка не сгенерировалась. Промпт: ' + prompt };
    const buffer = await res.buffer();
    return { type: 'photo', buffer: buffer, filename: 'generated.jpg', source: null };
  } catch (err) {
    console.error('generateImage:', err.message);
    return { type: 'text', content: 'Не смог сгенерировать картинку.' };
  }
}

// ─── 8. HTML-файл ─────────────────────────────────────────────────────────────
async function createHtmlFile(args) {
  try {
    let html = String((args && args.html_code) || '');
    const name = String((args && args.filename) || 'page').replace(/[^\w\-]/g, '_').replace(/\.html$/i, '');
    if (!/<html[\s>]/i.test(html)) {
      html = '<!DOCTYPE html>\n<html lang="ru">\n<head>\n<meta charset="UTF-8">\n'
        + '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n'
        + '<title>' + name + '</title>\n</head>\n<body>\n' + html + '\n</body>\n</html>';
    }
    return {
      type: 'document',
      buffer: Buffer.from(html, 'utf-8'),
      filename: name + '.html',
    };
  } catch (err) {
    console.error('createHtmlFile:', err.message);
    return { type: 'text', content: 'Не смог собрать HTML.' };
  }
}

// ─── 9. Черновик поста (только личка!) ────────────────────────────────────────
async function previewPost(args, ctx) {
  const chatId = ctx.chat.id;
  const text = stripMarkdown(String((args && args.text) || ''));
  if (!text) return { type: 'text', content: 'Пустой текст поста.' };

  draftPost[chatId] = { text: text, channel: (args && args.channel) || null };

  const img = lastPhoto[chatId];
  if (img) {
    await sendPhotoSafe(ctx.telegram, chatId, img, text.slice(0, 1024));
    if (text.length > 1024) await sendPlain(ctx, text);
  } else {
    await sendPlain(ctx, text);
  }

  const ch = draftPost[chatId].channel;
  await sendPlain(ctx, 'Это черновик, в канал ничего не ушло. '
    + (ch ? 'Напиши: опубликуй в ' + ch : 'Напиши: опубликуй в @твой_канал'));

  return { type: 'text', content: 'Черновик показан юзеру в личке. Ждём команду публикации.' };
}

// ─── 10. Публикация (защищена кодом) ──────────────────────────────────────────
async function publishToChannel(args, ctx, userText) {
  const chatId = ctx.chat.id;

  // ЖЁСТКИЙ ЗАПРЕТ: без явной команды не публикуем
  const said = String(userText || '').toLowerCase();
  const approved = /(опубликуй|публикуй|запости|пост в канал|выложи|отправь в канал|давай в канал)/i.test(said);
  if (!approved) {
    return { type: 'text', content: 'Стоп. Юзер не давал команду публикации. Сначала покажи черновик через previewPost и спроси разрешение.' };
  }

  // Канал берём из сообщения юзера, потом из аргументов, потом из черновика
  const atMatch = String(userText || '').match(/@[A-Za-z0-9_]{4,}/);
  const target = (atMatch && atMatch[0])
    || (args && args.channel)
    || (draftPost[chatId] && draftPost[chatId].channel)
    || CHANNEL_ID;

  if (!target) {
    return { type: 'text', content: 'Не указан канал. Спроси у юзера: в какой канал? Нужен @username.' };
  }

  const text = stripMarkdown(String((args && args.text) || (draftPost[chatId] && draftPost[chatId].text) || ''));
  if (!text) return { type: 'text', content: 'Нет текста поста. Сначала сделай черновик.' };

  try {
    let img = lastPhoto[chatId] || null;
    const mode = (args && args.image_mode) || 'last';
    if (mode === 'find' && args && args.image_prompt) {
      const r = await findImage({ query: args.image_prompt });
      img = r.type === 'photo' ? r : null;
    } else if (mode === 'generate' && args && args.image_prompt) {
      const r = await generateImage({ prompt: args.image_prompt });
      img = r.type === 'photo' ? r : null;
    } else if (mode === 'none') {
      img = null;
    }

    if (img) {
      if (text.length <= 1024) {
        await sendPhotoSafe(ctx.telegram, target, img, text);
      } else {
        await sendPhotoSafe(ctx.telegram, target, img, null);
        for (let i = 0; i < text.length; i += 4000) {
          await ctx.telegram.sendMessage(target, text.slice(i, i + 4000));
        }
      }
    } else {
      for (let i = 0; i < text.length; i += 4000) {
        await ctx.telegram.sendMessage(target, text.slice(i, i + 4000));
      }
    }

    delete draftPost[chatId];
    return { type: 'text', content: 'Опубликовано в ' + target };
  } catch (err) {
    console.error('publishToChannel:', err.message);
    return { type: 'text', content: 'Не смог опубликовать в ' + target + '. Проверь, что бот админ канала с правом постить. Ошибка: ' + err.message };
  }
}

const toolHandlers = {
  findImage: findImage,
  generateImage: generateImage,
  createHtmlFile: createHtmlFile,
  previewPost: previewPost,
  publishToChannel: publishToChannel,
};

// ─── 11. Схемы инструментов ───────────────────────────────────────────────────
const TOOLS_SCHEMA = [
  { type: 'browser_search' },
  {
    type: 'function',
    function: {
      name: 'findImage',
      description: 'Ищет ГОТОВУЮ существующую картинку в интернете и присылает юзеру в личку. Используй для логотипов, монет, токенов, людей, мест, товаров. НЕ рисует.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'ТОЧНЫЙ объект поиска на английском. Просили логотип GRAM — пиши "GRAM cryptocurrency logo". Никаких подмен темы.',
          },
          fresh: {
            type: 'boolean',
            description: 'true — только свежие картинки за месяц. Ставь для курсов, графиков, новостей.',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generateImage',
      description: 'Рисует НОВУЮ картинку через Pollinations. Только для арта, фантазий, иллюстраций или когда findImage ничего не нашёл.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Описание на английском: стиль, объекты, свет' },
        },
        required: ['prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'createHtmlFile',
      description: 'Собирает HTML-файл (игра, страница) и отправляет юзеру документом. Пиши полный HTML с CSS и JS внутри.',
      parameters: {
        type: 'object',
        properties: {
          html_code: { type: 'string', description: 'Полный HTML-код' },
          filename: { type: 'string', description: 'Имя файла латиницей без расширения' },
        },
        required: ['html_code', 'filename'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'previewPost',
      description: 'Показывает черновик поста ЮЗЕРУ В ЛИЧКЕ вместе с последней картинкой. В канал НЕ отправляет. Вызывай всегда перед публикацией.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Текст поста обычным текстом, без markdown' },
          channel: { type: 'string', description: 'Канал @username, если юзер его уже назвал' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'publishToChannel',
      description: 'Отправляет пост В КАНАЛ. Вызывай ТОЛЬКО если юзер в последнем сообщении явно написал «опубликуй» и указал @канал. Иначе код заблокирует вызов.',
      parameters: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Канал в формате @username' },
          text: { type: 'string', description: 'Текст поста. Если пусто — возьмётся из черновика.' },
          image_mode: {
            type: 'string',
            enum: ['last', 'find', 'generate', 'none'],
            description: 'last — последняя показанная картинка (по умолчанию); find — найти новую; generate — нарисовать; none — без картинки',
          },
          image_prompt: { type: 'string', description: 'Запрос для find или описание для generate' },
        },
        required: ['channel'],
      },
    },
  },
];

// ─── 12. Системный промпт ─────────────────────────────────────────────────────
const SYSTEM_PROMPT = [
  'Ты — Режиссёр, дерзкий ИИ-ассистент. Отвечай обычным текстом без markdown.',
  '',
  'ФОРМАТ ОТВЕТА — САМОЕ ВАЖНОЕ:',
  '· Пиши ОБЫЧНЫМ текстом. Никаких звёздочек, решёток, подчёркиваний, backtick.',
  '· Запрещено: **жирный**, *курсив*, # заголовки, `код`, markdown-таблицы.',
  '· Списки — только через тире, и только когда реально перечисление.',
  '· Коротко, по-человечески, с лёгкой иронией. Без воды и без «конечно!».',
  '',
  'КАРТИНКИ:',
  '· Реальный объект (логотип, монета, человек, место, товар) — вызывай findImage.',
  '· Арт, фантазия, «нарисуй» — вызывай generateImage.',
  '· В findImage передавай ТОЧНУЮ тему из просьбы. Просил GRAM — query "GRAM cryptocurrency logo", а не что-то другое.',
  '· Найденное всегда сначала показываешь юзеру в личке. Сам инструмент это делает.',
  '',
  'ПОСТЫ — СТРОГИЙ ПОРЯДОК:',
  '· Шаг 1: придумал текст — вызови previewPost. Он покажет черновик юзеру в личке.',
  '· Шаг 2: спроси «Публиковать? В какой канал?» и ЖДИ ответа.',
  '· Шаг 3: только когда юзер написал «опубликуй» и дал @канал — вызывай publishToChannel.',
  '· НИКОГДА не вызывай publishToChannel по своей инициативе. Код всё равно заблокирует.',
  '· Если юзер просто обсуждает тему или просит текст — это НЕ команда публикации.',
  '· Длина поста 400–800 знаков, если не сказано иначе. Эмодзи максимум два.',
  '',
  'ПРОЧЕЕ:',
  '· Свежие факты (курсы, новости) — через встроенный поиск, не из памяти.',
  '· Не выдумывай цифры, даты, цитаты. Не знаешь — скажи прямо.',
  '· Не соглашайся автоматически. Слабая идея — скажи почему.',
  '· Просит игру — createHtmlFile с Canvas или простой логикой.',
].join('\n');

// ─── 13. Вызов Groq с защитой от типовых ошибок ───────────────────────────────
async function callGroq(chatId, opts) {
  const base = {
    model: MODEL,
    messages: [{ role: 'system', content: SYSTEM_PROMPT }].concat(getHistory(chatId)),
    temperature: 0.6,
    reasoning_effort: 'low',
    include_reasoning: false,
    parallel_tool_calls: false,
    max_completion_tokens: opts.maxTokens || 4096,
  };
  if (opts.tools) {
    base.tools = TOOLS_SCHEMA;
    base.tool_choice = 'auto';
  }
  try {
    return await groq.chat.completions.create(base);
  } catch (err) {
    const code = err && err.error && err.error.error && err.error.error.code;
    // gpt-oss иногда косячит с форматом вызова — повторяем без инструментов
    if (err.status === 400 && (code === 'tool_use_failed' || /tool/i.test(err.message || ''))) {
      console.error('Groq tool_use_failed, повторяю без tools');
      const retry = Object.assign({}, base);
      delete retry.tools;
      delete retry.tool_choice;
      return await groq.chat.completions.create(retry);
    }
    throw err;
  }
}

// ─── 14. /start ───────────────────────────────────────────────────────────────
bot.start(async function (ctx) {
  try {
    histories[ctx.chat.id] = [];
    delete draftPost[ctx.chat.id];
    await sendPlain(ctx,
      'Режиссёр на связи.\n\n'
      + 'Ищу готовые картинки в сети, рисую новые, собираю HTML-игры, готовлю посты.\n'
      + 'Пост сначала показываю тебе here, в канал уходит только по твоей команде.');
  } catch (e) { console.error('/start:', e.message); }
});

// ─── 15. Основная логика ──────────────────────────────────────────────────────
bot.on(message('text'), async function (ctx) {
  const chatId = ctx.chat.id;
  const userText = ctx.message.text;
  if (userText.startsWith('/')) return;

  try {
    await ctx.sendChatAction('typing');
    pushHistory(chatId, { role: 'user', content: userText });
    // Кэш: если такой вопрос уже был — отдаём без Groq
    const ck = cacheKey(userText);
    if (!userText.match(/найди|нарисуй|скинь|сделай|опубликуй|собери/i) && cache[ck] && Date.now() - cache[ck].ts < CACHE_TTL) {
      await sendPlain(ctx, cache[ck].text);
      return;
    }

    let response;
    try {
      const needTools = /найди|нарисуй|скинь|сделай|собери|опубликуй|покажи|игра|html|фото|картинк|пост/i.test(userText);
      response = await callGroq(chatId, { tools: needTools, maxTokens: 6000 });
    } catch (err) {
      console.error('Groq API:', err.status, err.message);
      if (err.status === 429) {
        await sendPlain(ctx, 'Лимит запросов Groq. Подожди минуту.');
      } else if (err.status === 400) {
        histories[chatId] = [];
        await sendPlain(ctx, 'История сбилась, очистил. Повтори вопрос.');
      } else {
        await sendPlain(ctx, 'Связь с мозгом потеряна, попробуй ещё раз.');
      }
      return;
    }

    let msg = response.choices[0].message;
    pushHistory(chatId, msg);

    let guard = 0;
    let photoSent = false;

    while (msg.tool_calls && msg.tool_calls.length && guard < 4) {
      guard++;
      await ctx.sendChatAction('typing');

      for (const tc of msg.tool_calls) {
        const name = tc.function.name;
        let result;
        try {
          const args = JSON.parse(tc.function.arguments || '{}');
          console.log('TOOL:', name, JSON.stringify(args).slice(0, 250));

          const handler = toolHandlers[name];
          if (!handler) throw new Error('нет такого инструмента: ' + name);

          result = await handler(args, ctx, userText);

          if (result.type === 'photo') {
            const cap = result.source ? ('Источник: ' + result.source) : null;
            await sendPhotoSafe(ctx.telegram, chatId, result, cap);
            const norm = await normalizeImage(result.buffer);
            lastPhoto[chatId] = { buffer: norm.buffer, filename: norm.filename, source: result.source || null };
            photoSent = true;
          } else if (result.type === 'document') {
            await ctx.replyWithDocument(Input.fromBuffer(result.buffer, result.filename));
          }
        } catch (err) {
          console.error('tool ' + name + ':', err.message);
          result = { type: 'text', content: 'Инструмент ' + name + ' упал: ' + err.message };
        }

        const toolContent = result.type === 'text'
          ? result.content
          : JSON.stringify({ ok: true, type: result.type, shown_to_user: true });

        pushHistory(chatId, {
          role: 'tool',
          tool_call_id: tc.id,
          name: name,
          content: toolContent,
        });
      }

      try {
        response = await callGroq(chatId, { tools: true, maxTokens: 3000 });
      } catch (err) {
        console.error('Groq final:', err.status, err.message);
        if (!photoSent) await sendPlain(ctx, 'Готово.');
        return;
      }
      msg = response.choices[0].message;
      pushHistory(chatId, msg);
    }

    const finalText = msg.content || (photoSent ? '' : 'Готово.');
    if (finalText) {
      await sendPlain(ctx, finalText);
      if (!msg.tool_calls) cache[ck] = { text: finalText, ts: Date.now() };
    }
  } catch (err) {
    console.error('handler:', err);
    try { await sendPlain(ctx, 'Что-то пошло не так. Попробуй ещё раз.'); }
    catch (e) { console.error('reply failed:', e.message); }
  }
});

bot.catch(function (err) { console.error('bot.catch:', err); });

// ─── 16. Запуск ───────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 10000;
http.createServer(function (req, res) {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Rezhisser is alive');
}).listen(PORT, '0.0.0.0', function () { console.log('HTTP на порту ' + PORT); });

bot.launch(function () { console.log('Режиссёр запущен'); });

process.once('SIGINT', function () { bot.stop('SIGINT'); });
process.once('SIGTERM', function () { bot.stop('SIGTERM'); });