(function () {
  'use strict';
  const home = 'https://www.alicesw.com';
  function fail(message) { throw Park.error('PARSE', message); }
  function number(value) {
    if (!/^[1-9]\d{0,14}$/.test(String(value))) throw Park.error('NOT_FOUND', '编号无效');
    return String(value);
  }
  async function get(source, path) {
    return source.http.ensureOk(await source.http.get(home + path)).body;
  }

  async function authorized(source, path, token) {
    if (!token || /[\s\x00-\x1f]/.test(token)) throw Park.error('LOGIN_REQUIRED', '请在原站登录');
    const r = await source.http.get(home + path, {
      headers: { Authorization: 'Bearer ' + token }, followRedirects: false
    });
    if (r.status === 401) throw Park.error('LOGIN_REQUIRED', '登录已失效，请重新登录');
    if (r.status === 403) throw Park.error('BLOCKED', '原站拒绝访问');
    return JSON.parse(source.http.ensureOk(r).body).data;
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
  function item(b, resolve) {
    const author = resolve(b.author_name) || resolve(b.original_author);
    const cover = resolve(b.cover_url);
    return { id: number(b.book_no), title: resolve(b.title), language: 'zh', mediaKind: 'novel',
      authors: author ? [author] : [], subtitle: resolve(b.summary),
      category: resolve(b.category_name), tags: Array.isArray(b.tags) ? b.tags.filter(t => typeof t === 'string') : [],
      uploaded: resolve(b.updated_at), cover: cover.startsWith('/api/v1/media/') ? home + cover : '' };
  }
  async function list(source, req, query) {
    const page = Number(number(req.page || 1));
    const { result, resolve } = payload(await get(source, '/search?' + query + '&page=' + page), 'results');
    const r = result.results;
    if (Number(r.page) !== page || !Array.isArray(r.data)) fail('搜索分页异常');
    return { items: r.data.map(b => item(b, resolve)), page, hasNext: page < r.total_pages };
  }
  Park.register({
    key: 'alicesw', name: '爱丽丝书屋', version: '1.1.0', minAppVersion: '0.9.2',
    type: 'novel', category: 'novel', language: 'zh', color: '#AD4979',
    homepage: home, domains: ['www.alicesw.com'], network: { mode: 'native' },
    description: '最新小说、关键词搜索、章节目录与公开正文阅读',
    linkPatterns: ['alicesw\\.com/books/([0-9]+)'], idPattern: '^[1-9]\\d{0,14}$',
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
    defaultFeed: 'latest', feeds: [{ key: 'latest', label: '最新' }],
    feed(key, req) { return list(this, req, 'sort=latest'); },
    search(req) { return list(this, req, 'q=' + encodeURIComponent(String(req.keyword || '').trim())); },
    async detail(value) {
      const id = number(value), path = '/books/' + id;
      const { result, resolve } = payload(await get(this, path), 'initialBook');
      const info = item(result.initialBook, resolve);
      if (info.id !== id) fail('作品编号不匹配');
      const pathList = '/api/v1/books/' + number(result.initialBook.id) + '/chapters?page=1&page_size=100';
      const token = this.store.get('session', '');
      const data = token ? await authorized(this, pathList, token) : JSON.parse(await get(this, pathList)).data;
      if (!Array.isArray(data) || !data.length || data.length < result.initialChapterTotal) fail('目录为空或不完整');
      const chapters = data.map(c => ({ id: number(c.chapter_no),
        title: (c.is_free === false && !c.is_unlocked ? '🔒 ' : '') + (c.display_title || c.title) }));
      return { ...info, url: home + path, description: info.subtitle, chapters };
    },
    async textChapter(value, chapterId) {
      const id = number(value), cid = number(chapterId);
      const { result, resolve } = payload(await get(this, '/read/' + cid), 'chapter');
      const c = result.chapter;
      if (number(result.book.book_no) !== id || number(c.chapter_no) !== cid) fail('章节与作品不匹配');
      const token = this.store.get('session', '');
      let content = resolve(c.content);
      if (token) {
        const data = await authorized(this, '/api/v1/chapters/' + cid, token);
        if (number(data?.chapter?.chapter_no) !== cid || number(data.chapter.book_id) !== number(result.book.id)) fail('章节与作品不匹配');
        if (data.can_read !== true) throw Park.error('BLOCKED', '当前账号无权阅读本章');
        content = data.content;
      } else if (c.can_read !== true) throw Park.error('LOGIN_REQUIRED', '请登录后检查阅读权限');
      if (typeof content !== 'string') fail('正文格式异常');
      const paragraphs = content.split(/\r?\n/).map(p => p.trim()).filter(Boolean);
      if (/^打赏\s+评论$/.test(paragraphs[paragraphs.length - 1])) paragraphs.pop();
      if (!paragraphs.length) fail('正文为空或受限');
      return { title: resolve(c.title), paragraphs };
    }
  });
})();
