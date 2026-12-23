(function () {
  'use strict';
  const home = 'https://www.alicesw.com';
  const bookIds = new Map();
  function fail(message) { throw Park.error('PARSE', message); }
  function number(value) {
    if (!/^[1-9]\d{0,14}$/.test(String(value))) throw Park.error('NOT_FOUND', '编号无效');
    return String(value);
  }
  // 只对读取补发一次。取消、限流和要求等待的响应直接交给原有流程。
  async function readWithRetry(send) {
    try {
      const response = await send();
      if (![408, 500, 502, 503, 504].includes(response.status) ||
          Object.keys(response.headers || {}).some(key => key.toLowerCase() === 'retry-after')) return response;
    } catch (error) {
      if (error.code !== 'NETWORK' && error.code !== 'TIMEOUT') throw error;
    }
    return send();
  }
  async function get(source, path) {
    return source.http.ensureOk(await readWithRetry(() => source.http.get(home + path))).body;
  }

  // 旧版保存的是访问令牌字符串。新版将两种令牌一起持久化，避免轮换时分开写入。
  let loginRevision = 0;
  // 临时故障时保留会话，并避免并发请求反复续期。
  const retryAfter = new WeakMap();
  const renewals = new WeakMap();
  const validToken = value => typeof value === 'string' && value && !/[\s\x00-\x1f]/.test(value);
  function requireLogin() {
    throw Park.error('LOGIN_REQUIRED', '登录已失效，请重新网页登录');
  }
  async function renew(source, session, previous, signingIn) {
    if (!session || !validToken(session.refresh)) requireLogin();
    if (session.access !== previous) return;
    if (renewals.has(session)) return renewals.get(session);
    if (Date.now() < (retryAfter.get(session) || 0))
      throw Park.error('NETWORK', '登录续期暂时不可用，请稍后重试');
    const task = (async () => {
      const r = await source.http.request({
        url: home + '/api/v1/auth/refresh', method: 'POST', followRedirects: false,
        json: { refresh_token: session.refresh }
      });
      if (r.status === 403 || r.status === 429 || r.status >= 500)
        throw Park.error('NETWORK', '原站暂时无法续期，请稍后重试');
      if ([400, 401].includes(r.status)) {
        if (!signingIn && source.store.get('session') === session) {
          resetChapterMemory();
          source.store.set('session', '');
          await source.store.flush();
        }
        requireLogin();
      }
      const data = decode(source.http.ensureOk(r).body).data;
      if (!validToken(data?.access_token)) requireLogin();
      if (!signingIn && source.store.get('session') !== session) requireLogin();
      session.access = data.access_token;
      if (validToken(data.refresh_token)) session.refresh = data.refresh_token;
      if (!signingIn) {
        source.store.set('session', session);
        await source.store.flush();
      }
    })();
    renewals.set(session, task);
    try {
      await task;
      retryAfter.delete(session);
    } catch (error) {
      if (['HTTP', 'NETWORK', 'PARSE'].includes(error.code)) retryAfter.set(session, Date.now() + 15000);
      throw error;
    } finally { renewals.delete(session); }
  }
  function decode(body) {
    try { return JSON.parse(body); }
    catch (_) { fail('原站响应格式异常，请检查网络或稍后重试'); }
  }
  async function authorized(source, path, token, method = 'GET', body, signingIn = false) {
    const access = typeof token === 'string' ? token : token?.access;
    if (!validToken(access)) requireLogin();
    const chapterRequest = path.startsWith('/api/v1/chapters/');
    const request = async bearer => {
      if (chapterRequest) {
        await waitForChapter(source);
        if (source.store.get('session') !== token) requireLogin();
      }
      return source.http.request({
        url: home + path, method,
        ...(body !== undefined ? { json: body } : {}),
        headers: { Authorization: 'Bearer ' + bearer,
          ...(method === 'GET' && path.startsWith('/api/v1/bookshelf') ? { 'Cache-Control': 'no-cache' } : {})
        }, followRedirects: false
      });
    };
    let r = method === 'GET' ? await readWithRetry(() => {
      if (!signingIn && source.store.get('session') !== token) requireLogin();
      return request(access);
    }) : await request(access);
    if (r.status === 401) {
      await renew(source, token, access, signingIn);
      if (!signingIn && source.store.get('session') !== token) requireLogin();
      if (method !== 'GET') fail('登录已续期，请重新确认书架操作');
      r = await request(token.access);
    }
    if (r.status === 401) requireLogin();
    if (!signingIn && source.store.get('session') !== token) requireLogin();
    if (chapterRequest) checkChapterLimit(r);
    if (r.status === 403 && chapterRequest) readerBlocked(r);
    if (r.status === 403) throw Park.error('BLOCKED', '原站拒绝访问', { status: 403 });
    source.http.ensureOk(r);
    if (method !== 'GET' && !r.body?.trim()) return;
    const response = decode(r.body);
    if (chapterRequest) return chapterData(response, r);
    if (path.startsWith('/api/v1/bookshelf') &&
        (response.error || (response.code != null && ![0, 200, 201, 204].includes(Number(response.code)))))
      fail('原站未接受请求，请检查账号状态');
    return response.data;
  }
  // 仅用于存在公开版本的目录和章节。
  async function optionalAccountData(source, path, token) {
    try { return await authorized(source, path, token); }
    catch (e) {
      if (['LOGIN_REQUIRED', 'BLOCKED', 'NETWORK', 'HTTP', 'PARSE'].includes(e.code) || e instanceof SyntaxError) return null;
      throw e;
    }
  }
  async function profile(source, token, signingIn = false) {
    const user = await authorized(source, '/api/v1/users/me', token, 'GET', undefined, signingIn);
    if (!user || !(user.id || user.user_no || user.username)) throw Park.error('LOGIN_REQUIRED', '无法确认账号');
    return { loggedIn: true, configured: true, name: String(user.nickname || user.username || '爱丽丝书屋用户') };
  }

  // 仅解析 Next.js 返回的数据。长文本按 UTF-8 字节长度编码，后面可能紧跟另一条记录。
  function payload(html, field) {
    let stream = '';
    const pattern = /self\.__next_f\.push\((\[1,.*?\])\)<\/script>/g;
    let match;
    while ((match = pattern.exec(html))) stream += JSON.parse(match[1])[1];
    const texts = Object.create(null);
    let pos = 0, result;
    while (pos < stream.length) {
      const header = /^([a-f0-9]+):T([a-f0-9]+),/i.exec(stream.slice(pos, pos + 40));
      if (header) {
        pos += header[0].length;
        const start = pos;
        let left = parseInt(header[2], 16);
        while (left > 0 && pos < stream.length) {
          const c = stream.codePointAt(pos);
          pos += c > 65535 ? 2 : 1;
          left -= c < 128 ? 1 : c < 2048 ? 2 : c < 65536 ? 3 : 4;
        }
        if (left) fail('页面数据不完整');
        texts[header[1]] = stream.slice(start, pos);
        continue;
      }
      const end = stream.indexOf('\n', pos);
      const line = stream.slice(pos, end < 0 ? stream.length : end);
      pos = end < 0 ? stream.length : end + 1;
      if (!line.includes('"' + field + '":')) continue;
      const row = JSON.parse(line.slice(line.indexOf(':') + 1));
      const props = (Array.isArray(row[0]) ? row[0] : row)[3];
      if (props?.[field]) result = props;
      else if (props?.initial?.[field]) result = props.initial;
    }
    if (!result) fail('页面缺少数据，请检查站点访问状态或更新插件');
    return { result, resolve: v => typeof v !== 'string' || v === '$undefined' ? '' :
      /^\$[a-f0-9]+$/i.test(v) ? texts[v.slice(1)] || '' : v.replace(/^\$\$/, '$') };
  }
  // 正文与简介可能混用纯文本、HTML 和转义后的换行标签。
  function readingText(text) {
    if (!/[<&\r\u2028\u2029\u200b\ufeff\u2060\u2063\u00ad]/.test(text)) return text.trim();
    let value = text;
    for (let i = 0; i < 2 && value.includes('&'); i++) {
      value = Park.html.unescape(value);
    }
    return value
      .replace(/\r\n?|[\u2028\u2029]/g, '\n')
      .replace(/[\u200b\ufeff\u2060\u2063\u00ad]/g, '')
      .replace(/&(?:ensp|emsp|thinsp);/gi, ' ')
      .replace(/<ruby\b[^>]*>([\s\S]*?)<\/ruby>/gi, (_, text) => text.replace(/<(rt|rp)\b[^>]*>[\s\S]*?<\/\1>/gi, ''))
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/\\?<\/?(?:br|p|div|hr|li|h[1-6]|blockquote|section|article)(?:\s[^<>]*?)?\/?>/gi, '\n')
      .replace(/\\?<\/?(?:span|a|strong|em|b|i|u|font|small|img|sup|sub)(?:\s[^<>]*?)?\/?>/gi, '')
      .trim();
  }
  function item(b, resolve) {
    const author = resolve(b.author_name) || resolve(b.original_author) ||
      resolve(b.author?.pen_name) || resolve(b.author);
    const raw = resolve(b.cover_url);
    const cover = raw.startsWith('/api/v1/media/') ? home + raw :
      /^https:\/\//i.test(raw) ? Park.url.parse(raw)?.href || '' : '';
    const chapterCount = Number(b.total_chapters ?? b.chapter_count);
    return { id: number(b.book_no), title: resolve(b.title), language: 'zh', mediaKind: 'novel',
      authors: author ? [author] : [], subtitle: readingText(resolve(b.summary) || resolve(b.synopsis) || ''),
      category: resolve(b.category_name) || resolve(b.category?.name), tags: Array.isArray(b.tags) ? b.tags.map(t => typeof t === "string" ? t : t?.name).filter(t => typeof t === 'string') : [],
      ...(Number.isSafeInteger(chapterCount) && chapterCount > 0 ? { chapterCount } : {}),
      uploaded: resolve(b.updated_at), cover };
  }
  const shelfSorts = [
    { value: 'added', label: '最近收藏' }, { value: 'read', label: '最近阅读' },
    { value: 'latest', label: '最近更新' }, { value: 'words', label: '字数最多' }
  ];
  async function shelfGroups(source, token) {
    const groups = await authorized(source, '/api/v1/bookshelf/groups', token);
    if (!Array.isArray(groups) || groups.some(g => !Number.isSafeInteger(g?.id) ||
        g.id < 1 || typeof g.name !== 'string' || !g.name.trim())) fail('书架分组数据异常');
    return groups;
  }
  async function bookshelf(source, req) {
    const page = Number(number(req.page || 1));
    const path = '/api/v1/bookshelf';
    const token = source.store.get('session', '');
    const sort = req.options?.sort || 'added';
    if (!shelfSorts.some(v => v.value === sort)) throw Park.error('CONFIG', '无效的书架排序');
    // 原站省略 sort 时按最近阅读排序，必须在分页前指定收藏顺序。
    const group = req.options?.group;
    const keyword = String(req.options?.keyword || '').trim();
    const query = '?page=' + page + '&page_size=20' + (sort === 'read' ? '' : '&sort=' + sort) +
      (group ? '&group_id=' + number(group) : '') + (keyword ? '&q=' + encodeURIComponent(keyword) : '');
    const data = await authorized(source, path + query, token);
    const pagination = data?.pagination;
    if (Number(pagination?.current_page) !== page || !(Number(pagination.total_pages) >= 0))
      fail('书架分页异常');
    const rows = data.items ?? (Number(pagination.total_count) === 0 ? [] : null);
    if (!Array.isArray(rows)) fail('书架格式异常');
    const items = [];
    for (const row of rows) {
      if (row.book_state === 'deleted') continue;
      if (!row.book_no || !row.book_title) fail('书架缺少作品信息');
      const progress = row.reading_progress;
      const last = Date.parse(row.last_read_at || progress?.updated_at || '');
      const latest = Date.parse(row.last_chapter_at || '');
      const notice = !progress && !row.last_read_at ? '未读' :
        (Number.isFinite(last) && latest > last ? '有更新' : '');
      const chapter = progress?.chapter_display_title || progress?.chapter_title;
      items.push({
        id: number(row.book_no), title: row.book_title, language: 'zh', mediaKind: 'novel',
        authors: row.book_author ? [row.book_author] : [], cover: media(row.book_cover_url),
        subtitle: [notice, chapter && '上次读到：' + chapter].filter(Boolean).join(' · '), category: '', tags: [],
        uploaded: (sort === 'added' ? row.added_at : sort === 'latest' ? row.last_chapter_at :
          row.last_read_at || progress?.updated_at) || ''
      });
    }
    return { items, page, hasNext: page < pagination.total_pages };
  }
  async function interaction(value, action = {}) {
    const id = number(value);
    const token = this.store.get('session', '');
    if (!token) throw Park.error('LOGIN_REQUIRED', '请登录后使用原站书架');
    const write = action.type !== undefined || action.value !== undefined;
    if (write && (action.type !== 'favorite' || typeof action.value !== 'boolean'))
      throw Park.error('CONFIG', '仅支持加入或移出原站书架');

    // 网站书架使用内部书籍 ID，不能把公开书号直接用于写入。
    const internal = await internalId(this, id);
    const path = '/api/v1/bookshelf/books/' + internal;
    // 用书架成员查询确认实际归属，不能只看详情页的 in_bookshelf 标记。
    const read = async () => {
      const entries = await authorized(this, '/api/v1/bookshelf/contains?book_ids=' + internal, token);
      if (entries === null) return null;
      if (!Array.isArray(entries) || entries.some(e => String(e?.book_id) !== internal))
        fail('无法确认原站书架中的作品编号');
      if (entries.length > 1) fail('原站返回重复书架记录，请刷新');
      return entries[0] || null;
    };
    let current = await read();
    const folder = action.value && action.folder ? number(action.folder) : '';
    const move = current && folder && String(current.group_id) !== folder;
    if (write && (Boolean(current) !== action.value || move)) {
      let body;
      if (action.value) {
        const groups = await shelfGroups(this, token);
        const name = String(this.config?.shelfGroup || '').trim();
        const matches = groups.filter(g => folder ? String(g.id) === folder : name ? g.name.trim() === name : g.is_default === true);
        if (matches.length !== 1) fail('无法确定收藏分组，请检查站点设置中的分组名称');
        const group = matches[0];
        body = move ? { group_id: group.id, book_ids: [Number(internal)] } :
          { group_id: group.id, notify: false };
      }
      if (this.store.get('session', '') !== token) throw Park.error('LOGIN_REQUIRED', '登录状态已变化，请重试');
      // 网络中断时写入可能已生效。只重查状态，不重复提交写操作。
      let writeError;
      try {
        if (move) await authorized(this, '/api/v1/bookshelf/books', token, 'PATCH', body);
        else await authorized(this, path, token, action.value ? 'POST' : 'DELETE', body);
      } catch (error) {
        if (error.code !== 'NETWORK' && error.status !== (action.value ? 409 : 404)) throw error;
        writeError = error;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        if (this.store.get('session', '') !== token) throw Park.error('LOGIN_REQUIRED', '登录状态已变化，请重试');
        current = await read();
        if (Boolean(current) === action.value && (!body || Number(current.group_id) === body.group_id)) break;
        if (attempt === 1) {
          if (writeError) throw writeError;
          fail('书架未确认变更，请在原站核对账号和分组');
        }
      }
    }
    return [{ type: 'favorite', value: Boolean(current), canUnset: true,
      ...(current?.group_id ? { folder: String(current.group_id) } : {}) }];
  }

  function select(key, label, choices, initial = '') {
    return { key, label, type: 'select', default: initial,
      values: Object.entries(choices).map(([value, label]) => ({ value, label })) };
  }
  const browseFilters = [
    { key: 'category', label: '分类', type: 'select', default: '', dynamic: true, values: [] },
    select('status', '连载状态', { '': '全部', published: '连载中', completed: '已完结' }),
    select('original', '来源', { '': '全部', '1': '仅原创' }),
    select('sort', '排序', { relevance: '综合排序', popular: '最多阅读', favorites: '最多收藏',
      words: '字数最多', latest: '最近更新', newest: '最新上架' }, 'relevance')
  ];
  const searchFilters = [
    select('scope', '搜索范围', { '': '全部', title: '书名', author: '作者',
      tag: '标签 · 全部匹配', tag_any: '标签 · 任意匹配' }), ...browseFilters
  ];
  let categoryOptions, categoryExpiry = 0;
  async function filterOptions({ filter, feed }) {
    if (feed === 'bookshelf' && filter === 'group') {
      const groups = await shelfGroups(this, this.store.get('session', ''));
      return [{ value: '', label: '全部分组' },
        ...groups.map(g => ({ value: String(g.id), label: g.name }))];
    }
    if (filter !== 'category') return [];
    if (Date.now() < categoryExpiry) return categoryOptions;
    const { result } = payload(await get(this, '/search'), 'results');
    const categories = result.categories?.filter(c => c.is_active !== false && c.name);
    if (!categories?.length) fail('未找到原站分类');
    categoryOptions = [{ value: '', label: '全部分类' },
      ...categories.map(c => ({ value: number(c.id), label: c.name }))];
    categoryExpiry = Date.now() + 120000;
    return categoryOptions;
  }
  function searchQuery(word, filters = {}) {
    const parts = [];
    const add = (k, v) => parts.push(k + '=' + encodeURIComponent(v));
    let scope = filters.scope || '';
    const author = /^author-id:([1-9]\d*)$/.exec(word);
    if (author) {
      add('author', number(author[1]));
      word = '';
      scope = '';
    } else if (word.startsWith('author:')) {
      scope = 'author';
      word = word.slice(7).trim();
    } else if (word.startsWith('tag:')) {
      const names = word.slice(4).split(/\s+tag:/);
      if (names.length === 1 && !scope) {
        add('tag', names[0]);
        word = '';
      } else {
        word = names.join(' ');
        scope = scope === 'tag_any' ? 'tag_any' : 'tag';
      }
    }
    if (scope === 'tag' || scope === 'tag_any') {
      const tags = [...new Set(word.split(/[\s,，、;；#＃]+/).filter(Boolean))];
      if (!tags.length || tags.length > 8) throw Park.error('CONFIG', '请输入 1 至 8 个标签，用空格分隔');
      word = tags.join(' ');
    }
    if (word) add('q', word);
    for (const option of searchFilters) {
      const v = option.key === 'scope' ? scope : filters[option.key];
      if (!v || (option.key === 'sort' && v === 'relevance')) continue;
      if (option.dynamic) number(v);
      else if (!option.values.some(c => c.value === v)) throw Park.error('CONFIG', '无效搜索条件');
      add(option.key, v);
    }
    return parts.join('&') || 'sort=relevance';
  }

  function dateOnly(value) {
    return /^\d{4}-\d{2}-\d{2}/.exec(String(value || ''))?.[0] || '';
  }
  function chapterName(c) {
    const clean = value => typeof value === 'string' && value !== '$undefined' ? value.trim() : '';
    const display = clean(c.display_title), raw = clean(c.title);
    const ordinal = /^(?:第\s*)?[\d零〇一二三四五六七八九十百千万两]+\s*[章回话节集篇部卷]?$/;
    if (display && ordinal.test(display) && raw && !ordinal.test(raw)) {
      return /^(?:第\s*)?[\d零〇一二三四五六七八九十百千万两]+\s*[章回话节集篇部卷]/.test(raw)
        ? raw : display + ' ' + raw;
    }
    return display || raw || String(c.display_number || c.chapter_number || '未命名章节');
  }
  function bookSummary(book, chapters, summary, latest) {
    const stats = [];
    for (const [key, label] of [['total_words', '字'], ['views_count', '阅读'], ['favorites_count', '收藏']]) {
      if (Number.isFinite(book[key])) stats.push(book[key] + ' ' + label);
    }
    const last = chapters[chapters.length - 1];
    const updated = dateOnly(latest?.updated_at), published = dateOnly(latest?.published_at);
    const date = updated ? '本章更新于 ' + updated : published ? '本章发布于 ' + published : '';
    return [stats.join(' · '), last && '最新章节：' + last.title, date, summary].filter(Boolean).join('\n');
  }
  function remember(id, book, tags) {
    if (bookIds.size >= 64 && !bookIds.has(id)) {
      const oldest = bookIds.keys().next().value;
      bookIds.delete(oldest);
      bookTags.delete(oldest);
    }
    bookIds.set(id, number(book.id));
    bookTags.set(id, tags);
  }
  async function internalId(source, id) {
    if (!bookIds.has(id)) {
      const { result, resolve } = payload(await get(source, '/books/' + id), 'initialBook');
      const info = item(result.initialBook, resolve);
      if (info.id !== id) fail('作品编号不匹配');
      remember(id, result.initialBook, info.tags);
    }
    return bookIds.get(id);
  }
  const bookTags = new Map();

  // 同筛选的首页共用一次抽取。翻页不延长首页有效期。
  const draws = new Map();
  async function randomBooks(source, req) {
    const page = Number(number(req.page || 1));
    const query = searchQuery('', { ...req.options, sort: 'latest' });
    const now = Date.now();
    const previous = draws.get(query);
    for (const [key, entry] of draws) if (entry.expires <= now) draws.delete(key);
    if (page > 1) {
      const cursor = req.cursor || (await previous?.first)?.cursor;
      if (!cursor) return { items: [], page, hasNext: false };
      return drawPage(source, query, page, cursor);
    }
    const cached = draws.get(query);
    if (cached) return cached.first;

    if (draws.size >= 4) draws.delete(draws.keys().next().value);
    const entry = { expires: Infinity };
    draws.set(query, entry);
    try {
      entry.first = drawPage(source, query, 1, null, previous?.start);
      const result = await entry.first;
      entry.start = Number(result.cursor?.split(':')[0]);
      entry.expires = Date.now() + 300000;
      return result;
    } catch (error) {
      if (draws.get(query) === entry) draws.delete(query);
      throw error;
    }
  }
  // 只使用页面实际给出的缩略图，按媒体编号匹配，不用相邻推荐书的图片补空。
  function randomThumbnails(html, items) {
    const thumbnails = new Map();
    const img = /<img\b[^>]*?\ssrc="(https:\/\/[^/"\s]+\/api\/v1\/media\/t\/\d+\/([a-z0-9_-]+)(?:\?[^"]*)?)"/gi;
    let match;
    while ((match = img.exec(html))) {
      const url = Park.url.parse(Park.html.unescape(match[1]));
      if (url) thumbnails.set(match[2], url.href);
    }
    for (const entry of items) {
      const key = /\/api\/v1\/media\/([a-z0-9_-]+)(?:\?|$)/i.exec(entry.cover)?.[1];
      if (key && thumbnails.has(key)) entry.cover = thumbnails.get(key);
    }
  }
  function coverRatio(page) {
    return page.items.filter(item => item.cover).length / Math.max(1, page.items.length);
  }
  async function drawPage(source, query, page, cursor, previousStart) {
    const load = index => searchPage(source, index, query, { thumbnails: true });
    let start, total, first, last = '', prior = '';
    if (page === 1) {
      first = await load(1);
      total = first.total;
      if (!total) return { items: [], page, hasNext: false };
      start = 1 + Math.floor(Math.random() * total);
      if (start === previousStart) start = start % total + 1;
    } else {
      const parts = String(cursor || '').split(':');
      start = Number(number(parts[0]));
      total = Number(number(parts[1]));
      if (start > total) fail('随机页码无效');
      if (Number(parts[2]) === page - 1) {
        last = parts[3] || '';
        prior = parts[4] || '';
      }
    }
    const index = (start + page - 2) % total + 1;
    let result = index === 1 && first ? first : await load(index);
    // 原站旧书有时整页没有封面。仅首屏低于半数时额外抽一次，后续从实际选中的页码继续。
    if (page === 1 && total > (previousStart ? 2 : 1) && coverRatio(result) < 0.5) {
      const pool = Math.ceil(total / 2);
      let other = 1 + Math.floor(Math.random() * pool);
      if (other === start) other = other % total + 1;
      if (other === previousStart && total > 2) {
        other = other % total + 1;
        if (other === start) other = other % total + 1;
      }
      try {
        const candidate = other === 1 ? first : await load(other);
        if (coverRatio(candidate) > coverRatio(result)) {
          start = other;
          result = candidate;
        }
      } catch (e) {
        if (!['NETWORK', 'TIMEOUT', 'HTTP', 'NOT_FOUND', 'PARSE'].includes(e.code)) throw e;
      }
    }
    // 仅在请求下一页时使用前两页的书号。预加载和重试不会改变其他页的去重结果。
    const seen = new Set([last, prior].flatMap(ids => ids ? ids.split(',').slice(0, 30) : []));
    const items = result.items.filter(book => {
      if (seen.has(book.id)) return false;
      seen.add(book.id);
      return true;
    });
    const ids = items.slice(0, 30).map(book => book.id).join(',');
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    const hasNext = page < Math.min(total, result.total);
    return { items, page, hasNext, cursor: hasNext ? [start, total, page, ids, last].join(':') : null };
  }

  // 安卓 0.18.0 的关联行只显示 title。只为详情中的按钮生成副本，搜索缓存和作品名保持原样。
  function relatedRows(entries, offset = 0) {
    return entries.map((entry, index) => {
      const order = String(offset + index + 1).padStart(2, '0');
      const title = entry.title.replace(/\s+/g, ' ').trim();
      return { ...entry, title: order + '\u2002·\u2002' + title };
    });
  }

  async function related(value, req = {}) {
    const id = number(value), page = Number(number(req.page || 1));
    const internal = await internalId(this, id);
    const cursor = req.cursor ? number(req.cursor) : '';
    if (page > 1 && !cursor) return { items: [], page, hasNext: false };
    const path = '/api/v1/books/' + internal + '/related' +
      (cursor ? '?part=similar&cursor=' + cursor : '');
    const data = decode(await get(this, path)).data;
    if (!Array.isArray(data?.similar)) fail('相关推荐格式异常');
    const seen = new Set([id]), items = [];
    for (const b of data.similar) {
      if (!b.book_no || !b.title || seen.has(String(b.book_no))) continue;
      seen.add(String(b.book_no));
      items.push(item(b, v => typeof v === 'string' ? v : ''));
    }
    const tags = new Set(bookTags.get(id) || []);
    const score = b => b.tags.filter(t => tags.has(t)).length;
    if (tags.size) items.sort((a, b) => score(b) - score(a));
    const hasNext = items.length > 0 && data.similar_more === true && Number(data.similar_next) > Number(cursor);
    return { items: relatedRows(items, Number(cursor)), page, hasNext,
      cursor: hasNext ? number(data.similar_next) : null };
  }

  const authorCache = new Map();
  async function authorSection(source, book, info, tags) {
    const name = info.authors[0];
    if (!name) return [];
    const exact = /^[1-9]\d*$/.test(String(book.author_id));
    const keyword = exact ? 'author-id:' + book.author_id : 'author:' + name;
    tags.unshift({ namespace: 'artist', label: '作者作品', tags: [{ name, keyword }] });
    try {
      if (source.config?.authorPreview === false) return [];
      const now = Date.now();
      for (const [key, entry] of authorCache) if (entry.expires <= now) authorCache.delete(key);
      let result = authorCache.get(keyword);
      if (!result) {
        const page = await searchPage(source, 1, searchQuery(keyword), { name: exact ? '' : name });
        result = { items: page.items, expires: Date.now() + 120000 };
        if (authorCache.size >= 6) authorCache.delete(authorCache.keys().next().value);
        authorCache.set(keyword, result);
      }
      const items = result.items.filter(b => b.id !== info.id).slice(0, 6);
      const label = exact ? '作者其他作品' : '同署名作品';
      return items.length ? [{ title: label + '  ·  ' + items.length + ' 本', items: relatedRows(items) }] : [];
    } catch (error) {
      // 作者搜索不可用时仍可打开目录，通过作者标签重试。
      if (error.code === 'CANCELLED') throw error;
      return [];
    }
  }

  async function list(source, req, query) {
    const { total, ...result } = await searchPage(source, Number(number(req.page || 1)), query);
    return result;
  }
  async function searchPage(source, page, query, { name, thumbnails = false } = {}) {
    const path = '/search?' + query + '&page=' + page;
    const preview = name !== undefined;
    const html = preview ? source.http.ensureOk(await source.http.get(home + path, { timeout: 1800 })).body : await get(source, path);
    const { result, resolve } = payload(html, 'results');
    const r = result.results;
    if (Number(r.page) !== page || !Array.isArray(r.data)) fail('搜索分页异常');
    const items = [];
    for (const book of r.data) {
      const entry = item(book, resolve);
      if (name && !entry.authors.includes(name)) continue;
      items.push(entry);
      // 缓存多留一本，打开同作者的其他作品时仍可排除当前书。
      if (preview && items.length === 7) break;
    }
    if (thumbnails) randomThumbnails(html, items);
    return { items, page, total: Math.min(r.max_page || r.total_pages, r.total_pages), hasNext: page < r.total_pages };
  }
  // 原站作品榜使用运营区块编号，书籍详情仍使用公开书号。
  const periods = { day: '日榜', week: '周榜', month: '月榜', total: '总榜' };
  const boards = [
    ['rising', '飙升榜', 20], ['hot', '热度榜', 18], ['serial', '连载榜', 25],
    ['newbooks', '新书榜', 19], ['favorites', '收藏榜', 21], ['words', '字数榜', 22]
  ].map(([key, label, block]) => {
    const values = Object.keys(periods).slice(0, block === 22 ? 0 : block === 21 ? 4 : 3)
      .map(value => ({ value, label: periods[value] }));
    return { key, label, block, options: values.length ? [{
      key: 'period', type: 'select', label: '周期', default: block === 21 ? 'total' : 'week', values
    }] : [] };
  });

  async function boardPage(source, key, req) {
    const board = boards.find(b => b.key === key);
    if (!board) throw Park.error('CONFIG', '未知榜单');
    const page = Number(number(req.page || 1)), option = board.options[0];
    const period = req.options?.period || option?.default || '';
    if (period && !option?.values.some(v => v.value === period)) throw Park.error('CONFIG', '无效周期');
    const path = '/api/v1/operations/blocks/' + board.block + '/books?page=' + page +
      '&page_size=12' + (period ? '&period=' + period : '');
    const data = decode(await get(source, path)).data;
    if (!Array.isArray(data?.books) || data.page !== page || (data.period || '') !== period) fail('榜单数据异常');
    const items = data.books.map((b, i) => {
      const rank = (page - 1) * data.page_size + i + 1;
      return { ...item(b, v => typeof v === 'string' ? v : ''), rank, badge: '第' + rank + '名' };
    });
    return { items, page, hasNext: page < data.total_pages };
  }

  function media(path) {
    if (typeof path !== 'string') return '';
    if (path.startsWith('/api/v1/media/')) return home + path;
    return path.startsWith(home + '/') ? path : '';
  }
  function commentItem(c, parentId) {
    const body = Park.comments.text(String(c.content || '').trim());
    for (const image of c.images || []) {
      const url = media(typeof image === 'string' ? image : image.url || image.image_url);
      if (url) body.push({ type: 'image', url });
    }
    if (!body.length) return null;
    const author = { name: c.user?.nickname || '' };
    const avatar = !c.is_anonymous && media(c.user?.avatar_url);
    if (avatar) author.avatar = avatar;
    return { id: number(c.comment_no), author, body, date: c.created_at,
      likes: c.like_count, ...(parentId ? { parentId } :
        { replyCount: c.reply_count, repliesAvailable: c.reply_count > 0 }) };
  }
  async function comments(value, req = {}) {
    const id = number(value), page = Number(number(req.page || 1));
    const parent = req.parentId ? number(req.parentId) : '';
    const target = await internalId(this, id);
    const path = parent ? '/' + parent + '/replies?' : '?target_type=book&target_id=' + target + '&';
    const data = decode(await get(this, '/api/v1/comments' + path + 'page=' + page + '&page_size=20')).data;
    if (data?.comments_closed) throw Park.error('UNSUPPORTED', '原站已关闭评论');
    if (data?.page !== page || !Array.isArray(data.comments)) fail('评论数据异常');
    const items = [], seen = new Set();
    for (const c of data.comments) {
      if (c.target_type !== 'book' || String(c.target_id) !== target ||
          (parent && String(c.root_no) !== parent)) fail('评论与作品或楼层不匹配');
      const entry = commentItem(c, parent);
      if (entry && !seen.has(entry.id)) { seen.add(entry.id); items.push(entry); }
    }
    return { items, page, total: data.total, hasNext: items.length > 0 &&
      page < data.total_pages && data.has_more !== false };
  }

  // 短间隔只用于调度本次运行中的章节。原站限流单独保存，不能靠换书或重启缩短。
  const chapterGap = 10000;
  let nextChapterStart = 0;
  let chapterQueue = Promise.resolve();
  const pendingChapters = new Map();
  const recentText = new Map();
  let possiblePrefetch;
  function resetChapterMemory() {
    recentText.clear();
    possiblePrefetch = undefined;
    lastReadFailure = undefined;
  }
  function activePause(source) {
    const pause = source.store.get('chapterPause');
    if (!pause) return null;
    if (Number.isSafeInteger(pause.until) && pause.until <= 8640000000000000 && pause.until > Date.now()) return pause;
    source.store.set('chapterPause', null);
    return null;
  }
  function retryTime(until) {
    const date = new Date(Math.ceil(until / 1000) * 1000);
    const pad = n => String(n).padStart(2, '0');
    const offset = -date.getTimezoneOffset();
    const zone = (offset < 0 ? '-' : '+') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60);
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
      pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) + '（UTC' + zone + '）';
  }
  function pauseChapters(response) {
    const now = Date.now();
    const header = Object.entries(response?.headers || {}).find(([key]) => key.toLowerCase() === 'retry-after');
    const value = String(header?.[1] || '').trim();
    const until = /^\d+$/.test(value) ? now + Number(value) * 1000 :
      /[a-z]{3}/i.test(value) ? Date.parse(value) : NaN;
    const fromSite = Number.isSafeInteger(until) && until > now && until <= 8640000000000000;
    throw Park.error('BLOCKED', '原站请求过多，请稍后重试', {
      status: response?.status, siteCode: 'RATE_LIMIT',
      pause: { until: fromSite ? until : now + 60000, fromSite, http429: response?.status === 429 }
    });
  }
  function checkChapterLimit(response) {
    if (response.status === 429) pauseChapters(response);
  }
  async function waitForChapter(source) {
    if (activePause(source)) throw Park.error('BLOCKED', '本站章节请求已暂停');
    const wait = Math.min(nextChapterStart - Date.now(), chapterGap);
    if (wait > 0) await Park.utils.sleep(wait);
    if (activePause(source)) throw Park.error('BLOCKED', '本站章节请求已暂停');
    nextChapterStart = Date.now() + chapterGap;
  }

  // 阅读器不会直接显示插件错误消息。在当前运行时短暂保留一次失败的类型，不保存响应或凭据。
  let lastReadFailure;
  function readError(error, trace) {
    const status = Number(error?.status || trace.status);
    const http = Number.isInteger(status) && status >= 300 && status < 600 ? status : 0;
    const code = ['BLOCKED', 'HTTP', 'LOGIN_REQUIRED', 'NOT_FOUND', 'PARSE', 'TIMEOUT', 'NETWORK',
      'LIMIT', 'CLOUDFLARE', 'CONFIRM_REQUIRED', 'VERIFICATION_REQUIRED', 'CONFIG', 'UNSUPPORTED'].includes(error?.code)
      ? error.code : 'UNKNOWN';
    const reason = error?.siteCode === 'BOOK_SOURCE_BLOCKED' ? '原站限制书源 (BOOK_SOURCE_BLOCKED)' :
      http === 429 || error?.siteCode === 'RATE_LIMIT' ? '请求过多' : code === 'HTTP' && http ? '' : code;
    trace.label = [trace.stage, reason, http ? 'HTTP ' + http : '', trace.page].filter(Boolean).join(' · ');
    if (code !== 'HTTP') return error;
    // 0.18.0 只识别少数 HTTP 状态，其余状态需转换为相应的站点错误。
    const kind = http === 408 || http === 504 ? 'TIMEOUT' :
      http === 429 || http === 451 ? 'BLOCKED' :
      !http || http >= 500 ? 'NETWORK' : '';
    return kind ? Park.error(kind, '章节请求失败', { status: http }) : error;
  }
  function readingNotice(source, id, chapters) {
    const failure = lastReadFailure;
    const matches = failure?.id === id && Date.now() < failure.until && chapters.some(c => c.id === failure.cid);
    const heading = matches ? '最近章节请求失败 · ' + failure.label + '\n' : '';
    const pause = activePause(source);
    if (pause) {
      const title = matches && failure.limited ? heading :
        '本站章节请求已暂停' + (pause.http429 ? ' · HTTP 429' : ' · 请求过多') + '\n';
      return title + (pause.fromSite ? '按原站要求，预计可重试时间为 ' : '原站未指定时长，插件暂停至 ') +
        retryTime(pause.until) + '。\n已缓存的章节仍可读。到期不会自动重试。\n\n';
    }
    if (!matches) return '';
    if (failure.limited) return heading + '插件等待时间已结束，原站可能仍在限流。请勿连续重试。\n\n';
    if (failure.loading) return heading + '客户端交回的网页还没有完整正文。本次未补发章节接口请求。\n\n';
    return heading + '可在「更多 → 在浏览器中打开」前往原站选择章节。\n\n';
  }
  function readerBlocked(response, code) {
    if (response?.status === 403 && typeof response.body === 'string' && response.body.length < 4096) {
      try { code = JSON.parse(response.body).code; } catch (_) { /* 原站也可能返回 HTML 错误页 */ }
    }
    throw Park.error('BLOCKED', '原站限制书源读取正文，请用浏览器打开原站阅读', {
      status: response?.status, siteCode: code === 'BOOK_SOURCE_BLOCKED' ? code : undefined
    });
  }
  function chapterData(reply, response) {
    if (Number(reply?.code) === 429) pauseChapters(response);
    if (reply?.code === 'BOOK_SOURCE_BLOCKED' || reply?.error === '请使用浏览器访问本站阅读')
      readerBlocked(null, reply.code);
    if (reply?.error || (reply?.code != null && ![0, 200].includes(Number(reply.code))))
      fail('原站未能提供本章正文');
    return reply?.data;
  }
  // 浏览器由宿主管理站点 Cookie，不转发插件的令牌。
  async function browserRead(source, path, document, trace) {
    trace.stage = document ? '阅读网页' : '章节接口';
    trace.status = 0;
    const url = home + path;
    const response = await source.http.get(url, {
      mode: 'browser', origin: home, timeout: document ? 25000 : 18000,
      ...(document ? { document: true } : { headers: { Accept: 'application/json' } })
    });
    trace.status = response.status;
    checkChapterLimit(response);
    if (response.status === 403 || response.status === 451) readerBlocked(response);
    const target = Park.url.site(source, response.url || url);
    if (!target || target.origin !== home) throw Park.error('BLOCKED', '阅读页跳转到其他站点');
    if (response.status === 401 || /^\/(?:login|signin|auth)(?:\/|$)/.test(target.pathname))
      throw Park.error('LOGIN_REQUIRED', '原站要求登录后阅读');
    if (target.pathname.replace(/\/$/, '') !== path) fail('原站未返回所选章节');
    return source.http.ensureOk(response);
  }

  function chapterText(title, content) {
    if (typeof content !== 'string') fail('正文格式异常');
    const paragraphs = readingText(content).split('\n').map(p => p.trim()).filter(Boolean);
    if (/^打赏\s+评论$/.test(paragraphs[paragraphs.length - 1])) paragraphs.pop();
    if (!paragraphs.length || (paragraphs.length === 1 && loadingText.test(paragraphs[0]))) fail('正文为空或受限');
    return { title: typeof title === 'string' ? title : '', paragraphs };
  }

  // 目录接口按书籍 ID 查询，返回的行可能省略 book_id。只复用最近一次详情的少量公开核对字段。
  let recentCatalog;
  function verifiedFree(row) {
    return row?.is_free === true && row.can_read !== false && row.is_preview !== true && Number(row.word_count) > 0;
  }
  function rememberCatalog(id, rows) {
    const free = new Map(), following = new Map();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (i < 256 && i + 1 < rows.length) following.set(String(row.chapter_no), String(rows[i + 1].chapter_no));
      if (!verifiedFree(row)) continue;
      free.set(String(row.chapter_no), {
        title: row.title, display_title: row.display_title, word_count: row.word_count
      });
      if (free.size >= 256) break;
    }
    recentCatalog = { id, internal: bookIds.get(id), free, following, until: Date.now() + 120000 };
  }
  async function freeChapter(source, id, cid) {
    const internal = await internalId(source, id);
    if (recentCatalog?.id === id && recentCatalog.internal === internal && recentCatalog.until > Date.now()) {
      const cached = recentCatalog.free.get(cid);
      if (cached) return cached;
    }
    const url = home + '/api/v1/books/' + internal + '/chapters?page=1&page_size=100';
    const response = await source.http.get(url, { followRedirects: false });
    checkChapterLimit(response);
    if (response.url && response.url !== url) fail('目录地址与作品不匹配');
    const catalog = decode(source.http.ensureOk(response).body).data;
    const c = Array.isArray(catalog) && catalog.find(row => String(row.chapter_no) === cid);
    if (c && c.book_id != null && String(c.book_id) !== internal) fail('目录与作品不匹配');
    return verifiedFree(c) ? c : null;
  }
  const chapterContent = '[class*="ChapterContent_content__"]';
  const otherBodies = ['[class*="page_prose__"]', '[itemprop="articleBody"]',
    '#chapter-content', '.chapter-content', '#reader-content', '.reader-content'];
  // 0.18.0 只会在正文尚未命中且页面没有可见文字时继续等同一份文档。
  // 只声明段落就绪信号，不把加载动画当成验证层，也不执行确认动作。
  const readySelector = [chapterContent, ...otherBodies, 'main article']
    .map(selector => selector + ' p:not(:empty)').join(', ');
  const bodyMarker = /<article\b|chapter-content|reader-content|articleBody|ChapterContent_content__|page_prose__/i;
  const loadingMarker = /\bclass\s*=\s*["'][^"']*\breader-loading\b/i;
  const loadingText = /^(?:正在)?(?:加载|载入)(?:中)?[.。…]*$/;
  // 动态页面没有章节数据时，只接受明确的正文容器和经原站目录核实的完整免费章。
  async function renderedChapter(source, html, id, cid, trace) {
    const doc = Park.html.parse(html);
    // 连续阅读网页可能同时展示相邻章。只在同一个章节区域内配对标题与正文。
    const segments = doc.querySelectorAll('[class*="page_segment__"]');
    const regions = segments.length ? segments : [doc];
    const candidates = [];
    const hidden = '[hidden], [aria-hidden="true"], [data-preview], [inert], [aria-busy="true"], .reader-loading';
    for (const region of regions) {
      const content = region.querySelectorAll(chapterContent);
      const bodies = content.length ? content : region.querySelectorAll(otherBodies.join(', '));
      const nodes = bodies.length ? bodies : region.querySelectorAll('main article');
      if (nodes.length !== 1) continue;
      const node = nodes[0];
      if (node.closest(hidden) || node.querySelector(hidden + ', form')) continue;
      const head = region.querySelector('[class*="page_chapterHead__"]');
      const heading = head?.querySelector('h1,h2') || node.querySelector('h1,h2') ||
        region.querySelector(segments.length ? 'h1,h2' : 'main h1, main h2');
      const title = Park.html.text(heading);
      if (title && !heading.closest(hidden)) candidates.push({ node, title });
    }
    if (!candidates.length) return null;
    trace.stage = '目录核对';
    trace.status = 0;
    const c = await freeChapter(source, id, cid);
    if (!c) return null;
    const names = [c.title, c.display_title, chapterName(c)].filter(t => typeof t === 'string' && t.trim() && t !== '未命名章节')
      .map(t => t.replace(/\s+/g, ' ').trim());
    const matches = candidates.filter(entry => names.includes(entry.title));
    if (matches.length !== 1) return null;
    const { node, title } = matches[0];
    for (const el of node.querySelectorAll(
      'header, footer, h1, h2, nav, aside, button, script, style, [class*="page_authorNote__"], [class*="page_chapterActions__"]'
    )) el.remove();
    const count = Number(c.word_count);
    const text = Park.html.paragraphs(node).join('\n');
    if (!(count > 0) || Array.from(text.replace(/\s/g, '')).length !== count) return null;
    return chapterText(title, text);
  }

  async function pageChapter(source, response, id, cid, trace) {
    const html = response.body;
    trace.status = 0; // 文档请求已成功，后续解析失败不标记为 HTTP 错误。
    let page;
    try {
      page = payload(html, 'chapter');
    } catch (error) {
      if (error.code !== 'PARSE' && !(error instanceof SyntaxError)) throw error;
    }
    if (page) {
      const { result, resolve } = page;
      const c = result.chapter;
      if (number(result.book?.book_no) !== id || number(c.chapter_no) !== cid) fail('章节与作品不匹配');
      if (c.can_read === false || result.can_read === false || c.is_preview === true || result.is_preview === true)
        throw Park.error('BLOCKED', '请在原站确认本章阅读权限');
      if (c.can_read === true || result.can_read === true) {
        const text = (resolve(c.content) || resolve(result.content)).trim();
        if (text && !loadingMarker.test(text) && !loadingText.test(text)) {
          return chapterText(chapterName({ display_title: resolve(c.display_title), title: resolve(c.title) }), text);
        }
      }
    }
    // 初始数据可能只有章节信息，而同一份网页已经渲染了正文。仍需通过免费目录核对。
    const markup = html.replace(/<(script|style|noscript|template|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    const visible = markup.replace(/<[^>]*>/g, ' ').trim();
    const hasBody = bodyMarker.test(markup);
    const loading = loadingMarker.test(markup) || loadingText.test(visible);
    if (/请使用浏览器访问本站|BOOK_SOURCE_BLOCKED|本章暂不可读|访问受限/.test(visible)) readerBlocked();
    if (/请先?登录后阅读/.test(visible)) throw Park.error('LOGIN_REQUIRED', '原站要求登录后阅读');
    if ((!hasBody || loading || /^(?:HTTP\s*)?429\b/i.test(visible)) &&
        /请求过多|请求过于频繁|操作过于频繁|too many requests/i.test(visible)) pauseChapters(response);
    if (hasBody && !loadingText.test(visible)) {
      const chapter = await renderedChapter(source, markup, id, cid, trace);
      if (chapter) return chapter;
    }
    trace.loading = loading || !visible;
    trace.page = trace.loading ? (visible ? '网页仍显示加载提示' : '网页仍为空白') :
      hasBody ? '网页正文未通过核对' : '网页无正文区';
    return null;
  }

  async function readChapter(source, id, cid, trace) {
    const path = '/api/v1/chapters/' + cid;
    const session = source.store.get('session', '');
    // 原站阅读网页会自行加载章节。WebView 交付的快照仍可能是加载页，
    // 两条路径互斥，避免此时由插件再请求一次同章数据。
    if (source.config?.chapterMode !== 'api') {
      const response = await browserRead(source, '/read/' + cid, true, trace);
      const chapter = await pageChapter(source, response, id, cid, trace);
      if (source.store.get('session', '') !== session) requireLogin();
      if (!chapter) fail('网页没有返回可核实的完整章节');
      return chapter;
    }
    let data;
    try {
      // 手动选择章节接口时不导航到动态阅读页。
      const response = await browserRead(source, path, false, trace);
      data = chapterData(decode(response.body), response);
    } catch (error) {
      // 只在宿主不支持浏览器请求或原站明确要求登录时走原生读取。拒绝、限流、验证和取消直接结束。
      if (source.store.get('session', '') !== session) requireLogin();
      if (error.code !== 'UNSUPPORTED' && !(error.code === 'LOGIN_REQUIRED' && session)) throw error;
      trace.status = 0;
      trace.stage = session ? '账号接口' : '原生接口';
      if (session) data = await authorized(source, path, session);
      else {
        await waitForChapter(source);
        if (source.store.get('session', '') !== session) requireLogin();
        const response = await source.http.get(home + path, { followRedirects: false });
        trace.status = response.status;
        checkChapterLimit(response);
        if (response.status === 401) requireLogin();
        if (response.status === 403) readerBlocked(response);
        data = chapterData(decode(source.http.ensureOk(response).body), response);
      }
    }
    if (source.store.get('session', '') !== session) requireLogin();
    if (data?.can_read === false || data?.chapter?.can_read === false ||
        data?.is_preview === true || data?.chapter?.is_preview === true)
      throw Park.error(session ? 'BLOCKED' : 'LOGIN_REQUIRED', '请在原站确认本章阅读权限');
    const c = data?.chapter;
    const content = data?.content ?? c?.content;
    if (!c || (data.can_read !== true && c.can_read !== true) || typeof content !== 'string' || !content.trim())
      fail('原站没有返回可阅读的完整正文');
    trace.stage = '章节核对';
    trace.status = 0;
    if (number(c.chapter_no) !== cid) fail('章节编号不匹配');
    if (number(c.book_id) !== await internalId(source, id)) fail('章节与作品不匹配');
    if (source.store.get('session', '') !== session) requireLogin();
    return chapterText(chapterName(c), content);
  }

  // 0.18.0 的预读和手动翻章参数相同。只拦一次刚返回正文后、目录中紧邻的下一章。
  function returnChapter(id, next, chapter) {
    possiblePrefetch = next ? { id, cid: next, until: Date.now() + 2000 } : undefined;
    return { title: chapter.title, paragraphs: chapter.paragraphs.slice() };
  }
  async function loadChapter(source, id, cid, key, revision) {
    if (revision !== loginRevision) requireLogin();
    const now = Date.now();
    for (const [k, entry] of recentText) if (entry.until <= now) recentText.delete(k);
    const cached = recentText.get(key);
    const next = recentCatalog?.id === id ? recentCatalog.following.get(cid) : cached?.next;
    if (cached) {
      recentText.delete(key);
      recentText.set(key, cached);
      return returnChapter(id, next, cached.chapter);
    }
    // 本地拦下的请求不改写上次真实错误，也不重新计算等待时间。
    if (activePause(source)) throw Park.error('BLOCKED', '本站章节请求已暂停');
    if (source.config?.reducePrefetch !== false && possiblePrefetch?.id === id &&
        possiblePrefetch.cid === cid && now < possiblePrefetch.until) {
      possiblePrefetch = undefined;
      throw Park.error('BLOCKED', '已暂缓快速连续的下一章请求，请稍后再打开');
    }
    const session = source.store.get('session', '');
    await waitForChapter(source);
    if (revision !== loginRevision || source.store.get('session', '') !== session) requireLogin();
    const trace = { stage: '章节请求' };
    try {
      const chapter = await readChapter(source, id, cid, trace);
      if (revision !== loginRevision || source.store.get('session', '') !== session) requireLogin();
      if (chapter.paragraphs.length <= 4096 &&
          chapter.paragraphs.reduce((size, p) => size + p.length, chapter.title.length) <= 65536) {
        if (recentText.size >= 3) recentText.delete(recentText.keys().next().value);
        recentText.set(key, { chapter, next, until: Date.now() + 300000 });
      }
      if (lastReadFailure?.id === id) lastReadFailure = undefined;
      return returnChapter(id, next, chapter);
    } catch (error) {
      if (error?.pause && error.siteCode === 'RATE_LIMIT') {
        const previous = activePause(source);
        if (!previous || error.pause.until > previous.until) {
          source.store.set('chapterPause', error.pause);
          await source.store.flush();
        }
      }
      if (error?.code === 'CANCELLED' || revision !== loginRevision) throw error;
      const failure = readError(error, trace);
      lastReadFailure = { id, cid, label: trace.label, limited: error?.siteCode === 'RATE_LIMIT',
        loading: trace.loading, until: Math.max(error?.pause?.until || 0, Date.now() + 180000) };
      throw failure;
    }
  }

  Park.register({
    key: 'alicesw', name: '爱丽丝书屋', version: '2.1.9', minAppVersion: '0.9.2',
    type: 'novel', category: 'novel', language: 'zh', color: '#AD4979',
    homepage: home, domains: ['www.alicesw.com'],
    network: { mode: 'native', confirmation: { readySelector } },
    description: '随机找书、章节追更、作品统计、原站书架与登录续期',
    linkPatterns: ['alicesw\\.com/books/([0-9]+)'], idPattern: '^[1-9]\\d{0,14}$',
    settings: [select('chapterMode', '正文读取方式', { page: '阅读网页（等待正文）', api: '章节接口' }, 'page'),
      { key: 'reducePrefetch', type: 'switch', label: '减少下一章预读', default: true },
      { key: 'authorPreview', type: 'switch', label: '详情页预览作者其他作品', default: true },
      { key: 'shelfGroup', type: 'text', label: '新收藏分组名称（留空使用原站默认分组）', default: '' }],
    account: {
      type: 'cookies', title: '爱丽丝书屋网页登录', required: false,
      hint: '网页登录会在本机保存访问和刷新令牌，用于自动续期。退出登录会清除两者。',
      loginUrl: home + '/', cookieUrl: home + '/',
      localStorageKeys: ['access_token', 'refresh_token'], requiredCookies: ['access_token'],
      fields: [{ key: 'access_token', label: '访问令牌', secret: true }],
      async login(values) {
        const revision = ++loginRevision;
        resetChapterMemory();
        const token = { access: String(values.access_token || '').trim(),
          refresh: String(values.refresh_token || '').trim() };
        const result = await profile(this, token, true);
        if (revision !== loginRevision) requireLogin();
        resetChapterMemory();
        this.store.set('session', token);
        await this.store.flush();
        return { name: result.name };
      },
      async status() {
        const token = this.store.get('session', '');
        if (!token) return { loggedIn: false, configured: false };
        try { return await profile(this, token); }
        catch (e) {
          if (e.code !== 'LOGIN_REQUIRED') throw e;
          if (this.store.get('session') === token) resetChapterMemory();
          return { loggedIn: false, configured: true };
        }
      },
      async logout() {
        loginRevision++;
        resetChapterMemory();
        this.store.set('session', '');
        await this.store.flush();
      }
    },
    // 0.18.0 将同时声明为 rankings 的 feed 渲染为点文字展开简介的特殊榜单行。
    defaultFeed: 'latest', browseLayout: 'list',
    feeds: [
      { key: 'latest', label: '最新' },
      { key: 'categories', label: '分类', options: browseFilters },
      { key: 'random', label: '随机找书', options: [
        ...browseFilters.filter(f => f.key !== 'sort')
      ] },
      ...boards.map(({ key, label, options }) => ({ key, label, options })),
      { key: 'bookshelf', label: '我的书架', options: [
        { key: 'group', type: 'select', label: '书架分组', default: '', dynamic: true, values: [] },
        { key: 'keyword', type: 'text', label: '书架内搜索', default: '' },
        { key: 'sort', type: 'select', label: '排序', default: 'added', values: shelfSorts }
      ] }
    ],
    favoriteTarget: true,
    async favoriteFolders() {
      const groups = await shelfGroups(this, this.store.get('session', ''));
      return groups.map(g => ({ id: String(g.id), name: g.name }));
    },
    favorites(req = {}) {
      return bookshelf(this, { page: req.page, options: { group: req.folder } });
    },
    interaction, searchFilters, filterOptions, related,
    feed(key, req = {}) {
      if (key === 'random') return randomBooks(this, req);
      if (key === 'categories') return list(this, req, searchQuery('', req.options));
      if (key === 'bookshelf') return bookshelf(this, req);
      return key === 'latest' ? list(this, req, 'sort=latest') : boardPage(this, key, req);
    },
    search(req) {
      const word = String(req.keyword || '').trim();
      const shelf = /^(?:书架|shelf)[:：](.*)$/i.exec(word);
      if (shelf) return bookshelf(this, { page: req.page, options: { keyword: shelf[1] } });
      return list(this, req, searchQuery(word, req.filters));
    },
    comments,
    async detail(value, chaptersOnly = false) {
      const id = number(value), path = '/books/' + id;
      const { result, resolve } = payload(await get(this, path), 'initialBook');
      const info = item(result.initialBook, resolve);
      if (info.id !== id) fail('作品编号不匹配');
      remember(id, result.initialBook, info.tags);
      const pathList = '/api/v1/books/' + number(result.initialBook.id) + '/chapters?page=1&page_size=100';
      const token = this.store.get('session', '');
      const tags = info.tags.length ? [{ namespace: 'tag', label: '标签',
        tags: info.tags.map(name => ({ name, keyword: 'tag:' + name,
          ...(!/\s/.test(name) ? { searchTerm: 'tag:' + name } : {}) })) }] : [];
      const preview = chaptersOnly === true ? null : authorSection(this, result.initialBook, info, tags).catch(error => ({ error }));
      const complete = rows => Array.isArray(rows) && rows.length > 0 &&
        rows.length >= Number(result.initialChapterTotal || 0);
      let data = token ? await optionalAccountData(this, pathList, token) : null;
      // 详情页有时只预载最后 20 章，只有完整目录才可用于回退。
      if (!complete(data) && result.initialChapterTotal && complete(result.initialChapters)) {
        data = result.initialChapters.slice().sort((a, b) => a.chapter_index - b.chapter_index);
      }
      if (!complete(data)) data = decode(await get(this, pathList)).data;
      if (!complete(data)) fail('目录为空或不完整');
      const chapters = data.map(c => {
        if (c.book_id != null && String(c.book_id) !== bookIds.get(id)) fail('目录与作品不匹配');
        const locked = c.is_free === false && !c.is_unlocked && !c.is_purchased;
        if (locked || c.is_preview === true || c.can_read === false) recentText.delete(id + ':' + c.chapter_no);
        return { id: number(c.chapter_no), title: (locked ? '🔒 ' : '') + chapterName(c) };
      });
      if (chaptersOnly === true) return { id, title: info.title, chapters };
      rememberCatalog(id, data);
      const relatedSections = await preview;
      if (relatedSections.error) throw relatedSections.error;
      const description = readingNotice(this, id, chapters) +
        bookSummary(result.initialBook, chapters, info.subtitle, data[data.length - 1]);
      return { ...info, tags, relatedSections, tagSearchMaxTerms: 8, url: home + path, description, chapters,
        comments: result.initialBook.comments_count, commentsAvailable: result.initialBook.comments_closed !== true };
    },
    async textChapter(value, chapterId) {
      const id = number(value), cid = number(chapterId);
      const revision = loginRevision, key = id + ':' + cid, pending = revision + ':' + key;
      if (pendingChapters.has(pending)) return pendingChapters.get(pending);
      const task = chapterQueue.then(() => loadChapter(this, id, cid, key, revision));
      chapterQueue = task.then(() => {}, () => {});
      pendingChapters.set(pending, task);
      try { return await task; }
      finally { pendingChapters.delete(pending); }
    }
  });
  if (typeof Park.enableUpdateSubscriptions === 'function') {
    Park.enableUpdateSubscriptions(Park.__pending, { dimensions: [
      { key: 'work', label: '作品连载', hint: '输入作品编号或详情链接' },
      { key: 'filter', label: '作者或标签', hint: '从详情页标签菜单添加' },
      { key: 'search', label: '搜索关键词', hint: '输入要关注的关键词' }
    ], searchFilters: { sort: 'newest' } });
    // 只在本次追更检查中替换详情入口，避免影响同时打开的详情页。
    const updates = Park.__pending.updateSubscriptions;
    const check = updates.check;
    updates.check = function (target, options) {
      if (target.dimension !== 'work') return check.call(this, target, options);
      const context = Object.create(this, { detail: { value: id => this.detail(id, true) } });
      return check.call(context, target, options);
    };
  }
})();
