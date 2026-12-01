// server/lib/gateway-sync.js
// V2 独立网关同步编排（M2 模型域）
//
// syncModels()          统一入口:按 gateway_provider 分支
//   ├─ '1panel'     → panel.js syncModelsFromPanel()（V1 链路,冻结不动）
//   └─ 'ai-gateway' → syncGatewayModels()（本文件）
//
// syncGatewayModels 的写入骨架(批量 UPSERT / 反向 NOT EXISTS 软删 / 空响应不清表 /
// sync_log)与 panel.js _syncModelsFromPanel 保持同构,仅数据源换为适配器 listModels()。

'use strict';

const { getGateway, readProviderName } = require('./gateway');
const pool = () => global.pool;

/**
 * 同步链路的分流判据：以 DB 的 gateway_provider 为准，不读进程内缓存。
 *
 * 为什么不用 currentProviderName()：它只看缓存，缓存未建立（刚启动、刚切 provider、
 * 初始化失败）时会回落 GATEWAY_PROVIDER/'1panel'。于是「DB 里已配独立网关」的实例
 * 会误走 1Panel 分支去同步模型——而 1Panel 只负责 skill / MCP，模型必须来自独立网关。
 * DB 明确是 ai-gateway 时，即便网关配置不完整也只报错跳过本轮，绝不回落到 1Panel 同步。
 */
const resolveSyncProvider = () => readProviderName(pool());

/**
 * 从网关用户 note 里提取中文名。
 * 网关代建用户时 note 形如「通过AI门户创建：张三」或「通过AI网关创建：张三」；
 * 若不匹配这些前缀则返回 null，由调用方回退到网关 username。
 */
function extractNameFromNote(note) {
  const s = String(note || '').trim();
  if (!s) return null;
  for (const prefix of ['通过AI门户创建：', '通过AI网关创建：', '通过AI门户创建:', '通过AI网关创建:']) {
    if (s.startsWith(prefix)) {
      const name = s.slice(prefix.length).trim();
      return name || null;
    }
  }
  return null;
}

// ============ 模型展示元数据映射（AI-Gateway admin/models → portal_models） ============
//
// 网关用两组枚举描述「是否已知 / 是否支持」：
//   LengthSummary.status ∈ 'known' | 'unknown' | 'notApplicable' | 'different'
//   SupportState         ∈ 'supported' | 'partial' | 'unsupported' | 'unknown'
// portal_models 对应列是普通 INTEGER / BOOLEAN，因此必须显式区分三态：
//   null = 网关未填(未知) → 同步时保留门户已有值，绝不写 NULL 覆盖
//   true / false          = 网关明确表态 → 覆盖
// 若把 unknown 当 false 写入，会把「没填」误展示成「不支持」，还会覆盖掉管理端手填值。

/** SupportState → 三态布尔（unknown 一律 null） */
function supportToBool(v) {
  if (v === 'supported' || v === 'partial') return true;
  if (v === 'unsupported') return false;
  return null;
}

/** LengthSummary → 整数；'different'（多账号取值不一）取聚合上限 max */
function lengthToInt(summary, fallback) {
  if (summary && typeof summary === 'object') {
    if (summary.status === 'known' || summary.status === 'different') {
      if (Number.isFinite(summary.max)) return summary.max;
    }
    return null; // unknown / notApplicable：明确「无此值」，不回落 attributes
  }
  return Number.isFinite(fallback) ? fallback : null;
}

/**
 * 模型定义对象 → portal_models 的展示字段。
 * 优先用 summary（跨账号聚合后的对外口径），缺失时回落 attributes（管理员手填原值）。
 */
function extractGatewayModelMeta(def) {
  const s = (def && def.summary) || {};
  const a = (def && def.attributes) || {};

  const contextWindow = lengthToInt(s.contextWindow, a.contextWindow);
  const maxOutputTokens = lengthToInt(s.maxOutputTokens, a.maxOutputTokens);

  let imageInput = supportToBool(s.imageInput);
  if (imageInput === null && Array.isArray(a.inputModalities)) {
    imageInput = a.inputModalities.includes('image');
  }

  let toolCalling = supportToBool(s.toolCalling);
  if (toolCalling === null && typeof a.toolCalling === 'boolean') toolCalling = a.toolCalling;

  // 多模态：输入模态里存在「明确受支持的非 text 模态」才算 true。
  // 关键：只有至少一个非 text 模态给出了明确表态(supported/partial/unsupported)时才下结论；
  // 全部 unknown 时必须保持 null，否则会把「没填」误展示成「纯文本模型」。
  const modalities = (Array.isArray(s.inputModalities) && s.inputModalities.length > 0)
    ? s.inputModalities
    : (Array.isArray(a.inputModalities) && a.inputModalities.length > 0 ? a.inputModalities : null);
  let multimodal = null;
  if (modalities) {
    const nonText = modalities
      // attributes 里是字符串数组，出现即代表管理员已列入 → 视为 supported
      .map((m) => (typeof m === 'string' ? { modality: m, support: 'supported' } : m))
      .filter((m) => m && m.modality !== 'text');
    const decisive = nonText.filter(
      (m) => m.support === 'supported' || m.support === 'partial' || m.support === 'unsupported'
    );
    if (decisive.length > 0) {
      multimodal = decisive.some((m) => m.support === 'supported' || m.support === 'partial');
    }
  }

  return { contextWindow, maxOutputTokens, toolCalling, imageInput, multimodal };
}

