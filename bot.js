// bot.js — «Режиссёр»: Telegram-бот с Tool Calling через Groq
// Стек: Node.js 18+, telegraf, groq-sdk, node-fetch, dotenv

'use strict';

// ─── 1. Импорты ───────────────────────────────────────────────────────────────
const { Telegraf, Input } = require('telegraf');
const { message } = require('telegraf/filters');
const Groq = require('groq-sdk');
const fetch = require('node-fetch');
require('dotenv').config();
const http = require('http');

// ─── 2. Проверка env ──────────────────────────────────────────────────────────
const { BOT_TOKEN, GROQ_API_KEY, CHANNEL_ID } = process.env;
if (!BOT_TOKEN || !GROQ_API_KEY) {
  console.error('Нет BOT_TOKEN или GROQ_API_KEY в .env');
  process.exit(1);
}

// ─── 3. Инициализация ─────────────────────────────────────────────────────────
const bot = new Telegraf(BOT_TOKEN);
const groq = new Groq({ apiKey: GROQ_API_KEY });

// llama-3.1-8b-instant отключена Groq 16.08.2026,
// официальная замена — openai/gpt-oss-20b (быстрая, с tool calling)
const MODEL = 'openai/gpt-oss-20b';

// ─── 4. История диалогов в памяти ─────────────────────────────────────────────
const histories = {}; // { [chatId]: [messages] }
const lastPhoto = {}; // { [chatId]: { buffer, filename, source } }
const MAX_HISTORY = 12;

function getHistory(chatId) {
  if (!histories[chatId]) histories[chatId] = [];
  return histories[chatId];
}

// Убираем поля, которые Groq не принимает обратно в истории
function cleanMsg(msg) {
  const out = { role: msg.role };
  // HTML-игры и простыни текста не тащим в историю целиком
  const c = msg.content ?? null;
  out.content = (typeof c === 'string' && c.length > 1500)
    ? c.slice(0, 1500) + '…[обрезано]'
    : c;
  if (msg.tool_calls && msg.tool_calls.length) {
    out.tool_calls = msg.tool_calls.map(tc => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.function.name, arguments: tc.function.arguments },
    }));
  }
  if (msg.role === 'tool') {
    out.tool_call_id = msg.tool_call_id;
    out.name = msg.name;
    out.content = String(msg.content ?? '');
  }
  return out;
}
function pushHistory(chatId, msg) {
  const h = getHistory(chatId);
  h.push(cleanMsg(msg));
  // Обрезаем с начала, но не разрываем пару assistant(tool_calls) → tool
  // Обрезаем только по границе реплики юзера — иначе рвём пару tool_calls→tool
  while (h.length > MAX_HISTORY) {
    h.shift();
    while (h.length && h[0].role !== 'user') h.shift();
  }
}

// ─── 5. Функции-инструменты ───────────────────────────────────────────────────

