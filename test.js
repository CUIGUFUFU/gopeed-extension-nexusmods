/**
 * Gopeed Nexus Mods 扩展 —— 功能测试与兼容性测试
 *
 * 测试方式：
 *   - 使用 Node.js vm 模块模拟 goja 运行时环境
 *   - 注入 mock gopeed 对象（events/settings/logger/storage）
 *   - 默认使用 mock 网络层（可验证 CDN 提取、fallback 逻辑、资源结构）
 *   - 设置环境变量 TEST_REAL=1 可额外执行真实 Nexus GraphQL API 连通性测试
 */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const INDEX_SRC = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  [PASS] ' + name);
  } catch (e) {
    failed++;
    failures.push(name);
    console.log('  [FAIL] ' + name + ' -> ' + (e && e.message ? e.message : String(e)));
  }
}
function ok(cond, msg) { if (!cond) { throw new Error(msg || '断言失败'); } }
function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error((msg || '不相等') + ' => 期望: ' + JSON.stringify(expected) + ', 实际: ' + JSON.stringify(actual));
  }
}

/* ==================== 网络 mock ==================== */

const MOCK_MOD_FILES = [
  { fileId: 1001, primary: 1, name: 'Main File.zip',      version: '1.0', category: 'MAIN',        categoryId: 1, date: '2024-01-01T00:00:00Z', sizeInBytes: '1048576' },
  { fileId: 1002, primary: 0, name: 'Optional Patch.rar', version: '1.0', category: 'OPTIONAL',    categoryId: 3, date: '2024-01-02T00:00:00Z', sizeInBytes: '2097152' },
  { fileId: 1003, primary: 0, name: 'Old Version.zip',    version: '0.9', category: 'OLD_VERSION', categoryId: 4, date: '2023-12-01T00:00:00Z', sizeInBytes: '524288' }
];
const MOCK_SEARCH_NODES = [
  { modId: 3863, name: 'SkyUI', summary: 'Elevates and improves the user interface', downloads: 950000, endorsements: 210000 },
  { modId: 30379, name: 'Skyrim Script Extender', summary: 'Extends the scripting capabilities', downloads: 760000, endorsements: 160000 }
];
const CLOUDFLARE_PAGE = '<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing nexusmods.com</body></html>';
const DL_POPUP_HTML = '<div class="modal"><input type="text" id="dl_link" value="https://files.nexus-cdn.com/1001/Main%20File-1-0.zip?md5=abc123&amp;expires=1700000000" /></div>';
const GENERATE_URL_JSON = JSON.stringify({ url: 'https://files.nexus-cdn.com/generated/main-file.zip' });
const PREMIUM_CDN_JSON = JSON.stringify([{ name: 'Main File.zip', short_name: 'main', URI: 'https://cdn.premium.example.com/main-file.zip' }]);

// 可动态配置的 mock 网络行为
const NET = {
  downloadPopUpOk: true,      // true=返回含 dl_link 的 HTML，false=返回 Cloudflare 拦截页
  premium: false,             // true=模拟 Premium API Key 成功
  realGraphql: false,         // true=GraphQL 请求走真实网络
  rejectUnknown: true         // 未匹配的请求是否抛错
};

function mockFetch(input, options) {
  const url = typeof input === 'string' ? input : input.url;
  const body = options && options.body;

  // 1) GraphQL v2
  if (url.indexOf('api.nexusmods.com/v2/graphql') >= 0) {
    if (NET.realGraphql) {
      return fetch(url, options);
    }
    const parsed = JSON.parse(body);
    const q = parsed.query || '';
    let data;
    if (q.indexOf('game(domainName') >= 0) {
      data = { game: { id: 1704 } };
    } else if (q.indexOf('modFiles(') >= 0) {
      data = { modFiles: MOCK_MOD_FILES };
    } else if (q.indexOf('mod(modId') >= 0) {
      data = { mod: { name: 'SkyUI' } };
    } else if (q.indexOf('mods(filter') >= 0) {
      data = { mods: { totalCount: MOCK_SEARCH_NODES.length, nodes: MOCK_SEARCH_NODES } };
    } else {
      data = {};
    }
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify({ data: data })); } });
  }

  // 2) 官方 V1 下载链接（Premium）
  if (url.indexOf('download_link.json') >= 0) {
    if (NET.premium) {
      return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(PREMIUM_CDN_JSON); } });
    }
    return Promise.resolve({ ok: false, status: 403, text: function () { return Promise.resolve('{"message":"premium required"}'); } });
  }

  // 3) DownloadPopUp
  if (url.indexOf('Widgets/DownloadPopUp') >= 0) {
    const html = NET.downloadPopUpOk ? DL_POPUP_HTML : CLOUDFLARE_PAGE;
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(html); } });
  }

  // 4) GenerateDownloadUrl
  if (url.indexOf('GenerateDownloadUrl') >= 0) {
    return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(GENERATE_URL_JSON); } });
  }

  // 5) 其他
  if (NET.rejectUnknown) {
    return Promise.reject(new Error('mock 未覆盖的请求: ' + url));
  }
  return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(''); } });
}