/**
 * 独立网关模型同步:adapter.listModels() → portal_models
 * 返回 { backendCount, modelCount, deactivatedCount, skipped? } —— 与 _syncModelsFromPanel 同形
 */
// ============ 智能路由策略缓存 ============
// 网关在智能路由开启时会往用户域 /v1/models 注入虚拟模型(autoModelName),但定义层/
// 控制台/上游账号三个同步源都不含它。授权层(permission.js)和模型行同步都需要这个策略,
// 而 permission.js 是零 HTTP 依赖的纯函数层 → 同步时把策略缓存进 system_config。
const SMART_ROUTING_POLICY_KEY = 'gateway_smart_routing_policy';

/** 取智能路由策略: 实时拉取优先(顺手刷新缓存), 失败回落上次缓存; 都没有 → null */
async function fetchSmartRoutingPolicy(gw) {
  if (gw && typeof gw.getSmartRoutingPolicy === 'function') {
    try {
      const p = await gw.getSmartRoutingPolicy();
      if (p && typeof p === 'object') {
        const slim = {
          enabled: !!p.enabled,
          routingMode: String(p.routingMode || ''),
          autoModelName: String(p.autoModelName || ''),
          simpleModelGroupID: Number.isFinite(p.simpleModelGroupID) ? p.simpleModelGroupID : null,
          complexModelGroupID: Number.isFinite(p.complexModelGroupID) ? p.complexModelGroupID : null,
          runtimeEnabled: p.runtimeEnabled === undefined ? true : !!p.runtimeEnabled,
        };
        await pool().query(`
          INSERT INTO system_config (key, value, updated_at)
          VALUES ($1, $2, CURRENT_TIMESTAMP)
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
        `, [SMART_ROUTING_POLICY_KEY, JSON.stringify(slim)]);
        return slim;
      }
    } catch (e) {
      console.warn('[gateway-sync] 智能路由策略拉取失败,回落本地缓存:', e.message);
    }
  }
  try {
    const r = await pool().query('SELECT value FROM system_config WHERE key = $1', [SMART_ROUTING_POLICY_KEY]);
    const raw = r.rows[0]?.value;
    return raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
  } catch (_) {
    return null;
  }
}

