// server/lib/permission.js
// 权限查询 + 资源可见性纯函数。零 HTTP 依赖, 可单测。
//
// 注意: 与 resource-types.js 存在循环依赖 -- resource-types.js 的 model 适配器
// 调本文件的 getPortalUser/getUserAllowedModels, 本文件调 resource-types.js 的
// getResourceType/getAllResourceTypes。为打破循环, 这里对 resource-types.js
// 采用「延迟 require」(在函数内部 require), 文件顶部不 require resource-types.js。

const pool = () => global.pool;

/** 取 portal_users 行（含 is_portal_admin / panel_user_id / 网关两列）
 *  注意: gateway_user_group_id 必须带出——getUserAllowedModels 网关分支靠它走两层 JOIN,
 *  缺列会让 _gatewayAllowedModels 误判「无组 → null 全公开兜底」, 网关授权层失效（走查发现的 bug） */
async function getPortalUser(userId) {
  const r = await pool().query(
    'SELECT id, panel_user_id, gateway_user_id, gateway_user_group_id, username, name, role, status, is_portal_admin FROM portal_users WHERE id = $1',
    [userId]
  );
  return r.rowCount ? r.rows[0] : null;
}

/** 用户权限原子列表 + is_portal_admin + 角色名 */
async function getUserPermissions(userId) {
  const user = await getPortalUser(userId);
  if (!user) return { permissions: [], is_portal_admin: false, roles: [] };
  if (user.is_portal_admin) {
    const all = await pool().query('SELECT key FROM permissions');
    return { permissions: all.rows.map(r => r.key), is_portal_admin: true, roles: ['admin'] };
  }
  const r = await pool().query(`
    SELECT DISTINCT p.key FROM permissions p
    JOIN role_permissions rp ON rp.permission_id = p.id
    JOIN user_roles ur ON ur.role_id = rp.role_id
    WHERE ur.user_id = $1
  `, [userId]);
  const roles = await pool().query(`
    SELECT r.name FROM roles r JOIN user_roles ur ON ur.role_id = r.id WHERE ur.user_id = $1
  `, [userId]);
  return {
    permissions: r.rows.map(row => row.key),
    is_portal_admin: false,
    roles: roles.rows.map(row => row.name),
  };
}

/** 单权限检查 */
async function hasPermission(userId, permissionKey) {
  const { permissions, is_portal_admin } = await getUserPermissions(userId);
  return is_portal_admin || permissions.includes(permissionKey);
}

/**
 * 取某用户可见模型（按 gateway_provider 双分支）:
 *   - '1panel'(默认): 三层 JOIN key.group_id → panel_user_groups.model_group_ids → panel_model_groups.models
 *   - 'ai-gateway':   两层 JOIN user.gateway_user_group_id → gateway_user_groups.model_group_ids → gateway_model_groups.models
 *     （组被网关停用 → 返回空集; 任一层空 → null = 全公开兜底, 与 1Panel 链路语义一致）
 * @param user - portal_users 行（需含 id / panel_user_id / gateway_user_group_id）
 * @returns string[] | null - null 表示全公开兜底（存量兼容关键）
 */
async function getUserAllowedModels(user) {
  // 判据以 DB 的 gateway_provider 为准（readProviderName），不用 currentProviderName()：
  // 后者是进程缓存，缓存未建立时会回落 '1panel'，导致已配独立网关的实例按 1Panel 链路
  // 算授权 → 受限用户被当成"无限制"（null 兜底）而看到全部模型，授权形同失效。
  const { readProviderName } = require('./gateway');
  if (await readProviderName(pool()) === 'ai-gateway') {
    return _gatewayAllowedModels(user);
  }
  return _panelAllowedModels(user);
}

