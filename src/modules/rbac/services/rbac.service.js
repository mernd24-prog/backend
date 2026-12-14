const { logger } = require("../../../shared/logger/logger");
const { modulePresentation, savedModulePresentation } = require("../../../shared/auth/admin-module-presentation");
const { canonicalModules, modulesForRole, moduleCode, supportedActions, isNavigationModule } = require("../../../shared/auth/rbac-module-policy");
const { v4: uuidv4 } = require("uuid");
const { RbacRepository } = require("../repositories/rbac.repository");
const { AppError } = require("../../../shared/errors/app-error");
const { ROLES } = require("../../../shared/constants/roles");
const { UserModel } = require("../../user/models/user.model");
const { cleanModuleName } = require("../../../shared/auth/module-access");
const {
  DEFAULT_PLATFORM_MODULES,
  DEFAULT_SELLER_MODULES,
} = require("../../../shared/auth/module-catalog");
const {
  PERMISSION_ACTIONS,
  SIDEBAR_PERMISSION_ACTIONS,
  modulePermissionAssignmentsWithImplicitView,
  actionsWithImplicitView,
  normalizePermissionAction,
  permissionSlug,
} = require("../../../shared/auth/rbac-permissions");
const {
  SESSION_INVALIDATION_REASONS,
  makeSessionInvalidationUpdate,
} = require("../../../shared/auth/session-state");
const { RbacAuditLog, PermissionTemplate } = require("../../../infrastructure/sequelize/models");

const slugifyModule = (value = "") =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

