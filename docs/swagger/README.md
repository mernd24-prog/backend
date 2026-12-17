# Project Swagger / OpenAPI

From `backend/`:

```sh
npm run swagger:generate
npm run swagger:check
npm run swagger:serve
```

Standalone UI: **http://127.0.0.1:4001/api/v1/docs/**. This server does not start databases, workers or cron jobs. Select `http://localhost:4000` in Swagger's Servers dropdown before trying requests against a local backend.

Normal backend UI: **http://localhost:4000/api/v1/docs/**. Specification: **/api/v1/openapi.json**. Use the configured backend port and API_PREFIX if different. Assets are served locally without a CDN. Enter a JWT through Authorize; authorization is not persisted across reloads. Try it out sends real requests and can change application data.

## Coverage

`openapi.json` covers 920 mounted route registrations represented as 864 distinct operations, including health, readiness, monitoring, documentation and development file serving. All 44 route files are loaded. `coverage.json` lists all files and 63 duplicate method/path registrations. The first registration is primary; later registrations remain in `x-additional-registrations`, preserving Express registration order. OpenAPI allows one operation per method/path.

Includes authentication/portal recovery, users/KYC, products/catalog, carts/wishlists, orders, cancellations, payments/webhooks, sellers/onboarding/banking/commissions, notifications/preferences, analytics/CA reports/imports/exports, pricing/coupons/dynamic pricing, wallets, platform masters/aliases, CMS, support/admin support, WhatsApp/webhooks, stock notifications, referrals/influencers, admin/global management, commerce settings, tax, subscriptions, RBAC, warranty, loyalty, recommendations, returns, delivery/shipping/inventory, deals, home, uploads, metadata and search.

Joi contracts provide body schemas, query/path parameters, required fields, enums, formats, defaults and bounds. Legacy inline Joi calls are extracted too. Original descriptions remain in `x-joi` and `x-validation` references. Conditional/custom rules execute in the application; inspect validation source for their full behavior. Multipart files/arrays, inherited authentication, explicit roles/actions/permissions/module checks, organization context, controller-read headers and explicit response status codes are included where observable.

`x-handlers` links operations to deduplicated source snapshots, preserving inline checks and response expressions. `x-realtime` describes Socket.IO authentication, order-room joins and emitted events. Socket.IO is separate from HTTP operations because OpenAPI does not describe that protocol. Frontend screens, internal jobs and outbound provider calls are not backend HTTP endpoints.

## Accuracy boundaries

This is a complete mounted-route inventory, not a claim that every dynamic response or business rule has a statically known schema. Service/database response shapes remain unconstrained. Inferred fields without declared validation remain untyped. Some validation occurs deeper in services/middleware and requires source review; limitations are recorded in the coverage report.

Effective access also depends on RBAC/ABAC policy and user/organization state. Monitor controls require same-origin checks and `X-Monitor-Control: 1`. The application verifies webhook signatures; Swagger cannot generate provider signatures.

After route, handler or validation changes, regenerate and run `swagger:check`. It checks staleness, OpenAPI validity, route-file coverage, operation ID uniqueness, path parameters, generated portal routes, inherited auth, nested admin routes, inline validation and multipart uploads. No databases are required. Run `npm run swagger:test` for the HTTP smoke test of the UI, JSON and local assets under Helmet.

Upload byte limits represent default configuration; document upload limits can be changed with `MAX_DOCUMENT_UPLOAD_BYTES`. The standalone server port can be changed with `SWAGGER_PORT`.