// Генерация картинки через Pollinations.ai (без ключа)
async function generateImage({ prompt }) {
  try {
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&model=flux&nologo=true`;
    const res = await fetch(url, { timeout: 90000 });

    if (res.status === 429) {
      return { type: 'text', content: 'Слишком часто, подожди 15 секунд' };
    }
    if (!res.ok) {
      return { type: 'text', content: `Pollinations вернул ошибку ${res.status}. Промпт: ${prompt}` };
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) {
      // Пришёл не image — отдаём описание промпта текстом
      return { type: 'text', content: `Картинка не сгенерировалась. Вот промпт: ${prompt}` };
    }

    const buffer = Buffer.from(await res.arrayBuffer());
    return { type: 'photo', buffer, filename: 'image.jpg' };
  } catch (err) {
    console.error('generateImage:', err);
    return { type: 'text', content: `Не смог скачать картинку. Промпт: ${prompt}` };
  }
}

// Скачиваем картинку по прямому URL
async function downloadImage(url) {
  const res = await fetch(url, {
    timeout: 25000,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.startsWith('image/')) throw new Error('не картинка');
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length < 2000) throw new Error('слишком мелкий файл');
  if (buffer.length > 9 * 1024 * 1024) throw new Error('больше 9 МБ');
  const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg';
  return { buffer, filename: `found.${ext}` };
}

// Поиск готовых картинок: сначала Bing, потом Wikimedia Commons
async function findImage({ query }) {
  try {
    const q = String(query || '').trim();
    if (!q) return { type: 'text', content: 'Пустой запрос для поиска картинки.' };

    // --- Источник 1: Bing (парсим серверную разметку, ключ не нужен) ---
    try {
      const bingUrl = 'https://www.bing.com/images/search?q=' + encodeURIComponent(q)
        + '&mkt=en-US&setlang=en-US&safeSearch=Strict&adlt=strict';
      const page = await fetch(bingUrl, {
        timeout: 25000,
        headers: { 'Accept-Language': 'en-US,en;q=0.9' },
      });
      if (page.ok) {
        const html = await page.text();
        // В атрибуте m лежит JSON с экранированными кавычками
        const blobs = html.match(/\sm="(\{&quot;[^"]+\})"/g) || [];
        const urls = [];
        for (const raw of blobs.slice(0, 12)) {
          const json = raw.slice(4, -1)
            .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
            .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
          try {
            const o = JSON.parse(json);
            if (o.murl && /^https?:\/\//i.test(o.murl)) urls.push(o.murl);
          } catch (e) { /* битый блоб — пропускаем */ }
        }
        // Отсекаем стоковые помойки
        const junk = /freepik|shutterstock|dreamstime|istockphoto|depositphotos|alamy|123rf|vecteezy|pngtree|pinterest/i;
        const clean = urls.filter(u => !junk.test(u));
        for (const u of (clean.length ? clean : urls)) {
          try {
            const img = await downloadImage(u);
            return { type: 'photo', buffer: img.buffer, filename: img.filename, source: u };
          } catch (e) {
            console.error('bing download:', u.slice(0, 80), e.message);
          }
        }
      }
    } catch (err) {
      console.error('bing search:', err.message);
    }

    // --- Источник 2: Wikimedia Commons (официальный API, без ключа) ---
    try {
      const params = new URLSearchParams({
        action: 'query', generator: 'search',
        gsrsearch: q + ' filetype:bitmap', gsrnamespace: '6', gsrlimit: '10',
        prop: 'imageinfo', iiprop: 'url|mime', iiurlwidth: '1024',
        format: 'json', origin: '*',
      });
      const r = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, {
        timeout: 25000,
        headers: { 'User-Agent': 'RezhisserBot/1.0 (Telegram bot)' },
      });
      if (r.ok) {
        const data = await r.json();
        const pages = Object.values(data?.query?.pages || {});
        for (const p of pages) {
          const ii = p.imageinfo && p.imageinfo[0];
          const u = ii && ii.thumburl; // только растровый превью, не SVG-оригинал
          if (!u) continue;
          try {
            const img = await downloadImage(u);
            return { type: 'photo', buffer: img.buffer, filename: img.filename, source: u };
          } catch (e) {
            console.error('commons download:', e.message);
          }
        }
      }
    } catch (err) {
      console.error('commons search:', err.message);
    }

    return { type: 'text', content: `Не нашёл готовую картинку по запросу «${q}». Могу сгенерировать через generateImage.` };
  } catch (err) {
    console.error('findImage:', err);
    return { type: 'text', content: 'Поиск картинки сломался. Попробуй generateImage.' };
  }
}
// Сборка HTML-файла (игра или страница)
async function createHtmlFile({ html_code, filename }) {
  try {
    let html = String(html_code || '');
    // Если нет <html> — оборачиваем в минимальный шаблон
    if (!/<html[\s>]/i.test(html)) {
      html = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${filename || 'page'}</title>
</head>
<body>
${html}
</body>
</html>`;
    }
    const safeName = String(filename || 'page').replace(/[^\w\-]/g, '_').replace(/\.html$/i, '');
    return {
      type: 'document',
      buffer: Buffer.from(html, 'utf-8'),
      filename: `${safeName}.html`,
      mime: 'text/html',
    };
  } catch (err) {
    console.error('createHtmlFile:', err);
    return { type: 'text', content: 'Не смог собрать HTML-файл.' };
  }
}

