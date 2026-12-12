"use strict";
// ──────────────────────────────────────────────────────────────────
// Screen visibility tests — DEBT-23.
//
// `ScreensService.findMany` must apply the visibility filters for every
// caller: a role-less authenticated caller (present-but-empty scope map) and
// an anonymous caller (no request context) both hold no grants, so
// `visibleToPermissions` rows are denied; granted callers and super admins
// keep their rows. These tests run against the built dist (node --test):
//
//   npm run build && npm test
// ──────────────────────────────────────────────────────────────────
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ScreensService } = require("../dist/index.js");

// ── Fixtures ─────────────────────────────────────────────────────

function screen(overrides = {}) {
	return {
		id: overrides.id ?? 1,
		name: overrides.name ?? `screen-${overrides.id ?? 1}`,
		moduleId: overrides.moduleId ?? 10,
		tenantId: overrides.tenantId ?? null,
		tenantRequirement: overrides.tenantRequirement ?? "any",
		visibleToPermissions: overrides.visibleToPermissions ?? null,
		requiredTier: overrides.requiredTier ?? null,
		requiresFeature: overrides.requiresFeature ?? null,
		meta: overrides.meta ?? null,
		isActive: true,
	};
}

const GATED_PLATFORM = screen({
	id: 1001,
	name: "entities",
	moduleId: 1000,
	visibleToPermissions: [{ resource: "users", action: "read", scope: "all" }],
});

const GATED_ORDERS = screen({
	id: 2001,
	name: "orders-list",
	moduleId: 2000,
	visibleToPermissions: [{ resource: "orders", action: "read" }],
});

const UNGATED = screen({ id: 3001, name: "profile", moduleId: 3000 });

const TENANT_ONLY = screen({
	id: 4001,
	name: "team",
	moduleId: 4000,
	tenantRequirement: "tenant",
});

const FEATURE_GATED = screen({
	id: 5001,
	name: "multi-menu",
	moduleId: 5000,
	requiresFeature: "multi_menu",
});

/**
 * Build a ScreensService with fake repo / request context / capability.
 *
 * `identity` mixes the values the auth guard would put in CLS:
 *   { userId, tenantId, isSuperAdmin, scopeMap }
 * Omit it entirely to model an anonymous, context-less request.
 */
function buildService({
	rows,
	identity,
	canAccess = async () => true,
	featureEnabled = async () => false,
} = {}) {
	const repo = {
		async findMany() {
			return {
				data: rows.map((row) => ({ ...row })),
				total: rows.length,
				page: 1,
				limit: null,
				totalPages: 1,
			};
		},
		getScopeContext() {
			return identity
				? {
						userId: identity.userId,
						tenantId: identity.tenantId,
						isSuperAdmin: identity.isSuperAdmin ?? false,
						scopeMap: identity.scopeMap ?? {},
					}
				: undefined;
		},
	};

	const requestContext = identity
		? {
				getUserId: () => identity.userId,
				getTenantId: () => identity.tenantId,
				getEffectiveTenantId: () => identity.tenantId,
				getIsSuperAdmin: () => identity.isSuperAdmin ?? false,
				getLocale: () => "en",
				getScopeMap: () => identity.scopeMap ?? {},
			}
		: undefined;

	const modulesRepo = { selectMany: async () => [] };
	const capability = {
		canAccess,
		isFeatureEnabled: featureEnabled,
	};

	return new ScreensService(
		repo,
		undefined, // access
		requestContext,
		undefined, // translationService
		undefined, // screenContextsRepo
		modulesRepo,
		undefined, // componentsRepo
		capability,
		undefined, // cls
	);
}

const ids = (result) => result.data.map((row) => row.id);

// ── Anonymous (no request context at all) ────────────────────────

test("anonymous caller does not see permission-gated screens (fail closed)", async () => {
	const svc = buildService({ rows: [GATED_PLATFORM, GATED_ORDERS, UNGATED] });
	const result = await svc.findMany({});

	assert.deepEqual(ids(result), [UNGATED.id]);
});

test("anonymous caller does not see feature-gated screens", async () => {
	const svc = buildService({
		rows: [UNGATED, FEATURE_GATED],
		canAccess: async (row) => !row.requiresFeature,
	});
	const result = await svc.findMany({});

	assert.deepEqual(ids(result), [UNGATED.id]);
});

// ── Authenticated, role-less (present-but-empty scope map) ───────

test("role-less authenticated caller is denied permission-gated screens (DEBT-23)", async () => {
	const svc = buildService({
		rows: [GATED_PLATFORM, GATED_ORDERS, UNGATED],
		identity: {
			userId: "user-1",
			tenantId: "tenant-1",
			isSuperAdmin: false,
			scopeMap: {},
		},
	});
	const result = await svc.findMany({});

	assert.deepEqual(ids(result), [UNGATED.id]);
});