async function syncGatewayModels() {
  try {
    return await _syncGatewayModels();
  } catch (err) {
    console.error('[gateway-sync] 未捕获的异常:', err.message, '\n', err.stack);
    try {
      await pool().query(`
        INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, ['models', 'error', `独立网关同步异常: ${err.message}`, 0, 0, { provider: 'ai-gateway', error: err.message }]);
    } catch (_) { /* 日志写入失败不中断 */ }
    throw err; // 抛出让上层(sync-now allSettled / 调度器 tick)按既有容错处理
  }
}

async function _syncGatewayModels() {
  const gw = await getGateway(pool());

  // 数据源按可靠性排序，任一成功即止：
  //   0. 配置了「模型同步 API Key」(gateway_sync_api_key) → 用户域 GET /v1/models（该 Key 授权可见的模型）
  //   1. /api/v1/console/models（控制台模型目录；本地网关对 admin token 返回 401）
  //   2. /api/v1/admin/upstream-accounts 内嵌 models（旧链路，100% 可用）
  let items = [];
  let source = '';
  const gwBaseUrl = (typeof gw.getConfig === 'function' ? gw.getConfig().baseUrl : '') || '';

  // 展示元数据(上下文/最大输出/能力/多模态)独立于上面的数据源:只有管理域
  // /api/v1/admin/models 提供,而三个数据源都不带。失败不阻断模型存在性同步。
  let definitions = null;
  if (typeof gw.listModelDefinitions === 'function') {
    try {
      definitions = await gw.listModelDefinitions();
    } catch (e) {
      console.warn('[gateway-sync] 模型定义层(admin/models)不可用,本轮仅同步模型存在性:', e.message);
    }
  }

  // 方案 0: 模型同步 Key（用户级 sk-...）拉取
  if (typeof gw.getSyncApiKey === 'function' && gw.getSyncApiKey() && typeof gw.listModelsViaUserKey === 'function') {
    try {
      const u = await gw.listModelsViaUserKey();
      if (Array.isArray(u) && u.length > 0) {
        items = u;
        source = 'v1/models(用户 Key)';
      }
    } catch (e) {
      console.warn('[gateway-sync] 用户 Key 拉取 /v1/models 失败:', e.message);
    }
  }

  // 方案 1: 控制台模型目录
  if (!items.length && typeof gw.listConsoleModels === 'function') {
    try {
      const a = await gw.listConsoleModels();
      if (Array.isArray(a) && a.length > 0) {
        items = a;
        source = 'console/models';
      }
    } catch (e) {
      console.warn('[gateway-sync] console/models 不可用:', e.message);
    }
  }

  // 方案 2: 上游账号内嵌 models (始终作为备选, 100% 可用)
  if (!items.length && typeof gw.listModels === 'function') {
    try {
      const b = await gw.listModels();
      if (Array.isArray(b) && b.length > 0) { items = b; source = 'admin/upstream-accounts'; }
    } catch (e) {
      console.warn('[gateway-sync] upstream-accounts 不可用:', e.message);
    }
  }

  console.log(`[gateway-sync] ${source || '无数据源'} → ${items.length} 个模型`);
  if (!items.length) {
    console.warn('[gateway-sync] 所有数据源均返回空,跳过本轮 UPSERT 与软删');
    await pool().query(`
      INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, ['models', 'skipped', '所有模型数据源均返回空', 0, 0, { provider: 'ai-gateway', skipped: true }]);
    return { backendCount: 0, modelCount: 0, deactivatedCount: 0, skipped: true };
  }

  // 虚拟模型注入: 智能路由开启时网关 /v1/models 会多出 autoModelName 虚拟模型,
  // 但上面三个数据源都不含它 → 不注入的话 portal_models 没有行,授权链放行了广场也无物可显。
  // 必须放在「空响应跳过」之后: 数据源全挂时若仍注入,虚拟模型会成为唯一 items,
  // 软删会把全部真实模型下架 —— 恰好绕过空响应保护。
  // is_public=TRUE 自动上架,管理员仍可手动下架(冲突分支不覆盖 is_public)。
  const policy = await fetchSmartRoutingPolicy(gw);
  if (policy && policy.enabled && policy.runtimeEnabled !== false && policy.autoModelName) {
    const vName = policy.autoModelName;
    if (!items.some(m => String(m?.modelName || m?.name || m?.id || '').trim() === vName)) {
      items.push({ name: vName, ownedBy: 'AI-Gateway', type: 'text', virtual: true });
      console.log(`[gateway-sync] 注入智能路由虚拟模型: ${vName}`);
    }
  }

  // group_name 决定 UPSERT 冲突键 (group_name, model_name)。若直接改用 owned_by,
  // 与历史数据(账号名)不一致 → 旧行全被软删 + 新行 is_public=FALSE → 模型广场清空、
  // 管理员手工上架状态(display_name/描述/图标)全部丢失。
  // 因此:同一 model_name 已存在时沿用其 group_name,让 UPSERT 命中旧行保留人工配置;
  // 仅全新模型才用 owned_by(缺失则 'AI-Gateway')。
  const existing = await pool().query(`
    SELECT DISTINCT ON (model_name) model_name, group_name
    FROM portal_models
    ORDER BY model_name, is_active DESC NULLS LAST, id ASC
  `);
  const groupByModel = new Map();
  for (const r of existing.rows) {
    if (!groupByModel.has(r.model_name)) groupByModel.set(r.model_name, r.group_name);
  }
  const seen = new Set();
  const rows = [];
  let metaFilled = 0;
  for (const m of items) {
    // 兼容多种来源形状:
    //   - /admin/console/models → { name, type, ownedBy, owned_by, protocolType, ... }
    //   - upstream-accounts    → { modelName, groupName, ... } (listModels 已归一化)
    //   - /v1/models(user key) → { id, type, owned_by }
    const modelName = String(m?.modelName || m?.name || m?.id || '').trim();
    if (!modelName) continue;
    const owner = String(m?.ownedBy || m?.owned_by || m?.provider || '').trim();
    const groupName = groupByModel.get(modelName) || owner || 'AI-Gateway';
    const dedupKey = groupName + '\n' + modelName;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    // 展示元数据来自定义层(以 requestModelName 为键);取不到则全 null = 保留门户手填值
    const meta = extractGatewayModelMeta(definitions ? definitions.get(modelName) : null);
    if (meta.contextWindow !== null || meta.maxOutputTokens !== null
      || meta.toolCalling !== null || meta.imageInput !== null) {
      metaFilled++;
    }
    rows.push({
      accountId: m?.accountId ?? null,
      groupName,
      modelName,
      provider: String(m?.provider || '').trim(),
      baseUrl: gwBaseUrl,
      modelType: String(m?.type || m?.protocolType || m?.requestModelType || '').trim(),
      enabled: true,
      // 虚拟模型自动上架: 网关侧只要智能路由开着就会对覆盖路由组的用户服务它,
      // 门户若默认下架,授权链修好了广场也看不到。管理员仍可手动下架(冲突分支不覆盖 is_public)。
      isPublic: m?.virtual === true,
      raw: { ...m, source, meta },
      ...meta,
    });
  }

  // 空响应不清表:网关临时返回空(鉴权抖动/实例重启)时跳过本轮,防止误软删全部本地数据
  if (rows.length === 0) {
    console.warn('[gateway-sync] 网关返回空模型列表,跳过本轮 UPSERT 与软删（防误删本地数据）');
    await pool().query(`
      INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, ['models', 'skipped', '独立网关返回空模型列表,跳过本轮', 0, 0, { provider: 'ai-gateway', skipped: true }]);
    return { backendCount: 0, modelCount: 0, deactivatedCount: 0, skipped: true };
  }

  // 批量写入(8 列 × N 行,与 _syncModelsFromPanel 同构):
  //   panel_backend_id ← accountId(M5 改名 gateway_account_id)
  //   is_active ← enabled; display_name ← model_name; is_public 显式 FALSE(新模型由管理员上架)
  //   ON CONFLICT (group_name, model_name) 不触碰 display_name/is_public —— 管理员手动上架状态不被覆盖
  //
  // 展示元数据(context_window/max_output_tokens/tool_calling/image_input/multimodal):
  //   网关有值 → 覆盖(网关是模型能力口径的权威源);
  //   网关无值(null) → COALESCE 保留门户已有值 —— 网关一个字段都没填时不得把管理端
  //   手填的上下文/能力清成空。新插入行的这几列显式 NULL(而非默认值 FALSE),
  //   以区分「未知」与「明确不支持」。
  const COLS = 14;
  const valuesSql = rows
    .map((_, rowIdx) => {
      const b = rowIdx * COLS;
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8},`
        + ` $${b + 9}::integer, $${b + 10}::integer, $${b + 11}::boolean, $${b + 12}::boolean, $${b + 13}::boolean,`
        + ` CURRENT_TIMESTAMP, $${b + 3}, $${b + 14}::boolean)`;
    })
    .join(', ');
  const flatParams = rows.flatMap(r => [
    r.accountId ?? null,
    r.groupName,
    r.modelName,
    r.provider || '',
    r.baseUrl || '',
    r.modelType || '',
    JSON.stringify(r.raw ?? {}),
    r.enabled !== false,
    r.contextWindow ?? null,
    r.maxOutputTokens ?? null,
    r.toolCalling ?? null,
    r.imageInput ?? null,
    r.multimodal ?? null,
    r.isPublic === true,
  ]);

  let successCount = 0;
  if (rows.length > 0) {
    await pool().query(
      `INSERT INTO portal_models (
        panel_backend_id, group_name, model_name, provider, base_url, model_type,
        raw_data, is_active,
        context_window, max_output_tokens, tool_calling, image_input, multimodal,
        synced_at, display_name, is_public
      ) VALUES ${valuesSql}
      ON CONFLICT (group_name, model_name) DO UPDATE SET
        panel_backend_id = EXCLUDED.panel_backend_id,
        provider = EXCLUDED.provider,
        base_url = EXCLUDED.base_url,
        model_type = EXCLUDED.model_type,
        raw_data = EXCLUDED.raw_data,
        is_active = EXCLUDED.is_active,
        context_window = COALESCE(EXCLUDED.context_window, portal_models.context_window),
        max_output_tokens = COALESCE(EXCLUDED.max_output_tokens, portal_models.max_output_tokens),
        tool_calling = COALESCE(EXCLUDED.tool_calling, portal_models.tool_calling),
        image_input = COALESCE(EXCLUDED.image_input, portal_models.image_input),
        multimodal = COALESCE(EXCLUDED.multimodal, portal_models.multimodal),
        synced_at = CURRENT_TIMESTAMP`,
      flatParams
    );
    successCount = rows.length;
    console.log(`[gateway-sync] UPSERT 完成,写入/更新 ${successCount} 条模型记录`
      + `（其中 ${metaFilled} 条带网关元数据）`);
  }

  // 软删除:本轮存活的 (group_name, model_name) 之外全部下架(切换数据源后 1Panel 旧行由此清理,预期行为)
  let deactivatedCount = 0;
  const keyValuesSql = rows
    .map((_, i) => `($${i * 2 + 1}::varchar, $${i * 2 + 2}::varchar)`)
    .join(', ');
  const keyParams = rows.flatMap(r => [r.groupName, r.modelName]);
  const result = await pool().query(
    `UPDATE portal_models
     SET is_active = false, updated_at = CURRENT_TIMESTAMP
     WHERE is_active = true
       AND (group_name, model_name) NOT IN (VALUES ${keyValuesSql})`,
    keyParams
  );
  deactivatedCount = result.rowCount;
  if (deactivatedCount > 0) {
    console.log(`[gateway-sync] 软删除 ${deactivatedCount} 个本轮未出现的模型`);
  }

  const backendCount = new Set(rows.map(r => r.accountId).filter(v => v != null)).size;
  const metaNote = metaFilled > 0
    ? `,元数据 ${metaFilled} 个`
    : (definitions ? ',网关未填模型元数据' : ',定义层不可用');
  await pool().query(`
    INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, ['models', 'success',
      (deactivatedCount > 0 ? `独立网关模型同步完成,下架 ${deactivatedCount} 个` : '独立网关模型同步完成') + metaNote,
      rows.length, successCount,
      { provider: 'ai-gateway', backendCount, modelCount: successCount, deactivatedCount, metaFilled, hasDefinitions: !!definitions }]);

  return { backendCount, modelCount: successCount, deactivatedCount, metaFilled };
}

/**
 * 统一入口:按 gateway_provider 分支(所有模型同步触发点统一改调此函数)
 *  - '1panel'(默认) → V1 链路 syncModelsFromPanel
 *  - 'ai-gateway'    → 独立网关 syncGatewayModels + syncGatewayGroups(模型+组同一 tick)
 */
async function syncModels() {
  const provider = await resolveSyncProvider();
  if (provider === 'ai-gateway') {
    const modelsResult = await syncGatewayModels();
    // 组缓存与归属回填跟随同一 tick(授权 JOIN 数据源),失败不阻断模型同步但记日志
    try {
      await syncGatewayGroups();
    } catch (e) {
      console.error('[gateway-sync] 组同步失败(模型同步不受影响):', e.message);
    }
    // 若存在默认资源组,把新上架模型自动追加到默认组 items(保持"默认全量"语义)
    try {
      const { syncDefaultGroupItems } = require('./default-group');
      await syncDefaultGroupItems(global.pool);
    } catch (e) {
      console.error('[gateway-sync] 默认资源组自动追加失败(不阻断):', e.message);
    }
    return modelsResult;
  }
  const { syncModelsFromPanel } = require('../panel');
  const r = await syncModelsFromPanel();
  // 1Panel 模式同样保持默认组"全量"语义
  try {
    const { syncDefaultGroupItems } = require('./default-group');
    await syncDefaultGroupItems(global.pool);
  } catch (e) {
    console.error('[gateway-sync] 默认资源组自动追加失败(不阻断):', e.message);
  }
  return r;
}

/**
 * 统一入口(组域):按 gateway_provider 分支
 *  - '1panel'     → panel.js syncPanelGroups()(用户组/模型组/key组ID回填, V1 链路)
 *  - 'ai-gateway' → syncGatewayGroups()(网关组缓存 + 用户归属回填)
 */
async function syncGroups() {
  const provider = await resolveSyncProvider();
  if (provider === 'ai-gateway') {
    return syncGatewayGroups();
  }
  const { syncPanelGroups } = require('../panel');
  return syncPanelGroups();
}

/**
 * 独立网关组同步(M3 授权域):
 *   1. adapter.listUserGroups() → gateway_user_groups(UPSERT + 软删 + 空响应不清表)
 *   2. adapter.listModelGroups() → gateway_model_groups(同上)
 *   3. adapter.listUsers() → 归属回填:按 username 匹配 portal_users,
 *      回填 gateway_user_id + gateway_user_group_id(授权 JOIN 第一层)
 * 返回 { userGroups, modelGroups, backfilled, skipped? }
 */
async function syncGatewayGroups() {
  try {
    return await _syncGatewayGroups();
  } catch (err) {
    console.error('[gateway-sync] 组同步未捕获异常:', err.message, '\n', err.stack);
    try {
      await pool().query(`
        INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, ['groups', 'error', `独立网关组同步异常: ${err.message}`, 0, 0, { provider: 'ai-gateway', error: err.message }]);
    } catch (_) { /* 日志写入失败不中断 */ }
    throw err;
  }
}

