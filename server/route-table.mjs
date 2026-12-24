import { createRouter } from './http-router.mjs';
import { guardianRoutes } from './guardian-routes.mjs';
import { publicRoutes } from './public-routes.mjs';
import { adminRoutes } from './admin-routes.mjs';
import { deviceRoutes } from './device-routes.mjs';

/**
 * Single route table for the main VIGIL HTTP server. Route objects carry their
 * access class and Guardian-mode allowlist flag so dispatch and contract tests
 * read the same source of truth.
 */
export function createRouteTable(ctx) {
  return createRouter([
    guardianRoutes(ctx),
    publicRoutes(ctx),
    adminRoutes(ctx),
    deviceRoutes(ctx),
  ]);
}