/** AI-Gateway 两层授权链（数据源: gateway_user_groups / gateway_model_groups 只读缓存） */
async function _gatewayAllowedModels(user) {
  if (!user || !user.gateway_user_group_id) return null;  // 无组 → 全公开兜底（对齐 1Panel 链路语义）
  const ug = await pool().query(
    'SELECT enabled, model_group_ids FROM gateway_user_groups WHERE gateway_group_id = $1',
    [user.gateway_user_group_id]
  );
  if (!ug.rowCount) return null;          // 组缓存缺失(未同步) → 兜底
  if (!ug.rows[0].enabled) return [];     // 组在网关侧被停用 → 严格空集
  const mgIds = ug.rows[0].model_group_ids || [];
  if (!mgIds.length) return null;         // 组未配模型组 → 全公开兜底
  const mgs = await pool().query(
    'SELECT models FROM gateway_model_groups WHERE gateway_group_id = ANY($1)',
    [mgIds]
  );
  const models = new Set();
  for (const mg of mgs.rows) {
    for (const m of (mg.models || [])) models.add(m);
  }
  // 智能路由虚拟模型注入（对齐网关 /v1/models 的行为）:
  // 网关侧规则(internal/gateway/service.go ServeModels): 智能路由开启 + 用户组覆盖路由组时,
  // 会往 /v1/models 注入 autoModelName 虚拟模型 —— 该名字不必出现在用户组引用的模型组 models 里
  // （实测: 研发组只引用 简单/复杂 组, 网关 /v1/models 有 auto, 门户严格交集却把它挡掉）。
  // 按同步层缓存的策略(gateway_smart_routing_policy)复现同样语义:
  //   - routingMode=jev:  任一路由组被用户组引用即注入（网关 hasUsableAutoModelWithCandidate JEV 分支）
  //   - local_vector 默认: 简单+复杂两个路由组都被引用才注入（网关要求两组全部可用）
  try {
    const cfg = await pool().query('SELECT value FROM system_config WHERE key = $1', ['gateway_smart_routing_policy']);
    const raw = cfg.rows[0]?.value;
    const p = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
    if (p && p.enabled && p.runtimeEnabled !== false && p.autoModelName) {
      const routeIds = [p.simpleModelGroupID, p.complexModelGroupID].filter(v => Number.isFinite(v));
      const mgIdSet = new Set(mgIds.map(Number));
      const covered = routeIds.length > 0
        && (p.routingMode === 'jev'
          ? routeIds.some(id => mgIdSet.has(id))
          : routeIds.every(id => mgIdSet.has(id)));
      if (covered) models.add(p.autoModelName);
    }
  } catch (_) { /* 策略缓存不可用 → 不注入, 维持原授权语义（宁可少给不可多给） */ }
  return models.size ? Array.from(models) : null;
}

/** 1Panel 三层授权链（V1 原逻辑, 冻结不动） */
async function _panelAllowedModels(user) {
  const panelUserId = user?.panel_user_id;
  // 1. 该用户所有 key 的 group_id
  const keys = await pool().query(
    'SELECT DISTINCT group_id FROM portal_api_keys WHERE panel_user_id = $1 AND group_id IS NOT NULL',
    [panelUserId]
  );
  if (!keys.rowCount) return null;  // 无 key -> null（上层全公开兜底）
  const groupIds = keys.rows.map(r => r.group_id);

  // 2. 这些用户组的 model_group_ids
  const groups = await pool().query(
    'SELECT model_group_ids FROM panel_user_groups WHERE panel_group_id = ANY($1) AND is_active = TRUE',
    [groupIds]
  );
  const mgIds = new Set();
  for (const g of groups.rows) {
    for (const id of (g.model_group_ids || [])) mgIds.add(id);
  }
  if (!mgIds.size) return null;  // 用户组没配模型组 -> null（上层全公开兜底）

  // 3. 这些模型组的 models
  const mgs = await pool().query(
    'SELECT models FROM panel_model_groups WHERE panel_group_id = ANY($1) AND is_active = TRUE',
    [Array.from(mgIds)]
  );
  const models = new Set();
  for (const mg of mgs.rows) {
    for (const m of (mg.models || [])) models.add(m);
  }
  return models.size ? Array.from(models) : null;  // 空 -> null（全公开兜底）
}

/**
 * 全量资源（调每个注册适配器 listAll, 合并）。
 * 延迟 require resource-types.js 打破循环依赖。
 */
async function getAllResources() {
  const { getAllResourceTypes, getResourceType } = require('./resource-types');
  const result = {};
  for (const type of getAllResourceTypes()) {
    const adapter = getResourceType(type.key);
    if (adapter?.listAll) result[type.key] = await adapter.listAll();
  }
  return result;
}

/**
 * 用户是否后台角色(持有任一 menu:admin-* 菜单权限)。
 * 后台角色用户是管理者, 不受资源组白名单限制(广场/资源看全量)。
 */
async function isAdminRoleUser(userId) {
  const r = await pool().query(`
    SELECT 1 FROM permissions p
    JOIN role_permissions rp ON rp.permission_id = p.id
    JOIN user_roles ur ON ur.role_id = rp.role_id
    WHERE ur.user_id = $1 AND p.key LIKE 'menu:admin-%'
    LIMIT 1
  `, [userId]);
  return r.rowCount > 0;
}