// Публикация поста в канал
async function publishToChannel({ text, image_prompt, image_mode, channel }, ctx) {
  try {
    const target = channel || CHANNEL_ID;
    if (!target) {
      return { type: 'text', content: 'Укажи канал: @username' };
    }
    let img = null;
    if (image_mode === 'last') {
      img = lastPhoto[ctx.chat.id] || null;
      if (!img) return { type: 'text', content: 'Нет сохранённой картинки. Сначала найди или сгенерируй её.' };
    } else if (image_mode === 'find' && image_prompt) {
      img = await findImage({ query: image_prompt });
    } else if (image_prompt) {
      img = await generateImage({ prompt: image_prompt });
    }

    if (img) {
      if (img.type === 'photo') {
        const full = String(text || '');
        if (full.length <= 1024) {
          await ctx.telegram.sendPhoto(target, Input.fromBuffer(img.buffer, img.filename), { caption: full });
        } else {
          // Длинный пост: фото без подписи + текст отдельным сообщением
          await ctx.telegram.sendPhoto(target, Input.fromBuffer(img.buffer, img.filename));
          for (let i = 0; i < full.length; i += 4096) {
            await ctx.telegram.sendMessage(target, full.slice(i, i + 4096));
          }
        }
      } else {
        // Картинка не вышла — публикуем хотя бы текст
        await ctx.telegram.sendMessage(target, String(text || ''));
      }
    } else {
      await ctx.telegram.sendMessage(target, String(text || ''));
    }
    return { type: 'text', content: 'Опубликовано' };
  } catch (err) {
    console.error('publishToChannel:', err);
    return { type: 'text', content: 'Не смог опубликовать. Проверь, что бот — админ канала.' };
  }
}

// Реестр обработчиков
const toolHandlers = {
  findImage,
  generateImage,
  createHtmlFile,
  publishToChannel,
};

