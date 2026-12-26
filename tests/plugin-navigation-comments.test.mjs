import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRouter, createMemoryHistory } = require('vue-router');

const loadBundled = (relativePath) => {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['vue', 'vue-router'],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
};

const { createPluginNavigationApi, HOST_NAVIGATION_ROUTES } = loadBundled(
  '../src/renderer/plugins/runtime/navigation.ts',
);
const { useRouteTabs } = loadBundled('../src/renderer/composables/useRouteTabs.ts');

/** 与 src/renderer/router/index.ts 对应的相关路由结构（内存 history 用于测试） */
const createHostRouter = () => {
  const view = { render: () => null };
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/main' },
      {
        path: '/main',
        component: view,
        children: [
          { path: '', name: 'sidebar-home', component: view },
          { path: 'home', name: 'home', component: view },
          { path: 'ranking', name: 'ranking', component: view },
          { path: 'search', name: 'search', component: view },
          { path: 'settings', name: 'settings', component: view },
          { path: 'detail/:id', name: 'song-detail', component: view },
          { path: 'comments/:id', name: 'song-comments', component: view },
          { path: 'album/:id', name: 'album-detail', component: view },
          { path: 'playlist/:id', name: 'playlist-detail', component: view },
          {
            path: 'plugin/:pluginId/:pageId',
            name: 'plugin-page',
            component: view,
          },
        ],
      },
      { path: '/login', name: 'login', component: view },
    ],
  });
};

test('ui.navigation 开放 song-comments 并维持白名单、参数与可用性校验', async () => {
  const router = createHostRouter();
  const nav = createPluginNavigationApi(router);

  const available = nav.available();
  assert.ok(available.includes('song-comments'));
  assert.ok(available.includes('song-detail'));
  assert.ok(!available.includes('plugin-page'));
  assert.ok(!available.includes('login'));
  assert.ok(
    available.every(
      (name, index) =>
        index === 0 ||
        HOST_NAVIGATION_ROUTES.indexOf(available[index - 1]) < HOST_NAVIGATION_ROUTES.indexOf(name),
    ),
    'available 按白名单顺序返回当前注册可用的子集',
  );

  // 对齐 Next 文档：name='song-comments' + resourceId + query（hash 可省略）。
  const snapshot = await nav.navigate({
    name: 'song-comments',
    resourceId: '32042818',
    query: { type: 'music', mixSongId: '32042818', hash: 'a'.repeat(32) },
  });
  assert.equal(snapshot.name, 'song-comments');
  assert.equal(snapshot.resourceId, '32042818');
  assert.equal(router.currentRoute.value.name, 'song-comments');
  assert.equal(router.currentRoute.value.path, '/main/comments/32042818');
  assert.equal(router.currentRoute.value.query.mixSongId, '32042818');
  assert.equal(router.currentRoute.value.query.type, 'music');

  // hash 未知时省略也能打开；_t 不允许由插件透传。
  const noHash = await nav.navigate({
    name: 'song-comments',
    resourceId: '123',
    query: { type: 'music', mixSongId: '123', _t: '123456' },
  });
  assert.deepEqual(noHash.query, { type: 'music', mixSongId: '123' });
  assert.equal(router.currentRoute.value.query._t, undefined);

  // 歌曲资料页走 song-detail。
  await nav.navigate({ name: 'song-detail', resourceId: '123' });
  assert.equal(router.currentRoute.value.name, 'song-detail');
  assert.equal(router.currentRoute.value.params.id, '123');

  // 缺 resourceId（:id 路由必填）返回 Unavailable，且不改变当前路由。
  await assert.rejects(
    nav.navigate({ name: 'song-comments', query: { type: 'music' } }),
    (error) => error.code === 'Unavailable',
  );
  assert.equal(router.currentRoute.value.name, 'song-detail');

  // 未开放白名单的路由名与非字符串 query 值拒绝为 InvalidArgument。
  for (const bad of [
    { name: 'plugin-page' },
    { name: 'login' },
    { name: 'private-login' },
    { name: 'song-comments', resourceId: '1', query: { mixSongId: 123 } },
    { name: 'song-comments', resourceId: '1', extra: true },
    { name: 'song-comments', resourceId: '1', replace: 'yes' },
    { name: 'search', query: { q: '   ' } },
  ]) {
    await assert.rejects(nav.navigate(bad), (error) => error.code === 'InvalidArgument');
  }

  // search 带 q、replace 覆盖当前历史项正常工作。
  await nav.navigate({ name: 'search', query: { q: '周杰伦' }, replace: true });
  assert.equal(router.currentRoute.value.name, 'search');
  assert.equal(router.currentRoute.value.query.q, '周杰伦');

  // 插件停用（isActive=false）后 available 为空、navigate 拒绝 NotActive。
  let active = false;
  const inactiveNav = createPluginNavigationApi(router, () => active);
  assert.deepEqual(inactiveNav.available(), []);
  await assert.rejects(
    inactiveNav.navigate({ name: 'song-comments', resourceId: '123' }),
    (error) => error.code === 'NotActive',
  );
});