// 管理类权限位清单(与前端 usePermissions.js 的 ADMIN_PERMS 保持一致)——
// 用于判断登录后是否应直接进后台: 超管 / 后台角色(menu:admin-*) / 持有任一管理操作权限。
const ADMIN_PERMS = [
  'role:view','role:create','role:edit','role:delete',
  'group:view','group:create','group:edit','group:delete',
  'user:view','user:edit','user:create','user:delete','user:password','user:batch-password','user:assign',
  'skill:edit','skill:delete','skill:publish','skill:review','group:panel-sync','system:config',
  'tag:view','tag:create','tag:edit','tag:delete',
  'model:edit',
  'invocation_format:view','invocation_format:create','invocation_format:edit','invocation_format:delete',
];
// 注意: model:view 不在此列--它是「模型广场查看」权限(/api/models 守卫),普通前台角色几乎都有,
// 误列入会让所有能看广场的用户被判定为有后台入口(右上角出现管理菜单+登录被跳进空后台)。

/**
 * 用户是否有后台入口(等价前端 showAdminEntry): 超管 / 有 menu:admin-* / 有任一管理权限位。
 * 供登录接口返回, 让前端登录后一次跳到正确页面, 避免先落 /profile 再闪跳后台。
 */
async function hasAdminEntry(userId) {
  const { permissions, is_portal_admin } = await getUserPermissions(userId);
  if (is_portal_admin) return true;
  return permissions.some(k => k.startsWith('menu:admin-'))
    || ADMIN_PERMS.some(k => permissions.includes(k));
}

/**
 * 某用户能否访问某技能（下载/详情）。
 * 超管/后台角色 -> 放行; 普通用户 -> 必须其资源组勾选了该技能 slug。
 * 用于下载/详情接口, 防绕过广场列表白名单直接获取未授权技能。
 */
async function canUserAccessSkill(userId, slug) {
  const user = await getPortalUser(userId);
  if (!user) return false;
  if (user.is_portal_admin) return true;
  if (await isAdminRoleUser(userId)) return true;
  const r = await pool().query(`
    SELECT 1 FROM resource_group_items i
    JOIN resource_groups g ON g.id = i.group_id
    LEFT JOIN resource_group_members m ON m.group_id = i.group_id AND m.user_id = $1
    WHERE i.resource_type = 'skill' AND i.resource_id = $2
      AND (g.is_default = TRUE OR m.user_id IS NOT NULL)
    LIMIT 1
  `, [userId, slug]);
  return r.rowCount > 0;
}

/**
 * 用户可见资源（资源组勾选 = 严格白名单；模型再取模型组交集）。
 * 兜底链: 用户不存在/超管/后台角色 -> 全量; 非超管不在任何资源组 -> 各类型空数组;
 *         某类型未勾选 -> 该类型空数组（不再全公开）。
 * shape 一致性: 返回全类型 key; 已授权类型返回勾选结果（字符串数组）, 未授权/未勾选返回空数组。
 * 延迟 require resource-types.js 打破循环依赖。
 */
async function getVisibleResourcesForUser(userId) {
  const { getAllResourceTypes, getResourceType } = require('./resource-types');
  const portalUser = await getPortalUser(userId);
  if (!portalUser || portalUser.is_portal_admin) return getAllResources();
  // 后台角色用户是管理者, 看全量(不受资源组白名单限制)
  if (await isAdminRoleUser(userId)) return getAllResources();

  // 可见组 = 默认资源组(天然含全员) ∪ 用户显式加入的组
  const groups = await pool().query(`
    SELECT id FROM resource_groups WHERE is_default = TRUE
    UNION
    SELECT group_id FROM resource_group_members WHERE user_id = $1
  `, [userId]);

  // 既无默认组也不在任何资源组 -> 各类型空数组（严格白名单, 不返回全量）
  if (groups.rowCount === 0) {
    const empty = {};
    for (const type of getAllResourceTypes()) empty[type.key] = [];
    return empty;
  }

  const items = await pool().query(`
    SELECT resource_type, resource_id FROM resource_group_items
    WHERE group_id = ANY($1::int[])
  `, [groups.rows.map(r => r.id)]);

  const byType = {};
  for (const r of items.rows) (byType[r.resource_type] ??= []).push(r.resource_id);

  const result = {};
  for (const type of getAllResourceTypes()) {
    const ids = byType[type.key];
    const adapter = getResourceType(type.key);
    if (!ids || !ids.length) {
      // 该类型未勾选 = 空（严格白名单）
      result[type.key] = [];
    } else if (adapter?.isVisibleToUser) {
      result[type.key] = await adapter.isVisibleToUser(userId, ids);
    }
  }
  return result;
}

module.exports = {
  getPortalUser, getUserPermissions, hasPermission, isAdminRoleUser, hasAdminEntry, canUserAccessSkill,
  getVisibleResourcesForUser, getAllResources, getUserAllowedModels,
};