test("role-less authenticated caller still gets the screens its tenant may see", async () => {
	const svc = buildService({
		rows: [UNGATED, TENANT_ONLY],
		identity: {
			userId: "user-1",
			tenantId: "tenant-1",
			isSuperAdmin: false,
			scopeMap: {},
		},
	});
	const result = await svc.findMany({});

	assert.deepEqual(ids(result), [UNGATED.id, TENANT_ONLY.id]);
});

// ── Granted callers — unchanged ──────────────────────────────────

test("granted caller keeps the screens its scopes satisfy", async () => {
	const svc = buildService({
		rows: [GATED_PLATFORM, GATED_ORDERS, UNGATED],
		identity: {
			userId: "user-2",
			tenantId: "tenant-1",
			isSuperAdmin: false,
			// "tenant" satisfies the owner-default "own" requirement; it does not
			// satisfy the platform row's "all" requirement.
			scopeMap: { orders: ["tenant"] },
		},
	});
	const result = await svc.findMany({});

	assert.deepEqual(ids(result), [GATED_ORDERS.id, UNGATED.id]);
});

test("granted caller with an all-scoped grant keeps the platform rows", async () => {
	const svc = buildService({
		rows: [GATED_PLATFORM, GATED_ORDERS, UNGATED],
		identity: {
			userId: "user-3",
			tenantId: null,
			isSuperAdmin: false,
			scopeMap: { users: ["all"], orders: ["tenant"] },
		},
	});
	const result = await svc.findMany({});

	assert.deepEqual(ids(result), [
		GATED_PLATFORM.id,
		GATED_ORDERS.id,
		UNGATED.id,
	]);
});

// ── Super admin — unchanged ──────────────────────────────────────

test("super admin bypasses tenant requirements and keeps gated rows", async () => {
	const svc = buildService({
		rows: [GATED_PLATFORM, TENANT_ONLY, UNGATED],
		identity: {
			userId: "admin-1",
			tenantId: undefined,
			isSuperAdmin: true,
			scopeMap: { users: ["all"] },
		},
	});
	const result = await svc.findMany({});

	assert.deepEqual(ids(result), [
		GATED_PLATFORM.id,
		TENANT_ONLY.id,
		UNGATED.id,
	]);
});

// ── Row ownership (tenant overrides) ─────────────────────────────

test("a tenant-owned screen is visible only to its own tenant", async () => {
	const identity = {
		userId: "user-5",
		tenantId: "tenant-1",
		isSuperAdmin: false,
		scopeMap: { screens: ["tenant"] },
	};
	const own = screen({ id: 7001, tenantId: "tenant-1" });
	const foreign = screen({ id: 7002, tenantId: "tenant-2" });

	const svc = buildService({ rows: [own, foreign, UNGATED], identity });
	assert.deepEqual(ids(await svc.findMany({})), [own.id, UNGATED.id]);
});

test("a super admin keeps tenant-owned screens (bypass)", async () => {
	const own = screen({ id: 7101, tenantId: "tenant-1" });
	const foreign = screen({ id: 7102, tenantId: "tenant-2" });

	const svc = buildService({
		rows: [own, foreign, UNGATED],
		identity: {
			userId: "admin-2",
			tenantId: undefined,
			isSuperAdmin: true,
			scopeMap: { users: ["all"] },
		},
	});
	assert.deepEqual(ids(await svc.findMany({})), [
		own.id,
		foreign.id,
		UNGATED.id,
	]);
});

// ── hiddenWhenFeature ────────────────────────────────────────────
test("hides a hiddenWhenFeature screen once the feature is enabled for the tenant", async () => {
	const hiddenWhen = screen({
		id: 6001,
		name: "default-menu",
		moduleId: 6000,
		meta: { hiddenWhenFeature: "multi_menu" },
	});
	const identity = {
		userId: "user-4",
		tenantId: "tenant-1",
		isSuperAdmin: false,
		scopeMap: { menus: ["tenant"] },
	};

	const before = await buildService({
		rows: [hiddenWhen, UNGATED],
		identity,
		featureEnabled: async () => false,
	});
	assert.deepEqual(ids(await before.findMany({})), [hiddenWhen.id, UNGATED.id]);

	const after = await buildService({
		rows: [hiddenWhen, UNGATED],
		identity,
		featureEnabled: async (name) => name === "multi_menu",
	});
	assert.deepEqual(ids(await after.findMany({})), [UNGATED.id]);
});
