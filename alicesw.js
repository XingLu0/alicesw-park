(function () {
  'use strict';
  const home = 'https://www.alicesw.com';
  const bookIds = new Map();
  function fail(message) { throw Park.error('PARSE', message); }
  function number(value) {
    if (!/^[1-9]\d{0,14}$/.test(String(value))) throw Park.error('NOT_FOUND', '编号无效');
    return String(value);
  }
  async function get(source, path) {
    return source.http.ensureOk(await source.http.get(home + path)).body;
  }

  async function authorized(source, path, token, method = 'GET', body) {
    if (!token || /[\s\x00-\x1f]/.test(token)) throw Park.error('LOGIN_REQUIRED', '请在原站登录');
    const r = await source.http.request({
      url: home + path, method,
      ...(method === 'POST' ? { json: body } : {}),
      headers: { Authorization: 'Bearer ' + token,
        ...(method === 'GET' && path.startsWith('/api/v1/bookshelf') ? { 'Cache-Control': 'no-cache' } : {})
      }, followRedirects: false
    });
    if (r.status === 401) throw Park.error('LOGIN_REQUIRED', '登录已失效，请重新登录');
    if (r.status === 403) throw Park.error('BLOCKED', '原站拒绝访问');
    source.http.ensureOk(r);
    if (method !== 'GET' && !r.body?.trim()) return;
    const response = JSON.parse(r.body);
    if (path.startsWith('/api/v1/bookshelf') &&
        (response.error || (response.code != null && ![0, 200, 201, 204].includes(Number(response.code)))))
      fail('原站未接受请求，请检查账号状态');
    return response.data;
  }
  // 仅用于存在公开版本的目录和章节。
  async function optionalAccountData(source, path, token) {
    try { return await authorized(source, path, token); }
    catch (e) {
      if (['LOGIN_REQUIRED', 'BLOCKED', 'NETWORK', 'HTTP'].includes(e.code) || e instanceof SyntaxError) return null;
      throw e;
    }
  }
  async function profile(source, token) {
    const user = await authorized(source, '/api/v1/users/me', token);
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
    let value = text;
    for (let i = 0; i < 2 && value.includes('&'); i++) {
      value = Park.html.unescape(value);
    }
    return value
      .replace(/\r\n?/g, '\n')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/\\?<\/?(?:br|p|div|hr|li|h[1-6]|blockquote|section|article)(?:\s[^<>]*?)?\/?>/gi, '\n')
      .replace(/\\?<\/?(?:span|a|strong|em|b|i|u|font|small|img|sup|sub)(?:\s[^<>]*?)?\/?>/gi, '')
      .trim();
  }
  function item(b, resolve) {
    const author = resolve(b.author_name) || resolve(b.original_author);
    const cover = resolve(b.cover_url);
    return { id: number(b.book_no), title: resolve(b.title), language: 'zh', mediaKind: 'novel',
      authors: author ? [author] : [], subtitle: readingText(resolve(b.summary) || resolve(b.synopsis) || ''),
      category: resolve(b.category_name) || resolve(b.category?.name), tags: Array.isArray(b.tags) ? b.tags.map(t => typeof t === "string" ? t : t?.name).filter(t => typeof t === 'string') : [],
      uploaded: resolve(b.updated_at), cover: cover.startsWith('/api/v1/media/') ? home + cover : '' };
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
      const chapter = progress?.chapter_display_title || progress?.chapter_title;
      items.push({
        id: number(row.book_no), title: row.book_title, language: 'zh', mediaKind: 'novel',
        authors: row.book_author ? [row.book_author] : [], cover: media(row.book_cover_url),
        subtitle: chapter ? '上次读到：' + chapter : '', category: '', tags: [],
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
    let internal = bookIds.get(id);
    if (!internal) {
      const book = payload(await get(this, '/books/' + id), 'initialBook').result.initialBook;
      if (number(book.book_no) !== id) fail('作品编号不匹配');
      internal = number(book.id);
    }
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
    if (write && Boolean(current) !== action.value) {
      let body;
      if (action.value) {
        const groups = await shelfGroups(this, token);
        const name = String(this.config?.shelfGroup || '').trim();
        const matches = groups.filter(g => name ? g.name.trim() === name : g.is_default === true);
        if (matches.length !== 1) fail('无法确定收藏分组，请检查站点设置中的分组名称');
        const group = matches[0];
        body = { group_id: group.id, notify: false };
      }
      if (this.store.get('session', '') !== token) throw Park.error('LOGIN_REQUIRED', '登录状态已变化，请重试');
      // 网络中断时写入可能已生效。只重查状态，不重复提交写操作。
      let writeError;
      try {
        await authorized(this, path, token, action.value ? 'POST' : 'DELETE', body);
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
    return [{ type: 'favorite', value: Boolean(current), canUnset: true }];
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
  async function filterOptions({ filter, feed }) {
    if (feed === 'bookshelf' && filter === 'group') {
      const groups = await shelfGroups(this, this.store.get('session', ''));
      return [{ value: '', label: '全部分组' },
        ...groups.map(g => ({ value: String(g.id), label: g.name }))];
    }
    if (filter !== 'category') return [];
    const { result } = payload(await get(this, '/search'), 'results');
    const categories = result.categories?.filter(c => c.is_active !== false && c.name);
    if (!categories?.length) fail('未找到原站分类');
    return [{ value: '', label: '全部分类' },
      ...categories.map(c => ({ value: number(c.id), label: c.name }))];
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

  async function related(value, req = {}) {
    const id = number(value), page = Number(number(req.page || 1));
    let internal = bookIds.get(id);
    if (!internal) {
      const book = payload(await get(this, '/books/' + id), 'initialBook').result.initialBook;
      if (number(book.book_no) !== id) fail('作品编号不匹配');
      internal = number(book.id);
    }
    const cursor = req.cursor ? number(req.cursor) : '';
    if (page > 1 && !cursor) return { items: [], page, hasNext: false };
    const path = '/api/v1/books/' + internal + '/related' +
      (cursor ? '?part=similar&cursor=' + cursor : '');
    const data = JSON.parse(await get(this, path)).data;
    if (!Array.isArray(data?.similar)) fail('相关推荐格式异常');
    const seen = new Set([id]), items = [];
    for (const b of data.similar) {
      if (!b.book_no || !b.title || seen.has(String(b.book_no))) continue;
      seen.add(String(b.book_no));
      items.push(item(b, v => typeof v === 'string' ? v : ''));
    }
    const hasNext = items.length > 0 && data.similar_more === true && Number(data.similar_next) > Number(cursor);
    return { items, page, hasNext, cursor: hasNext ? number(data.similar_next) : null };
  }

  async function authorSection(source, book, info, tags) {
    const name = info.authors[0];
    if (!name) return [];
    const exact = /^[1-9]\d*$/.test(String(book.author_id));
    const keyword = exact ? 'author-id:' + book.author_id : 'author:' + name;
    tags.unshift({ namespace: 'artist', label: '作者作品', tags: [{ name, keyword }] });
    try {
      const result = await list(source, { page: 1 }, searchQuery(keyword), 4500);
      const items = result.items.filter(b => b.id !== info.id && (exact || b.authors.includes(name))).slice(0, 6);
      return items.length ? [{ title: exact ? '作者其他作品' : '同署名作品', items }] : [];
    } catch (error) {
      // 作者搜索不可用时仍可打开目录，通过作者标签重试。
      if (error.code === 'CANCELLED') throw error;
      return [];
    }
  }

  async function list(source, req, query, timeout) {
    const page = Number(number(req.page || 1));
    const path = '/search?' + query + '&page=' + page;
    const html = timeout ? source.http.ensureOk(await source.http.get(home + path, { timeout })).body : await get(source, path);
    const { result, resolve } = payload(html, 'results');
    const r = result.results;
    if (Number(r.page) !== page || !Array.isArray(r.data)) fail('搜索分页异常');
    return { items: r.data.map(b => item(b, resolve)), page, hasNext: page < r.total_pages };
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
    const data = JSON.parse(await get(source, path)).data;
    if (!Array.isArray(data?.books) || data.page !== page || (data.period || '') !== period) fail('榜单数据异常');
    const items = data.books.map((b, i) => ({
      ...item(b, v => typeof v === 'string' ? v : ''), rank: (page - 1) * data.page_size + i + 1
    }));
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
    // 公开书号与评论接口的内部 ID 不同。独立运行时也能从详情恢复映射。
    const { result } = payload(await get(this, '/books/' + id), 'initialBook');
    if (number(result.initialBook.book_no) !== id) fail('作品编号不匹配');
    const target = number(result.initialBook.id);
    const path = parent ? '/' + parent + '/replies?' : '?target_type=book&target_id=' + target + '&';
    const data = JSON.parse(await get(this, '/api/v1/comments' + path + 'page=' + page + '&page_size=20')).data;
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

  Park.register({
    key: 'alicesw', name: '爱丽丝书屋', version: '1.7.0', minAppVersion: '0.9.2',
    type: 'novel', category: 'novel', language: 'zh', color: '#AD4979',
    homepage: home, domains: ['www.alicesw.com'], network: { mode: 'native' },
    description: '书架分组与搜索、连载追更、作者与标签订阅、分类推荐和小说阅读',
    linkPatterns: ['alicesw\\.com/books/([0-9]+)'], idPattern: '^[1-9]\\d{0,14}$',
    settings: [{ key: 'shelfGroup', type: 'text', label: '新收藏分组名称（留空使用原站默认分组）', default: '' }],
    account: {
      type: 'cookies', title: '爱丽丝书屋网页登录', required: false,
      hint: '打开原站，点击登录。成功后返回应用，令牌过期时请重新登录。',
      loginUrl: home + '/', cookieUrl: home + '/',
      localStorageKeys: ['access_token'], requiredCookies: ['access_token'],
      fields: [{ key: 'access_token', label: '访问令牌', secret: true }],
      async login(values) {
        const token = String(values.access_token || '').trim();
        const result = await profile(this, token);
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
          return { loggedIn: false, configured: true };
        }
      },
      async logout() {
        this.store.set('session', '');
        await this.store.flush();
      }
    },
    defaultFeed: 'latest',
    feeds: [
      { key: 'latest', label: '最新' },
      { key: 'categories', label: '分类', options: browseFilters },
      ...boards.map(({ key, label, options }) => ({ key, label, options })),
      { key: 'bookshelf', label: '我的书架', options: [
        { key: 'group', type: 'select', label: '书架分组', default: '', dynamic: true, values: [] },
        { key: 'keyword', type: 'text', label: '书架内搜索', default: '' },
        { key: 'sort', type: 'select', label: '排序', default: 'added', values: shelfSorts }
      ] }
    ],
    rankings: boards.map(({ key, label }) => ({ key, label, feed: key, category: 'novel', section: 'site', metric: label })),
    interaction, searchFilters, filterOptions, related,
    feed(key, req = {}) {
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
    async detail(value) {
      const id = number(value), path = '/books/' + id;
      const { result, resolve } = payload(await get(this, path), 'initialBook');
      const info = item(result.initialBook, resolve);
      if (info.id !== id) fail('作品编号不匹配');
      if (bookIds.size >= 64) bookIds.delete(bookIds.keys().next().value);
      bookIds.set(id, number(result.initialBook.id));
      const pathList = '/api/v1/books/' + number(result.initialBook.id) + '/chapters?page=1&page_size=100';
      const token = this.store.get('session', '');
      const complete = rows => Array.isArray(rows) && rows.length > 0 &&
        rows.length >= Number(result.initialChapterTotal || 0);
      let data = token ? await optionalAccountData(this, pathList, token) : null;
      // 详情页有时只预载最后 20 章，只有完整目录才可用于回退。
      if (!complete(data) && result.initialChapterTotal && complete(result.initialChapters)) {
        data = result.initialChapters.slice().sort((a, b) => a.chapter_index - b.chapter_index);
      }
      if (!complete(data)) data = JSON.parse(await get(this, pathList)).data;
      if (!complete(data)) fail('目录为空或不完整');
      const chapters = data.map(c => ({ id: number(c.chapter_no),
        title: (c.is_free === false && !c.is_unlocked ? '🔒 ' : '') + (c.display_title || c.title) }));
      const tags = info.tags.length ? [{ namespace: 'tag', label: '标签',
        tags: info.tags.map(name => ({ name, keyword: 'tag:' + name,
          ...(!/\s/.test(name) ? { searchTerm: 'tag:' + name } : {}) })) }] : [];
      const relatedSections = await authorSection(this, result.initialBook, info, tags);
      return { ...info, tags, relatedSections, tagSearchMaxTerms: 8, url: home + path, description: info.subtitle, chapters,
        comments: result.initialBook.comments_count, commentsAvailable: result.initialBook.comments_closed !== true };
    },
    async textChapter(value, chapterId) {
      const id = number(value), cid = number(chapterId);
      const token = this.store.get('session', '');
      const path = '/api/v1/chapters/' + cid;
      let data, content, title;
      try {
        data = token ? await authorized(this, path, token) : JSON.parse(await get(this, path)).data;
      } catch (e) {
        if (!['LOGIN_REQUIRED', 'BLOCKED', 'NETWORK', 'HTTP', 'NOT_FOUND', 'PARSE'].includes(e.code) && !(e instanceof SyntaxError)) throw e;
      }
      if (data?.chapter) {
        if (number(data.chapter.chapter_no) !== cid) fail('章节编号不匹配');
        if (data.can_read === false) throw Park.error(token ? 'BLOCKED' : 'LOGIN_REQUIRED', '原站未开放本章阅读');
      }
      if (data?.chapter && data.can_read === true && typeof data.content === 'string' && data.content.trim()) {
        let internal = bookIds.get(id);
        if (!internal) {
          // 从历史直接进入章节时，运行时可能还没有加载过目录。
          try {
            const book = payload(await get(this, '/books/' + id), 'initialBook').result.initialBook;
            if (String(book.book_no) === id) internal = number(book.id);
          } catch (e) {
            if (!['NETWORK', 'HTTP', 'PARSE', 'NOT_FOUND', 'BLOCKED'].includes(e.code) && !(e instanceof SyntaxError)) throw e;
          }
        }
        if (internal) {
          if (number(data.chapter.book_id) !== internal) fail('章节与作品不匹配');
          title = data.chapter.display_title || data.chapter.title;
          content = data.content;
        }
      }
      if (!content) {
        const { result, resolve } = payload(await get(this, '/read/' + cid), 'chapter');
        const c = result.chapter;
        if (number(result.book.book_no) !== id || number(c.chapter_no) !== cid) fail('章节与作品不匹配');
        if (c.can_read !== true) throw Park.error('LOGIN_REQUIRED', '请登录后检查阅读权限');
        title = resolve(c.title);
        content = resolve(c.content);
      }
      if (typeof content !== 'string') fail('正文格式异常');
      const paragraphs = readingText(content).split('\n').map(p => p.trim()).filter(Boolean);
      if (/^打赏\s+评论$/.test(paragraphs[paragraphs.length - 1])) paragraphs.pop();
      if (!paragraphs.length) fail('正文为空或受限');
      return { title, paragraphs };
    }
  });
  if (typeof Park.enableUpdateSubscriptions === 'function') {
    Park.enableUpdateSubscriptions(Park.__pending, { dimensions: [
      { key: 'work', label: '作品连载', hint: '输入作品编号或详情链接' },
      { key: 'filter', label: '作者或标签', hint: '从详情页标签菜单添加' },
      { key: 'search', label: '搜索关键词', hint: '输入要关注的关键词' }
    ], searchFilters: { sort: 'newest' } });
  }
})();