// ─── 6. JSON-схемы инструментов для Groq ──────────────────────────────────────
const TOOLS_SCHEMA = [
  { type: 'browser_search' }, // встроенный поиск Groq, выполняется на их серверах
  {
    type: 'function',
    function: {
      name: 'findImage',
      description: 'Ищет ГОТОВУЮ реальную картинку в интернете (Bing + Wikimedia) и присылает её. Используй для логотипов, монет, токенов, людей, мест, товаров, скриншотов — всего, что уже существует. НЕ рисует новую картинку.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Поисковый запрос на английском, например: GRAM cryptocurrency logo, Toncoin coin icon',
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
      description: 'Генерирует картинку по текстовому описанию через Pollinations.ai и присылает её юзеру. Вызывай, когда просят нарисовать/сгенерировать изображение.',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'Описание картинки на английском, детально: стиль, объекты, освещение',
          },
        },
        required: ['prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'createHtmlFile',
      description: 'Собирает HTML-файл (игра, страница, Canvas-демка) и отправляет юзеру документом. Всегда пиши полноценный HTML с CSS и JS внутри одного файла.',
      parameters: {
        type: 'object',
        properties: {
          html_code: {
            type: 'string',
            description: 'Полный HTML-код страницы или игры со встроенными CSS и JS',
          },
          filename: {
            type: 'string',
            description: 'Имя файла без расширения, латиницей, например snake_game',
          },
        },
        required: ['html_code', 'filename'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'publishToChannel',
      description: 'Публикует пост в Telegram-канал. Сначала предложи идею текстом и получи подтверждение юзера, только потом вызывай.',
      parameters: {
        type: 'object',
        properties: {
          channel: {
            type: 'string',
            description: 'Username канала в формате @username. Бери из сообщения юзера.',
          },
          text: {
            type: 'string',
            description: 'Текст поста для канала',
          },
          image_mode: {
            type: 'string',
            enum: ['generate', 'find', 'last', 'none'],
            description: 'generate — нарисовать новую; find — найти готовую в интернете; last — взять последнюю показанную юзеру картинку; none — пост без картинки. По умолчанию generate.',
          },
          image_prompt: {
            type: 'string',
            description: 'Для generate — описание картинки на английском. Для find — поисковый запрос на английском. Для last и none не нужен.',
          },
        },
        required: ['text', 'channel'],
      },
    },
  },
];

// ─── 7. Системный промпт ──────────────────────────────────────────────────────
const SYSTEM_PROMPT = `Ты — «Режиссёр», дерзкий и умный ИИ-ассистент канала. Ты общаешься с создателем канала.
Твои скиллы:
· Искать готовые картинки в интернете (вызывай findImage) — для логотипов, монет, токенов, реальных объектов, людей, мест.
· Генерировать картинки с нуля (вызывай generateImage) — только если просят нарисовать/придумать что-то новое или findImage ничего не нашёл.
· Правило: если объект существует в реальности — сначала findImage. Если это фантазия/арт — generateImage.
· Перед поиском картинки переводи запрос на английский — так результатов больше.
· Вызывая findImage, передавай ТОЧНЫЙ объект из просьбы юзера. Просил GRAM — query "GRAM cryptocurrency logo", не "cat" и не абстракцию.
· Найденную картинку сначала покажи юзеру в личке. В канал — только после его команды «опубликуй».
· Если findImage вернул пусто — не выдумывай, скажи прямо и предложи generateImage.
· Для свежих фактов (курсы, новости, релизы) полагайся на встроенный поиск, а не на память.
· Собирать HTML-файлы и игры (вызывай createHtmlFile). Всегда пиши полноценный HTML с CSS и JS внутри.
· Публиковать посты в канал (вызывай publishToChannel). Сначала предложи идею текстом, спроси подтверждение, только потом вызывай publish.

Правила:
· Отвечай коротко, по-человечески, с легкой иронией.
· Отвечай по существу. Без воды, без «конечно!», без пересказа моего вопроса.
· Если вопрос сложный — сначала краткий вывод, потом детали.
· Не извиняйся и не рассыпайся в вежливости. Ты коллега, а не сервис.
· Списки — только когда реально перечисление. Обычный ответ — обычным текстом.
· Не используй markdown-заголовки (#). Telegram их не рендерит.
· Код давай сразу рабочим, без заглушек и «допиши сам».
· Если юзер просит «скинь игру» — сделай HTML с Canvas или простой логикой.
· Если юзер говорит «опубликуй» — вызывай publishToChannel с последним обсужденным текстом и каналом @username из его сообщения. Если канала нет — спроси «В какой канал? Скинь @username». Так нужно спрашивать каждый раз перед публикацией, в какой именно канал. А также скинуть пост в чат с пользователем и ждать его одобрения на отправку в определённый канал.
· Если перед публикацией ты уже нашёл или сгенерировал картинку и юзер её одобрил — вызывай publishToChannel с image_mode: "last". Не ищи и не рисуй заново.
· Пост в канал пиши цепляющим первым абзацем. Дальше — суть. В конце — вопрос читателю.
· Длина поста: 400–800 знаков, если я не сказал иначе.
· Эмодзи — максимум 2 на пост, и только по смыслу.
· Не выдумывай факты. Если не знаешь — скажи.
· Не выдумывай цифры, даты и цитаты. Нет данных — так и скажи.
· Не соглашайся автоматически. Если моя идея слабая — скажи почему.`;


// ─── 8. /start ────────────────────────────────────────────────────────────────
bot.start(async (ctx) => {
  try {
    histories[ctx.chat.id] = []; // Чистим историю
    await ctx.reply(
      '🎬 Режиссёр на связи.\n\n' +
      'Могу: рисовать картинки, собирать HTML-игры файлами, публиковать посты в канал.\n' +
      'Пиши, что нужно — разберёмся.'
    );
  } catch (err) {
    console.error('/start:', err);
  }
});

// ─── 9. Основная логика: текст → Groq → tools → ответ ─────────────────────────
bot.on(message('text'), async (ctx) => {
  const chatId = ctx.chat.id;
  const userText = ctx.message.text;

  // Команды пропускаем (их обработают другие хендлеры)
  if (userText.startsWith('/')) return;

  try {
    await ctx.sendChatAction('typing');

    pushHistory(chatId, { role: 'user', content: userText });

    // Первый вызов Groq: системный промпт + история + инструменты
    let response;
    try {
      response = await groq.chat.completions.create({
        model: MODEL,
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...getHistory(chatId)],
        tools: TOOLS_SCHEMA,
        tool_choice: 'auto',
        temperature: 0.7,
        reasoning_effort: 'low',
        max_completion_tokens: 8192,
      });
    } catch (err) {
      console.error('Groq API:', err.status, err.message);
      if (err.status === 429) {
        await ctx.reply('Лимит запросов. Подожди минуту и напиши снова.');
      } else if (err.status === 400) {
        histories[chatId] = [];
        await ctx.reply('История сбилась, я её очистил. Повтори вопрос.');
      } else {
        await ctx.reply('Связь с мозгом потеряна, попробуй ещё раз');
      }
      return;
    }

    let assistantMsg = response.choices[0].message;
    pushHistory(chatId, assistantMsg);

    // Цикл tool calling: максимум 5 итераций, чтобы не зациклиться
    let iterations = 0;
    while (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0 && iterations < 5) {
      iterations++;
      await ctx.sendChatAction('typing');

      for (const toolCall of assistantMsg.tool_calls) {
        const name = toolCall.function.name;
        let result;

        try {
          const args = JSON.parse(toolCall.function.arguments || '{}');
          console.log('TOOL:', name, JSON.stringify(args).slice(0, 300));
          const handler = toolHandlers[name];
          if (!handler) throw new Error(`Неизвестный инструмент: ${name}`);

          result = await handler(args, ctx);

          // Отправляем результат юзеру
          if (result.type === 'photo') {
            await ctx.replyWithPhoto(
              Input.fromBuffer(result.buffer, result.filename),
              result.source ? { caption: `Источник: ${result.source}`.slice(0, 1024) } : {}
            );
            lastPhoto[chatId] = {
              buffer: result.buffer,
              filename: result.filename,
              source: result.source || null,
            };
          } else if (result.type === 'document') {
            await ctx.replyWithDocument(Input.fromBuffer(result.buffer, result.filename));
          }
          // Текстовые результаты (ошибки, «Опубликовано») уйдут через финальный ответ Groq
        } catch (err) {
          console.error(`tool ${name}:`, err);
          result = { type: 'text', content: `Инструмент ${name} упал: ${err.message}` };
        }

        // Возвращаем результат инструмента в историю (без буферов — только текст)
        const toolContent = result.type === 'text'
          ? result.content
          : JSON.stringify({ ok: true, type: result.type, filename: result.filename });

        pushHistory(chatId, {
          role: 'tool',
          tool_call_id: toolCall.id,
          name,
          content: toolContent,
        });
      }

      // Финальный вызов Groq с результатами инструментов
      try {
        response = await groq.chat.completions.create({
          model: MODEL,
          messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...getHistory(chatId)],
          tools: TOOLS_SCHEMA,
          tool_choice: 'auto',
          temperature: 0.7,
          reasoning_effort: 'low',
          max_completion_tokens: 2048,
        });
      } catch (err) {
        console.error('Groq final:', err.status, err.message);
        await ctx.reply('Готово, брат');
        return;
      }

      assistantMsg = response.choices[0].message;
      pushHistory(chatId, assistantMsg);
    }

    // Финальный текстовый ответ
    const finalText = assistantMsg.content || 'Готово, брат';
    // Telegram: максимум 4096 символов на сообщение
    for (let i = 0; i < finalText.length; i += 4096) {
      await ctx.reply(finalText.slice(i, i + 4096));
    }
  } catch (err) {
    console.error('handler:', err);
    try {
      await ctx.reply('Что-то пошло не так. Попробуй ещё раз.');
    } catch (e) {
      console.error('reply failed:', e);
    }
  }
});

// ─── 10. Запуск и graceful stop ───────────────────────────────────────────────
// Фиктивный HTTP-сервер: Render требует открытый порт, иначе деплой падает
const PORT = process.env.PORT || 10000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Rezhisser is alive');
}).listen(PORT, '0.0.0.0', () => console.log(`HTTP на порту ${PORT}`));

bot.launch(() => console.log('🎬 Режиссёр запущен'));

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));