test('ui.navigation 在守卫中止或重定向未落到目标路由时拒绝为 Unavailable，不返回伪成功快照', async () => {
  const router = createHostRouter();
  router.beforeEach((to) => {
    if (to.name === 'settings') return false;
    if (to.name === 'ranking') return { name: 'home' };
    return true;
  });
  await router.push('/main/detail/123?type=music');
  await router.isReady();

  const nav = createPluginNavigationApi(router);

  // 守卫返回 false 中止跳转：router.push 会 resolve NavigationFailure 而不抛错。
  await assert.rejects(nav.navigate({ name: 'settings' }), (error) => error.code === 'Unavailable');
  assert.equal(router.currentRoute.value.name, 'song-detail', '守卫中止后仍停留在原路由');

  // replace 模式同样检查 NavigationFailure 返回值。
  await assert.rejects(
    nav.navigate({ name: 'settings', replace: true }),
    (error) => error.code === 'Unavailable',
  );
  assert.equal(router.currentRoute.value.name, 'song-detail');

  // 守卫重定向到其他路由：即使已离开原页面，也不能把请求参数包装成目标页成功快照。
  await assert.rejects(nav.navigate({ name: 'ranking' }), (error) => error.code === 'Unavailable');
  assert.equal(router.currentRoute.value.name, 'home');

  // 未被拦截的正常跳转仍返回真实落地快照。
  const ok = await nav.navigate({ name: 'song-comments', resourceId: '321' });
  assert.equal(ok.name, 'song-comments');
  assert.equal(ok.resourceId, '321');
  assert.equal(router.currentRoute.value.name, 'song-comments');
});

test('真实路由表注册 /main/comments/:id 为 song-comments 并复用 SongDetail 页面', () => {
  const routerSource = readFileSync(
    new URL('../src/renderer/router/index.ts', import.meta.url),
    'utf8',
  );
  const block =
    /\{\s*\/\/[^\n]*\n\s*path: 'comments\/:id',[\s\S]*?\n\s*\},/.exec(routerSource)?.[0] ??
    /path: 'comments\/:id'[\s\S]*?\n\s*\},/.exec(routerSource)?.[0];
  assert.ok(block, 'router/index.ts 应包含 song-comments 路由定义');
  assert.match(block, /name: 'song-comments'/);
  assert.match(block, /import\('@\/views\/details\/SongDetail\.vue'\)/);
  assert.match(block, /commentTab/);

  // MainLayout 按组件名 song-detail-page 排除缓存：song-comments 与 Next 一样不缓存旧实例。
  const layoutSource = readFileSync(
    new URL('../src/renderer/layouts/MainLayout.vue', import.meta.url),
    'utf8',
  );
  assert.match(layoutSource, /'song-detail-page'/);
});

test('song-comments 默认落评论标签页，显式 tab/mainTab 仍可覆盖并回写 query', async () => {
  const { defineComponent, h, nextTick } = require('vue');
  const router = createHostRouter();
  await router.push('/main/detail/123?type=music');
  await router.isReady();

  const optionsFor = (isComments) => ({
    tab: isComments
      ? ['comment', 'detail', 'data', 'interaction']
      : ['detail', 'data', 'interaction', 'comment'],
    commentTab: ['all', 'classify', 'hotword'],
  });

  const { createRenderer } = require('vue');
  const node = (type) => ({ type, children: [], parent: null });
  const renderer = createRenderer({
    createElement: node,
    createText: node,
    createComment: node,
    setText() {},
    setElementText() {},
    patchProp() {},
    insert(child, parent) {
      child.parent = parent;
      parent.children.push(child);
    },
    remove(child) {
      if (!child.parent) return;
      const index = child.parent.children.indexOf(child);
      if (index >= 0) child.parent.children.splice(index, 1);
      child.parent = null;
    },
    parentNode: (child) => child.parent,
    nextSibling: () => null,
  });

  const mountAt = async (path, isComments) => {
    await router.push(path);
    await router.isReady();
    let tabs;
    const App = defineComponent({
      setup() {
        const result = useRouteTabs(optionsFor(isComments), { tab: 'mainTab' });
        tabs = result;
        return () => h('div');
      },
    });
    const app = renderer.createApp(App);
    app.use(router);
    app.mount(node('root'));
    return { tabs, stop: () => app.unmount() };
  };

  const commentsPage = await mountAt('/main/comments/123?type=music&mixSongId=123', true);
  assert.equal(commentsPage.tabs.state.tab.value, 'comment');
  assert.equal(commentsPage.tabs.state.commentTab.value, 'all');
  commentsPage.stop();

  const explicitTab = await mountAt('/main/comments/123?type=music&tab=detail', true);
  assert.equal(explicitTab.tabs.state.tab.value, 'detail');
  explicitTab.stop();

  const detailPage = await mountAt('/main/detail/123?type=music', false);
  assert.equal(detailPage.tabs.state.tab.value, 'detail');
  detailPage.stop();

  await nextTick();
});