/* ==================== goja 沙箱 ==================== */

class SandboxMessageError extends Error {
  constructor(message) { super(message); this.message = message; }
}

function XhrStub() {
  throw new Error('测试环境下不应调用 XMLHttpRequest（fetch 已可用）');
}

function createSandbox(netConfig) {
  const captured = { handler: null };
  const log = (level) => function () {
    const msg = Array.prototype.slice.call(arguments).join(' ');
    if (process.env.DEBUG) { console.log('[gopeed.logger.' + level + '] ' + msg); }
  };
  const mockGopeed = {
    events: {
      onResolve: function (fn) { captured.handler = fn; }
    },
    settings: {},
    logger: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
    storage: { get: function () { return Promise.resolve(null); }, set: function () { return Promise.resolve(); } },
    info: { name: 'nexusmods', title: 'test', version: '1.0.0' }
  };

  const sandbox = {
    gopeed: mockGopeed,
    MessageError: SandboxMessageError,
    fetch: function (url, opts) { return mockFetch(url, opts); },
    URL: URL,
    XMLHttpRequest: XhrStub,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    console: console,
    net: netConfig
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(INDEX_SRC, sandbox, { filename: 'index.js' });
  sandbox.trigger = async function (url, settings) {
    mockGopeed.settings = Object.assign({}, {
      cookie: '', apiKey: '', defaultGame: '', includeOldVersions: false, maxResults: 10, sort: 'endorsements'
    }, settings);
    const ctx = { req: { url: url }, res: null };
    await captured.handler(ctx);
    return ctx;
  };
  sandbox.triggerExpectError = async function (url, settings) {
    let thrown = null;
    try { await sandbox.trigger(url, settings); } catch (e) { thrown = e; }
    return thrown;
  };
  return sandbox;
}

// 递归校验 ctx.res 是否符合 gopeed 的 Resource/FileInfo 结构
function validateResourceShape(res) {
  ok(res && typeof res === 'object', 'res 必须存在');
  ok(typeof res.name === 'string' && res.name.length > 0, 'res.name 必须是非空字符串');
  ok(Array.isArray(res.files) && res.files.length > 0, 'res.files 必须是非空数组');
  for (let i = 0; i < res.files.length; i++) {
    const f = res.files[i];
    ok(f && typeof f.name === 'string' && f.name.length > 0, 'file.name 必须是非空字符串');
    ok(typeof f.size === 'number', 'file.size 必须是数字');
    ok(f.req && typeof f.req.url === 'string' && f.req.url.indexOf('http') === 0, 'file.req.url 必须是 http(s) 直链');
    ok(f.req.extra && f.req.extra.header && typeof f.req.extra.header === 'object', 'file.req.extra.header 必须是对象');
    ok(typeof f.req.extra.header['User-Agent'] === 'string', 'file.req.extra.header 必须包含 User-Agent');
  }
}

/* ==================== 测试用例 ==================== */

async function run() {
  console.log('=== 1. manifest.json 规范校验 ===');
  await test('必填字段 name/title/version 存在', () => {
    ok(MANIFEST.name, 'name 缺失');
    ok(MANIFEST.title, 'title 缺失');
    ok(MANIFEST.version, 'version 缺失');
  });
  await test('scripts 声明 onResolve 事件且入口文件存在', () => {
    ok(Array.isArray(MANIFEST.scripts) && MANIFEST.scripts.length > 0, 'scripts 缺失');
    const s = MANIFEST.scripts[0];
    eq(s.event, 'onResolve', 'scripts[0].event');
    ok(Array.isArray(s.match.urls) && s.match.urls.indexOf('*://www.nexusmods.com/*') >= 0, 'match.urls 需匹配 www.nexusmods.com');
    ok(fs.existsSync(path.join(ROOT, s.entry)), '入口文件 ' + s.entry + ' 不存在');
  });
  await test('settings 每项包含 name/type/value', () => {
    ok(Array.isArray(MANIFEST.settings) && MANIFEST.settings.length > 0, 'settings 缺失');
    for (const st of MANIFEST.settings) {
      ok(st.name && st.type, '设置项缺少 name 或 type: ' + JSON.stringify(st));
    }
  });
  await test('manifest 与 gopeed Go 结构体兼容（options 必须为 {label,value} 对象数组）', () => {
    // 对应 Go 端 Setting.Options []*Option，其中 Option{Label, Value}
    // 若写成字符串数组，json.Unmarshal 会报错导致安装失败
    for (const st of MANIFEST.settings) {
      if (st.options !== undefined) {
        ok(Array.isArray(st.options), 'options 必须是数组: ' + st.name);
        for (const opt of st.options) {
          ok(opt && typeof opt === 'object' && !Array.isArray(opt), 'options 元素必须是对象: ' + st.name + ' -> ' + JSON.stringify(opt));
          ok(opt.label !== undefined && opt.value !== undefined, 'options 元素必须包含 label 和 value: ' + st.name);
        }
      }
    }
  });
  await test('settings type 仅限 string/number/boolean', () => {
    for (const st of MANIFEST.settings) {
      ok(['string', 'number', 'boolean'].indexOf(st.type) >= 0, '非法 type: ' + st.type);
    }
  });
  await test('index.js 未使用 Node 专属 API（require/Buffer/process）', () => {
    ok(!/\brequire\s*\(/.test(INDEX_SRC), '出现 require(');
    ok(!/\bBuffer\b/.test(INDEX_SRC), '出现 Buffer');
    ok(!/\bprocess\./.test(INDEX_SRC), '出现 process.');
    ok(!/\bmodule\.exports\b/.test(INDEX_SRC), '出现 module.exports');
  });

  console.log('=== 2. 无效链接与 URL 解析 ===');
  {
    const sb = createSandbox();
    await test('非 nexusmods 域名 -> MessageError', async () => {
      const e = await sb.triggerExpectError('https://example.com/foo', {});
      ok(e && e instanceof SandboxMessageError, '应抛出 MessageError, 实际: ' + (e && e.message));
    });
    await test('无效 nexusmods 链接 -> MessageError', async () => {
      const e = await sb.triggerExpectError('https://www.nexusmods.com/', {});
      ok(e && e.message.indexOf('不是有效的 Nexus Mods 链接') >= 0, '错误消息不符: ' + (e && e.message));
    });
    await test('搜索链接缺少关键词 -> MessageError', async () => {
      const e = await sb.triggerExpectError('https://www.nexusmods.com/search?game=skyrimspecialedition', {});
      ok(e, '应抛出错误');
    });
  }

  console.log('=== 3. Mod 页面解析与下载（无 Cookie 时应给出明确提示） ===');
  {
    const sb = createSandbox();
    await test('无 Cookie 无 APIKey -> MessageError 提示配置', async () => {
      const e = await sb.triggerExpectError('https://www.nexusmods.com/skyrimspecialedition/mods/3863', { cookie: '', apiKey: '' });
      ok(e && e.message.indexOf('Cookie') >= 0, '应提示配置 Cookie: ' + (e && e.message));
    });
    await test('Mod 页面 + Cookie -> 成功解析为多文件资源', async () => {
      const ctx = await sb.trigger('https://www.nexusmods.com/skyrimspecialedition/mods/3863', { cookie: 'sid=test' });
      const res = ctx.res;
      validateResourceShape(res);
      eq(res.name, 'SkyUI', '资源名应为 Mod 名');
      eq(res.files.length, 2, '默认应排除旧版本(3 个文件 -> 2 个)');
      eq(res.files[0].name, 'Main File.zip', '主文件');
      ok(res.files[0].req.url.indexOf('files.nexus-cdn.com') >= 0, 'req.url 应为 CDN 直链');
      ok(res.files[0].req.url.indexOf('&expires=') > 0, 'CDN URL 中的 & 应被还原（HTML 反转义）');
      eq(res.files[0].req.extra.header['Cookie'], 'sid=test', '下载请求应携带 Cookie');
      ok(res.files[0].req.extra.header['Referer'].indexOf('nexusmods.com/skyrimspecialedition/mods/3863') >= 0, '下载请求应携带 Referer');
    });
    await test('includeOldVersions=true 时包含全部文件', async () => {
      const ctx = await sb.trigger('https://www.nexusmods.com/skyrimspecialedition/mods/3863', { cookie: 'sid=test', includeOldVersions: true });
      eq(ctx.res.files.length, 3, '应包含旧版本');
    });
    await test('file_id 指定文件时只下载该文件（含旧版本）', async () => {
      const ctx = await sb.trigger('https://www.nexusmods.com/skyrimspecialedition/mods/3863?tab=files&file_id=1003', { cookie: 'sid=test' });
      eq(ctx.res.files.length, 1, '只返回指定文件');
      eq(ctx.res.files[0].name, 'Old Version.zip', '指定文件名称');
    });
    await test('file_id 不存在 -> MessageError', async () => {
      const e = await sb.triggerExpectError('https://www.nexusmods.com/skyrimspecialedition/mods/3863?tab=files&file_id=9999', { cookie: 'sid=test' });
      ok(e && e.message.indexOf('未找到指定文件') >= 0, '错误消息不符: ' + (e && e.message));
    });
    await test('DownloadPopUp 被 Cloudflare 拦截时回退 GenerateDownloadUrl', async () => {
      NET.downloadPopUpOk = false;
      try {
        const ctx = await sb.trigger('https://www.nexusmods.com/skyrimspecialedition/mods/3863', { cookie: 'sid=test' });
        ok(ctx.res.files.length > 0, '应有文件生成');
        eq(ctx.res.files[0].req.url, 'https://files.nexus-cdn.com/generated/main-file.zip', '应使用 GenerateDownloadUrl 生成的链接');
      } finally {
        NET.downloadPopUpOk = true;
      }
    });
  }

  console.log('=== 4. Premium API Key 路径 ===');
  {
    const sb = createSandbox();
    await test('配置 APIKey 时优先使用官方 V1 下载链接接口', async () => {
      NET.premium = true;
      try {
        const ctx = await sb.trigger('https://www.nexusmods.com/skyrimspecialedition/mods/3863', { apiKey: 'test-key' });
        eq(ctx.res.files[0].req.url, 'https://cdn.premium.example.com/main-file.zip', '应使用 Premium CDN');
      } finally {
        NET.premium = false;
      }
    });
  }

  console.log('=== 5. 搜索模式 ===');
  {
    const sb = createSandbox();
    await test('搜索未指定游戏 -> MessageError', async () => {
      const e = await sb.triggerExpectError('https://www.nexusmods.com/search?keyword=skyui', { defaultGame: '' });
      ok(e && e.message.indexOf('指定游戏') >= 0, '应提示指定游戏: ' + (e && e.message));
    });
    await test('搜索指定游戏 -> 返回每个 Mod 的主文件', async () => {
      const ctx = await sb.trigger('https://www.nexusmods.com/search?keyword=skyui&game=skyrimspecialedition', { cookie: 'sid=test' });
      validateResourceShape(ctx.res);
      eq(ctx.res.name, '搜索-skyui', '资源名');
      eq(ctx.res.files.length, MOCK_SEARCH_NODES.length, '文件数量应等于搜索结果数');
      eq(ctx.res.files[0].name, 'SkyUI - Main File.zip', '文件名应包含 Mod 名');
    });
    await test('N 网原生搜索链接 /{game}/search/?name= 同样支持', async () => {
      const ctx = await sb.trigger('https://www.nexusmods.com/skyrimspecialedition/search/?name=skyui', { cookie: 'sid=test' });
      ok(ctx.res.files.length > 0, '应返回搜索结果');
    });
    await test('defaultGame 设置可补全搜索游戏', async () => {
      const ctx = await sb.trigger('https://www.nexusmods.com/search?keyword=skyui', { defaultGame: 'skyrimspecialedition', cookie: 'sid=test' });
      ok(ctx.res.files.length > 0, '应使用默认游戏搜索');
    });
  }

  console.log('=== 6. 真实 Nexus GraphQL API 连通性（TEST_REAL=1 时执行） ===');
  if (process.env.TEST_REAL === '1') {
    await realApiTests();

    console.log('=== 7. 端到端测试（插件脚本 + 真实 GraphQL + mock CDN 页面） ===');
    const sb = createSandbox();
    NET.realGraphql = true;
    try {
      await test('端到端: Mod 页面 URL 解析为真实文件列表', async () => {
        const ctx = await sb.trigger('https://www.nexusmods.com/skyrimspecialedition/mods/12604', { cookie: 'sid=e2e' });
        validateResourceShape(ctx.res);
        console.log('        资源名: ' + ctx.res.name + ' | 文件数: ' + ctx.res.files.length);
        for (const f of ctx.res.files) {
          console.log('        - ' + f.name + ' (' + f.size + ' bytes) -> ' + f.req.url.slice(0, 60) + '...');
        }
      });
      await test('端到端: 搜索 URL 解析为真实搜索结果', async () => {
        const ctx = await sb.trigger('https://www.nexusmods.com/search?keyword=skyui&game=skyrimspecialedition', { cookie: 'sid=e2e', maxResults: 3 });
        validateResourceShape(ctx.res);
        console.log('        资源名: ' + ctx.res.name + ' | 结果文件数: ' + ctx.res.files.length);
      });
    } finally {
      NET.realGraphql = false;
    }
  } else {
    console.log('  [SKIP] 设置环境变量 TEST_REAL=1 可启用真实 API 测试');
  }

  console.log('');
  console.log('=============================');
  console.log('结果: ' + passed + ' 通过, ' + failed + ' 失败');
  if (failures.length) {
    console.log('失败用例: ' + failures.join('; '));
    process.exitCode = 1;
  }
}

async function realApiTests() {
  const gqlFetch = (query, variables) => {
    return fetch('https://api.nexusmods.com/v2/graphql', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Application-Name': 'gopeed-nexusmods-extension-test',
        'Accept': 'application/json',
        'User-Agent': 'gopeed-test'
      },
      body: JSON.stringify({ query: query, variables: variables })
    }).then((r) => r.json());
  };

  await test('真实 API: 解析游戏域名 skyrimspecialedition -> id', async () => {
    const d = await gqlFetch('query ($d: String!) { game(domainName: $d) { id name } }', { d: 'skyrimspecialedition' });
    ok(d && d.data && d.data.game && d.data.game.id === 1704, '游戏 ID 应为 1704, 实际: ' + JSON.stringify(d));
  });
  await test('真实 API: 搜索 mods（关键词 skyui）', async () => {
    const d = await gqlFetch('query ($f: ModsFilter!, $c: Int) { mods(filter: $f, sort: [{endorsements:{direction:DESC}}], count: $c) { totalCount nodes { modId name } } }', {
      f: {
        nameStemmed: [{ value: 'skyui', op: 'MATCHES' }],
        gameDomainName: [{ value: 'skyrimspecialedition', op: 'EQUALS' }]
      },
      c: 5
    });
    ok(d && d.data && d.data.mods && d.data.mods.nodes.length > 0, '应返回搜索结果: ' + JSON.stringify(d).slice(0, 300));
    ok(d.data.mods.nodes[0].modId && d.data.mods.nodes[0].name, '节点应包含 modId/name');
  });
  await test('真实 API: 获取 Mod 文件列表与名称（使用真实搜索结果）', async () => {
    const s = await gqlFetch('query ($f: ModsFilter!, $c: Int) { mods(filter: $f, count: $c) { nodes { modId } } }', {
      f: { nameStemmed: [{ value: 'skyui', op: 'MATCHES' }], gameDomainName: [{ value: 'skyrimspecialedition', op: 'EQUALS' }] },
      c: 1
    });
    const modId = String(s.data.mods.nodes[0].modId);
    const gameId = '1704';
    const f = await gqlFetch('query ($m: ID!, $g: ID!) { modFiles(modId: $m, gameId: $g) { fileId primary name version category categoryId sizeInBytes } }', { m: modId, g: gameId });
    ok(f && f.data && f.data.modFiles && f.data.modFiles.length > 0, '应返回文件列表: ' + JSON.stringify(f).slice(0, 300));
    const file0 = f.data.modFiles[0];
    ok(file0.fileId && file0.name, '文件应包含 fileId/name');
    ok(typeof file0.sizeInBytes === 'string', 'sizeInBytes 应为字符串（BigInt）');
    const m = await gqlFetch('query ($m: ID!, $g: ID!) { mod(modId: $m, gameId: $g) { name } }', { m: modId, g: gameId });
    ok(m && m.data && m.data.mod && m.data.mod.name, '应返回 Mod 名称: ' + JSON.stringify(m).slice(0, 200));
  });
}

run();