async function _syncGatewayGroups() {
  const gw = await getGateway(pool());

  // ---- 1. 用户组 ----
  const userGroups = await gw.listUserGroups();
  if (userGroups.length > 0) {
    for (const g of userGroups) {
      await pool().query(`
        INSERT INTO gateway_user_groups (
          gateway_group_id, name, enabled, is_default, model_group_ids,
          max_concurrency, api_key_max_concurrency, token_plan_id, synced_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CURRENT_TIMESTAMP)
        ON CONFLICT (gateway_group_id) DO UPDATE SET
          name=EXCLUDED.name, enabled=EXCLUDED.enabled, is_default=EXCLUDED.is_default,
          model_group_ids=EXCLUDED.model_group_ids, max_concurrency=EXCLUDED.max_concurrency,
          api_key_max_concurrency=EXCLUDED.api_key_max_concurrency,
          token_plan_id=EXCLUDED.token_plan_id, synced_at=CURRENT_TIMESTAMP
      `, [
        g.groupId, g.name, g.enabled, g.isDefault,
        JSON.stringify(g.modelGroupIds || []),
        g.maxConcurrency || 0, g.apiKeyMaxConcurrency || 0, g.tokenPlanId ?? null,
      ]);
    }
    // 网关侧已不存在的组，必须与「网关侧停用」区分开——两者在库里都是 enabled=false，
    // 但处理方式相反：
    //
    //   - 有 portal_users 引用 → 绝不能物理删。permission.js 的 _gatewayAllowedModels
    //     在「组行缺失」时 return null = 全公开兜底，删了会让该用户从受限变成看全部模型（越权）。
    //     保留行并置 enabled=FALSE（严格空集），宁可少给不可多给。
    //   - 无引用 → 物理删除。否则会留下永久幽灵组：管理员创建资源组的下拉里出现网关侧
    //     根本没有的组，且 enabled=false 让它和真实停用组无法区分。
    //
    // 老逻辑是 `UPDATE ... WHERE ... AND enabled = TRUE`，停用组永远不满足条件，于是
    // 网关侧删掉的组会在本地永存（实测 id=2「测试组」从 2026-10-23 一直残留）。
    const ids = userGroups.map(g => g.groupId);

    const purged = await pool().query(`
      DELETE FROM gateway_user_groups g
      WHERE NOT (g.gateway_group_id = ANY($1::int[]))
        AND NOT EXISTS (
          SELECT 1 FROM portal_users u WHERE u.gateway_user_group_id = g.gateway_group_id
        )
      RETURNING g.gateway_group_id, g.name
    `, [ids]);
    if (purged.rowCount > 0) {
      console.log(`[gateway-sync] 清理网关侧已删除的用户组 ${purged.rowCount} 个:`
        + ` ${purged.rows.map(r => `${r.name}(#${r.gateway_group_id})`).join(', ')}`);
    }

    // 剩下的「本轮未出现」只剩「仍被 portal_users 引用」的组 → 置停用，不删
    await pool().query(
      'UPDATE gateway_user_groups SET enabled = FALSE, synced_at = CURRENT_TIMESTAMP WHERE NOT (gateway_group_id = ANY($1::int[]))',
      [ids]
    );
  }

  // ---- 2. 模型组 ----
  const modelGroups = await gw.listModelGroups();
  if (modelGroups.length > 0) {
    for (const g of modelGroups) {
      await pool().query(`
        INSERT INTO gateway_model_groups (gateway_group_id, name, protocol_type, models, synced_at)
        VALUES ($1,$2,$3,$4,CURRENT_TIMESTAMP)
        ON CONFLICT (gateway_group_id) DO UPDATE SET
          name=EXCLUDED.name, protocol_type=EXCLUDED.protocol_type,
          models=EXCLUDED.models, synced_at=CURRENT_TIMESTAMP
      `, [g.groupId, g.name, g.protocolType, JSON.stringify(g.models || [])]);
    }
    const ids = modelGroups.map(g => g.groupId);
    await pool().query(
      'UPDATE gateway_model_groups SET synced_at = CURRENT_TIMESTAMP WHERE NOT (gateway_group_id = ANY($1))',
      [ids]
    );
    // 模型组无启用语义,不引用即无效——物理删除未引用组? 保守起见保留(组删除由网关侧软删通过
    // user_groups 的 model_group_ids 收敛; 此处仅做插入/更新, 不删除历史组缓存)
  }

  // ---- 3. 用户归属回填(按 username 匹配; gateway username = 门户 username) ----
  let backfilled = 0;
  let orphanCleared = 0;
  let ownershipFixed = 0;
  const gwUsers = await gw.listUsers();
  if (gwUsers.length > 0) {
    // 预清理:gateway_user_id 归属修正 — 和 syncGatewayUsers 同样的保护
    // syncGatewayGroups / syncGatewayUsers 在 sync-now 并发跑,有唯一索引后必须先清脏引用
    const gwUsernameByGwId = new Map();
    for (const gu of gwUsers) gwUsernameByGwId.set(gu.userId, gu.username.toLowerCase());
    const allGw = await pool().query(
      'SELECT id, username, gateway_user_id FROM portal_users WHERE gateway_user_id IS NOT NULL'
    );
    for (const row of allGw.rows) {
      const gwOwner = gwUsernameByGwId.get(row.gateway_user_id);
      if (gwOwner && gwOwner !== row.username.toLowerCase()) {
        await pool().query(
          'UPDATE portal_users SET gateway_user_id = NULL, gateway_user_group_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
          [row.id]
        );
        ownershipFixed++;
      }
    }

    const uids = gwUsers.map(u => u.userId);
    const unames = gwUsers.map(u => u.username);
    const gids = gwUsers.map(u => u.groupId ?? null);

    // 先把「指向已不存在网关用户」的脏引用清掉，再回填。
    // 顺序很重要：若留着脏 id，回填时新目标 id 可能正被另一行占用 → 撞唯一索引。
    const c = await pool().query(
      'UPDATE portal_users SET gateway_user_id = NULL, gateway_user_group_id = NULL WHERE gateway_user_id IS NOT NULL AND NOT (gateway_user_id = ANY($1::int[]))',
      [uids]
    );
    orphanCleared = c.rowCount;

    // 回填分两步，绝不能用一条 lower() 匹配搞定：
    //
    // 门户与网关可能同时存在「只差大小写」的两个用户（实测：门户 ZhaoLeiBo(26)/zhaoleibo(27)，
    // 网关 id=19 ZhaoLeiBo / id=18 zhaoleibo）。此时 `lower(pu.username)=lower(u.uname)`
    // 是 2×2 笛卡尔匹配，两条 source 都能命中同一行，最终两个门户行可能拿到同一个
    // gateway_user_id → 撞 idx_portal_users_gateway_user_unique，之后整轮组同步
    // （含授权回填）持续失败。所以：
    //   Step A 精确匹配（区分大小写）—— 拼写完全一致时无歧义，优先解决；
    //   Step B 大小写不敏感兜底 —— 仅用于「门户侧该名字唯一」且「尚未绑定」的行，
    //          避免一对多；仍无法判定的留给管理员人工处理。
    // 两条语句必须分开执行：数据修改型 CTE 与主语句共用同一快照，Step B 看不到
    // Step A 写入的 gateway_user_id，合并成一条会失效。
    const exact = await pool().query(`
      UPDATE portal_users pu SET
        gateway_user_id = u.uid,
        gateway_user_group_id = u.gid
      FROM (SELECT * FROM unnest($1::int[], $2::text[], $3::int[]) AS t(uid, uname, gid)) u
      WHERE pu.username = u.uname
    `, [uids, unames, gids]);

    const fuzzy = await pool().query(`
      UPDATE portal_users pu SET
        gateway_user_id = u.uid,
        gateway_user_group_id = u.gid
      FROM (SELECT * FROM unnest($1::int[], $2::text[], $3::int[]) AS t(uid, uname, gid)) u
      WHERE pu.gateway_user_id IS NULL
        AND lower(pu.username) = lower(u.uname)
        AND (SELECT COUNT(*) FROM portal_users x WHERE lower(x.username) = lower(u.uname)) = 1
        AND (SELECT COUNT(*) FROM (SELECT unnest($2::text[]) AS n) s WHERE lower(s.n) = lower(u.uname)) = 1
    `, [uids, unames, gids]);

    backfilled = exact.rowCount + fuzzy.rowCount;
  }

  // ---- 4. 智能路由策略缓存（授权层注入虚拟模型用；失败不阻断组同步）----
  // 模型同步 tick 也会刷新一次, 这里保证「只跑组同步」的入口同样拿到最新策略
  await fetchSmartRoutingPolicy(gw);

  await pool().query(`
    INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, ['groups', 'success',
      `独立网关组同步完成: 用户组 ${userGroups.length} / 模型组 ${modelGroups.length}` + (backfilled ? `,归属回填 ${backfilled}` : '') + (orphanCleared ? `,清理失联归属 ${orphanCleared}` : ''),
      userGroups.length + modelGroups.length, userGroups.length + modelGroups.length,
      { provider: 'ai-gateway', userGroups: userGroups.length, modelGroups: modelGroups.length, backfilled, orphanCleared }]);

  console.log(`[gateway-sync] 组同步完成: 用户组 ${userGroups.length} / 模型组 ${modelGroups.length} / 归属回填 ${backfilled} / 清理失联 ${orphanCleared}`);
  return { userGroups: userGroups.length, modelGroups: modelGroups.length, backfilled, orphanCleared };
}

// ============ 用户域 ============

/**
 * 统一入口(用户域):按 gateway_provider 分支
 *  - '1panel'     → admin.js doSyncUsers()(V1 链路,冻结不动)
 *  - 'ai-gateway' → syncGatewayUsers()(网关用户全量同步 + Key 同步)
 */
async function syncUsers() {
  const provider = await resolveSyncProvider();
  if (provider === 'ai-gateway') {
    return syncGatewayUsers();
  }
  // 1Panel 链路保留在 admin.js doSyncUsers() —— 由调用方自行分支
  // 返回 null 表示「不是 gateway 模式,跳过」
  return null;
}

/**
 * 独立网关用户全量同步:
 *   1. adapter.listUsers() → 拉网关全量用户
 *   2. 按 username 匹配 portal_users → 存在则回填 gateway_user_id/gateway_user_group_id,不存在则新建
 *   3. enabled 状态双向同步(网关 disable → 本地 status=disabled)
 *   4. API Key 同步:listKeysOfUser() 拉每个网关用户的 Key,写 portal_api_keys(gateway_key_id)
 * 返回 { synced, bound, keySynced, orphanCleared, skipped? }
 */
async function syncGatewayUsers() {
  try {
    return await _syncGatewayUsers();
  } catch (err) {
    console.error('[gateway-sync] 用户同步未捕获异常:', err.message, '\n', err.stack);
    try {
      await pool().query(`
        INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, ['users', 'error', `独立网关用户同步异常: ${err.message}`, 0, 0, { provider: 'ai-gateway', error: err.message }]);
    } catch (_) { /* 日志写入失败不中断 */ }
    throw err;
  }
}