const toRouteCode = (routePath = "") =>
  String(routePath || "")
    .replace(/^\/app\/?/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

class RbacService {
  constructor({ rbacRepository = new RbacRepository() } = {}) {
    this.rbacRepository = rbacRepository;
  }

  // MODULE OPERATIONS
  normalizeModulePayload(moduleData = {}) {
    const moduleName = moduleData.moduleName || moduleData.name;
    const moduleKey = slugifyModule(moduleData.moduleKey || moduleData.key || moduleData.slug || moduleName);
    const moduleSlug = slugifyModule(moduleData.moduleSlug || moduleData.slug || moduleKey);
    const status = moduleData.active === false ? "inactive" : moduleData.status || "active";
    const metadata = {
      ...(moduleData.metadata || {}),
      ...(moduleData.requiredModule
        ? { requiredModule: moduleData.requiredModule }
        : {}),
      ...(Array.isArray(moduleData.allowedRoles)
        ? { allowedRoles: moduleData.allowedRoles }
        : {}),
    };
    const payload = {
      name: moduleName,
      slug: moduleSlug,
      moduleKey,
      description: moduleData.description,
      icon: moduleData.icon,
      routePath: moduleData.routePath,
      parentModuleId: moduleData.parentModuleId || moduleData.parentModule || null,
      moduleType: moduleData.moduleType || "module",
      order: Number(moduleData.order || 0),
      status,
      active: status === "active",
      modulePermissions: Array.isArray(moduleData.permissions) && moduleData.permissions.every(value => typeof value === "string")
        ? moduleData.permissions
        : Array.isArray(moduleData.modulePermissions)
          ? moduleData.modulePermissions
          : [],
      isVisibleInSidebar: moduleData.isVisibleInSidebar !== false,
      metadata,
    };
    if (payload.modulePermissions.some(action => !PERMISSION_ACTIONS.includes(normalizePermissionAction(action)))) {
      throw new AppError("Module includes invalid permission actions", 400);
    }
    payload.modulePermissions = payload.moduleType === "group" ? [] : actionsWithImplicitView(payload.modulePermissions);
    if (payload.modulePermissions.some(action => !supportedActions(moduleCode({ ...payload, slug: payload.slug })).includes(action))) {
      throw new AppError("Module includes unsupported permission actions", 400);
    }
    if (metadata.source === "sidebar-seed") {
      payload.name = moduleData.name || `Sidebar ${moduleKey.replace(/^sidebar-/, "")}`;
      metadata.displayName = moduleData.moduleName || metadata.displayName || moduleName;
    }
    if (!payload.name) throw new AppError("Module name is required", 400);
    if (!payload.moduleKey) throw new AppError("Module key is required", 400);
    if (
      payload.isVisibleInSidebar &&
      payload.moduleType !== "group" &&
      !toRouteCode(payload.routePath)
    ) {
      throw new AppError("Route path is required for sidebar modules", 400);
    }
    return payload;
  }

  serializeModule(module = {}) {
    const plain = typeof module.toJSON === "function" ? module.toJSON() : module;
    const moduleName = plain.metadata?.displayName || plain.name;
    const parentModuleName =
      plain.parentModule?.metadata?.displayName || plain.parentModule?.name;
    return {
      ...plain,
      name: moduleName,
      moduleName,
      moduleKey: plain.moduleKey || plain.slug,
      moduleSlug: plain.slug,
      parentModule: plain.parentModule
        ? {
            id: plain.parentModule.id,
            name: parentModuleName,
            moduleName: parentModuleName,
            moduleKey: plain.parentModule.moduleKey || plain.parentModule.slug,
            moduleSlug: plain.parentModule.slug,
          }
        : null,
      identityLocked: require("../../../shared/auth/module-catalog").MODULE_CATALOG.some(item => item.slug === plain.slug) || plain.metadata?.source === "sidebar-seed",
      allowedRoles: plain.metadata?.allowedRoles || [],
      permissions: plain.permissions || plain.modulePermissions || [],
    };
  }

  async createModule(moduleData) {
    const payload = this.normalizeModulePayload(moduleData);
    const existingModule = await this.rbacRepository.getModuleBySlug(payload.slug);
    if (existingModule) {
      throw new AppError("Module with this slug already exists", 409);
    }

    if (payload.moduleKey && payload.moduleKey !== payload.slug) {
      const existingByKey = await this.rbacRepository.getModuleBySlug(payload.moduleKey);
      if (existingByKey) throw new AppError("Module with this key already exists", 409);
    }

    await this.assertValidModuleParent(null, payload.parentModuleId);
    return this.serializeModule(await this.rbacRepository.createModule(payload));
  }

  async invalidateUserAuthSession(userId, reason = SESSION_INVALIDATION_REASONS.PERMISSIONS_CHANGED) {
    if (!userId) return null;
    return UserModel.findByIdAndUpdate(
      userId,
      makeSessionInvalidationUpdate(reason),
      { new: true },
    );
  }

  async invalidateUsersForRole(roleId, reason = SESSION_INVALIDATION_REASONS.PERMISSIONS_CHANGED) {
    const userIds = await this.rbacRepository.getUserIdsForRole(roleId);
    if (!userIds.length) return { invalidated: 0 };
    await UserModel.updateMany(
      { _id: { $in: userIds } },
      makeSessionInvalidationUpdate(reason),
    );
    return { invalidated: userIds.length };
  }

  async invalidateUsersForModule(moduleId) {
    const userIds = await this.rbacRepository.getUserIdsForModule(moduleId);
    if (userIds.length) await UserModel.updateMany({ _id: { $in: userIds } },
      makeSessionInvalidationUpdate(SESSION_INVALIDATION_REASONS.PERMISSIONS_CHANGED));
  }

  async getModule(id) {
    const module = await this.rbacRepository.getModuleById(id);
    if (!module) {
      throw new AppError("Module not found", 404);
    }
    return this.serializeModule(module);
  }

  async listModules(filters = {}) {
    // Read all stored rows before canonicalization/filtering so management
    // totals and pagination include inactive and navigation-only modules.
    const stored = [];
    let total;
    do {
      const result = await this.rbacRepository.listModules({
        scope: filters.scope || "backend", includeInactive: true,
        limit: 1000, offset: stored.length,
      });
      stored.push(...result.items.map(item => this.serializeModule(item)));
      total = result.total;
      if (!result.items.length) break;
    } while (stored.length < total);
    const { managementCatalog } = require("../../../shared/auth/module-management-catalog");
    let items = managementCatalog(stored, filters.scope).map(item => ({ ...item, presentation: modulePresentation(item) }));
    if (filters.includeNavigation && filters.scope !== "sidebar") {
      const navigation = await this.listModules({ scope: "sidebar", includeInactive: true, limit: 10000 });
      items = items.map(item => ({
        ...item,
        presentation: savedModulePresentation(item, navigation.items),
        navigationEntries: navigation.items.filter(entry => entry.configured !== false && entry.moduleType !== "group" && moduleCode(entry) === moduleCode(item)),
      }));
    }
    if (!filters.includeInactive) items = items.filter(item => item.active === (filters.active ?? true));
    if (filters.status) items = items.filter(item => item.status === filters.status);
    if (filters.panel) items = items.filter(item => filters.panel === "both" ? item.panel === "both" : item.panel === filters.panel || item.panel === "both");
    if (filters.sidebar !== undefined) items = items.filter(item => item.isVisibleInSidebar === filters.sidebar);
    if (filters.parentModuleId !== undefined) items = items.filter(item => (item.parentModuleId || null) === (filters.parentModuleId || null));
    if (filters.q) {
      const q = String(filters.q).trim().toLowerCase();
      items = items.filter(item => [item.moduleName, item.name, item.slug, item.routePath, ...(item.aliases || [])].some(value => String(value || "").toLowerCase().includes(q)));
    }
    const offset = Number(filters.offset || 0);
    return { items: items.slice(offset, offset + Number(filters.limit || 100)), total: items.length };
  }

  async listSidebarModules(filters = {}, actor = {}) {
    const isSuperAdmin = actor.isSuperAdmin || actor.role === "super-admin";
    const viewModules = Array.isArray(actor.permissions)
      ? actor.permissions
          .map((permission) => String(permission || "").toLowerCase().split(":"))
          .filter((parts) => parts[1] === "view")
          .map((parts) => cleanModuleName(parts[0]))
          .filter(Boolean)
      : [];
    const ownerSellerModules =
      actor.role === ROLES.SELLER
        ? DEFAULT_SELLER_MODULES.map(cleanModuleName)
        : [];
    // A regular admin can be scoped to a subset of modules. Giving every
    // `admin` the platform defaults made the sidebar advertise routes that
    // the permission middleware correctly rejected with 403. Only the true
    // super-admin bypass receives the complete platform navigation.
    const ownerPlatformModules = isSuperAdmin
      ? DEFAULT_PLATFORM_MODULES.map(cleanModuleName)
      : [];
    const viewModuleScope = new Set([
      ...viewModules,
      ...ownerPlatformModules,
      ...ownerSellerModules,
    ]);

    if (!isSuperAdmin && !viewModuleScope.size) {
      return [];
    }
    const rows = await this.rbacRepository.listSidebarModules(filters);
    const modules = rows.map((row) => this.serializeModule(row));
    const byId = new Map(modules.map((item) => [item.id, { ...item, children: [] }]));
    const byKey = new Map(modules.map((item) => [item.moduleKey || item.moduleSlug, byId.get(item.id)]));
    const roots = [];

    byId.forEach((item) => {
      const parent = item.parentModuleId
        ? byId.get(item.parentModuleId)
        : byKey.get(item.metadata?.parentModule || item.parentModuleKey);
      if (parent) parent.children.push(item);
      else roots.push(item);
    });

    const moduleAllowed = (item = {}) => {
      const allowedRoles = Array.isArray(item.metadata?.allowedRoles)
        ? item.metadata.allowedRoles
        : [];
      if (allowedRoles.length && !allowedRoles.includes(actor.role)) {
        return false;
      }
      if (isSuperAdmin) return true;
      if ([ROLES.SELLER, ROLES.SELLER_ADMIN, ROLES.SELLER_SUB_ADMIN].includes(actor.role) &&
          !modulesForRole(actor.role).includes(moduleCode(item))) return false;
      const candidates = [
        item.metadata?.requiredModule,
        item.requiredModule,
        item.moduleKey,
        item.moduleSlug,
        item.slug,
      ]
        .map(cleanModuleName)
        .filter(Boolean);
      return candidates.some((candidate) => viewModuleScope.has(candidate));
    };

    const filterTree = (items = []) =>
      items
        .map((item) => {
          const children = filterTree(item.children || []);
          if (!moduleAllowed(item) && !children.length) {
            return null;
          }
          return { ...item, children };
        })
        .filter(Boolean);

    const sortTree = (items) =>
      items
        .sort((left, right) => Number(left.order || 0) - Number(right.order || 0) || String(left.moduleName).localeCompare(String(right.moduleName)))
        .map((item) => ({ ...item, children: sortTree(item.children || []) }));

    return sortTree(filterTree(roots));
  }

  async getPermissionManagementMatrix(filters = {}, actor = {}) {
    if (filters.userId) {
      await this.assertCanViewUserAccess(actor, filters.userId);
    }

    const matrix =
      await this.rbacRepository.listPermissionManagementModules(filters);
    if (filters.userId) {
      const [effectivePermissions, deniedPermissions] = await Promise.all([
        this.getUserEffectivePermissions(filters.userId),
        this.rbacRepository.getUserDeniedPermissions(filters.userId),
      ]);
      const assignedPermissionIds = new Set(
        (effectivePermissions || []).map((permission) => permission.id).filter(Boolean),
      );
      const deniedPermissionIds = new Set(
        (deniedPermissions || []).map((permission) => permission.id).filter(Boolean),
      );
      matrix.items = matrix.items.map((module) => {
        const permissions = (module.permissions || []).map((permission) => ({
          ...permission,
          denied: deniedPermissionIds.has(permission.id),
          assigned: assignedPermissionIds.has(permission.id),
        }));
        const permissionsByAction = Object.keys(module.permissionsByAction || {}).reduce(
          (lookup, action) => {
            lookup[action] =
              permissions.find((permission) => permission.action === action) || null;
            return lookup;
          },
          {},
        );
        const permissionKeys = Object.keys(permissionsByAction).reduce(
          (lookup, action) => {
            lookup[action] = Boolean(permissionsByAction[action]?.assigned);
            return lookup;
          },
          {},
        );
        return {
          ...module,
          permissions,
          permissionsByAction,
          permissionKeys,
          assignedPermissionCount: permissions.filter((permission) => permission.assigned).length,
        };
      });
      matrix.assignedPermissionIds = Array.from(assignedPermissionIds);
      matrix.deniedPermissionIds = Array.from(deniedPermissionIds);
    }
    if (filters.scope === "sidebar") {
      const assignedSlugs = new Set(
        matrix.items.flatMap((module) =>
          (module.permissions || [])
            .filter((permission) => permission.assigned)
            .map((permission) => permission.slug),
        ),
      );
      matrix.items = matrix.items
        .filter((module) =>
          module.isVisibleInSidebar !== false &&
          module.routePath &&
          module.metadata?.source === "sidebar-seed",
        )
        .map((module) => this.applySidebarPermissionAssignments(module, assignedSlugs));
      matrix.total = matrix.items.length;
    }
    if (filters.scope !== "sidebar") {
      let targetRole = matrix.role?.slug;
      if (filters.userId) {
        const target = await UserModel.findById(filters.userId).select("role").lean();
        targetRole = target?.role;
      }
      const inactive = new Set(await this.rbacRepository.getInactiveModuleCodes());
      matrix.items = canonicalModules(matrix.items, { role: targetRole })
        .filter(module => filters.active === false || !inactive.has(module.slug));
      const { managementCatalog } = require("../../../shared/auth/module-management-catalog");
      const allowed = targetRole ? new Set(modulesForRole(targetRole)) : null;
      matrix.items = managementCatalog(matrix.items).filter(module =>
        (!allowed || allowed.has(module.slug)) && (filters.active === false || !inactive.has(module.slug)));
      matrix.total = matrix.items.length;
    }
    matrix.items = matrix.items.map(module => ({ ...module, presentation: modulePresentation(module) }));
    let canManageRole = false;
    if (matrix.role?.id && actor.userId) {
      try { await this.assertCanManageRole(matrix.role.id, [], actor); canManageRole = true; }
      catch (error) { if (!(error instanceof AppError) || error.statusCode !== 403) throw error; }
    }
    if (actor.userId && !actor.isSuperAdmin && actor.role !== ROLES.SUPER_ADMIN) {
      const grants = new Set((actor.permissions || []).map(slug => {
        const [code, action] = String(slug).split(":");
        return permissionSlug(cleanModuleName(code), normalizePermissionAction(action));
      }));
      matrix.items = matrix.items.map(module => ({ ...module,
        permissions: module.permissions.map(permission => ({ ...permission,
          assignable: grants.has(permissionSlug(cleanModuleName(module.slug), permission.action)),
        })),
      }));
    }
    const permissionCount = matrix.items.reduce(
      (total, module) => total + module.permissions.length,
      0,
    );
    const assignedPermissionCount = matrix.items.reduce(
      (total, module) => total + module.assignedPermissionCount,
      0,
    );

    const actions = filters.scope === "sidebar"
      ? SIDEBAR_PERMISSION_ACTIONS
      : PERMISSION_ACTIONS;

    return {
      role: matrix.role,
      canManageRole,
      modules: matrix.items,
      totals: {
        modules: matrix.total,
        permissions: permissionCount,
        assignedPermissions: assignedPermissionCount,
      },
      actions,
      assignedPermissionIds: matrix.assignedPermissionIds,
      deniedPermissionIds: matrix.deniedPermissionIds || [],
    };
  }

  applySidebarPermissionAssignments(module = {}, assignedSlugs = new Set()) {
    const requiredModule = cleanModuleName(module.metadata?.requiredModule);
    const permissions = (module.permissions || [])
      .filter((permission) => SIDEBAR_PERMISSION_ACTIONS.includes(permission.action))
      .map((permission) => {
        const equivalentBackendSlug = requiredModule
          ? `${requiredModule}:${permission.action}`
          : "";
        return {
          ...permission,
          assigned: Boolean(permission.assigned || assignedSlugs.has(equivalentBackendSlug)),
        };
      });
    const permissionsByAction = SIDEBAR_PERMISSION_ACTIONS.reduce(
      (lookup, action) => {
        lookup[action] = permissions.find((permission) => permission.action === action) || null;
        return lookup;
      },
      {},
    );
    const permissionKeys = Object.keys(permissionsByAction).reduce(
      (lookup, action) => {
        lookup[action] = Boolean(permissionsByAction[action]?.assigned);
        return lookup;
      },
      {},
    );
    return {
      ...module,
      permissions,
      permissionsByAction,
      permissionKeys,
      assignedPermissionCount: permissions.filter((permission) => permission.assigned).length,
    };
  }

  async expandSidebarPermissionIds(permissionIds = [], options = {}) {
    const includeImplicitView = options.includeImplicitView !== false;
    const ids = Array.from(new Set((permissionIds || []).filter(Boolean)));
    if (!ids.length) return [];

    const permissions = await this.rbacRepository.getPermissionsByIds(ids);
    const inactiveModules = new Set(await this.rbacRepository.getInactiveModuleCodes());
    if (permissions.length !== ids.length) throw new AppError("Unknown permission in assignment", 400);
    for (const row of permissions) {
      const permission = typeof row.toJSON === "function" ? row.toJSON() : row;
      const code = moduleCode(permission.module || { slug: permission.slug?.split(":")[0] });
      const action = normalizePermissionAction(permission.action);
      if (permission.active === false || permission.module?.active === false || inactiveModules.has(code) ||
          !supportedActions(code).includes(action)) {
        throw new AppError(`Inactive or unsupported permission: ${permission.slug}`, 400);
      }
    }
    const impliedSlugs = new Set();

    permissions.forEach((permission) => {
      const plain = typeof permission.toJSON === "function" ? permission.toJSON() : permission;
      const module = plain.module || {};
      const moduleKey = cleanModuleName(module.moduleKey || module.slug);
      const moduleSlug = cleanModuleName(module.slug || module.moduleKey);
      const action = plain.action;
      if (!action) return;

      const requiredModule = cleanModuleName(module.metadata?.requiredModule);
      const isSidebarModule =
        module.metadata?.source === "sidebar-seed" ||
        moduleKey.startsWith("sidebar-");
      const targetModule = isSidebarModule && requiredModule
        ? requiredModule
        : cleanModuleName(moduleSlug);

      if (!targetModule) return;
      impliedSlugs.add(permissionSlug(targetModule, action));
      if (includeImplicitView && action !== "view") {
        impliedSlugs.add(permissionSlug(targetModule, "view"));
      }
    });

    const impliedPermissionIds =
      await this.rbacRepository.getPermissionIdsBySlugs(Array.from(impliedSlugs));
    if (impliedPermissionIds.length !== impliedSlugs.size) {
      throw new AppError("Backend permission mapping is incomplete; reconcile the RBAC catalog first", 400);
    }
    return Array.from(new Set([...ids, ...impliedPermissionIds]));
  }

  async assertValidModuleParent(id, parentId) {
    const seen = new Set(id ? [String(id)] : []);
    let current = parentId;
    while (current) {
      if (seen.has(String(current))) throw new AppError("Module parent would create a cycle", 400);
      seen.add(String(current));
      const parent = await this.rbacRepository.getModuleById(current);
      if (!parent) throw new AppError("Parent module not found", 400);
      current = parent.parentModuleId;
    }
  }

  async updateModule(id, updates) {
    const module = await this.rbacRepository.getModuleById(id);
    if (!module) {
      throw new AppError("Module not found", 404);
    }

    // Presentation edits must never normalize permission actions or alter grants.
    const presentationFields = ["moduleName", "order", "isVisibleInSidebar", "allowedRoles"];
    if (isNavigationModule(module) && Object.keys(updates).every(key => presentationFields.includes(key))) {
      const payload = {};
      if (updates.moduleName !== undefined) {
        if (!String(updates.moduleName).trim()) throw new AppError("Menu label is required", 400);
        payload.metadata = { ...module.metadata, displayName: updates.moduleName.trim() };
      }
      if (updates.allowedRoles !== undefined) {
        payload.metadata = { ...module.metadata, ...(payload.metadata || {}), allowedRoles: [...new Set(updates.allowedRoles)] };
      }
      if (updates.order !== undefined) {
        if (!Number.isInteger(Number(updates.order)) || Number(updates.order) < 0) throw new AppError("Invalid menu position", 400);
        payload.order = Number(updates.order);
      }
      if (updates.isVisibleInSidebar !== undefined) payload.isVisibleInSidebar = updates.isVisibleInSidebar;
      return this.serializeModule(await this.rbacRepository.updateModule(id, payload));
    }

    if (updates.parentModuleId === id || updates.parentModule === id) {
      throw new AppError("A module cannot be its own parent", 400);
    }
    // Check if slug is being updated and if it's unique
    const merged = { ...module.toJSON(), ...updates };
    if (Object.prototype.hasOwnProperty.call(updates, "status")) merged.active = updates.status === "active";
    if (Object.prototype.hasOwnProperty.call(updates, "active") && !Object.prototype.hasOwnProperty.call(updates, "status")) {
      merged.status = updates.active ? "active" : "inactive";
    }
    const payload = this.normalizeModulePayload(merged);

    const seeded = require("../../../shared/auth/module-catalog").MODULE_CATALOG.some(item => item.slug === module.slug) || module.metadata?.source === "sidebar-seed";
    if (seeded && (payload.slug !== module.slug || payload.moduleKey !== module.moduleKey ||
        (module.metadata?.source !== "sidebar-seed" && payload.name !== module.name))) {
      throw new AppError("Existing application module keys cannot be renamed", 400);
    }
    if (payload.slug && payload.slug !== module.slug) {
      const existing = await this.rbacRepository.getModuleBySlug(payload.slug);
      if (existing) {
        throw new AppError("Module with this slug already exists", 409);
      }
    }
    if (payload.moduleKey && payload.moduleKey !== module.moduleKey) {
      const existing = await this.rbacRepository.getModuleBySlug(payload.moduleKey);
      if (existing) throw new AppError("Module with this key already exists", 409);
    }

    await this.assertValidModuleParent(id, payload.parentModuleId);
    const result = await this.rbacRepository.updateModule(id, payload);
    await this.invalidateUsersForModule(id);
    return this.serializeModule(result);
  }

  async changeModuleStatus(id, status) {
    if (!["active", "inactive", "draft"].includes(status)) {
      throw new AppError("Invalid module status", 400);
    }
    const result = await this.rbacRepository.updateModule(id, { status, active: status === "active" });
    await this.invalidateUsersForModule(id);
    return this.serializeModule(result);
  }

  async reorderModules(items = []) {
    // Validate the complete proposed tree before writing any row. Validate
    // existing ancestors too, including parents outside this reorder batch.
    const proposed = new Map(items.map(item => [String(item.id), item]));
    for (const item of items) {
      const seen = new Set([String(item.id)]);
      const currentRow = await this.rbacRepository.getModuleById(item.id);
      if (!currentRow) throw new AppError("Module not found", 404);
      let parentId = item.parentModuleId !== undefined ? item.parentModuleId : currentRow.parentModuleId;
      while (parentId) {
        if (seen.has(String(parentId))) throw new AppError("Module parent would create a cycle", 400);
        seen.add(String(parentId));
        const parent = await this.rbacRepository.getModuleById(parentId);
        if (!parent) throw new AppError("Parent module not found", 400);
        const proposedParent = proposed.get(String(parentId));
        parentId = proposedParent?.parentModuleId !== undefined ? proposedParent.parentModuleId : parent.parentModuleId;
      }
    }
    return this.rbacRepository.reorderModules(items);
  }

  async deleteModule(id) {
    // Archive instead of destroying permission and assignment history.
    return this.changeModuleStatus(id, "inactive");
  }

  // PERMISSION OPERATIONS
  async createPermission(permissionData) {
    const module = await this.rbacRepository.getModuleById(
      permissionData.moduleId,
    );
    if (!module) {
      throw new AppError("Module not found", 404);
    }

    const action = normalizePermissionAction(permissionData.action || "view");
    if (!supportedActions(moduleCode(module)).includes(action) ||
        permissionData.slug !== permissionSlug(module.slug, action)) {
      throw new AppError("Permission slug must match its module and supported action", 400);
    }
    const existingPermission = await this.rbacRepository.getPermissionBySlug(
      permissionData.slug,
    );
    if (existingPermission) {
      throw new AppError("Permission with this slug already exists", 409);
    }

    return this.rbacRepository.createPermission(permissionData);
  }

  async getPermission(id) {
    const permission = await this.rbacRepository.getPermissionById(id);
    if (!permission) {
      throw new AppError("Permission not found", 404);
    }
    return permission;
  }

  async listPermissions(filters = {}) {
    if (filters.active === false) return this.rbacRepository.listPermissions(filters);
    const matrix = await this.rbacRepository.listPermissionManagementModules({ active: true });
    const inactive = new Set(await this.rbacRepository.getInactiveModuleCodes());
    let modules = canonicalModules(matrix.items).filter(module => !inactive.has(module.slug));
    if (filters.moduleId) {
      const target = await this.rbacRepository.getModuleById(filters.moduleId);
      modules = modules.filter(module => module.slug === moduleCode(target || {}));
    }
    const permissions = modules.flatMap(module => module.permissions.map(permission => ({ ...permission,
      module: { id: module.id, slug: module.slug, name: module.name },
    })));
    return { items: permissions.slice(filters.offset || 0, (filters.offset || 0) + (filters.limit || 100)), total: permissions.length };
  }

  async updatePermission(id, updates) {
    const permission = await this.rbacRepository.getPermissionById(id);
    if (!permission) {
      throw new AppError("Permission not found", 404);
    }

    const action = normalizePermissionAction(updates.action || permission.action);
    if (!supportedActions(moduleCode(permission.module || { slug: permission.slug.split(":")[0] })).includes(action) ||
        (updates.slug || permission.slug) !== permissionSlug(permission.module?.slug || permission.slug.split(":")[0], action)) {
      throw new AppError("Permission slug must match its module and supported action", 400);
    }
    if (updates.slug && updates.slug !== permission.slug) {
      const existing = await this.rbacRepository.getPermissionBySlug(
        updates.slug,
      );
      if (existing) {
        throw new AppError("Permission with this slug already exists", 409);
      }
    }

    const result = await this.rbacRepository.updatePermission(id, updates);
    await this.invalidateUsersForModule(permission.moduleId);
    return result;
  }

  async deletePermission(id) {
    const permission = await this.getPermission(id);
    const result = await this.rbacRepository.updatePermission(id, { active: false });
    await this.invalidateUsersForModule(permission.moduleId);
    return result;
  }

  async validateRolePermissionScope(roleId, permissionIds) {
    const role = await this.getRole(roleId);
    if (role.type !== "system") return;
    const allowed = new Set(modulesForRole(role.slug));
    const permissions = await this.rbacRepository.getPermissionsByIds(permissionIds);
    if (permissions.some(row => !allowed.has(this.normalizePermissionRow(row).moduleSlug))) {
      throw new AppError("Permission is outside this role's module scope", 403);
    }
  }

  async assertCanManageRole(roleId, permissionIds = [], actor = {}) {
    const role = await this.getRole(roleId);
    if (role.slug === ROLES.SUPER_ADMIN) {
      throw new AppError("Super-admin permissions are managed by the system", 403);
    }
    if (!actor.userId || actor.isSuperAdmin || actor.role === ROLES.SUPER_ADMIN) return role;
    if (role.type !== "custom") throw new AppError("Only super-admin can change system role defaults", 403);
    const actorGrants = new Set((await this.getUserEffectivePermissions(actor.userId)).map(row => this.normalizePermissionRow(row).slug));
    const existing = await this.rbacRepository.getRolePermissions(roleId);
    const requested = await this.rbacRepository.getPermissionsByIds(permissionIds);
    const all = [...requested, ...existing.map(row => row.permission || row)];
    if (all.some(row => !actorGrants.has(this.normalizePermissionRow(row).slug))) {
      throw new AppError("Forbidden: cannot manage role permissions beyond your own access", 403);
    }
    return role;
  }

  // ROLE OPERATIONS
  async createRole(roleData, actor = {}) {
    if (roleData.isSuperAdmin || roleData.type === "system" || Object.values(ROLES).includes(roleData.slug)) {
      throw new AppError("System roles cannot be created through role management", 403);
    }
    const existingRole = await this.rbacRepository.getRoleBySlug(roleData.slug);
    if (existingRole) {
      throw new AppError("Role with this slug already exists", 409);
    }

    return this.rbacRepository.createRole(roleData);
  }

  async getRole(id) {
    const role = await this.rbacRepository.getRoleById(id);
    if (!role) {
      throw new AppError("Role not found", 404);
    }
    return role;
  }

  async listRoles(filters) {
    return this.rbacRepository.listRoles(filters);
  }

  async updateRole(id, updates, actor = {}) {
    await this.assertCanManageRole(id, [], actor);
    const role = await this.rbacRepository.getRoleById(id);
    if (!role) {
      throw new AppError("Role not found", 404);
    }

    if (role.type === "system" && ((updates.slug && updates.slug !== role.slug) || updates.type === "custom")) {
      throw new AppError("System role identity cannot be changed", 400);
    }
    if (role.type !== "system" && updates.slug && Object.values(ROLES).includes(updates.slug)) {
      throw new AppError("System role slugs are reserved", 400);
    }
    if (updates.type === "system") throw new AppError("Custom roles cannot become system roles", 403);
    if (updates.slug && updates.slug !== role.slug) {
      const existing = await this.rbacRepository.getRoleBySlug(updates.slug);
      if (existing) {
        throw new AppError("Role with this slug already exists", 409);
      }
    }

    const result = await this.rbacRepository.updateRole(id, updates);
    if (
      (Object.prototype.hasOwnProperty.call(updates, "active") && updates.active !== role.active) ||
      (Object.prototype.hasOwnProperty.call(updates, "slug") && updates.slug !== role.slug)
    ) {
      await this.invalidateUsersForRole(id, SESSION_INVALIDATION_REASONS.ROLE_CHANGED);
    }
    return result;
  }

  async deleteRole(id, actor = {}) {
    const role = await this.assertCanManageRole(id, [], actor);
    if (role.type === "system") throw new AppError("System roles cannot be deleted", 400);
    await this.invalidateUsersForRole(id, SESSION_INVALIDATION_REASONS.ROLE_CHANGED);
    return this.rbacRepository.deleteRole(id);
  }

  // ROLE PERMISSION ASSIGNMENT
  async assignPermissionToRole(roleId, permissionId, actor = {}) {
    return this.bulkAssignPermissionsToRole(roleId, [permissionId], actor);
  }

  async removePermissionFromRole(roleId, permissionId, actor = {}) {
    await this.assertCanManageRole(roleId, [], actor);
    const permission = this.normalizePermissionRow(await this.getPermission(permissionId));
    const current = await this.rbacRepository.getRolePermissions(roleId);
    const keepIds = current.map(row => row.permission || row).filter(row => {
      const candidate = this.normalizePermissionRow(row);
      return candidate.moduleSlug !== permission.moduleSlug ||
        (permission.action !== "view" && candidate.action !== permission.action);
    }).map(row => row.id);
    return this.syncRolePermissions(roleId, keepIds, actor);
  }

  async syncRolePermissions(roleId, permissionIds = [], actor = {}) {
    await this.assertCanManageRole(roleId, permissionIds, actor);
    const expandedPermissionIds = await this.expandSidebarPermissionIds(permissionIds);
    await this.validateRolePermissionScope(roleId, expandedPermissionIds);
    const result = await this.rbacRepository.syncRolePermissions(roleId, expandedPermissionIds);
    await this.invalidateUsersForRole(roleId);
    return result;
  }

  async bulkAssignPermissionsToRole(roleId, permissionIds, actor = {}) {
    await this.assertCanManageRole(roleId, permissionIds, actor);
    const expandedPermissionIds = await this.expandSidebarPermissionIds(permissionIds);
    await this.validateRolePermissionScope(roleId, expandedPermissionIds);
    const results = [];
    const errors = [];

    for (const permissionId of expandedPermissionIds) {
      try {
        const result = await this.rbacRepository.assignPermissionToRole(
          roleId,
          permissionId,
        );
        results.push(result);
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 409) {
          continue;
        }
        errors.push({ permissionId, error: error.message });
      }
    }

    if (results.length) {
      await this.invalidateUsersForRole(roleId);
    }

    return { assigned: results, errors };
  }

  async getRolePermissions(roleId) {
    return this.rbacRepository.getRolePermissions(roleId);
  }

  // USER PERMISSION ASSIGNMENT
  async validateUserPermissionScope(userId, permissionIds) {
    const user = await UserModel.findById(userId).select("role").lean();
    if (!user) throw new AppError("User not found", 404);
    const allowed = new Set(modulesForRole(user.role));
    const requested = await this.rbacRepository.getPermissionsByIds(permissionIds);
    if (requested.some(row => !allowed.has(this.normalizePermissionRow(row).moduleSlug))) {
      throw new AppError("Permission is outside the target user's role scope", 403);
    }
  }

  async assertCanAssignUserPermissions(actor = {}, targetUserId, permissionIds = []) {
    const inheritingTarget = await UserModel.findById(targetUserId).select("role inheritParentPermissions").lean();
    if (inheritingTarget?.role === ROLES.SUB_ADMIN && inheritingTarget.inheritParentPermissions) throw new AppError("This sub-admin inherits access from its parent admin", 403);
    await this.validateUserPermissionScope(targetUserId, permissionIds);
    if (!actor.userId) return;
    if (actor.isSuperAdmin || actor.role === ROLES.SUPER_ADMIN) return;

    const target = await UserModel.findById(targetUserId).select("role ownerAdminId ownerSellerId");
    if (!target) throw new AppError("User not found", 404);

    const role = actor.role;
    const targetRole = target.role;
    const validAdminTarget =
      role === ROLES.ADMIN &&
      [ROLES.SUB_ADMIN, ROLES.SELLER, ROLES.SELLER_ADMIN, ROLES.SELLER_SUB_ADMIN].includes(targetRole) &&
      String(target.ownerAdminId || "") === String(actor.ownerAdminId || actor.userId);
    const validSellerTarget =
      [ROLES.SELLER, ROLES.SELLER_ADMIN].includes(role) &&
      [ROLES.SELLER_ADMIN, ROLES.SELLER_SUB_ADMIN].includes(targetRole) &&
      String(target.ownerSellerId || "") === String(actor.ownerSellerId || actor.userId);

    if (!validAdminTarget && !validSellerTarget) {
      throw new AppError("Forbidden: user is outside your assignable hierarchy", 403);
    }

    const actorPermissions = await this.getUserEffectivePermissions(actor.userId);
    const actorSlugs = new Set(actorPermissions.map(permission => this.normalizePermissionRow(permission).slug));
    const requested = await this.rbacRepository.getPermissionsByIds(permissionIds);
    const denied = requested.filter(permission => !actorSlugs.has(this.normalizePermissionRow(permission).slug));
    if (denied.length) {
      throw new AppError("Forbidden: cannot assign permissions you do not have", 403);
    }
  }

  async assertCanViewUserAccess(actor = {}, targetUserId) {
    if (!targetUserId || !actor.userId) return;
    if (actor.isSuperAdmin || actor.role === ROLES.SUPER_ADMIN) return;
    if (String(actor.userId) === String(targetUserId)) return;

    const target = await UserModel.findById(targetUserId)
      .select("role ownerAdminId ownerSellerId")
      .lean();
    if (!target) throw new AppError("User not found", 404);

    const validAdminTarget =
      actor.role === ROLES.ADMIN &&
      [
        ROLES.SUB_ADMIN,
        ROLES.SELLER,
        ROLES.SELLER_ADMIN,
        ROLES.SELLER_SUB_ADMIN,
      ].includes(target.role) &&
      String(target.ownerAdminId || "") === String(actor.ownerAdminId || actor.userId);
    const validSellerTarget =
      [ROLES.SELLER, ROLES.SELLER_ADMIN].includes(actor.role) &&
      [ROLES.SELLER_ADMIN, ROLES.SELLER_SUB_ADMIN].includes(target.role) &&
      String(target.ownerSellerId || "") === String(actor.ownerSellerId || actor.userId);

    if (!validAdminTarget && !validSellerTarget) {
      throw new AppError("Forbidden: user is outside your readable hierarchy", 403);
    }
  }

  async assignPermissionToUser(userId, permissionId, grantedBy, actor = {}) {
    return this.bulkAssignPermissionsToUser(userId, [permissionId], grantedBy, actor);
  }

  async removePermissionFromUser(userId, permissionId, actor = {}) {
    await this.assertCanAssignUserPermissions(actor, userId, []);
    const permission = this.normalizePermissionRow(await this.getPermission(permissionId));
    const effective = await this.getUserEffectivePermissions(userId);
    const keepIds = effective.filter(candidate => candidate.moduleSlug !== permission.moduleSlug ||
      (permission.action !== "view" && candidate.action !== permission.action)).map(row => row.id);
    const denied = await this.rbacRepository.getUserDeniedPermissions(userId);
    return this.syncUserPermissions(userId, keepIds, denied.map(row => row.id), actor.userId, actor);
  }

  async bulkAssignPermissionsToUser(userId, permissionIds, grantedBy, actor = {}) {
    const expandedPermissionIds = await this.expandSidebarPermissionIds(permissionIds);
    await this.assertCanAssignUserPermissions(actor, userId, expandedPermissionIds);
    const results = [];
    const errors = [];

    for (const permissionId of expandedPermissionIds) {
      try {
        const result = await this.rbacRepository.assignPermissionToUser(
          userId,
          permissionId,
          grantedBy,
        );
        results.push(result);
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 409) {
          continue;
        }
        errors.push({ permissionId, error: error.message });
      }
    }

    if (results.length) {
      await this.invalidateUserAuthSession(userId);
    }

    return { assigned: results, errors };
  }

  async syncUserPermissions(
    userId,
    permissionIds = [],
    deniedPermissionIds = [],
    grantedBy,
    actor = {},
  ) {
    const expandedPermissionIds = await this.expandSidebarPermissionIds(permissionIds);
    const expandedDeniedPermissionIds = await this.expandSidebarPermissionIds(
      deniedPermissionIds,
      { includeImplicitView: false },
    );
    if (expandedPermissionIds.some(id => expandedDeniedPermissionIds.includes(id))) {
      throw new AppError("A permission cannot be both granted and denied", 400);
    }
    await this.assertCanAssignUserPermissions(actor, userId, expandedPermissionIds);
    const selectedSlugs = new Set((await this.rbacRepository.getPermissionsByIds(expandedPermissionIds))
      .map(row => this.normalizePermissionRow(row).slug));
    const inherited = await this.rbacRepository.getUserRoleEffectivePermissions(userId);
    const inheritedDenials = inherited
      .filter(row => !selectedSlugs.has(this.normalizePermissionRow(row).slug))
      .map(row => row.id);
    const result = await this.rbacRepository.syncUserPermissions(
      userId,
      expandedPermissionIds,
      Array.from(new Set([...expandedDeniedPermissionIds, ...inheritedDenials])),
      grantedBy,
    );
    await this.invalidateUserAuthSession(userId);
    return result;
  }

  async getUserPermissions(userId, actor = {}) {
    await this.assertCanViewUserAccess(actor, userId);
    return this.rbacRepository.getUserPermissions(userId);
  }

  async syncUserModulePermissions(userId, modulePermissions, grantedBy, actor = {}) {
    const normalizedModulePermissions = modulePermissionAssignmentsWithImplicitView(
      modulePermissions,
      cleanModuleName,
    );
    const slugs = normalizedModulePermissions.flatMap(item =>
      item.actions.map(action => permissionSlug(item.module, action)));
    const rows = await this.rbacRepository.getPermissionsBySlugs(slugs);
    if (rows.length !== new Set(slugs).size) {
      throw new AppError("Assignment includes an unavailable module or permission; reconcile the RBAC catalog first", 400);
    }
    const ids = rows.map(row => row.id);
    const result = await this.syncUserPermissions(userId, ids, [], grantedBy, actor);
    await this.invalidateUserAuthSession(userId);
    if (actor.userId) {
      const user = await UserModel.findById(userId).select("role").lean().catch(() => null);
      this.writeAuditLog({
        actorId: actor.userId,
        actorRole: actor.role,
        targetUserId: userId,
        targetRole: user?.role,
        action: "grant",
        newValue: { modules: normalizedModulePermissions.map((m) => m.module || m) },
        ipAddress: actor.ipAddress,
        requestId: actor.requestId,
      });
    }
    return result;
  }

  // USER ROLE ASSIGNMENT
  async assertCanAssignUserRole(actor = {}, userId, roleId) {
    const role = await this.rbacRepository.getRoleById(roleId);
    const target = await UserModel.findById(userId).select("role ownerAdminId ownerSellerId").lean();
    if (!role || role.active === false) throw new AppError("Role is missing or inactive", 400);
    if (!target) throw new AppError("User not found", 404);
    if (role.type !== "custom" && role.slug !== target.role) {
      throw new AppError("System role must match the user's account type", 403);
    }
    if (target.role === ROLES.SUB_ADMIN) {
      const inheritance = await UserModel.findById(userId).select("inheritParentPermissions").lean();
      if (inheritance?.inheritParentPermissions) {
        if (!actor.userId && role.slug === ROLES.SUB_ADMIN && role.type !== "custom") return;
        throw new AppError("This sub-admin inherits access from its parent admin", 403);
      }
    }
    const rows = await this.rbacRepository.getRolePermissions(roleId);
    const permissionIds = rows.map(row => (row.permission || row).id).filter(Boolean);
    await this.assertCanAssignUserPermissions(actor, userId, permissionIds);
  }

  async assignRoleToUser(userId, roleId, assignedBy, actor = {}, options = {}) {
    await this.assertCanAssignUserRole(actor, userId, roleId);
    const result = await this.rbacRepository.assignRoleToUser(userId, roleId, assignedBy);
    if (!options.skipSessionInvalidation) {
      await this.invalidateUserAuthSession(userId, SESSION_INVALIDATION_REASONS.ROLE_CHANGED);
    }
    if (actor.userId) {
      const role = await this.rbacRepository.getRoleById(roleId).catch(() => null);
      this.writeAuditLog({
        actorId: actor.userId,
        actorRole: actor.role,
        targetUserId: userId,
        action: "role_assign",
        newValue: { roleId, roleSlug: role?.slug },
        ipAddress: actor.ipAddress,
        requestId: actor.requestId,
      });
    }
    return result;
  }

  // Internal signup path reuses the persisted account and focused role
  // permission data. Administrative and custom assignments retain full validation.
  async assignSignupRole(user, assignedBy) {
    if (![ROLES.BUYER, ROLES.SELLER].includes(user?.role) || !user?.id) {
      throw new AppError("Invalid signup role", 403);
    }
    const startedAt = performance.now();
    const role = await this.rbacRepository.getSignupRole(user.role);
    const roleReadMs = Math.round(performance.now() - startedAt);
    if (!role) return null;
    if (role.active === false || role.type === "custom" || role.slug !== user.role) {
      throw new AppError("Invalid signup system role", 403);
    }
    const allowed = new Set(modulesForRole(user.role));
    const permissions = (role.rolePermissions || []).map(row => row.permission || row);
    if (permissions.some(row => !allowed.has(this.normalizePermissionRow(row).moduleSlug))) {
      throw new AppError("Permission is outside the target user's role scope", 403);
    }
    try {
      return await this.rbacRepository.assignSignupRole(String(user.id), role.id, assignedBy || String(user.id));
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 409) return null;
      throw error;
    } finally {
      logger.warn({ operation: "assignSignupRole", role: user.role, roleReadMs,
        durationMs: Math.round(performance.now() - startedAt) }, "Signup role assignment timings");
    }
  }

  async assignRoleToUserBySlug(userId, roleSlug, assignedBy, options = {}) {
    const { ignoreMissing = false, ignoreExisting = true, skipSessionInvalidation = false } = options;
    const role = await this.rbacRepository.getRoleBySlug(roleSlug);

    if (!role) {
      if (ignoreMissing) {
        return null;
      }
      throw new AppError("Role not found", 404);
    }

    try {
      return await this.assignRoleToUser(userId, role.id, assignedBy, {}, { skipSessionInvalidation });
    } catch (error) {
      if (
        ignoreExisting &&
        error instanceof AppError &&
        error.statusCode === 409
      ) {
        return null;
      }
      throw error;
    }
  }

  async removeRoleFromUser(userId, roleId, actor = {}) {
    await this.assertCanAssignUserRole(actor, userId, roleId);
    const result = await this.rbacRepository.removeRoleFromUser(userId, roleId);
    await this.invalidateUserAuthSession(userId, SESSION_INVALIDATION_REASONS.ROLE_CHANGED);
    if (actor.userId) {
      const role = await this.rbacRepository.getRoleById(roleId).catch(() => null);
      this.writeAuditLog({
        actorId: actor.userId,
        actorRole: actor.role,
        targetUserId: userId,
        action: "role_remove",
        oldValue: { roleId, roleSlug: role?.slug },
        ipAddress: actor.ipAddress,
        requestId: actor.requestId,
      });
    }
    return result;
  }

  async bulkAssignRolesToUser(userId, roleIds, assignedBy, actor = {}) {
    const results = [];
    const errors = [];

    for (const roleId of roleIds) {
      try {
        await this.assertCanAssignUserRole(actor, userId, roleId);
        const result = await this.rbacRepository.assignRoleToUser(
          userId,
          roleId,
          assignedBy,
        );
        results.push(result);
      } catch (error) {
        errors.push({ roleId, error: error.message });
      }
    }

    if (results.length) {
      await this.invalidateUserAuthSession(userId, SESSION_INVALIDATION_REASONS.ROLE_CHANGED);
    }

    return { assigned: results, errors };
  }

  async getUserRoles(userId, actor = {}) {
    await this.assertCanViewUserAccess(actor, userId);
    return this.rbacRepository.getUserRoles(userId);
  }

  scopedRoleUsesAssignedModules(role) {
    return [
      ROLES.ADMIN,
      ROLES.SUB_ADMIN,
      ROLES.SELLER_ADMIN,
      ROLES.SELLER_SUB_ADMIN,
    ].includes(role);
  }

  normalizePermissionRow(permission = {}) {
    const plain = typeof permission.toJSON === "function" ? permission.toJSON() : permission;
    const moduleSlug = moduleCode(plain.module || {
      slug: plain.moduleSlug || plain.slug?.split(":")[0],
      metadata: plain.moduleMetadata || {},
    });
    const action = normalizePermissionAction(plain.action || plain.slug?.split(":")[1]);
    const normalizedSlug = permissionSlug(moduleSlug, action);
    return {
      ...plain,
      action,
      slug: normalizedSlug || plain.slug,
      moduleSlug,
      moduleKey: plain.module?.moduleKey || plain.moduleKey,
      moduleName: plain.module?.name || plain.moduleName,
    };
  }

  scopePermissionsForUser(user = {}, permissions = []) {
    if (!user || !this.scopedRoleUsesAssignedModules(user.role)) {
      return permissions;
    }

    // Legacy role-only accounts have no stored module scope. Preserve their
    // explicit role links; an explicitly empty scope still revokes all access.
    if (!Array.isArray(user.allowedModules)) return permissions;

    const allowedModuleSet = new Set(
      (user.allowedModules || []).map(cleanModuleName).filter(Boolean),
    );
    if (!allowedModuleSet.size) {
      return [];
    }

    return permissions.filter((permission) =>
      allowedModuleSet.has(
        cleanModuleName(permission.moduleSlug || permission.slug?.split(":")[0]),
      ),
    );
  }

  async addImplicitViewPermissions(permissions = [], deniedPermissions = []) {
    const byId = new Map();
    const normalizedDeniedPermissions =
      deniedPermissions.map((permission) => this.normalizePermissionRow(permission));
    const deniedIds = new Set(normalizedDeniedPermissions.map((permission) => permission.id).filter(Boolean));
    const deniedSlugs = new Set(normalizedDeniedPermissions.map((permission) => permission.slug).filter(Boolean));
    const missingViewSlugs = new Set();

    permissions.map((permission) => this.normalizePermissionRow(permission)).forEach((permission) => {
      if (!permission.id || permission.active === false || permission.module?.active === false ||
          deniedIds.has(permission.id) || deniedSlugs.has(permission.slug) ||
          deniedSlugs.has(permissionSlug(permission.moduleSlug, "view"))) {
        return;
      }
      byId.set(permission.id, permission);
      if (permission.action !== "view") {
        const moduleName = cleanModuleName(permission.moduleSlug || permission.slug?.split(":")[0]);
        const viewSlug = permissionSlug(moduleName, "view");
        if (viewSlug && !deniedSlugs.has(viewSlug)) {
          missingViewSlugs.add(viewSlug);
        }
      }
    });

    if (missingViewSlugs.size) {
      const viewPermissions =
        await this.rbacRepository.getPermissionsBySlugs(Array.from(missingViewSlugs));
      viewPermissions.map((permission) => this.normalizePermissionRow(permission)).forEach((permission) => {
        if (!deniedIds.has(permission.id) && !deniedSlugs.has(permission.slug)) {
          byId.set(permission.id, permission);
        }
      });
    }

    return Array.from(byId.values());
  }

  // GET EFFECTIVE PERMISSIONS
  async getUserEffectivePermissions(userId) {
    const user = await UserModel.findById(userId)
      .select("role allowedModules parentAdminId inheritParentPermissions accountStatus deletedAt blockedAt")
      .lean();

    if (!user) return [];

    if (user.role === ROLES.SUB_ADMIN && user.inheritParentPermissions === true) {
      if (!user.parentAdminId || String(user.parentAdminId) === String(userId)) return [];
      const parent = await UserModel.findById(user.parentAdminId).select("role accountStatus deletedAt blockedAt").lean();
      if (!parent || parent.role !== ROLES.ADMIN || parent.accountStatus !== "active" || parent.deletedAt || parent.blockedAt) return [];
      const allowed = new Set(modulesForRole(ROLES.SUB_ADMIN));
      return (await this.getUserEffectivePermissions(user.parentAdminId)).filter(permission => allowed.has(permission.moduleSlug || permission.slug.split(":")[0]));
    }

    if (user?.role === ROLES.SUPER_ADMIN) {
      const permissions = await this.rbacRepository.listAllActivePermissions();
      return Array.from(
        new Map(
          permissions
            .map((permission) => this.normalizePermissionRow(permission))
            .filter((permission) => permission.slug)
            .map((permission) => [permission.slug, permission]),
        ).values(),
      );
    }

    const [
      deniedPermissions,
      rolePermissionRows,
      directPermissionRows,
      inactiveModuleCodes,
    ] = await Promise.all([
      this.rbacRepository.getUserDeniedPermissions(userId),
      this.rbacRepository.getUserRoleEffectivePermissions(userId),
      this.rbacRepository.getUserDirectEffectivePermissions(userId),
      this.rbacRepository.getInactiveModuleCodes(),
    ]);
    const inactiveModules = new Set(inactiveModuleCodes);
    const normalizedDeniedPermissions =
      deniedPermissions.map((permission) => this.normalizePermissionRow(permission));
    const deniedIds = new Set(normalizedDeniedPermissions.map((permission) => permission.id).filter(Boolean));
    const deniedSlugs = new Set(normalizedDeniedPermissions.map((permission) => permission.slug).filter(Boolean));
    const rolePermissions = this.scopePermissionsForUser(
      user,
      rolePermissionRows.map((permission) => this.normalizePermissionRow(permission)),
    );
    const directPermissions =
      directPermissionRows.map((permission) => this.normalizePermissionRow(permission));
    const byId = new Map();

    [...rolePermissions, ...directPermissions].forEach((permission) => {
      if (inactiveModules.has(permission.moduleSlug)) return;
      if (!permission.id || permission.active === false || permission.module?.active === false ||
          deniedIds.has(permission.id) || deniedSlugs.has(permission.slug) ||
          deniedSlugs.has(permissionSlug(permission.moduleSlug, "view"))) {
        return;
      }
      byId.set(permission.id, permission);
    });

    const withImplicitView = await this.addImplicitViewPermissions(Array.from(byId.values()), deniedPermissions);
    return Array.from(
      new Map(
        withImplicitView
          .map((permission) => this.normalizePermissionRow(permission))
          .filter((permission) => permission.slug)
          .map((permission) => [permission.slug, permission]),
      ).values(),
    );
  }

  async getUserEffectivePermissionSummary(userId, actor = {}) {
    await this.assertCanViewUserAccess(actor, userId);

    const user = await UserModel.findById(userId)
      .select("email role allowedModules ownerAdminId ownerSellerId")
      .lean();
    if (!user) {
      throw new AppError("User not found", 404);
    }

    const [
      permissions,
      rolePermissionRows,
      directPermissionRows,
      deniedPermissionRows,
    ] = await Promise.all([
      this.getUserEffectivePermissions(userId),
      this.rbacRepository.getUserRoleEffectivePermissions(userId),
      this.rbacRepository.getUserDirectEffectivePermissions(userId),
      this.rbacRepository.getUserDeniedPermissions(userId),
    ]);
    const toUniquePermissionSlugs = (rows = []) =>
      Array.from(
        new Set(
          rows
            .map((permission) => this.normalizePermissionRow(permission))
            .map((permission) => permission.slug)
            .filter(Boolean),
        ),
      );
    const deniedPermissions = toUniquePermissionSlugs(deniedPermissionRows);
    const rolePermissions = this.scopePermissionsForUser(
      user,
      rolePermissionRows.map((permission) => this.normalizePermissionRow(permission)),
    );
    const rolePermissionSlugs = Array.from(
      new Set(rolePermissions.map((permission) => permission.slug).filter(Boolean)),
    );
    const extraUserPermissions = toUniquePermissionSlugs(directPermissionRows);
    const assignedPermissions = permissions.map((permission) => permission.slug).filter(Boolean);
    const assignedModules = Array.from(
      new Set(
        assignedPermissions
          .map((permission) => cleanModuleName(permission.split(":")[0]))
          .filter(Boolean),
      ),
    );
    const permissionsByAction = assignedPermissions.reduce((lookup, permission) => {
      const [moduleSlug, action] = String(permission).split(":");
      const normalizedModule = cleanModuleName(moduleSlug);
      if (!normalizedModule || !action) return lookup;
      if (!lookup[normalizedModule]) lookup[normalizedModule] = {};
      lookup[normalizedModule][action] = true;
      return lookup;
    }, {});
    const sidebarActor = {
      userId: String(user._id || user.id),
      role: user.role,
      roles: user.role ? [user.role] : [],
      isSuperAdmin: user.role === ROLES.SUPER_ADMIN,
      ownerAdminId: user.ownerAdminId || null,
      ownerSellerId: user.ownerSellerId || null,
      allowedModules: assignedModules,
      permissions: assignedPermissions,
    };

    const sidebarModules = await this.listSidebarModules({}, sidebarActor);

    return {
      role: user.role,
      userType: user.role,
      assignedModules,
      assignedPermissions,
      rolePermissions: rolePermissionSlugs,
      extraUserPermissions,
      deniedPermissions,
      permissionBreakdown: {
        rolePermissions: rolePermissionSlugs,
        extraUserPermissions,
        deniedPermissions,
        effectivePermissions: assignedPermissions,
      },
      permissionsByAction,
      sidebarModules,
      effectivePermissions: assignedPermissions,
    };
  }

  async userHasPermission(userId, permissionSlug, actor = {}) {
    await this.assertCanViewUserAccess(actor, userId);
    const permissions = await this.getUserEffectivePermissions(userId);
    return permissions.some((p) => p.slug === permissionSlug);
  }

  async hasActiveUserRole(userId) {
    return this.rbacRepository.hasActiveUserRole(userId);
  }

  async userHasRole(userId, roleSlug, actor = {}) {
    await this.assertCanViewUserAccess(actor, userId);
    const roles = await this.rbacRepository.getUserRoles(userId);
    return roles.some((ur) => ur.role && ur.role.slug === roleSlug);
  }

  // AUDIT LOGGING
  writeAuditLog(entry = {}) {
    if (!entry.actorId || !entry.targetUserId || !entry.action) return;
    const record = {
      id: uuidv4(),
      actorId: String(entry.actorId),
      actorRole: entry.actorRole || null,
      targetUserId: String(entry.targetUserId),
      targetRole: entry.targetRole || null,
      action: entry.action,
      moduleSlug: entry.moduleSlug || null,
      permissionSlug: entry.permissionSlug || null,
      oldValue: entry.oldValue || null,
      newValue: entry.newValue || null,
      ipAddress: entry.ipAddress || null,
      userAgent: entry.userAgent || null,
      requestId: entry.requestId || null,
    };
    RbacAuditLog.create(record).catch(() => {});
  }

  async listAuditLogs(filters = {}, actor = {}) {
    const { Op } = require("sequelize");
    const {
      actorId, targetUserId, action, moduleSlug,
      from, to, page = 1, limit = 50,
    } = filters;

    const where = {};
    if (!actor.userId) throw new AppError("Authentication required", 401);
    if (!actor.isSuperAdmin && actor.role !== ROLES.SUPER_ADMIN) {
      if (targetUserId) {
        await this.assertCanViewUserAccess(actor, targetUserId);
      } else {
        let visibleIds = [String(actor.userId)];
        if (actor.role === ROLES.ADMIN) {
          const users = await UserModel.find({
            ownerAdminId: actor.ownerAdminId || actor.userId,
            role: { $in: [ROLES.SUB_ADMIN, ROLES.SELLER, ROLES.SELLER_ADMIN, ROLES.SELLER_SUB_ADMIN] },
          }).select("_id").lean();
          visibleIds.push(...users.map(user => String(user._id)));
        }
        where.targetUserId = { [Op.in]: visibleIds };
      }
    }
    if (actorId) where.actorId = actorId;
    if (targetUserId) where.targetUserId = targetUserId;
    const actionScope = { ...where };
    if (action) where.action = action;
    if (moduleSlug) where.moduleSlug = moduleSlug;
    if (from || to) {
      where.created_at = {};
      if (from) where.created_at[Op.gte] = new Date(from);
      if (to) where.created_at[Op.lte] = new Date(to);
    }

    const offset = (Number(page) - 1) * Number(limit);
    const [{ count, rows }, actionRows] = await Promise.all([
      RbacAuditLog.findAndCountAll({
        where, order: [["created_at", "DESC"]], limit: Number(limit), offset,
      }),
      RbacAuditLog.findAll({ attributes: ["action"], where: actionScope, group: ["action"], order: [["action", "ASC"]], raw: true }),
    ]);

    return { items: rows, total: count, page: Number(page), limit: Number(limit), actions: actionRows.map(row => row.action).filter(Boolean) };
  }

  // FORCE LOGOUT
  async forceLogoutUser(userId, actor = {}) {
    if (!userId) throw new AppError("User ID required", 400);
    if (!actor.isSuperAdmin && actor.role !== ROLES.SUPER_ADMIN) {
      await this.assertCanAssignUserPermissions(actor, userId, []);
    }
    const user = await UserModel.findById(userId).select("role email").lean();
    if (!user) throw new AppError("User not found", 404);

    const updated = await this.invalidateUserAuthSession(userId, SESSION_INVALIDATION_REASONS.FORCE_LOGOUT);
    this.writeAuditLog({
      actorId: actor.userId,
      actorRole: actor.role,
      targetUserId: userId,
      targetRole: user.role,
      action: "force_logout",
      ipAddress: actor.ipAddress,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    return { success: true, newSessionVersion: updated?.sessionVersion ?? null };
  }

  // COPY PERMISSIONS
  async copyUserPermissions(targetUserId, sourceUserId, actor = {}, options = {}) {
    const { copyModules = true, copyPermissions = true, mergeMode = "replace" } = options;
    if (!targetUserId || !sourceUserId) throw new AppError("Both targetUserId and sourceUserId required", 400);
    if (String(targetUserId) === String(sourceUserId)) throw new AppError("Source and target cannot be the same user", 400);

    const [source, target] = await Promise.all([
      UserModel.findById(sourceUserId).select("role allowedModules").lean(),
      UserModel.findById(targetUserId).select("role allowedModules inheritParentPermissions").lean(),
    ]);
    if (!source) throw new AppError("Source user not found", 404);
    if (!target) throw new AppError("Target user not found", 404);
    if (target.inheritParentPermissions) throw new AppError("This sub-admin inherits access from its parent admin", 403);
    await this.assertCanViewUserAccess(actor, sourceUserId);

    const grantedBy = actor.userId;
    let expandedIds = [];

    if (copyPermissions) {
      const sourcePerms = await this.getUserEffectivePermissions(sourceUserId);
      const permissionIds = sourcePerms.map((p) => p.id).filter(Boolean);
      if (permissionIds.length) {
        expandedIds = await this.expandSidebarPermissionIds(permissionIds);
      }
    }

    // Validate hierarchy + that actor has all permissions being copied
    if (!actor.isSuperAdmin && actor.role !== ROLES.SUPER_ADMIN) {
      await this.assertCanAssignUserPermissions(actor, targetUserId, expandedIds);
    }

    if (copyModules) {
      let srcModules = (source.allowedModules || []).map(cleanModuleName);
      // Constrain copied modules to what actor is allowed to assign
      if (!actor.isSuperAdmin && actor.role !== ROLES.SUPER_ADMIN) {
        const actorModuleScope = new Set((actor.allowedModules || []).map(cleanModuleName));
        srcModules = srcModules.filter((m) => actorModuleScope.has(cleanModuleName(m)));
      }
      if (srcModules.length || mergeMode === "replace") {
        const newModules = mergeMode === "merge"
          ? Array.from(new Set([...(target.allowedModules || []), ...srcModules]))
          : srcModules;
        await UserModel.findByIdAndUpdate(targetUserId, { allowedModules: newModules });
      }
    }

    if (copyPermissions) {
      if (mergeMode === "replace") {
        await this.syncUserPermissions(targetUserId, expandedIds, [], grantedBy, actor);
      } else if (expandedIds.length) {
        await this.bulkAssignPermissionsToUser(targetUserId, expandedIds, grantedBy, actor);
      }
    }

    await this.invalidateUserAuthSession(targetUserId);
    this.writeAuditLog({
      actorId: actor.userId,
      actorRole: actor.role,
      targetUserId,
      targetRole: target.role,
      action: "copy_permissions",
      newValue: { sourceUserId, mergeMode, copyModules, copyPermissions },
      ipAddress: actor.ipAddress,
      requestId: actor.requestId,
    });
    return { success: true };
  }

  // PERMISSION TEMPLATES
  async listPermissionTemplates(filters = {}) {
    const where = {};
    if (filters.isActive !== undefined) where.isActive = filters.isActive;
    if (filters.roleScope) where.roleScope = { [require("sequelize").Op.contains]: [filters.roleScope] };
    const rows = await PermissionTemplate.findAll({ where, order: [["name", "ASC"]] });
    return rows;
  }

  async getPermissionTemplate(idOrSlug) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const where = isUuid
      ? { [require("sequelize").Op.or]: [{ id: idOrSlug }, { slug: idOrSlug }] }
      : { slug: idOrSlug };
    const template = await PermissionTemplate.findOne({ where });
    if (!template) throw new AppError("Template not found", 404);
    return template;
  }

  async validateTemplatePermissions(data) {
    const slugs = Array.from(new Set(data.permissionSlugs || []));
    const rows = await this.rbacRepository.getPermissionsBySlugs(slugs);
    if (rows.length !== slugs.length) throw new AppError("Template contains unknown or inactive permissions", 400);
    await this.expandSidebarPermissionIds(rows.map(row => row.id));
    for (const role of data.roleScope || []) {
      const allowed = new Set(modulesForRole(role));
      if (rows.some(row => !allowed.has(this.normalizePermissionRow(row).moduleSlug))) {
        throw new AppError(`Template includes permissions unavailable to ${role}`, 400);
      }
    }
    return slugs;
  }

  async createPermissionTemplate(data) {
    data.permissionSlugs = await this.validateTemplatePermissions(data);
    const existing = await PermissionTemplate.findOne({ where: { slug: data.slug } });
    if (existing) throw new AppError("Template with this slug already exists", 409);
    return PermissionTemplate.create({ id: uuidv4(), ...data });
  }

  async updatePermissionTemplate(idOrSlug, updates) {
    const template = await this.getPermissionTemplate(idOrSlug);
    await this.validateTemplatePermissions({ ...(template.toJSON ? template.toJSON() : template), ...updates });
    await template.update(updates);
    return template;
  }

  async applyPermissionTemplate(userId, templateSlug, actor = {}, mergeMode = "replace") {
    const template = await this.getPermissionTemplate(templateSlug);
    if (!template.isActive) throw new AppError("Template is inactive", 400);

    const user = await UserModel.findById(userId).select("role").lean();
    if (!user) throw new AppError("User not found", 404);

    if (template.roleScope?.length && !template.roleScope.includes(user.role)) {
      throw new AppError(`Template '${templateSlug}' is not applicable to role '${user.role}'`, 400);
    }

    const slugs = template.permissionSlugs || [];
    const permissionIds = await this.rbacRepository.getPermissionIdsBySlugs(slugs);
    if (permissionIds.length !== new Set(slugs).size) throw new AppError("Template contains unknown or inactive permissions", 400);
    const expandedIds = await this.expandSidebarPermissionIds(permissionIds);

    // Validate hierarchy + that actor has every permission in the template
    if (!actor.isSuperAdmin && actor.role !== ROLES.SUPER_ADMIN) {
      await this.assertCanAssignUserPermissions(actor, userId, expandedIds);
    }

    if (mergeMode === "replace") {
      await this.syncUserPermissions(userId, expandedIds, [], actor.userId, actor);
    } else {
      await this.bulkAssignPermissionsToUser(userId, expandedIds, actor.userId, actor);
    }

    await this.invalidateUserAuthSession(userId);
    this.writeAuditLog({
      actorId: actor.userId,
      actorRole: actor.role,
      targetUserId: userId,
      targetRole: user.role,
      action: "template_apply",
      newValue: { templateSlug, mergeMode, permissionCount: expandedIds.length },
      ipAddress: actor.ipAddress,
      requestId: actor.requestId,
    });
    return { success: true, applied: expandedIds.length };
  }

  // SUPER ADMIN OPERATIONS
  async checkSuperAdminExists() {
    return this.rbacRepository.superAdminExists();
  }

  async getSuperAdminByUserId(userId) {
    return this.rbacRepository.getSuperAdminByUserId(userId);
  }

  async listSuperAdmins(filters) {
    return this.rbacRepository.listSuperAdmins(filters);
  }

  async updateSuperAdmin(userId, updates) {
    return this.rbacRepository.updateSuperAdmin(userId, updates);
  }
}

module.exports = { RbacService };
