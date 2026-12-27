/**
 * Small method + path router used by the main HTTP server.
 *
 * Every route declares an access class (`public`, `admin`, `device`,
 * `direct-device`, `guardian-*`) so authorization stays tied to the route
 * definition instead of being duplicated across if/else chains. Route
 * handlers still perform any endpoint-specific checks (for example the
 * guardian stop proof or CSRF origin check on /api/companion).
 */
export const ACCESS = Object.freeze({
  PUBLIC: 'public',
  ADMIN: 'admin',
  DEVICE: 'device',
  GUARDIAN_DEVICE: 'guardian-device',
  GUARDIAN_ADMIN: 'guardian-admin',
  GUARDIAN_COMPANION: 'guardian-companion',
  GUARDIAN_SYSTEM: 'guardian-system',
});

function compilePath(path) {
  const parts = path.split('/').filter(Boolean);
  const keys = [];
  const pattern = parts
    .map((part) => {
      if (part.startsWith(':')) {
        keys.push(part.slice(1));
        return '([^/]+)';
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return {
    regex: new RegExp(`^/${pattern}$`),
    keys,
  };
}

export function createRouter(routeGroups = []) {
  const routes = routeGroups.flat().map((route) => ({
    ...route,
    ...compilePath(route.path),
  }));

  // Index only declared paths. Preserve declaration order when a parameter
  // route overlaps a literal or a conditional route declines a request.
  const methods = new Map();
  for (const route of routes) {
    if (!methods.has(route.method)) methods.set(route.method, { exact: new Map(), dynamic: [] });
    const { exact, dynamic } = methods.get(route.method);
    if (route.keys.length) dynamic.push(route);
    else {
      const path = '/' + route.path.split('/').filter(Boolean).join('/');
      if (!exact.has(path)) exact.set(path, []);
      exact.get(path).push(route);
    }
  }
  for (const [method, { exact, dynamic }] of methods) {
    for (const path of exact.keys()) {
      if (!dynamic.some(route => route.regex.test(path))) continue;
      exact.set(path, routes.filter(route => route.method === method && route.regex.test(path)));
    }
  }

  function match(method, pathname, params = []) {
    const index = methods.get(method);
    if (!index) return null;
    for (const route of index.exact.get(pathname) ?? index.dynamic) {
      const result = route.keys.length ? route.regex.exec(pathname) : null;
      if (route.keys.length && !result) continue;
      if (route.when && !route.when(params)) continue;
      return { route, params: result ? result.slice(1) : [] };
    }
    return null;
  }

  function describe() {
    return routes.map(({ method, path, access, guardianAllowed }) => ({
      method,
      path,
      access,
      guardianAllowed: Boolean(guardianAllowed),
    }));
  }

  return { routes, match, describe };
}

/**
 * Guardian mode is fail-closed: only explicitly marked paths stay reachable.
 * The initial-policy path is additionally allowed while onboarding is pending
 * (handled by the server when evaluating the allowlist).
 */
export function guardianAllowedPaths(routes) {
  return routes.filter((route) => route.guardianAllowed).map((route) => route.path);
}