async function _syncGatewayUsers() {
  const gw = await getGateway(pool());
  const bcrypt = require('bcrypt');
  const gwUsers = await gw.listUsers();

  console.log(`[gateway-sync] AI-Gateway 返回 ${gwUsers.length} 条用户记录,开始同步`);

  // 空响应不清表:网关临时返回空(鉴权抖动/实例重启)时跳过,防止误清理
  if (gwUsers.length === 0) {
    console.warn('[gateway-sync] 网关返回空用户列表,跳过本轮同步');
    await pool().query(`
      INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, ['users', 'skipped', '独立网关返回空用户列表,跳过本轮', 0, 0, { provider: 'ai-gateway', skipped: true }]);
    return { synced: 0, bound: 0, keySynced: 0, orphanCleared: 0, skipped: true };
  }

  // 拉本地全量 portal_users
  const localRes = await pool().query(
    'SELECT id, username, gateway_user_id, gateway_user_group_id, panel_user_id FROM portal_users'
  );
  const localByUsername = new Map();
  const localByGatewayId = new Map();
  const localGwIds = new Set();
  for (const row of localRes.rows) {
    localByUsername.set(row.username.toLowerCase(), row);
    if (row.gateway_user_id) {
      localByGatewayId.set(row.gateway_user_id, row);
      localGwIds.add(row.gateway_user_id);
    }
  }

  const DEFAULT_PWD = process.env.SYNC_USER_DEFAULT_PASSWORD || 'ChangeMe@Portal123';
  let synced = 0, bound = 0, ownershipFixed = 0;
  const gwIds = [];

  // ---- 预清理:gateway_user_id 归属修正 ----
  // 网关侧用户 id 可能变更(如 gw_id=2 从 m4test 变成 zhangsan),但门户旧行还占着该 id。
  // 现在有唯一索引 ON CONFLICT(gateway_user_id)会直接报错,所以提前:如果某 gateway_user_id
  // 被持有它的本地行的 username 与网关侧 username 对不上 → 清空该脏引用。
  // 注:这轮清理只针对「gateway_user_id 非空且 username 与网关侧不匹配」的行,
  // 后续循环会以正确的 username 重新回填 gateway_user_id。
  const gwUsernameByGwId = new Map();
  for (const gu of gwUsers) gwUsernameByGwId.set(gu.userId, gu.username.toLowerCase());
  const allGwUsers = await pool().query(
    'SELECT id, username, gateway_user_id FROM portal_users WHERE gateway_user_id IS NOT NULL'
  );
  for (const row of allGwUsers.rows) {
    const gwOwnerUsername = gwUsernameByGwId.get(row.gateway_user_id);
    // 网关侧还有这个 id,但本地持有者 username 对不上 → 清空,让真正的 owner 在后续循环里回填
    if (gwOwnerUsername && gwOwnerUsername !== row.username.toLowerCase()) {
      await pool().query(
        'UPDATE portal_users SET gateway_user_id = NULL, gateway_user_group_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
        [row.id]
      );
      ownershipFixed++;
    }
    // 如果 gwOwnerUsername 为 undefined,说明网关侧已无此 id → 后面 orphanCleared 会统一清
  }

  for (const gu of gwUsers) {
    gwIds.push(gu.userId);
    // 优先按 gateway_user_id 匹配（门户 username 可能是中文，网关 username 必为 ASCII，
    // 直接按 username 会对不上，导致重复建号）
    let local = localByGatewayId.get(gu.userId);
    if (!local) {
      local = localByUsername.get(gu.username.toLowerCase());
    }

    if (local) {
      // 已存在 → 回填 gateway_user_id / gateway_user_group_id + 状态
      const newStatus = gu.enabled ? 'active' : 'disabled';
      await pool().query(`
        UPDATE portal_users SET
          gateway_user_id = $1,
          gateway_user_group_id = $2,
          status = $3,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $4
      `, [gu.userId, gu.groupId ?? null, newStatus, local.id]);
      bound++;
    } else {
      // 新建:网关用户首次进入门户
      // 优先取网关返回的 name，其次从 note 提取中文名（格式「通过AI门户创建：张三」）
      const displayName = gu.raw?.name || extractNameFromNote(gu.raw?.note) || gu.username;
      const passwordHash = await bcrypt.hash(DEFAULT_PWD, 12);
      try {
        const ins = await pool().query(`
          INSERT INTO portal_users (
            gateway_user_id, gateway_user_group_id, username, name, display_name,
            password_hash, role, status, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,'user',$7,CURRENT_TIMESTAMP)
          ON CONFLICT (username) DO UPDATE SET
            gateway_user_id = EXCLUDED.gateway_user_id,
            gateway_user_group_id = EXCLUDED.gateway_user_group_id,
            updated_at = CURRENT_TIMESTAMP
          RETURNING id
        `, [
          gu.userId, gu.groupId ?? null, gu.username, displayName, displayName,
          passwordHash, gu.enabled ? 'active' : 'disabled',
        ]);
        if (ins.rowCount) {
          // 分配内置 user 角色
          await pool().query(`
            INSERT INTO user_roles (user_id, role_id)
            SELECT $1, id FROM roles WHERE name = 'user' AND is_system = TRUE
            ON CONFLICT DO NOTHING
          `, [ins.rows[0].id]);
          synced++;
        }
      } catch (e) {
        console.error(`[gateway-sync] 创建网关用户 ${gu.username} 失败:`, e.message);
      }
    }
  }

  // 反向清理:本地记录 gateway_user_id 但网关侧已删除 → 清空脏引用
  let orphanCleared = 0;
  const c = await pool().query(
    'UPDATE portal_users SET gateway_user_id = NULL, gateway_user_group_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE gateway_user_id IS NOT NULL AND NOT (gateway_user_id = ANY($1::int[]))',
    [gwIds]
  );
  orphanCleared = c.rowCount;

  // ---- API Key 同步:listKeysOfUser() ----
  let keySynced = 0;
  try {
    const localGwUsers = await pool().query(
      'SELECT id, gateway_user_id FROM portal_users WHERE gateway_user_id IS NOT NULL'
    );
    for (const u of localGwUsers.rows) {
      try {
        const gwKeys = await gw.listKeysOfUser(u.gateway_user_id);
        if (!gwKeys.length) continue;

        const existing = await pool().query(
          'SELECT gateway_key_id FROM portal_api_keys WHERE user_id = $1 AND gateway_key_id IS NOT NULL',
          [u.id]
        );
        const existingGwKeyIds = new Set(existing.rows.map(r => r.gateway_key_id));

        for (const gk of gwKeys) {
          if (existingGwKeyIds.has(gk.keyId)) continue;
          await pool().query(`
            INSERT INTO portal_api_keys (
              user_id, gateway_key_id, api_key_mask, status, remark, raw_data, synced_at
            ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,CURRENT_TIMESTAMP)
            ON CONFLICT (gateway_key_id) WHERE gateway_key_id IS NOT NULL DO UPDATE SET
              api_key_mask = EXCLUDED.api_key_mask,
              status = EXCLUDED.status,
              raw_data = EXCLUDED.raw_data,
              synced_at = CURRENT_TIMESTAMP
          `, [u.id, gk.keyId, gk.mask || '', gk.enabled ? 'Enable' : 'Disable', gk.name || '', JSON.stringify(gk.raw || {})]);
          keySynced++;
        }
      } catch (e) {
        console.warn(`[gateway-sync] 用户 ${u.id} (gwId=${u.gateway_user_id}) Key 同步跳过:`, e.message);
      }
    }
  } catch (e) {
    console.error('[gateway-sync] API Key 同步异常(不阻断用户主体):', e.message);
  }

  const msgParts = [`独立网关用户同步完成: 绑定 ${bound} / 新增 ${synced}`];
  if (ownershipFixed) msgParts.push(`归属修正 ${ownershipFixed}`);
  if (keySynced) msgParts.push(`Key ${keySynced}`);
  if (orphanCleared) msgParts.push(`清理失联 ${orphanCleared}`);

  await pool().query(`
    INSERT INTO portal_sync_log (sync_type, status, message, total_count, success_count, details)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, ['users', 'success', msgParts.join(', '), gwUsers.length, bound + synced,
      { provider: 'ai-gateway', gwUsers: gwUsers.length, synced, bound, ownershipFixed, keySynced, orphanCleared }]);

  console.log(`[gateway-sync] 用户同步完成: 绑定 ${bound} / 新增 ${synced}${ownershipFixed ? ` / 归属修正 ${ownershipFixed}` : ''} / Key ${keySynced} / 清理失联 ${orphanCleared}`);
  return { gwUsers: gwUsers.length, synced, bound, ownershipFixed, keySynced, orphanCleared };
}

module.exports = { syncModels, syncGatewayModels, syncGroups, syncGatewayGroups, syncUsers, syncGatewayUsers };
