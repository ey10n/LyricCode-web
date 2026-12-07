/* GitHub の Gist（非公開）を使って、作業中のコード譜を端末どうしで同期する（Lyricker の js/cloud.js と同じ方式）。

   各端末で、Gist の権限だけを持つ GitHub のアクセストークンを登録してもらう。
   Gist の中の lyriccode-sync.json に { app, rev, updatedAt, device, doc } を置き、
   rev（書き込むたびに 1 増える番号）で、他の端末が先に書き換えたかを見分ける。

     - この端末だけが変わった … 書き込む
     - 他の端末だけが変わった … 読み込む
     - 両方が変わった（競合） … どちらを残すか利用者に選んでもらう

   Lyricker と同じサイト（ey10n.github.io）に置くと、Lyricker で登録したトークンをそのまま使える。
   同期先は Lyricker とは別の Gist（lyriccode-sync.json を持つもの）。 */
(function (LC) {
  'use strict';

  const API = 'https://api.github.com';
  const FILE = 'lyriccode-sync.json';
  const META_KEY = 'lyriccode.cloud';
  const LYRICKER_META_KEY = 'lyricker.cloud';
  /** 編集が止まってから書き込むまでの待ち時間 */
  const PUSH_DELAY_MS = 2500;
  /** 画面を開いている間、他の端末の更新を見に行く間隔 */
  const POLL_MS = 60 * 1000;

  /** 一時的なエラー（回数制限・通信の途切れ・GitHub の不調）で、自動でやり直すまでの回数 */
  const MAX_RETRIES = 3;

  /**
   * 同期のエラー。transient は、時間を置けば直るもの（自動でやり直す）。
   * retryAfterMs は、GitHub が示した待ち時間（回数制限のとき）
   */
  class SyncError extends Error {
    constructor(message, transient = false, retryAfterMs = 0) {
      super(message);
      this.transient = transient;
      this.retryAfterMs = retryAfterMs;
    }
  }

  /** 回数制限のとき、GitHub が示した待ち時間（ミリ秒）。示されていなければ 1 分 */
  function rateLimitWait(res) {
    const after = Number(res.headers.get('retry-after'));
    if (after > 0) return after * 1000;
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (res.headers.get('x-ratelimit-remaining') === '0' && reset > 0) {
      return Math.max(reset * 1000 - Date.now(), 0) + 1000;
    }
    return 60 * 1000;
  }

  function loadJSON(key, fallback) {
    try {
      const s = localStorage.getItem(key);
      return s ? JSON.parse(s) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 保存できなくても動作は続ける */ }
  }

  /** この端末の呼び名（競合したときに、どの端末の内容かを示すため） */
  function deviceName() {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/Android/.test(ua)) return 'Android';
    if (/Macintosh/.test(ua)) return 'Mac';
    if (/Windows/.test(ua)) return 'Windows';
    return 'ブラウザ';
  }

  /** Lyricker で登録済みのトークン（同じサイトに置いたときだけ見える）。無ければ '' */
  function lyrickerToken() {
    const m = loadJSON(LYRICKER_META_KEY, null);
    return (m && m.token) || '';
  }

  async function github(token, path, options = {}) {
    let res;
    try {
      res = await fetch(API + path, {
        ...options,
        cache: 'no-store',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
      });
    } catch (e) {
      throw new SyncError('通信できませんでした。インターネット接続を確認してください。', true);
    }
    if (res.ok) return res.json();
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch (e) { /* 本文なし */ }
    // 回数制限（短い時間に通信が多すぎた）。待てば直る
    if (res.status === 429 || (res.status === 403 && (/rate limit/i.test(msg) ||
        res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after')))) {
      const wait = rateLimitWait(res);
      throw new SyncError(`GitHub の回数制限です（${res.status}）。${Math.ceil(wait / 60000)} 分ほど待ってから同期します。\n${msg}`, true, wait);
    }
    if (res.status >= 500) throw new SyncError(`GitHub の一時的なエラー (${res.status})\n${msg}`, true);
    if (res.status === 401) throw new SyncError('トークンが正しくないか、期限が切れています。同期の設定で登録し直してください。');
    if (res.status === 403 || res.status === 404) {
      throw new SyncError(`トークンに Gist の権限が無いか、同期用の Gist が見つかりません（${res.status}）。\n${msg}`);
    }
    throw new SyncError(`GitHub のエラー (${res.status})\n${msg}`);
  }

  /** 同期用の Gist を探す。無ければ null */
  async function findGist(token) {
    for (let page = 1; page <= 10; page++) {
      const list = await github(token, `/gists?per_page=100&page=${page}`);
      const hit = list.find((g) => g.files && g.files[FILE]);
      if (hit) return hit.id;
      if (list.length < 100) break;
    }
    return null;
  }

  async function readGist(token, id) {
    const g = await github(token, `/gists/${id}`);
    const f = g.files && g.files[FILE];
    if (!f) throw new SyncError('同期用の Gist の中身が見つかりません。');
    let text = f.content;
    // 大きいときは中身が省略されるので、元のファイルを取りに行く
    if (f.truncated && f.raw_url) {
      try {
        text = await (await fetch(f.raw_url, { cache: 'no-store' })).text();
      } catch (e) {
        throw new SyncError('同期用の Gist の中身（大きいファイル）を読めませんでした。インターネット接続を確認してください。', true);
      }
    }
    try {
      const data = JSON.parse(text || '{}');
      return { ...data, rev: Number(data.rev) || 0 };
    } catch (e) {
      return { rev: 0 };
    }
  }

  function fileContent(data) {
    return { files: { [FILE]: { content: JSON.stringify(data, null, 1) } } };
  }

  /**
   * 同期の係。hooks で画面とつなぐ。
   *   snapshot()              … 同期する内容
   *   merge(data)             … （曲の一覧の同期）他の端末の内容を合わせる。曲ごとに新しい方を残すので競合しない
   *   compareKey(data)        … （merge と一緒に）同じ内容かを比べる文字列
   *   apply(data)             … （merge がないとき）他の端末の内容を画面に入れる
   *   isEmpty()               … この端末にまだ何も書いていないか
   *   status(kind, text, detail) … 状態の表示（kind: off / busy / ok / error / conflict）
   *   resolve(remote, local)  … 競合したとき 'remote' / 'local' / null（あとで）を返す
   */
  class GistSync {
    constructor(hooks) {
      this.hooks = hooks;
      this.meta = Object.assign({ token: '', gistId: '', base: 0, synced: '', device: deviceName() },
        loadJSON(META_KEY, {}));
      this.busy = false;
      this.again = false;
      this.timer = 0;
      this.lastPull = 0;
      this.failures = 0;       // 続けて失敗した回数（一時的なエラー）
      this.waitUntil = 0;      // 回数制限で、この時刻までは GitHub に問い合わせない
      setInterval(() => {
        if (document.visibilityState === 'visible') this.syncNow();
      }, POLL_MS);
    }

    get enabled() {
      return !!this.meta.token;
    }

    saveMeta() {
      saveJSON(META_KEY, this.meta);
    }

    /** トークンを登録して同期を始める（同期用の Gist を探し、無ければ作る） */
    async setup(token) {
      const meta = { token, gistId: '', base: 0, synced: '', device: this.meta.device };
      meta.gistId = await findGist(token);
      if (!meta.gistId) {
        // 作ったばかりの Gist は一覧に出るまで少しかかることがあるので、もう一度だけ探す
        // （見落として 2 つ目を作ると、端末ごとに別の Gist に同期してしまう）
        await new Promise((r) => setTimeout(r, 3000));
        meta.gistId = await findGist(token);
      }
      if (!meta.gistId) {
        const g = await github(token, '/gists', {
          method: 'POST',
          body: JSON.stringify({
            description: 'LyricCode の同期データ（自動作成）', public: false, ...fileContent(this.payload(1)),
          }),
        });
        meta.gistId = g.id;
        meta.base = 1;
        meta.synced = JSON.stringify(this.hooks.snapshot());
      }
      this.meta = meta;
      this.saveMeta();
      await this.syncNow();
    }

    stop() {
      this.meta = { token: '', gistId: '', base: 0, synced: '', device: this.meta.device };
      this.saveMeta();
      this.hooks.status('off', '同期: オフ');
    }

    payload(rev) {
      return {
        app: 'lyriccode', rev, updatedAt: new Date().toISOString(), device: this.meta.device,
        ...this.hooks.snapshot(),
      };
    }

    /** 編集したあと、少し待ってから同期する */
    schedule() {
      if (!this.enabled) return;
      clearTimeout(this.timer);
      // 回数制限で待っている間は、待ち時間が過ぎてから
      const delay = Math.max(PUSH_DELAY_MS, this.waitUntil - Date.now() + 100);
      this.timer = setTimeout(() => this.syncNow(), delay);
    }

    /** 画面に戻ったときなど。続けて呼ばれても 10 秒に 1 回まで */
    pullSoon() {
      if (Date.now() - this.lastPull > 10 * 1000) this.syncNow();
    }

    async syncNow() {
      if (!this.enabled) {
        this.hooks.status('off', '同期: オフ');
        return;
      }
      if (this.busy) {
        this.again = true;
        return;
      }
      if (Date.now() < this.waitUntil) {
        // 回数制限の待ち時間の間は問い合わせず、待ち時間が過ぎたら同期する
        this.schedule();
        return;
      }
      clearTimeout(this.timer);
      this.busy = true;
      this.lastPull = Date.now();
      this.hooks.status('busy', '同期中…');
      try {
        const { token, gistId } = this.meta;
        const remote = await readGist(token, gistId);
        if (this.hooks.merge) {
          await this.syncMerge(remote);
          return;
        }
        const local = JSON.stringify(this.hooks.snapshot());
        const dirty = local !== this.meta.synced;
        const remoteSnap = JSON.stringify({ doc: remote.doc });

        if (remote.rev > this.meta.base && remoteSnap !== local) {
          // 他の端末が書き換えている
          let choice = 'remote';
          if (dirty && !this.hooks.isEmpty()) choice = await this.hooks.resolve(remote, JSON.parse(local));
          if (choice === 'remote') {
            this.hooks.apply(remote);
            this.meta.base = remote.rev;
            this.meta.synced = JSON.stringify(this.hooks.snapshot());
          } else if (choice === 'local') {
            await this.write(remote.rev + 1, local);
          } else {
            this.saveMeta();
            this.hooks.status('conflict', '同期: 未解決の競合');
            return;
          }
        } else if (remote.rev > this.meta.base) {
          // 内容は同じ（同じ編集が両方にある）
          this.meta.base = remote.rev;
          this.meta.synced = local;
        } else if (dirty) {
          await this.write(Math.max(remote.rev, this.meta.base) + 1, local);
        }
        this.saveMeta();
        const t = new Date();
        this.hooks.status('ok', `同期済み ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}`, '');
        this.failures = 0;
      } catch (e) {
        // 通信以外の思わぬエラーも、何が起きたか分かるように種類を付けて出す
        const msg = e instanceof SyncError ? e.message : `${e && e.name || 'Error'}: ${e && e.message || e}`;
        if (e instanceof SyncError && e.transient && this.failures < MAX_RETRIES) {
          // 一時的なエラーは、エラーとして出さずに少し待ってやり直す
          this.failures++;
          const wait = e.retryAfterMs || 20 * 1000 * this.failures;
          this.waitUntil = Date.now() + wait;
          const t = new Date(this.waitUntil);
          this.hooks.status('busy', `同期: ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')} にやり直します`, msg);
          this.schedule();
        } else {
          this.hooks.status('error', '同期エラー', msg);
        }
      } finally {
        this.busy = false;
        if (this.again) {
          this.again = false;
          this.schedule();
        }
      }
    }

    /**
     * 曲の一覧の同期：他の端末が書き換えていれば、まず合わせる（曲ごとに新しい方）。
     * 合わせた結果が Gist と違えば（この端末にしかない変更があれば）書き込む
     */
    async syncMerge(remote) {
      const key = this.hooks.compareKey;
      if (remote.rev > this.meta.base) this.hooks.merge(remote);
      const local = this.hooks.snapshot();
      if (key(local) !== key(remote)) {
        await this.write(Math.max(remote.rev, this.meta.base) + 1, key(local));
      } else {
        this.meta.base = Math.max(this.meta.base, remote.rev);
        this.meta.synced = key(local);
      }
      this.saveMeta();
      this.failures = 0;
      const t = new Date();
      this.hooks.status('ok', `同期済み ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}`, '');
    }

    async write(rev, localSnap) {
      await github(this.meta.token, `/gists/${this.meta.gistId}`, {
        method: 'PATCH',
        body: JSON.stringify(fileContent(this.payload(rev))),
      });
      this.meta.base = rev;
      this.meta.synced = localSnap;
    }
  }

  LC.Cloud = { GistSync, SyncError, lyrickerToken };
})(window.LC = window.LC || {});
