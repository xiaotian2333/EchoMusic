import type { RouteLocationRaw, Router } from 'vue-router';

/**
 * 插件宿主导航桥（对齐 EchoMusicNext `EchoPluginNavigation` + `RouteController` 插件入口契约）。
 *
 * 与 EchoMusic 既有的 `ctx.router` 关系：
 * - `ctx.router` 仍是完整的 vue-router 实例，供 EchoMusic 原生插件直接写路由 name/path 跳转；
 * - `ctx.ui.navigation` 提供与 Next 插件一致的白名单、字段校验和 `{ name, resourceId, query, replace }`
 *   参数形态，方便同一插件在两侧使用同一套宿主页面跳转代码（含 `song-comments` 歌曲评论页）。
 */
export const HOST_NAVIGATION_ROUTES = [
  'home',
  'ranking',
  'free-listen',
  'recommend-songs',
  'discover-flow',
  'personal-fm',
  'explore',
  'recognize',
  'search',
  'song-detail',
  'song-comments',
  'mv-detail',
  'artist-detail',
  'album-detail',
  'playlist-detail',
  'favorites',
  'history',
  'cloud',
  'purchased',
  'profile',
  'listen-together',
  'themes',
  'plugin-management',
  'settings',
] as const;

export type HostNavigationRouteName = (typeof HOST_NAVIGATION_ROUTES)[number];

export interface HostNavigationTarget {
  name: string;
  resourceId?: string;
  query?: Record<string, string>;
  replace?: boolean;
}

export interface HostNavigationSnapshot {
  name: string;
  resourceId: string;
  query: Record<string, string>;
  canGoBack: boolean;
  canGoForward: boolean;
}

const ALLOWED_FIELDS = new Set(['name', 'resourceId', 'query', 'replace']);
const HOST_ROUTE_SET = new Set<string>(HOST_NAVIGATION_ROUTES);

const reject = (code: 'InvalidArgument' | 'Unavailable' | 'NotActive', message: string): never => {
  throw Object.assign(new Error(message), { code });
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const createPluginNavigationApi = (router: Router, isActive?: () => boolean) => {
  const active = () => (isActive ? isActive() : true);

  const available = (): string[] => {
    if (!active()) return [];
    return HOST_NAVIGATION_ROUTES.filter((name) => router.hasRoute(name));
  };

  const navigate = async (target: unknown): Promise<HostNavigationSnapshot> => {
    if (!isPlainRecord(target)) reject('InvalidArgument', 'Unknown host route');
    const input = target as Record<string, unknown>;
    const keys = Object.keys(input);
    const name = typeof input.name === 'string' ? input.name : '';
    if (!HOST_ROUTE_SET.has(name) || keys.length > 4 || typeof input.name !== 'string') {
      reject('InvalidArgument', 'Unknown host route');
    }
    for (const key of keys) {
      if (!ALLOWED_FIELDS.has(key)) reject('InvalidArgument', 'Unknown navigation field');
    }
    if (
      (input.replace !== undefined && typeof input.replace !== 'boolean') ||
      (input.resourceId !== undefined && typeof input.resourceId !== 'string') ||
      (input.query !== undefined && !isPlainRecord(input.query))
    ) {
      reject('InvalidArgument', 'Invalid navigation fields');
    }

    const rawQuery = (input.query ?? {}) as Record<string, unknown>;
    const queryKeys = Object.keys(rawQuery);
    const resource = typeof input.resourceId === 'string' ? input.resourceId : '';
    const searchText = rawQuery.q;
    if (
      resource.length > 512 ||
      queryKeys.length > 32 ||
      (name === 'search' && (typeof searchText !== 'string' || searchText.trim().length === 0))
    ) {
      reject('InvalidArgument', 'Invalid resource or search query');
    }
    for (const key of queryKeys) {
      const value = rawQuery[key];
      if (key.length > 128 || typeof value !== 'string' || value.length > 4096) {
        reject('InvalidArgument', 'Navigation query must contain bounded strings');
      }
    }

    if (!active()) reject('NotActive', 'Navigation requires an active plugin');

    const replace = input.replace === true;
    // Next goTo 会剔除 _t（刷新代次由宿主自己维护，不允许作为外部 query 透传）。
    const cleanQuery: Record<string, string> = {};
    for (const key of queryKeys) {
      if (key !== '_t') cleanQuery[key] = rawQuery[key] as string;
    }

    const record = router.getRoutes().find((route) => route.name === name);
    const hasIdParam = Boolean(record?.path.includes(':id'));
    // 对齐 Next RouteController::available + valid：页面必须已注册可用，含 :id 的路径必须给 resourceId。
    if (!router.hasRoute(name) || (hasIdParam && !resource)) {
      reject('Unavailable', 'Host page or resource is unavailable');
    }

    let location: RouteLocationRaw;
    if (name === 'home') {
      // Next navigateHome 跳到当前配置的首页入口；EchoMusic /main 由全局守卫解析配置的首页入口。
      location = { path: '/main', query: cleanQuery };
    } else if (hasIdParam) {
      location = { name, params: { id: resource }, query: cleanQuery };
    } else {
      location = { name, query: cleanQuery };
    }

    let failure: unknown;
    try {
      failure = replace ? await router.replace(location) : await router.push(location);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'InvalidArgument' || code === 'Unavailable' || code === 'NotActive') throw error;
      return reject('Unavailable', 'Host page or resource is unavailable');
    }

    // vue-router 守卫中止或重定向时 push/replace 会 resolve 一个 NavigationFailure 而非抛错：
    // 必须检查返回值与当前路由，未真正落到目标路由时拒绝，不能返回伪成功快照。
    const current = router.currentRoute.value;
    const landed = Boolean(current && String(current.name ?? '') === name);
    if (failure || !landed) {
      reject('Unavailable', 'Host navigation was cancelled or redirected');
    }

    const paramsId = current?.params?.id;
    const currentResource = Array.isArray(paramsId) ? paramsId[0] : paramsId;
    const back = typeof window !== 'undefined' ? window.history?.state?.back : null;
    const forward = typeof window !== 'undefined' ? window.history?.state?.forward : null;
    return {
      name: String(current?.name ?? name),
      resourceId:
        currentResource !== undefined && currentResource !== null
          ? String(currentResource)
          : resource,
      query: { ...cleanQuery },
      canGoBack: back !== null && back !== undefined,
      canGoForward: forward !== null && forward !== undefined,
    };
  };

  return { available, navigate };
};
