/*!
 * Gopeed 扩展: Nexus Mods（N 网）Mod 下载助手
 *
 * 依据 gopeed 扩展开发文档（https://gopeed.com/zh/docs/dev-extension）开发，
 * 通过监听 onResolve 事件实现 Mod 文件的搜索、解析与下载。
 *
 * 支持的 URL 形式：
 *   1. Mod 页面     https://www.nexusmods.com/{game}/mods/{modId}
 *   2. 指定文件     https://www.nexusmods.com/{game}/mods/{modId}?tab=files&file_id={fileId}
 *   3. 搜索（推荐） https://www.nexusmods.com/search?keyword={关键词}&game={游戏域名}
 *   4. 搜索（原生） https://www.nexusmods.com/{game}/search/?name={关键词}
 *
 * 说明：
 *   - Mod 文件列表通过 Nexus Mods GraphQL v2 API 获取，无需登录。
 *   - 生成 CDN 直链需要登录 Cookie（免费账号即可，见扩展设置），
 *     否则匿名访问会被 Cloudflare 安全验证拦截。
 *   - 若配置了 Premium API Key，则优先使用官方下载链接接口。
 */
(function () {
  var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  var GRAPHQL_ENDPOINT = 'https://api.nexusmods.com/v2/graphql';
  var API_V1_BASE = 'https://api.nexusmods.com/v1';
  var WEB_BASE = 'https://www.nexusmods.com';

  // 搜索排序白名单（防止任意字段注入 GraphQL 查询）
  var SORTS = {
    endorsements: '{endorsements:{direction:DESC}}',
    downloads: '{downloads:{direction:DESC}}',
    name: '{name:{direction:ASC}}',
    recent: '{recentUpdated:{direction:DESC}}'
  };

  var _gameIdCache = {};

  /* ==================== 基础工具 ==================== */

  function safeJsonParse(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  // 文件名净化（与 gopeed 的 SafeFilename 保持一致的口径）
  function sanitizeName(s) {
    var n = String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
    return n || 'file';
  }

  function unescapeHtml(s) {
    return String(s)
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x27;/g, "'");
  }

  // 对同名文件追加序号，避免下载互相覆盖
  function buildUniqueFileNames(list) {
    var seen = {};
    var result = [];
    for (var i = 0; i < list.length; i++) {
      var name = sanitizeName(list[i].name);
      if (seen[name]) {
        var idx = 2;
        var next;
        do {
          next = name.replace(/(\.[^./]+)?$/, ' (' + idx + ')$1');
          idx++;
        } while (seen[next]);
        name = next;
      }
      seen[name] = true;
      result.push(name);
    }
    return result;
  }

  /* ==================== URL 解析 ==================== */

  // 返回 { type: 'mod'|'search', ... } 或 null
  function parseNexusUrl(raw) {
    var u;
    try {
      u = new URL(raw);
    } catch (e) {
      return null;
    }
    var host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'nexusmods.com') {
      return null;
    }
    var segs = u.pathname.split('/').filter(function (s) { return s.length > 0; });
    var sp = u.searchParams;
    var keyword = sp.get('keyword') || sp.get('q') || sp.get('name');

    // 搜索模式 1: /search?keyword=xxx&game=yyy
    if (segs.length >= 1 && segs[0] === 'search') {
      if (!keyword) {
        return null;
      }
      return { type: 'search', game: (sp.get('game') || '').trim(), keyword: keyword };
    }
    // 搜索模式 2: /{game}/search/?name=xxx
    if (segs.length >= 2 && segs[1] === 'search') {
      if (!keyword) {
        return null;
      }
      return { type: 'search', game: segs[0], keyword: keyword };
    }
    // Mod 页面: /{game}/mods/{modId}[?tab=files&file_id={fileId}]
    if (segs.length >= 3 && segs[1] === 'mods') {
      var modId = parseInt(segs[2], 10);
      if (isNaN(modId)) {
        return null;
      }
      var fid = parseInt(sp.get('file_id') || '', 10);
      return { type: 'mod', game: segs[0], modId: modId, fileId: isNaN(fid) ? null : fid };
    }
    return null;
  }

  /* ==================== 网络请求（fetch 优先，XHR 兜底） ==================== */

  function xhrRequest(method, url, headers, body) {
    return new Promise(function (resolve, reject) {
      try {
        var xhr = new XMLHttpRequest();
        xhr.open(method, url, true);
        if (headers) {
          var keys = Object.keys(headers);
          for (var i = 0; i < keys.length; i++) {
            xhr.setRequestHeader(keys[i], headers[keys[i]]);
          }
        }
        xhr.timeout = 30000;
        xhr.onreadystatechange = function () {
          if (xhr.readyState === 4) {
            resolve({ status: xhr.status, text: xhr.responseText, ok: xhr.status >= 200 && xhr.status < 300 });
          }
        };
        xhr.onerror = function () { reject(new Error('XHR network error: ' + url)); };
        xhr.ontimeout = function () { reject(new Error('XHR timeout: ' + url)); };
        if (body !== undefined && body !== null) {
          xhr.send(body);
        } else {
          xhr.send();
        }
      } catch (e) {
        reject(e);
      }
    });
  }

  function httpRequest(url, options) {
    options = options || {};
    var method = options.method || 'GET';
    var headers = options.headers || {};
    var body = options.body;
    return fetch(url, { method: method, headers: headers, body: body })
      .then(function (resp) {
        return resp.text().then(function (text) {
          return { status: resp.status, text: text, ok: resp.ok };
        });
      })
      .catch(function (err) {
        // goja 的 fetch 底层基于 XHR，此处兜底以防 fetch 不可用
        return xhrRequest(method, url, headers, body);
      });
  }

  /* ==================== GraphQL v2 ==================== */

  function gql(query, variables) {
    return httpRequest(GRAPHQL_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Application-Name': 'gopeed-nexusmods-extension',
        'User-Agent': UA,
        'Accept': 'application/json'
      },
      body: JSON.stringify({ query: query, variables: variables })
    }).then(function (res) {
      var data = safeJsonParse(res.text);
      if (!data || !data.data) {
        var errMsg = 'GraphQL 请求失败 (HTTP ' + res.status + ')';
        if (data && data.errors && data.errors.length) {
          errMsg += ': ' + data.errors[0].message;
        }
        throw new Error(errMsg);
      }
      return data.data;
    });
  }

  // 解析游戏域名 -> 数字游戏 ID（带缓存）
  function resolveGameId(domain) {
    if (!domain) {
      return Promise.resolve(null);
    }
    if (_gameIdCache[domain] !== undefined) {
      return Promise.resolve(_gameIdCache[domain]);
    }
    var q = 'query ($domainName: String!) { game(domainName: $domainName) { id } }';
    return gql(q, { domainName: domain }).then(function (data) {
      var id = data && data.game ? data.game.id : null;
      if (id !== null && id !== undefined) {
        _gameIdCache[domain] = id;
      }
      return id;
    });
  }

  // 获取 Mod 名称（失败时降级为 mod-{modId}）
  function getModName(modId, gameId) {
    var q = 'query ($m: ID!, $g: ID!) { mod(modId: $m, gameId: $g) { name } }';
    return gql(q, { m: '' + modId, g: '' + gameId }).then(function (data) {
      if (data && data.mod && data.mod.name) {
        return data.mod.name;
      }
      return 'mod-' + modId;
    }).catch(function () {
      return 'mod-' + modId;
    });
  }

  // 获取 Mod 文件列表
  function getModFiles(modId, gameId) {
    var q = 'query ($m: ID!, $g: ID!) { modFiles(modId: $m, gameId: $g) { fileId primary name version category categoryId date sizeInBytes } }';
    return gql(q, { m: '' + modId, g: '' + gameId }).then(function (data) {
      return data && data.modFiles ? data.modFiles : [];
    });
  }

  // 搜索 Mod
  function searchMods(keyword, gameDomain, count, sort) {
    var filter = {};
    if (keyword) {
      filter.nameStemmed = [{ value: keyword, op: 'MATCHES' }];
    }
    if (gameDomain) {
      filter.gameDomainName = [{ value: gameDomain, op: 'EQUALS' }];
    }
    var sortExpr = SORTS[sort] || SORTS.endorsements;
    var q = 'query ($f: ModsFilter!, $c: Int) { mods(filter: $f, sort: [' + sortExpr + '], count: $c) { totalCount nodes { modId name summary downloads endorsements } } }';
    return gql(q, { f: filter, c: count }).then(function (data) {
      if (data && data.mods && data.mods.nodes) {
        return data.mods.nodes;
      }
      return [];
    }).catch(function () {
      // 排序字段不兼容时回退默认排序
      var fallback = 'query ($f: ModsFilter!, $c: Int) { mods(filter: $f, sort: [{endorsements:{direction:DESC}}], count: $c) { totalCount nodes { modId name summary downloads endorsements } } }';
      return gql(fallback, { f: filter, c: count }).then(function (d2) {
        return d2 && d2.mods && d2.mods.nodes ? d2.mods.nodes : [];
      });
    });
  }

  /* ==================== 下载链接生成 ==================== */

  // 从 DownloadPopUp 返回的 HTML 中提取 CDN 直链
  function extractCdnUrl(html) {
    if (!html) {
      return null;
    }
    var m = html.match(/id=["']dl_link["'][^>]*value=["']([^"']+)["']/i)
      || html.match(/value=["']([^"']+)["'][^>]*id=["']dl_link["']/i);
    if (m && m[1] && m[1].indexOf('http') === 0) {
      return m[1];
    }
    var fb = html.match(/https:\/\/files\.nexus-cdn\.com\/[^\s"'<>]+/i);
    if (fb) {
      return fb[0];
    }
    return null;
  }

  // 生成单个文件的 CDN 直链，依次尝试：官方 API（需 Premium Key）-> DownloadPopUp（需 Cookie）-> GenerateDownloadUrl（需 Cookie）
  function getCdnUrl(fileId, gameId, gameDomain, modId, cookie, apiKey) {
    var referer = WEB_BASE + '/' + gameDomain + '/mods/' + modId + '?tab=files';

    // 1) 官方 V1 API（仅 Premium 账号可用）
    if (apiKey) {
      var apiUrl = API_V1_BASE + '/games/' + gameId + '/mods/' + modId + '/files/' + fileId + '/download_link.json';
      return httpRequest(apiUrl, {
        headers: { 'apikey': apiKey, 'User-Agent': UA }
      }).then(function (res) {
        if (res.ok && res.text) {
          var list = safeJsonParse(res.text);
          if (list && list.length && list[0] && list[0].URI) {
            return list[0].URI;
          }
        }
        return tryDownloadPopUp(fileId, gameId, referer, cookie);
      }).catch(function () {
        return tryDownloadPopUp(fileId, gameId, referer, cookie);
      });
    }
    return tryDownloadPopUp(fileId, gameId, referer, cookie);
  }

  // 2) DownloadPopUp Widget（免费账号，需登录 Cookie）
  function tryDownloadPopUp(fileId, gameId, referer, cookie) {
    if (!cookie) {
      return Promise.resolve(null);
    }
    var url = WEB_BASE + '/Core/Libs/Common/Widgets/DownloadPopUp?id=' + fileId + '&game_id=' + gameId;
    return httpRequest(url, {
      headers: {
        'Cookie': cookie,
        'Referer': referer,
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': UA
      }
    }).then(function (res) {
      if (res.ok && res.text) {
        var cdn = extractCdnUrl(res.text);
        if (cdn) {
          return unescapeHtml(cdn);
        }
      }
      return tryGenerateDownloadUrl(fileId, gameId, referer, cookie);
    }).catch(function () {
      return tryGenerateDownloadUrl(fileId, gameId, referer, cookie);
    });
  }

  // 3) GenerateDownloadUrl 接口（免费账号，需登录 Cookie）
  function tryGenerateDownloadUrl(fileId, gameId, referer, cookie) {
    if (!cookie) {
      return Promise.resolve(null);
    }
    var url = WEB_BASE + '/Core/Libs/Common/Managers/Downloads?GenerateDownloadUrl';
    return httpRequest(url, {
      method: 'POST',
      headers: {
        'Cookie': cookie,
        'Referer': referer,
        'X-Requested-With': 'XMLHttpRequest',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': UA
      },
      body: 'fid=' + fileId + '&game_id=' + gameId
    }).then(function (res) {
      if (res.ok && res.text) {
        var data = safeJsonParse(res.text);
        if (data && data.url) {
          return data.url;
        }
      }
      return null;
    }).catch(function () {
      return null;
    });
  }

  // 是否为旧版本文件（category 枚举为 OLD_VERSION，或 categoryId 为 4/5 时判定）
  function isOldVersion(f) {
    var c = f.category || '';
    if (typeof c === 'string' && c.toUpperCase() === 'OLD_VERSION') {
      return true;
    }
    var ci = parseInt(f.categoryId, 10);
    return ci === 4 || ci === 5;
  }

  // 构造单个文件（file -> gopeed FileInfo 结构）
  function buildFileEntry(f, name, gameDomain, modId, cookie) {
    return {
      name: name,
      size: Number(f.sizeInBytes) || 0,
      req: {
        url: f.__cdnUrl,
        extra: {
          header: (function () {
            var h = {
              'User-Agent': UA,
              'Referer': WEB_BASE + '/' + gameDomain + '/mods/' + modId
            };
            if (cookie) {
              h['Cookie'] = cookie;
            }
            return h;
          })()
        }
      }
    };
  }

  /* ==================== 主处理逻辑 ==================== */

  // Mod 页面：获取文件列表并为每个文件生成 CDN 直链
  function handleMod(ctx, parsed, settings) {
    var cookie = (settings.cookie || '').trim();
    var apiKey = (settings.apiKey || '').trim();
    var needAuth = !cookie && !apiKey;

    return resolveGameId(parsed.game).then(function (gameId) {
      if (!gameId) {
        throw new MessageError('无法解析游戏域名：' + parsed.game);
      }
      return getModFiles(parsed.modId, gameId).then(function (modFiles) {
        if (!modFiles.length) {
          throw new MessageError('未找到该 Mod 的任何文件（modId=' + parsed.modId + '）');
        }

        var files = modFiles;
        // 指定了 file_id 时只下载该文件
        if (parsed.fileId !== null && parsed.fileId !== undefined) {
          var target = [];
          for (var i = 0; i < modFiles.length; i++) {
            if (modFiles[i].fileId === parsed.fileId) {
              target.push(modFiles[i]);
            }
          }
          if (!target.length) {
            throw new MessageError('未找到指定文件（file_id=' + parsed.fileId + '），请确认该 Mod 下存在此文件');
          }
          files = target;
        } else if (!settings.includeOldVersions) {
          var filtered = files.filter(function (f) { return !isOldVersion(f); });
          if (filtered.length) {
            files = filtered;
          }
        }

        var names = buildUniqueFileNames(files);
        // 逐个生成 CDN 链接
        return generateCdnLinks(files, gameId, parsed.game, parsed.modId, cookie, apiKey).then(function (withCdn) {
          if (!withCdn.length) {
            if (needAuth) {
              throw new MessageError('无法生成下载链接：请在扩展设置中配置 Nexus Mods 登录 Cookie（或 Premium API Key）。未登录时 nexusmods.com 会拦截匿名访问。');
            }
            throw new MessageError('未能为任何文件生成下载链接，请检查 Cookie / API Key 是否有效或已过期');
          }
          var outFiles = [];
          for (var j = 0; j < withCdn.length; j++) {
            outFiles.push(buildFileEntry(withCdn[j], names[j], parsed.game, parsed.modId, cookie));
          }
          return getModName(parsed.modId, gameId).then(function (modName) {
            ctx.res = {
              name: modName,
              files: outFiles
            };
          });
        });
      });
    });
  }

  // 依次为每个文件生成 CDN 链接，跳过失败的文件
  function generateCdnLinks(files, gameId, gameDomain, modId, cookie, apiKey) {
    var result = [];
    var chain = Promise.resolve();
    for (var i = 0; i < files.length; i++) {
      (function (f) {
        chain = chain.then(function () {
          return getCdnUrl(f.fileId, gameId, gameDomain, modId, cookie, apiKey).then(function (cdnUrl) {
            if (cdnUrl) {
              f.__cdnUrl = cdnUrl;
              result.push(f);
            }
          });
        });
      })(files[i]);
    }
    return chain.then(function () {
      return result;
    });
  }

  // 搜索：返回每个结果的 primary 文件的 CDN 直链
  function handleSearch(ctx, parsed, settings) {
    var cookie = (settings.cookie || '').trim();
    var apiKey = (settings.apiKey || '').trim();
    var gameDomain = parsed.game || (settings.defaultGame || '').trim();
    if (!gameDomain) {
      throw new MessageError('搜索需要指定游戏：请在搜索链接中追加 &game=游戏域名（如 skyrimspecialedition），或在扩展设置中配置默认游戏');
    }
    var keyword = parsed.keyword.trim();
    if (!keyword) {
      throw new MessageError('搜索关键词为空');
    }

    var maxResults = parseInt(settings.maxResults, 10);
    if (!maxResults || maxResults < 1) {
      maxResults = 10;
    }
    maxResults = Math.min(maxResults, 50);

    return searchMods(keyword, gameDomain, maxResults, settings.sort).then(function (nodes) {
      if (!nodes.length) {
        throw new MessageError('未搜索到与“' + keyword + '”相关的 Mod');
      }
      return resolveGameId(gameDomain).then(function (gameId) {
        var outFiles = [];
        var chain = Promise.resolve();
        for (var i = 0; i < nodes.length; i++) {
          (function (node) {
            chain = chain.then(function () {
              return getModFiles(node.modId, gameId).then(function (modFiles) {
                if (!modFiles.length) {
                  return;
                }
                var target = null;
                for (var k = 0; k < modFiles.length; k++) {
                  if (modFiles[k].primary) {
                    target = modFiles[k];
                    break;
                  }
                }
                if (!target) {
                  target = modFiles[0];
                }
                return getCdnUrl(target.fileId, gameId, gameDomain, node.modId, cookie, apiKey).then(function (cdnUrl) {
                  if (cdnUrl) {
                    target.__cdnUrl = cdnUrl;
                    var displayName = sanitizeName(node.name) + ' - ' + target.name;
                    outFiles.push(buildFileEntry(target, displayName, gameDomain, node.modId, cookie));
                  }
                });
              }).catch(function (e) {
                gopeed.logger.warn('跳过 Mod ' + node.modId + ': ' + (e && e.message ? e.message : String(e)));
              });
            });
          })(nodes[i]);
        }
        return chain.then(function () {
          if (!outFiles.length) {
            throw new MessageError('未能为搜索结果生成下载链接：请检查扩展设置中的 Cookie / API Key 是否有效');
          }
          ctx.res = {
            name: '搜索-' + sanitizeName(keyword),
            files: outFiles
          };
        });
      });
    });
  }

  /* ==================== 事件注册 ==================== */

  gopeed.events.onResolve(async function (ctx) {
    try {
      var parsed = parseNexusUrl(ctx.req.url);
      if (!parsed) {
        throw new MessageError('不是有效的 Nexus Mods 链接：' + ctx.req.url);
      }
      var settings = gopeed.settings || {};
      if (parsed.type === 'search') {
        await handleSearch(ctx, parsed, settings);
      } else {
        await handleMod(ctx, parsed, settings);
      }
    } catch (e) {
      gopeed.logger.error('NexusMods 扩展错误: ' + (e && e.message ? e.message : String(e)));
      throw e;
    }
  });
})();