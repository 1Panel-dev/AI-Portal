const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { verifyUser, requirePermission, requirePermissionOrAdminRole, signPortalToken } = require('../auth');
const { panel, getPanelPayload, getPanelItems, findPanelUser, createPanelUser } = require('../panel');
const { syncModels } = require('../lib/gateway-sync');
const { getGateway, readProviderName } = require('../lib/gateway');
const { mapSummary, mapDistribution, mapTrends } = require('../lib/gateway/usage-mapper');
const { buildDailyUsageTrend } = require('../lib/gateway/usage-trend');
const { withBusyRetry } = require('../lib/gateway/busy-retry');
const { isAnyProviderEnabled } = require('../oauth');
const { inspectPanelBiz, listPanelKeys, listPanelKeysOfUser } = require('../lib/panel-biz');
const { escapeLike } = require('../lib/sql-like');

const router = express.Router();

function sanitizeUsername(username) {
  return String(username || '').trim().toLowerCase();
}

function formatPortalUser(user) {
  return {
    id: user.id,
    panel_user_id: user.panel_user_id,
    username: user.username,
    name: user.name,
    role: user.role,
    status: user.status,
    last_login_at: user.last_login_at,
    created_at: user.created_at,
  };
}

router.post('/api/auth/register', async (req, res) => {
  try {
    // OAuth 启用时关闭自助注册
    if (await isAnyProviderEnabled(global.pool)) {
      return res.status(403).json({
        code: 'REGISTER_DISABLED',
        error: '已启用第三方登录,自助注册已关闭,请联系管理员或使用第三方账号登录'
      });
    }

    const rawUsername = sanitizeUsername(req.body.username);
    const rawPassword = req.body.password;
    const rawName = String(req.body.name || '').trim() || rawUsername;

    if (!rawUsername || rawUsername.length < 3 || rawUsername.length > 30) {
      return res.status(400).json({ error: '用户名需3-30位字符' });
    }
    if (!/^[\p{L}\p{N}_]+$/u.test(rawUsername)) {
      return res.status(400).json({ error: '用户名只能包含中文、英文、数字和下划线' });
    }
    if (!rawPassword || rawPassword.length < 6) {
      return res.status(400).json({ error: '密码至少6位' });
    }

    const existing = await global.pool.query('SELECT id FROM portal_users WHERE username ILIKE $1', [escapeLike(rawUsername)]);
    if (existing.rowCount > 0) {
      return res.status(409).json({ error: '用户名已存在' });
    }

    let panelUserId = null;
    let gatewayUserId = null;
    let gatewayUserGroupId = null;
    let sessionTimeout = 86400;

    // 注册代建用户同样以 DB 的 gateway_provider 为准：判错会把用户建到 1Panel 侧，
    // 而网关模式下门户只认 gateway_user_id，后续 key/授权全线失配。
    const provider = await readProviderName(global.pool);

    if (provider === 'ai-gateway') {
      try {
        const gw = await getGateway(global.pool);
        const created = await gw.createUser({ username: rawUsername, password: rawPassword, name: rawName });
        gatewayUserId = created.userId;
        gatewayUserGroupId = created.groupId ?? null;
        console.log(`[register] 网关创建用户成功: ${rawUsername} (gwId=${gatewayUserId}, groupId=${gatewayUserGroupId})`);
      } catch (gatewayErr) {
        console.error('[register] 网关创建用户失败,仍允许本地注册:', gatewayErr.message);
      }
    } else {
      // 1Panel 模式: V1 链路代建（保持冻结不动）
      try {
        const panelUser = await findPanelUser(rawUsername);
        if (panelUser) {
          panelUserId = panelUser.id;
          sessionTimeout = panelUser.sessionTimeout || 86400;
        } else {
          try {
            await createPanelUser({ username: rawUsername, password: rawPassword, name: rawName });
            const created = await findPanelUser(rawUsername);
            if (created) {
              panelUserId = created.id;
              sessionTimeout = created.sessionTimeout || 86400;
            }
          } catch (createErr) {
            console.error('1Panel 用户创建失败，仍允许本地注册:', createErr.message);
          }
        }
      } catch (panelErr) {
        console.error('1Panel 用户查询失败，仍允许本地注册:', panelErr.message);
      }
    }

    const passwordHash = await bcrypt.hash(rawPassword, 12);
    const result = await global.pool.query(`
      INSERT INTO portal_users (panel_user_id, gateway_user_id, gateway_user_group_id, username, name, password_hash, session_timeout, status, role)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', 'user')
      RETURNING id, panel_user_id, gateway_user_id, username, name, role, status, last_login_at, created_at, session_timeout
    `, [panelUserId, gatewayUserId, gatewayUserGroupId, rawUsername, rawName, passwordHash, sessionTimeout]);

    const user = result.rows[0];
    // 新注册用户默认分配内置 user 角色
    await global.pool.query(`
      INSERT INTO user_roles (user_id, role_id)
      SELECT $1, id FROM roles WHERE name = 'user' AND is_system = TRUE
      ON CONFLICT DO NOTHING
    `, [user.id]);
    const token = signPortalToken(user);
    res.json({ token, user: formatPortalUser(user) });
  } catch (err) {
    console.error('注册失败:', err);
    res.status(500).json({ error: '注册失败' });
  }
});

router.post('/api/auth/login', async (req, res) => {
  try {
    // 登录必须保留用户输入的原始大小写，不能用 sanitizeUsername —— 它会 toLowerCase()，
    // 于是下面「精确匹配优先」的分支永远只能命中全小写的那个账号：
    //   库里有 ZhaoLeiBo(id=26) 和 zhaoleibo(id=27)，输入 ZhaoLeiBo 被转成 zhaoleibo 后
    //   精确匹配命中的是 id=27，去比对 id=27 的密码，密码明明是 id=26 的 → 永远 401。
    // 注册继续走 sanitizeUsername（新用户统一小写，避免再产生大小写重名）。
    const rawUsername = String(req.body.username || '').trim();
    const rawPassword = req.body.password;

    if (!rawUsername || !rawPassword) {
      return res.status(400).json({ error: '请输入用户名和密码' });
    }

    // 查找用户（包括普通用户和管理员）
    // 用 ILIKE 不区分大小写，但如果有大小写冲突（zhangsan + Zhangsan），要求精确匹配。
    // 用户名里的 % / _ / \ 必须先转义，否则 `_` 会被当成单字符通配符（见 escapeLike 注释）。
    let result = await global.pool.query(`
      SELECT * FROM portal_users
      WHERE username ILIKE $1 AND status = 'active'
    `, [escapeLike(rawUsername)]);

    if (result.rowCount > 1) {
      // 精确匹配优先（大小写敏感）
      const exact = result.rows.find(r => r.username === rawUsername);
      if (exact) {
        result = { rows: [exact], rowCount: 1 };
      } else {
        return res.status(401).json({ error: '该用户名存在多个大小写不同的账号，请按注册时的大小写登录' });
      }
    }

    if (result.rowCount === 0) {
      return res.status(401).json({ error: '用户名或密码错误' });
    }

    const user = result.rows[0];

    // 验证密码
    const valid = await bcrypt.compare(rawPassword, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: '用户名或密码错误' });
    }

    // 更新最后登录时间
    await global.pool.query('UPDATE portal_users SET last_login_at = CURRENT_TIMESTAMP WHERE id = $1', [user.id]);

    // 根据角色生成不同的 token
    let token;
    if (user.role === 'admin') {
      // 管理员 token
      const { signAdminToken } = require('../auth');
      token = signAdminToken(user);
    } else {
      // 普通用户 token
      token = signPortalToken(user);
    }

    // 是否需直接进后台(超管 / 后台角色 / 持有管理权限位)——供前端登录后一次跳对页面
    const { hasAdminEntry } = require('../lib/permission');
    const has_admin_entry = await hasAdminEntry(user.id);

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role,
        status: user.status,
        is_portal_admin: !!user.is_portal_admin,
        has_admin_entry,
      }
    });
  } catch (err) {
    console.error('登录失败:', err);
    res.status(500).json({ error: '登录失败' });
  }
});

router.get('/api/auth/me', verifyUser, async (req, res) => {
  try {
    // 加载 password_hash 判断 has_password
    const r = await global.pool.query(
      'SELECT password_hash, auto_created_from FROM portal_users WHERE id=$1',
      [req.portalUser.id]
    );
    const extra = r.rows[0] || {};
    res.json({
      ...formatPortalUser(req.portalUser),
      has_password: !!(extra.password_hash && extra.password_hash.length > 0),
      auto_created_from: extra.auto_created_from || null,
    });
  } catch (err) {
    console.error('[auth/me] failed:', err);
    res.status(500).json({ error: '查询失败' });
  }
});

router.put('/api/auth/password', verifyUser, async (req, res) => {
  try {
    const { new_password } = req.body;
    if (!new_password || new_password.length < 6) {
      return res.status(400).json({ error: '密码至少6位' });
    }

    const hash = await bcrypt.hash(new_password, 12);
    await global.pool.query('UPDATE portal_users SET password_hash = $1 WHERE id = $2', [hash, req.portalUser.id]);

    // 同步密码到 1Panel（如果用户已关联 1Panel 账号）
    if (req.portalUser.panel_user_id) {
      try {
        console.log(`[密码同步] 开始同步用户 ${req.portalUser.username} (ID: ${req.portalUser.id}, Panel ID: ${req.portalUser.panel_user_id}) 的密码到 1Panel`);

        // 先获取 1Panel 用户完整信息
        const userInfoRes = await panel.post('/api/v2/core/enterprise/users/search', {
          page: 1,
          pageSize: 1,
          info: req.portalUser.username,
        });

        const users = getPanelItems(userInfoRes.data);
        const panelUser = users.find(u => String(u.id) === String(req.portalUser.panel_user_id));

        if (panelUser) {
          console.log(`[密码同步] 找到 1Panel 用户: ${panelUser.name} (ID: ${panelUser.id})`);

          // 1Panel 密码使用 base64 编码
          const encodedPassword = Buffer.from(new_password, 'utf-8').toString('base64');

          // 更新 1Panel 用户信息（包含密码）
          const updateRes = await panel.post('/api/v2/core/enterprise/users/update', {
            id: req.portalUser.panel_user_id,
            name: panelUser.name || req.portalUser.username,
            sessionTimeout: panelUser.sessionTimeout || 86400,
            isSuperAdmin: panelUser.isSuperAdmin || false,
            nodeRoles: (panelUser.nodeRoles || []).map(r => ({ nodeId: r.nodeId, roleId: r.roleId })),
            description: panelUser.description || '',
            createdAt: panelUser.createdAt,
            password: encodedPassword,
          });

          if (updateRes.status >= 200 && updateRes.status < 300) {
            console.log(`[密码同步] ✅ 用户 ${req.portalUser.username} 密码同步到 1Panel 成功`);
          } else {
            console.error(`[密码同步] ❌ 用户 ${req.portalUser.username} 密码同步到 1Panel 失败: Status ${updateRes.status}`);
          }
        } else {
          console.warn(`[密码同步] ⚠️ 未在 1Panel 找到用户 ${req.portalUser.username} (Panel ID: ${req.portalUser.panel_user_id})`);
        }
      } catch (err) {
        console.error(`[密码同步] ❌ 用户 ${req.portalUser.username} 同步密码到 1Panel 失败:`, err.message);
        // 不阻塞主流程，本地密码已更新成功
      }
    } else {
      console.log(`[密码同步] 用户 ${req.portalUser.username} 未关联 1Panel 账号，跳过同步`);
    }

    res.json({ success: true, message: '密码已更新' });
  } catch (err) {
    console.error('修改密码失败:', err);
    res.status(500).json({ error: '修改密码失败' });
  }
});

router.get('/api/models', verifyUser, requirePermissionOrAdminRole('model:view'), async (req, res) => {
  try {
    let rows = [];
    let syncFailedReason = null;  // 记录首次兜底同步是否失败,用于给前端 hint
    try {
      const result = await global.pool.query(`
        SELECT id, group_name, model_name, provider, base_url, model_type, is_active,
               api_model_name, display_name, description, context_window, max_output_tokens,
               cache_enabled, multimodal, tool_calling, image_input, sort_order, is_public, invocation_formats
        FROM portal_models
        WHERE is_active = TRUE AND is_public = TRUE
        ORDER BY sort_order, group_name, model_name
      `);
      rows = result.rows;
    } catch (dbErr) {
      if (dbErr.message.includes('does not exist') || dbErr.message.includes('不存在')) {
        rows = [];
      } else {
        throw dbErr;
      }
    }

    if (rows.length === 0) {
      // 仅当完全没有「活跃模型」时才兜底同步（首次初始化）；管理员刻意把所有模型下架时,
      // 活跃模型仍在,不触发重型全量同步——否则每次广场加载都会跑 1Panel 全页扫描+软删。
      const anyActive = await global.pool.query('SELECT 1 FROM portal_models WHERE is_active = TRUE LIMIT 1');
      if (anyActive.rowCount === 0) {
        try {
          await syncModels();
          const result = await global.pool.query(`
            SELECT id, group_name, model_name, provider, base_url, model_type, is_active,
                   api_model_name, display_name, description, context_window, max_output_tokens,
                   cache_enabled, multimodal, tool_calling, image_input, sort_order, is_public, invocation_formats
            FROM portal_models
            WHERE is_active = TRUE AND is_public = TRUE
            ORDER BY sort_order, group_name, model_name
          `);
          rows = result.rows;
        } catch (syncErr) {
          console.error('首次模型同步失败:', syncErr.message);
          syncFailedReason = syncErr.message;
        }
      }
    }

    const PROVIDER_LABELS = {
      deepseek: '深度求索',
      openai: 'OpenAI',
      anthropic: 'Anthropic',
      google: 'Google',
      zhipu: '智谱 AI',
      qwen: '阿里云百炼',
      ark: '火山方舟',
      'ark-coding-plan': '火山方舟',
      vllm: 'vLLM',
      custom: '自定义',
    };

    // RBAC Phase 2: 登录非超管用户按资源组过滤模型（访客/超管/未授权全公开兜底）
    if (req.portalUser && !req.portalUser.is_portal_admin) {
      const { getVisibleResourcesForUser } = require('../lib/permission');
      const visible = await getVisibleResourcesForUser(req.portalUser.id);
      // visible.model 在「全公开兜底」时是 listAll() 返回的行对象数组（含 model_name 等字段），
      // 在「资源组已勾选」时是模型名字符串数组。只有后者才需要过滤；前者直接放行。
      // 用首元素是否为原始值（string）区分两种形态，避免把全公开误过滤成空。
      if (Array.isArray(visible.model)) {
        if (visible.model.length > 0 && typeof visible.model[0] === 'string') {
          const allowedNames = new Set(visible.model);
          rows = rows.filter(r => allowedNames.has(r.model_name));
        } else if (visible.model.length === 0) {
          // 空交集 → 无可见模型,不返回任何数据
          rows = [];
        }
      }
      // 非数组 / 首元素为对象 -> 全公开（兜底），rows 不动
    }

    // 批量拉标签（仅 is_public=TRUE 的模型）
    if (rows.length) {
      try {
        const tagResult = await global.pool.query(`
          SELECT rt.resource_id AS model_id, t.id, t.name, t.color
          FROM resource_tags rt
          JOIN tags t ON t.id = rt.tag_id AND t.is_active = TRUE
          WHERE rt.resource_type = 'model' AND rt.resource_id = ANY($1)
          ORDER BY t.sort_order, t.name
        `, [rows.map(r => r.id)]);
        const tagMap = {};
        for (const tr of tagResult.rows) (tagMap[tr.model_id] ??= []).push({ id: tr.id, name: tr.name, color: tr.color });
        for (const row of rows) row.tags = tagMap[row.id] || [];
      } catch (tagErr) {
        console.error('[/api/models] 标签查询失败:', tagErr.message);
        // resource_tags 表可能尚未创建，给每个模型设空标签
        for (const row of rows) row.tags = [];
      }
    }

    const groups = {};
    for (const row of rows) {
      const providerKey = (row.provider || 'custom').toLowerCase();
      const groupLabel = PROVIDER_LABELS[providerKey] || providerKey;
      if (!groups[row.group_name]) {
        groups[row.group_name] = { name: groupLabel, provider: row.provider, models: [] };
      }
      groups[row.group_name].models.push(row);
    }

    res.json({
      groups: Object.values(groups),
      totalModels: rows.length,
      totalGroups: Object.keys(groups).length,
      // 仅当首次兜底同步失败 + DB 也确实没数据时才返回 hint
      // DB 里有缓存数据 → 不打扰用户(只是这次没拿到最新增量,后台调度器会继续重试)
      ...(syncFailedReason && rows.length === 0 ? {
        hint: '模型列表暂时无法从 1Panel 同步,请稍后刷新或联系管理员',
        hintReason: syncFailedReason,
      } : {}),
    });
  } catch (err) {
    console.error('获取模型列表失败:', err);
    res.status(500).json({ error: '获取模型列表失败' });
  }
});

router.post('/api/models/sync', verifyUser, requirePermission('model:sync'), async (req, res) => {
  try {
    const result = await syncModels();
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('模型同步失败:', err);
    res.status(500).json({ error: '模型同步失败: ' + err.message });
  }
});

// 公开端点:返回「调用示例」配置项,供前端模型页渲染 curl 模板
// 占位符约定:{{base_url}} {{model_name}} {{api_key}} 由前端按上下文替换
router.get('/api/models/example', async (req, res) => {
  try {
    const result = await global.pool.query(`
      SELECT key, value FROM system_config
      WHERE key IN ('model_example_endpoint', 'model_example_template')
    `);
    const map = {};
    for (const row of result.rows) map[row.key] = row.value;
    res.json({
      endpoint: map.model_example_endpoint || '',
      template: map.model_example_template || '',
    });
  } catch (err) {
    console.error('获取调用示例配置失败:', err);
    res.status(500).json({ error: '获取调用示例配置失败' });
  }
});

// 公开端点:返回活跃标签列表（供模型广场筛选）
router.get('/api/tags', async (req, res) => {
  try {
    const r = await global.pool.query(`
      SELECT t.id, t.name, t.color, t.sort_order, t.is_active,
             array_agg(DISTINCT trt.resource_type) FILTER (WHERE trt.resource_type IS NOT NULL) AS resource_types
      FROM tags t
      LEFT JOIN tag_resource_types trt ON trt.tag_id = t.id
      WHERE t.is_active = TRUE
      GROUP BY t.id
      ORDER BY t.sort_order, t.name
    `);
    res.json({ data: r.rows });
  } catch (err) {
    // resource_tags / tag_resource_types 表可能尚未创建
    res.json({ data: [] });
  }
});

// 公开端点:返回活跃调用方式列表（供模型编辑勾选）
router.get('/api/invocation-formats', async (req, res) => {
  try {
    const r = await global.pool.query(
      'SELECT id, name, method, endpoint, sort_order FROM invocation_formats WHERE is_active = TRUE ORDER BY sort_order, id'
    );
    res.json({ data: r.rows });
  } catch (err) {
    res.json({ data: [] });
  }
});

// 公开端点:返回「提交技能开关」「skillctl 文档地址」「1Panel 地址」,供前端展示用
// 不缓存:管理员改完立即生效是更重要的诉求,几行 system_config 查询完全可以承受
router.get('/api/config/feature-flags', async (req, res) => {
  try {
    const result = await global.pool.query(`
      SELECT key, value FROM system_config
      WHERE key IN ('site_skillctl_doc_url', 'panel_base_url')
    `);
    const map = {};
    for (const row of result.rows) map[row.key] = row.value;
    res.json({
      skillctlDocUrl: map.site_skillctl_doc_url || '',
      panelEndpoint: map.panel_base_url || '',
    });
  } catch (err) {
    console.error('获取功能开关失败:', err);
    res.status(500).json({ error: '获取功能开关失败' });
  }
});

router.get('/api/keys', verifyUser, async (req, res) => {
  try {
    // 诊断:打印当前 token 解析出的身份,用于排查"第二天看不到 key"
    console.log(`[GET /api/keys] portalUser id=${req.portalUser.id} username=${req.portalUser.username} panel_user_id=${req.portalUser.panel_user_id || '(空)'}`);

    // V2: 网关模式分支 —— Key 由独立网关签发,1Panel 侧根本没有这条记录。
    // 若仍走下面的 1Panel 存在性校验,panel_user_id 恒查不到 key,会被当"幽灵记录"
    // 删除(申请时能看到、刷新就没了)。此处直接以本地库为准。
    if (await readProviderName(global.pool) === 'ai-gateway') {
      // ORDER BY 网关行优先:provider 切换可能残留 1Panel 旧行(两行并存),
      // LIMIT 1 无排序时 PG 返回顺序物理不定,可能展示到旧 1Panel Key
      const gwResult = await global.pool.query(`
        SELECT id, gateway_key_id, api_key_mask, api_key_cipher, status, remark, created_at
        FROM portal_api_keys
        WHERE user_id = $1
        ORDER BY gateway_key_id DESC NULLS LAST, id DESC
        LIMIT 1
      `, [req.portalUser.id]);
      if (gwResult.rowCount === 0) return res.json({ key: null });
      const g = gwResult.rows[0];
      return res.json({
        key: {
          id: g.id,
          panel_key_id: null,
          gateway_key_id: g.gateway_key_id,
          api_key: g.api_key_cipher,
          api_key_mask: g.api_key_mask,
          status: g.status,
          remark: g.remark || '',
          created_at: g.created_at,
          token_limit: 0,
          token_used: 0,
          token_remaining: 0,
          token_unlimited: false,
        }
      });
    }

    // 先查本地数据库（含完整 key）
    const result = await global.pool.query(`
      SELECT id, panel_key_id, gateway_key_id, api_key_mask, api_key_cipher, status, remark, created_at
      FROM portal_api_keys
      WHERE user_id = $1
      LIMIT 1
    `, [req.portalUser.id]);
    console.log(`[GET /api/keys] 本地查询 → rowCount=${result.rowCount}${result.rowCount > 0 ? ` key.id=${result.rows[0].id} panel_key_id=${result.rows[0].panel_key_id}` : ''}`);
    console.log(`[GET /api/keys] 本地 portal_api_keys 查询 user_id=${req.portalUser.id} → rowCount=${result.rowCount}`);
    console.log(`[GET /api/keys] user.id=${req.portalUser.id} username=${req.portalUser.username} panel_user_id=${req.portalUser.panel_user_id || '(空)'} → 本地 rowCount=${result.rowCount}`);

    if (result.rowCount > 0) {
      const row = result.rows[0];

      // 有 panel_user_id 时验证 1Panel 端 key 是否还存在
      // 防止用户在 1Panel 管理后台删了 key 但 Portal 还在展示假数据。
      // listPanelKeys 内部本就是翻全页下载后内存过滤(panel-biz.js),这里一次全量
      // 拉取同时得到该用户的 keys 与全量列表(后者用作接口健康度证据),避免两次 search。
      if (req.portalUser.panel_user_id) {
        try {
          const allKeys = await listPanelKeys();
          const userKeys = allKeys.filter(k => k.userId === req.portalUser.panel_user_id);
          // 按 panel_key_id 精确匹配；若本地 panel_key_id 为空但该用户在远端恰好只有一把 key，也视为匹配
          let match = row.panel_key_id
            ? userKeys.find(k => String(k.id) === String(row.panel_key_id))
            : (userKeys.length === 1 ? userKeys[0] : null);
          // panel_key_id 漂移兜底(CLAUDE.md 规则#5:以 panel_user_id 远端 search 为准):
          // 本地缓存的 panel_key_id 在远端已不存在,但该用户名下恰好还有一把 key
          // (远端删了重建)→ 采纳远端这把,不误判为"被删除"
          if (!match && row.panel_key_id && userKeys.length === 1) {
            console.warn(`[GET /api/keys] panel_key_id 漂移(本地=${row.panel_key_id}, 远端=${userKeys[0].id}),采纳远端 key`);
            match = userKeys[0];
          }

          if (match) {
            // key 在 1Panel 还存在 → 用远端数据更新本地缓存（mask/cipher 可能已变化）
            let fullKey = row.api_key_cipher;
            let keyMask = match.apiKeyMask || row.api_key_mask;
            try {
              const revealRes = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/reveal', { id: match.id });
              // 1Panel 习惯 HTTP 200 + body.code>=400 表达业务失败，必须校验（CLAUDE.md 规则#2）
              const revealBiz = inspectPanelBiz(revealRes);
              if (revealRes.status >= 200 && revealRes.status < 300 && revealBiz.ok) {
                const revealed = getPanelPayload(revealRes.data) || {};
                if (revealed.apiKey) fullKey = revealed.apiKey;
                if (revealed.apiKeyMask) keyMask = revealed.apiKeyMask;
              }
            } catch (e) { /* reveal 网络异常不阻断，沿用本地缓存 */ }

            await global.pool.query(`
              UPDATE portal_api_keys
              SET api_key_mask = $1, api_key_cipher = $2, panel_key_id = $3,
                  status = $4, synced_at = CURRENT_TIMESTAMP
              WHERE id = $5
            `, [keyMask, fullKey, match.id, match.status || 'Enable', row.id]);

            return res.json({
              key: {
                id: row.id,
                api_key: fullKey,
                api_key_mask: keyMask,
                panel_key_id: match.id,
                status: match.status || 'Enable',
                remark: row.remark || '',
                created_at: row.created_at,
                token_limit: match.tokenLimit || 0,
                token_used: match.tokenUsed || 0,
                token_remaining: match.tokenRemaining || 0,
                token_unlimited: !!match.tokenUnlimited,
              }
            });
          }

          if (userKeys.length === 0) {
            // 该用户名下 0 把 key。区分两种情况:
            // - 全量列表非空(别人的 key 还能搜到) → 接口工作正常, key 确实被删了
            //   (管理员在 1Panel 端删除):清掉本地残留行,返回 null 让前端回到
            //   "申请 Key"空态,否则幽灵记录一直展示假数据,还会把 POST /api/keys
            //   的"已有 API Key"检查拦死。
            // - 全量列表也是空 → 可能是"鉴权通过但临时空响应"(CLAUDE.md 第6条的坑),
            //   保守兜底返回本地缓存,不清理。
            // 网关签发的 Key(有 gateway_key_id)不属于 1Panel 管辖,不能用 1Panel 的
            // 查询结果判定它是否还存在,否则切回 1Panel 链路时也会被误删。
            if (allKeys.length > 0 && !row.gateway_key_id) {
              console.log(`[GET /api/keys] 1Panel 已无该用户 key(user=${req.portalUser.id}, panel_key_id=${row.panel_key_id}),清理本地残留记录`);
              await global.pool.query('DELETE FROM portal_api_keys WHERE id = $1', [row.id]);
              return res.json({ key: null });
            }
            if (row.gateway_key_id) {
              console.warn(`[GET /api/keys] 本地为网关 Key(gateway_key_id=${row.gateway_key_id}),跳过 1Panel 对账,兜底返回本地`);
            } else {
              console.warn(`[GET /api/keys] 1Panel search 全量空响应(user=${req.portalUser.id}),兜底返回本地缓存`);
            }
          } else {
            // 该用户名下多把 key 但都不匹配本地 panel_key_id(异常态),不动本地记录
            console.warn(`[GET /api/keys] 1Panel 未匹配到 key(user=${req.portalUser.id}, panel_key_id=${row.panel_key_id}, 远端 ${userKeys.length} 把),兜底返回本地缓存`);
          }
        } catch (panelErr) {
          // 1Panel 不可达时兜底返回本地记录，不断网时误伤
          console.error('[GET /api/keys] 1Panel 验证失败，兜底返回本地:', panelErr.message);
        }
      }

      // 无 panel_user_id 或 1Panel 不可达 → 直接返回本地（不含实时 token 配额）
      return res.json({
        key: {
          id: row.id,
          api_key: row.api_key_cipher,
          api_key_mask: row.api_key_mask,
          panel_key_id: row.panel_key_id,
          status: row.status,
          remark: row.remark || '',
          created_at: row.created_at,
          token_limit: 0,
          token_used: 0,
          token_remaining: 0,
          token_unlimited: false,
        }
      });
    }

    // 本地没有但 1Panel 可能有，尝试同步
    if (req.portalUser.panel_user_id) {
      try {
        const response = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/search', {
          page: 1, pageSize: 100, info: '',
        });
        const allKeys = getPanelItems(response.data);
        const userKey = allKeys.find(k => k.userId === req.portalUser.panel_user_id);
        if (userKey) {
          let fullKey = '';
          let keyMask = userKey.apiKeyMask || '';
          try {
            const revealRes = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/reveal', { id: userKey.id });
            const revealed = getPanelPayload(revealRes.data) || {};
            fullKey = revealed.apiKey || '';
            keyMask = revealed.apiKeyMask || keyMask;
          } catch (e) { console.error('1Panel reveal 失败:', e.message); }

          const insert = await global.pool.query(`
            INSERT INTO portal_api_keys (user_id, panel_key_id, panel_user_id, api_key_mask, api_key_cipher, group_id, status, remark, token_limit, raw_data, synced_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
            RETURNING id, api_key_mask, api_key_cipher, panel_key_id, status, remark, created_at
          `, [req.portalUser.id, userKey.id, req.portalUser.panel_user_id, keyMask, fullKey, userKey.groupId || 1, userKey.status || 'Enable', userKey.remark || '', userKey.tokenLimit || 0, userKey]);

          const saved = insert.rows[0];
          return res.json({
            key: {
              id: saved.id,
              api_key: saved.api_key_cipher,
              api_key_mask: saved.api_key_mask,
              panel_key_id: saved.panel_key_id,
              status: saved.status,
              remark: saved.remark || '',
              created_at: saved.created_at,
              token_limit: userKey.tokenLimit || 0,
              token_used: userKey.tokenUsed || 0,
              token_remaining: userKey.tokenRemaining || 0,
              token_unlimited: !!userKey.tokenUnlimited,
            }
          });
        }
      } catch (panelErr) {
        console.error('1Panel API Key 同步失败:', panelErr.message);
      }
    }

    res.json({ key: null });
  } catch (err) {
    console.error('获取 API Key 失败:', err);
    res.status(500).json({ error: '获取 API Key 失败' });
  }
});

function generateApiKey() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(40);
  let key = 'sk-';
  for (let i = 0; i < 40; i++) {
    key += chars[bytes[i] % chars.length];
  }
  return key;
}

router.post('/api/keys', verifyUser, requirePermission('key:create'), async (req, res) => {
  try {
    let panelUserId = req.portalUser.panel_user_id;

    // V2: 网关模式分支（不依赖 1Panel 用户 id; Key 由网关签发）
    if (await readProviderName(global.pool) === 'ai-gateway') {
      const existingGw = await global.pool.query(
        'SELECT id FROM portal_api_keys WHERE user_id = $1 LIMIT 1',
        [req.portalUser.id]
      );
      if (existingGw.rowCount > 0) {
        return res.status(400).json({ error: '已有 API Key，如需更换请使用重置功能' });
      }
      const remarkGw = String(req.body.remark || '').slice(0, 200);
      return await createKeyGateway(req, res, remarkGw);
    }

    // OAuth 自动创建的用户可能因网络原因未同步到 1Panel，这里再试一次
    if (!panelUserId) {
      try {
        const panelUser = await findPanelUser(req.portalUser.username);
        if (panelUser) {
          panelUserId = panelUser.id;
        } else {
          // 1Panel 也不存在，尝试创建
          const created = await createPanelUser({
            username: req.portalUser.username,
            password: crypto.randomBytes(16).toString('base64').slice(0, 32),
            name: req.portalUser.name || req.portalUser.username,
          });
          const found = await findPanelUser(req.portalUser.username);
          if (found) panelUserId = found.id;
        }
        if (panelUserId) {
          await global.pool.query(
            'UPDATE portal_users SET panel_user_id = $1 WHERE id = $2',
            [panelUserId, req.portalUser.id]
          );
        }
      } catch (e) {
        console.error('[create-key] OAuth 用户同步 1Panel 重试失败:', e.message);
      }
    }

    if (!panelUserId) {
      return res.status(400).json({ error: '需要先关联 1Panel 用户' });
    }

    // 一人一 Key 限制
    const existing = await global.pool.query(`
      SELECT id FROM portal_api_keys WHERE user_id = $1 LIMIT 1
    `, [req.portalUser.id]);
    if (existing.rowCount > 0) {
      return res.status(400).json({ error: '已有 API Key，如需更换请使用重置功能' });
    }

    const remark = String(req.body.remark || '').slice(0, 200);
    const apiKey = generateApiKey();

    let response;
    try {
      response = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/create', {
        userId: panelUserId,
        groupId: 1,
        apiKey: apiKey,
        apiKeyMask: maskApiKey(apiKey),
        status: 'Enable',
        remark: remark,
        tokenLimit: 0,
      });
    } catch (e) {
      console.error('[create-key] 1Panel 网络异常:', e.message);
      return res.status(502).json({ error: '1Panel 不可达，创建失败', reason: e.message, code: 'PANEL_UNREACHABLE' });
    }

    if (response.status < 200 || response.status >= 300) {
      console.error(`[create-key] 1Panel HTTP ${response.status} body=${JSON.stringify(response.data).slice(0, 300)}`);
      return res.status(502).json({
        error: `1Panel 拒绝创建 API Key (HTTP ${response.status})`,
        reason: typeof response.data === 'object' ? (response.data?.msg || response.data?.message || JSON.stringify(response.data).slice(0, 200)) : String(response.data).slice(0, 200),
        code: 'PANEL_REJECTED',
      });
    }

    // 业务码校验:1Panel 习惯 HTTP 200 + body.code>=400 表达失败。
    // reset 路径漏过这层导致"假成功",这里也补上,避免普通用户首次申请时也踩同坑。
    const createBiz = inspectPanelBiz(response);
    if (!createBiz.ok) {
      console.error(`[create-key] 1Panel 业务失败 code=${createBiz.code} "${createBiz.message}"`);
      return res.status(502).json({
        error: '1Panel 拒绝创建 API Key',
        reason: createBiz.message || `code=${createBiz.code}`,
        code: 'PANEL_REJECTED',
      });
    }

    const panelResData = getPanelPayload(response.data);
    let panelKeyId = panelResData?.id || null;
    let fullKey = panelResData?.apiKey || apiKey;
    let keyMask = panelResData?.apiKeyMask || maskApiKey(fullKey);

    // 1Panel create 可能返回 data:null，需要再翻全页 search 拿 panel_key_id
    if (!panelKeyId) {
      try {
        const userKeys = await listPanelKeysOfUser(panelUserId);
        // 一人一 key:此时该用户名下应当只有刚创建的这一个
        if (userKeys.length === 1) {
          panelKeyId = userKeys[0].id;
          if (userKeys[0].apiKeyMask) keyMask = userKeys[0].apiKeyMask;
        } else {
          // 极端情况:走到这里说明远端有多 key 或 0 key,优先按 mask 匹配
          const myMask = maskApiKey(apiKey);
          const found = userKeys.find(k => k.apiKeyMask === myMask)
                     || userKeys.find(k => k.apiKeyMask && k.apiKeyMask.endsWith(myMask.slice(-4)));
          if (found) {
            panelKeyId = found.id;
            if (found.apiKeyMask) keyMask = found.apiKeyMask;
          }
        }
      } catch (e) {
        console.error('1Panel key 查找失败:', e.message);
      }
    }

    const result = await global.pool.query(`
      INSERT INTO portal_api_keys (
        user_id, panel_key_id, panel_user_id, api_key_mask, api_key_cipher,
        group_id, status, remark, token_limit, raw_data, synced_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
      RETURNING id, api_key_mask, api_key_cipher, panel_key_id, status, remark, created_at
    `, [
      req.portalUser.id,
      panelKeyId,
      panelUserId,
      keyMask,
      fullKey,
      1,
      'Enable',
      remark,
      0,
      panelResData || {},
    ]);
    console.log(`[POST /api/keys] 创建成功: 落库 user_id=${req.portalUser.id}(username=${req.portalUser.username}) panel_user_id=${panelUserId} panel_key_id=${panelKeyId}`);

    const saved = result.rows[0];
    res.json({
      key: {
        id: saved.id,
        api_key: saved.api_key_cipher,
        api_key_mask: saved.api_key_mask,
        panel_key_id: saved.panel_key_id,
        status: saved.status,
        remark: saved.remark || '',
        created_at: saved.created_at,
      }
    });
  } catch (err) {
    console.error('创建 API Key 失败:', err);
    res.status(500).json({ error: '创建 API Key 失败: ' + err.message });
  }
});

router.get('/api/keys/:id', verifyUser, async (req, res) => {
  try {
    const requestedId = parseInt(req.params.id, 10);
    if (!Number.isFinite(requestedId)) {
      return res.status(400).json({ error: '无效的 Key ID' });
    }

    // 前端传的可能是 panel_key_id（1Panel 那边的 id），也可能是本地 portal_api_keys.id
    // 统一以「当前用户名下的 key 记录」为准，避免横向越权
    const local = await global.pool.query(`
      SELECT id, api_key_mask, api_key_cipher, panel_key_id, status, remark, created_at
      FROM portal_api_keys
      WHERE user_id = $1 AND (id = $2 OR panel_key_id = $2)
      LIMIT 1
    `, [req.portalUser.id, requestedId]);

    if (local.rowCount === 0) {
      return res.status(404).json({ error: 'API Key 不存在' });
    }

    const row = local.rows[0];

    // V2: 网关模式无远端 reveal（明文仅签发时返回一次）→ 直接走本地密文
    if (await readProviderName(global.pool) === 'ai-gateway') {
      const gwCipher = row.api_key_cipher || '';
      if (gwCipher && !gwCipher.includes('*') && gwCipher.length >= 20) {
        return res.json({
          id: row.id,
          panel_key_id: row.panel_key_id,
          api_key: gwCipher,
          api_key_mask: row.api_key_mask,
          source: 'local',
        });
      }
      return res.status(409).json({
        error: '无法获取完整 API Key，请点击「重置 Key」重新生成',
        reason: '网关模式 Key 明文仅在签发/重置时展示一次，本地缓存缺失',
        code: 'GATEWAY_REVEAL_NOT_SUPPORTED',
      });
    }

    // —— 策略:reveal-first ——
    // 复制场景对「拿到明文」是硬要求，必须优先去 1Panel reveal；
    // 本地 cipher 仅作为离线兜底，且 reveal 成功时顺手回填到 DB（修复历史空 cipher）
    let revealedKey = '';
    let revealedMask = '';
    let revealError = null;

    if (row.panel_key_id) {
      try {
        const response = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/reveal', { id: row.panel_key_id });
        if (response.status >= 200 && response.status < 300) {
          const revealed = getPanelPayload(response.data) || {};
          revealedKey = revealed.apiKey || '';
          revealedMask = revealed.apiKeyMask || '';
        } else {
          revealError = `1Panel reveal 返回 ${response.status}`;
        }
      } catch (e) {
        revealError = `1Panel reveal 异常: ${e.message}`;
      }
    } else {
      revealError = '本地记录缺少 panel_key_id（可能从未同步成功，请重置 Key）';
    }

    // 1) reveal 拿到明文 → 主路径
    if (revealedKey) {
      // 顺手回填 DB（仅当 DB 里 cipher 为空或与新值不一致时）
      if (!row.api_key_cipher || row.api_key_cipher !== revealedKey) {
        try {
          await global.pool.query(`
            UPDATE portal_api_keys
            SET api_key_cipher = $1,
                api_key_mask = COALESCE(NULLIF($2, ''), api_key_mask),
                synced_at = CURRENT_TIMESTAMP
            WHERE id = $3
          `, [revealedKey, revealedMask, row.id]);
        } catch (dbErr) {
          console.error('回填 api_key_cipher 失败（不影响返回）:', dbErr.message);
        }
      }
      return res.json({
        id: row.id,
        panel_key_id: row.panel_key_id,
        api_key: revealedKey,
        api_key_mask: revealedMask || row.api_key_mask || maskApiKey(revealedKey),
        source: 'panel',
      });
    }

    // 2) reveal 失败 + 本地 cipher 是真实明文 → 兜底
    const localCipher = row.api_key_cipher || '';
    const looksLikePlaintext = localCipher && !localCipher.includes('*') && localCipher.length >= 20;
    if (looksLikePlaintext) {
      console.warn(`[keys/:id] reveal 失败但本地 cipher 可用，user=${req.portalUser.id} reason=${revealError}`);
      return res.json({
        id: row.id,
        panel_key_id: row.panel_key_id,
        api_key: localCipher,
        api_key_mask: row.api_key_mask,
        source: 'local',
      });
    }

    // 3) reveal 失败 + 本地也没有 → 明确告诉前端，引导用户重置
    console.error(`[keys/:id] 无法获取明文 key，user=${req.portalUser.id} reason=${revealError} cipher_len=${localCipher.length}`);
    return res.status(409).json({
      error: '无法获取完整 API Key，请点击「重置 Key」重新生成',
      reason: revealError || '本地缓存为空且 1Panel 不可达',
      code: 'REVEAL_FAILED',
    });
  } catch (err) {
    console.error('获取 API Key 详情失败:', err);
    res.status(500).json({ error: '获取 API Key 详情失败' });
  }
});

function maskApiKey(key) {
  if (!key || key.length <= 8) return key || '****';
  return key.slice(0, 4) + '****' + key.slice(-4);
}

// ==================== V2 独立网关 Key 操作（M4） ====================
// 网关模式: Key 由网关签发（明文仅返回一次, 门户落库）; 一人一 Key 业务规则维持（D-14）。

/** 网关模式: 删除该用户在网关侧的所有 Key（按 gateway_key_id; 存量 1Panel Key 无网关对应, 自然跳过） */
async function purgeGatewayKeysOfUser(portalUserId) {
  const existing = await global.pool.query(
    'SELECT gateway_key_id FROM portal_api_keys WHERE user_id = $1 AND gateway_key_id IS NOT NULL',
    [portalUserId]
  );
  if (existing.rowCount === 0) return 0;
  const uRow = await global.pool.query('SELECT gateway_user_id FROM portal_users WHERE id = $1', [portalUserId]);
  const gUid = uRow.rows[0] && uRow.rows[0].gateway_user_id;
  if (!gUid) return existing.rowCount;  // 用户未同步到网关 → 无从删, 仅计数
  const gw = await getGateway(global.pool);
  for (const r of existing.rows) {
    try {
      await gw.deleteUserKey(gUid, r.gateway_key_id);
    } catch (e) {
      // 404/已不存在 → 跳过; 其余抛出走调用方的 502 语义
      if (e.status && e.status !== 404) throw e;
      console.warn(`[gateway-keys] 网关 Key ${r.gateway_key_id} 已不存在, 跳过`);
    }
  }
  return existing.rowCount;
}

/** 网关模式: 创建 Key（POST /api/keys 分支）——响应结构与 1Panel 路径完全同形 */
async function createKeyGateway(req, res, remark) {
  const user = req.portalUser;
  if (!user.gateway_user_id) {
    return res.status(409).json({
      error: '用户尚未同步到独立网关（缺少网关用户标识）',
      reason: '请等待下一次用户归属同步（10 分钟内自动完成）或联系管理员',
      code: 'GATEWAY_USER_NOT_SYNCED',
    });
  }
  const gw = await getGateway(global.pool);
  let created;
  try {
    created = await gw.createUserKey(user.gateway_user_id, { name: `portal-${user.username}`, remark });
  } catch (e) {
    console.error('[create-key][gateway] 创建失败:', e.message, 'code=', e.code);
    const code = e.code === 'api_key_limit_reached' ? 'GATEWAY_KEY_LIMIT'
      : e.code === 'user_not_found' ? 'GATEWAY_USER_NOT_SYNCED' : 'GATEWAY_REJECTED';
    return res.status(e.status || 502).json({ error: '独立网关拒绝创建 API Key', reason: e.message, code });
  }
  const fullKey = created.apiKey;
  const keyMask = created.mask || maskApiKey(fullKey);

  const result = await global.pool.query(`
    INSERT INTO portal_api_keys (
      user_id, panel_key_id, panel_user_id, api_key_mask, api_key_cipher,
      group_id, status, remark, token_limit, raw_data, gateway_key_id, synced_at
    ) VALUES ($1, NULL, $2, $3, $4, 1, 'Enable', $5, 0, $6, $7, CURRENT_TIMESTAMP)
    RETURNING id, api_key_mask, api_key_cipher, panel_key_id, status, remark, created_at
  `, [
    user.id, user.panel_user_id, keyMask, fullKey, remark,
    { provider: 'ai-gateway', gatewayUserId: user.gateway_user_id, gatewayKeyId: created.keyId },
    created.keyId,
  ]);
  const saved = result.rows[0];
  console.log(`[POST /api/keys][gateway] 创建成功: user=${user.id}(${user.username}) gwUserId=${user.gateway_user_id} gateway_key_id=${created.keyId}`);
  return res.json({
    key: {
      id: saved.id,
      api_key: saved.api_key_cipher,
      api_key_mask: saved.api_key_mask,
      panel_key_id: saved.panel_key_id,
      gateway_key_id: created.keyId,
      status: saved.status,
      remark: saved.remark || '',
      created_at: saved.created_at,
    }
  });
}

/** 网关模式: 重置 Key（POST /api/keys/reset 分支）—— 删旧建新, 响应结构与 1Panel 路径同形 */
async function resetKeyGateway(req, res) {
  const user = req.portalUser;
  if (!user.gateway_user_id) {
    return res.status(409).json({
      error: '用户尚未同步到独立网关（缺少网关用户标识）',
      reason: '请等待下一次用户归属同步或联系管理员',
      code: 'GATEWAY_USER_NOT_SYNCED',
    });
  }
  const existing = await global.pool.query(
    'SELECT id, remark FROM portal_api_keys WHERE user_id = $1 LIMIT 1',
    [user.id]
  );
  if (existing.rowCount === 0) {
    return res.status(400).json({ error: '当前没有 API Key，请先申请' });
  }

  // 1. 清理网关侧旧 Key（存量 1Panel Key 无 gateway_key_id, 自动跳过）
  try {
    const purged = await purgeGatewayKeysOfUser(user.id);
    if (purged > 0) console.log(`[reset][gateway] 清理网关旧 Key ${purged} 个(user=${user.id})`);
  } catch (e) {
    const isUnreachable = /ECONN|ETIMEDOUT|ENOTFOUND|timeout/i.test(e.message);
    return res.status(502).json({
      error: isUnreachable ? '独立网关不可达，重置失败' : '独立网关旧 Key 清理失败',
      reason: e.message,
      code: isUnreachable ? 'GATEWAY_UNREACHABLE' : 'GATEWAY_PURGE_FAILED',
    });
  }

  // 2. 网关签发新 Key（明文仅返回一次, 必落库）
  const gw = await getGateway(global.pool);
  let created;
  try {
    created = await gw.createUserKey(user.gateway_user_id, { name: `portal-${user.username}`, remark: existing.rows[0].remark || '' });
  } catch (e) {
    console.error('[reset][gateway] 创建失败:', e.message, 'code=', e.code);
    const code = e.code === 'api_key_limit_reached' ? 'GATEWAY_KEY_LIMIT' : 'GATEWAY_REJECTED';
    return res.status(e.status || 502).json({ error: '独立网关拒绝创建 API Key', reason: e.message, code });
  }

  // 3. 重建本地行(先删后插,保持"一人一行"不变量)
  //    不能用 UPDATE ... WHERE user_id:provider 切换可能残留 1Panel 旧行(gateway_key_id=NULL),
  //    UPDATE 会把多行都设成相同 gateway_key_id,撞 046 迁移的唯一索引直接 500。
  //    删后插同时清掉残留旧行,正是网关模式期望的终态;created_at 即新 Key 签发时间。
  await global.pool.query('DELETE FROM portal_api_keys WHERE user_id = $1', [user.id]);
  const result = await global.pool.query(`
    INSERT INTO portal_api_keys (
      user_id, panel_key_id, panel_user_id, api_key_mask, api_key_cipher,
      group_id, status, remark, token_limit, raw_data, gateway_key_id, synced_at
    ) VALUES ($1, NULL, $2, $3, $4, 1, 'Enable', $5, 0, $6, $7, CURRENT_TIMESTAMP)
    RETURNING id, api_key_mask, api_key_cipher, panel_key_id, status, remark, created_at
  `, [user.id, user.panel_user_id, created.mask || maskApiKey(created.apiKey), created.apiKey,
      existing.rows[0].remark || '',
      { provider: 'ai-gateway', gatewayUserId: user.gateway_user_id, gatewayKeyId: created.keyId },
      created.keyId]);
  const saved = result.rows[0];
  console.log(`[reset][gateway] 重置成功: user=${user.id} gateway_key_id=${created.keyId}`);
  return res.json({
    key: {
      id: saved.id,
      api_key: saved.api_key_cipher,
      api_key_mask: saved.api_key_mask,
      panel_key_id: saved.panel_key_id,
      gateway_key_id: created.keyId,
      status: saved.status,
      remark: saved.remark || '',
      created_at: saved.created_at,
    }
  });
}

/** 网关模式: 删除 Key（DELETE /api/keys 分支）——fail-closed 语义对齐 1Panel 路径 */
async function deleteKeyGateway(req, res) {
  const existing = await global.pool.query(
    'SELECT id FROM portal_api_keys WHERE user_id = $1 LIMIT 1',
    [req.portalUser.id]
  );
  if (existing.rowCount === 0) {
    return res.status(400).json({ error: '当前没有 API Key' });
  }
  try {
    const purged = await purgeGatewayKeysOfUser(req.portalUser.id);
    console.log(`[delete][gateway] 清理网关 Key ${purged} 个(user=${req.portalUser.id})`);
  } catch (e) {
    const isUnreachable = /ECONN|ETIMEDOUT|ENOTFOUND|timeout/i.test(e.message);
    return res.status(502).json({
      error: isUnreachable ? '独立网关不可达，删除失败' : '独立网关拒绝删除 API Key',
      reason: e.message,
      code: isUnreachable ? 'GATEWAY_UNREACHABLE' : 'GATEWAY_REJECTED',
    });
  }
  await global.pool.query('DELETE FROM portal_api_keys WHERE user_id = $1', [req.portalUser.id]);
  return res.json({ success: true });
}

/**
 * 把 panel 端属于该用户的 key 全部删掉(reset 的关键前置)。
 * 删完会再 search 一次校验,确保 0 残留——否则 1Panel 的 create 会以
 * "user already has an ai proxy api key" 拒绝,造成 PANSL_SYNC_UNVERIFIED 误报。
 *
 * 返回:删除条数。失败抛异常,由调用方决定是否中止。
 */
async function purgePanelKeysOfUser(panelUserId) {
  const existing = await listPanelKeysOfUser(panelUserId);
  for (const k of existing) {
    if (!k.id) continue;
    const delRes = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/delete', { id: k.id });
    const biz = inspectPanelBiz(delRes);
    if (delRes.status < 200 || delRes.status >= 300 || !biz.ok) {
      throw new Error(`1Panel 删除旧 key 失败(id=${k.id}): HTTP=${delRes.status} code=${biz.code} ${biz.message}`);
    }
  }
  // 校验:删完应当 0 残留,否则后面 create 必然 "user already has ..." 失败
  const after = await listPanelKeysOfUser(panelUserId);
  if (after.length > 0) {
    throw new Error(`1Panel 仍残留 ${after.length} 个旧 key(id=${after.map(k => k.id).join(',')}),无法继续创建`);
  }
  return existing.length;
}

router.post('/api/keys/reset', verifyUser, requirePermission('key:edit'), async (req, res) => {
  try {
    // V2: 网关模式分支（删旧建新, 明文一次性落库）
    if (await readProviderName(global.pool) === 'ai-gateway') {
      return await resetKeyGateway(req, res);
    }
    if (!req.portalUser.panel_user_id) {
      return res.status(400).json({ error: '需要先关联 1Panel 用户' });
    }

    // 查本地已有 key 记录
    const existing = await global.pool.query(`
      SELECT id, panel_key_id, remark
      FROM portal_api_keys WHERE user_id = $1 LIMIT 1
    `, [req.portalUser.id]);

    if (existing.rowCount === 0) {
      return res.status(400).json({ error: '当前没有 API Key，请先申请' });
    }

    const row = existing.rows[0];

    // 1. 清干净 1Panel 端属于该用户的所有 key —— 不再依赖本地 panel_key_id
    //    根因:1Panel 限"一人一 key"。旧实现只删 row.panel_key_id 且 catch 不阻断,
    //    一旦本地缓存的 panel_key_id 与远端不一致(漂移/手工删/上次 reset 半失败),
    //    create 会以 code=400 "user already has an ai proxy api key" 被拒,
    //    最终走到 PANSL_SYNC_UNVERIFIED 误报"似乎未真正创建"。
    try {
      const purged = await purgePanelKeysOfUser(req.portalUser.panel_user_id);
      if (purged > 0) console.log(`[reset] 清理 1Panel 端旧 key ${purged} 个(user=${req.portalUser.id}, panelUser=${req.portalUser.panel_user_id})`);
    } catch (e) {
      console.error('[reset] 清理 1Panel 旧 key 失败:', e.message);
      return res.status(502).json({
        error: '1Panel 端旧 API Key 清理失败,无法继续重置',
        reason: e.message,
        code: 'PANEL_PURGE_FAILED',
      });
    }

    // 2. 生成新 key 并注册到 1Panel —— 失败必须中止,不能用本地随机串假装成功
    const newRawKey = generateApiKey();
    const newMask = maskApiKey(newRawKey);

    let createRes;
    try {
      createRes = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/create', {
        userId: req.portalUser.panel_user_id,
        groupId: 1,
        apiKey: newRawKey,
        apiKeyMask: newMask,
        status: 'Enable',
        remark: row.remark || '',
        tokenLimit: 0,
      });
    } catch (e) {
      console.error('[reset] 1Panel create 网络异常:', e.message);
      return res.status(502).json({ error: '1Panel 不可达，重置失败', reason: e.message, code: 'PANEL_UNREACHABLE' });
    }

    if (createRes.status < 200 || createRes.status >= 300) {
      console.error(`[reset] 1Panel create 返回 HTTP ${createRes.status}, body=${JSON.stringify(createRes.data).slice(0, 300)}`);
      return res.status(502).json({
        error: `1Panel 拒绝创建 API Key (HTTP ${createRes.status})`,
        reason: typeof createRes.data === 'object' ? (createRes.data?.msg || createRes.data?.message || JSON.stringify(createRes.data).slice(0, 200)) : String(createRes.data).slice(0, 200),
        code: 'PANEL_REJECTED',
      });
    }

    // 业务码校验:1Panel 习惯 HTTP 200 + body.code>=400 表达失败。这层漏判正是上一版假成功的根因。
    const createBiz = inspectPanelBiz(createRes);
    if (!createBiz.ok) {
      console.error(`[reset] 1Panel create 业务失败 code=${createBiz.code} "${createBiz.message}"`);
      return res.status(502).json({
        error: '1Panel 拒绝创建 API Key',
        reason: createBiz.message || `code=${createBiz.code}`,
        code: 'PANEL_REJECTED',
      });
    }

    const createData = getPanelPayload(createRes.data);
    let panelKeyId = createData?.id || null;
    let fullKey = createData?.apiKey || newRawKey;
    let keyMask = createData?.apiKeyMask || newMask;

    // create 返回 data:null 时翻全页 search 验证 + 拿 id
    // 此前清理过同一用户的所有旧 key,这里能匹配到的就是刚创建的新 key
    if (!panelKeyId) {
      try {
        const userKeys = await listPanelKeysOfUser(req.portalUser.panel_user_id);
        // 优先按 mask 完整匹配 → 再按末 4 位 → 再退化到"该用户唯一 key"
        let found = userKeys.find(k => k.apiKeyMask === newMask);
        if (!found) {
          found = userKeys.find(k => k.apiKeyMask && k.apiKeyMask.endsWith(newMask.slice(-4)));
        }
        if (!found && userKeys.length === 1) {
          found = userKeys[0];
        }
        if (found) {
          panelKeyId = found.id;
          if (found.apiKeyMask) keyMask = found.apiKeyMask;
        }
      } catch (e) {
        console.error('[reset] 1Panel search 验证失败:', e.message);
      }
    }

    // 3. 关键校验：拿到 panelKeyId 才算真同步
    if (!panelKeyId) {
      console.error(`[reset] 1Panel 未返回 key id 且 search 也找不到,user=${req.portalUser.id}, mask=${newMask}`);
      return res.status(502).json({
        error: '1Panel 似乎未真正创建 API Key,请联系管理员检查 1Panel 网关配置',
        reason: 'create 未返回 id 且 search 兜底也未找到匹配记录',
        code: 'PANSL_SYNC_UNVERIFIED',
      });
    }

    // 4. 同步成功才重建本地行(先删后插,保持"一人一行")
    //    不能 UPDATE ... WHERE user_id:网关残留行(gateway_key_id 非空, panel_key_id=NULL)会被
    //    一并回填相同 panel_key_id,撞 005 迁移的 panel_key_id 唯一索引直接 500。
    await global.pool.query('DELETE FROM portal_api_keys WHERE user_id = $1', [req.portalUser.id]);
    const result = await global.pool.query(`
      INSERT INTO portal_api_keys (
        user_id, panel_key_id, panel_user_id, api_key_mask, api_key_cipher,
        group_id, status, remark, token_limit, raw_data, synced_at
      ) VALUES ($1, $2, $3, $4, $5, 1, 'Enable', $6, 0, $7, CURRENT_TIMESTAMP)
      RETURNING id, api_key_mask, api_key_cipher, panel_key_id, status, remark, created_at
    `, [req.portalUser.id, panelKeyId, req.portalUser.panel_user_id, keyMask, fullKey,
        row.remark || '', createData || {}]);

    const saved = result.rows[0];
    res.json({
      key: {
        id: saved.id,
        api_key: saved.api_key_cipher,
        api_key_mask: saved.api_key_mask,
        panel_key_id: saved.panel_key_id,
        status: saved.status,
        remark: saved.remark || '',
        created_at: saved.created_at,
      }
    });
  } catch (err) {
    console.error('重置 API Key 失败:', err);
    res.status(500).json({ error: '重置 API Key 失败: ' + err.message });
  }
});

// 删除当前用户的 API Key —— fail-closed:
// 1Panel 远端删除失败(网络/业务码 >=400)时本地一律不动,避免"本地以为删了、远端还在"。
// 用 purgePanelKeysOfUser 而不是仅删 row.panel_key_id —— 与 reset 同因:本地缓存的
// panel_key_id 可能与远端漂移(历史半失败 reset 留下),应以"按 panel_user_id 翻页 search"为准。
router.delete('/api/keys', verifyUser, requirePermission('key:delete'), async (req, res) => {
  try {
    // V2: 网关模式分支（按 gateway_key_id 清理网关侧）
    if (await readProviderName(global.pool) === 'ai-gateway') {
      return await deleteKeyGateway(req, res);
    }
    if (!req.portalUser.panel_user_id) {
      return res.status(400).json({ error: '需要先关联 1Panel 用户' });
    }

    const existing = await global.pool.query(
      `SELECT id FROM portal_api_keys WHERE user_id = $1 LIMIT 1`,
      [req.portalUser.id]
    );
    if (existing.rowCount === 0) {
      return res.status(400).json({ error: '当前没有 API Key' });
    }

    // 1. 清干净 1Panel 端属于该用户的所有 key
    try {
      const purged = await purgePanelKeysOfUser(req.portalUser.panel_user_id);
      console.log(`[delete] 清理 1Panel 端 key ${purged} 个(user=${req.portalUser.id}, panelUser=${req.portalUser.panel_user_id})`);
    } catch (e) {
      console.error('[delete] 清理 1Panel key 失败:', e.message);
      // 区分网络不可达 / 业务码失败
      const isUnreachable = /ECONN|ETIMEDOUT|ENOTFOUND|timeout/i.test(e.message);
      return res.status(502).json({
        error: isUnreachable ? '1Panel 不可达，删除失败' : '1Panel 拒绝删除 API Key',
        reason: e.message,
        code: isUnreachable ? 'PANEL_UNREACHABLE' : 'PANEL_REJECTED',
      });
    }

    // 2. 远端已确认无残留,才删本地
    await global.pool.query(
      `DELETE FROM portal_api_keys WHERE user_id = $1`,
      [req.portalUser.id]
    );

    res.json({ success: true });
  } catch (err) {
    console.error('删除 API Key 失败:', err);
    res.status(500).json({ error: '删除 API Key 失败: ' + err.message });
  }
});

// ============ Skill API ============

// 健康检查 (keeping for backward compat)


// ============ 公开:站点品牌 ============
// 任何访客打开首页都要读, 不能加 verifyUser
router.get('/api/site/branding', async (req, res) => {
  try {
    const result = await global.pool.query(
      `SELECT key, value FROM system_config WHERE key IN ('site_name', 'site_logo', 'site_favicon')`
    );
    const map = {};
    for (const row of result.rows) map[row.key] = row.value;
    // 不缓存:admin 改完立即生效是更重要的诉求,几行 system_config 查询完全可以承受
    res.set('Cache-Control', 'no-store');
    res.json({
      site_name:    map.site_name    || 'AI 门户',
      site_logo:    map.site_logo    || '',
      site_favicon: map.site_favicon || '',
    });
  } catch (err) {
    console.error('获取站点品牌失败:', err);
    // 失败也给个 fallback, 别让首页空白
    res.json({ site_name: 'AI 门户', site_logo: '', site_favicon: '' });
  }
});

// ============ 公开:公告横幅 ============
router.get('/api/site/announcement', async (req, res) => {
  try {
    const result = await global.pool.query(
      `SELECT key, value FROM system_config
       WHERE key IN ('banner_enabled', 'banner_html', 'dialog_enabled', 'dialog_title', 'dialog_html', 'dialog_version')`
    );
    const map = {};
    for (const row of result.rows) map[row.key] = row.value;
    res.set('Cache-Control', 'no-store');
    res.json({
      banner_enabled: map.banner_enabled !== 'false',
      banner_html:    map.banner_html    || '',
      dialog_enabled: map.dialog_enabled !== 'false',
      dialog_title:   map.dialog_title   || '',
      dialog_html:    map.dialog_html    || '',
      dialog_version: parseInt(map.dialog_version || '1', 10),
    });
  } catch (err) {
    console.error('获取公告失败:', err);
    res.json({
      banner_enabled: false, banner_html: '',
      dialog_enabled: false, dialog_title: '', dialog_html: '',
      dialog_version: 1,
    });
  }
});

// ============================================================
// GET /api/auth/identities — 列出当前用户已绑定的所有三方身份
// ============================================================
router.get('/api/auth/identities', verifyUser, async (req, res) => {
  try {
    const r = await global.pool.query(`
      SELECT ui.provider, op.display_name, ui.external_id, ui.profile, ui.created_at
      FROM user_identities ui
      LEFT JOIN oauth_providers op ON op.provider = ui.provider
      WHERE ui.user_id = $1
      ORDER BY ui.created_at DESC
    `, [req.portalUser.id]);
    res.json({
      identities: r.rows.map(row => ({
        provider: row.provider,
        display_name: row.display_name || row.provider,
        external_id: row.external_id,
        profile: row.profile || {},
        created_at: row.created_at,
      }))
    });
  } catch (err) {
    console.error('[auth/identities] failed:', err);
    res.status(500).json({ error: '查询失败' });
  }
});

// ============================================================
// DELETE /api/auth/identities/:provider — 解绑
// 保护:自动创建的用户不能解绑最后一个身份(即使设了密码,解绑后重扫会重复建号)
// 另外:无密码用户只剩最后一个身份 → 拒绝
// ============================================================
router.delete('/api/auth/identities/:provider', verifyUser, async (req, res) => {
  try {
    const provider = req.params.provider;
    const me = await global.pool.query(
      'SELECT password_hash, auto_created_from FROM portal_users WHERE id=$1',
      [req.portalUser.id]
    );
    const hasPassword = !!(me.rows[0]?.password_hash);
    const autoCreatedFrom = me.rows[0]?.auto_created_from;
    const idCount = await global.pool.query(
      'SELECT COUNT(*)::int AS n FROM user_identities WHERE user_id=$1',
      [req.portalUser.id]
    );
    const n = idCount.rows[0].n;
    // 自动创建的用户不能解绑最后一个身份(防止解绑后重扫重复建号)
    if (autoCreatedFrom && n <= 1) {
      return res.status(409).json({
        code: 'OAUTH_UNBIND_LAST_IDENTITY',
        error: `此账号由${autoCreatedFrom}自动创建,无法解除最后一个绑定。请至少再绑定一个其他登录方式后重试`
      });
    }
    // 无密码用户只剩最后一个身份 → 拒绝
    if (!hasPassword && n <= 1) {
      return res.status(409).json({
        code: 'OAUTH_UNBIND_LAST_IDENTITY',
        error: '解绑此身份后您将无法登录,请先设置一个登录密码'
      });
    }
    await global.pool.query(
      'DELETE FROM user_identities WHERE user_id=$1 AND provider=$2',
      [req.portalUser.id, provider]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[auth/identities/delete] failed:', err);
    res.status(500).json({ error: '解绑失败' });
  }
});

// ============================================================
// POST /api/auth/password/set — 为"未设密码"的用户首次设密码
// 与现有 PUT /api/auth/password(改密,需老密码)是两个独立接口
// ============================================================
router.post('/api/auth/password/set', verifyUser, async (req, res) => {
  try {
    const password = req.body.password;
    if (!password || password.length < 6) {
      return res.status(400).json({ error: '密码至少6位' });
    }
    const me = await global.pool.query(
      'SELECT password_hash, auto_created_from FROM portal_users WHERE id=$1', [req.portalUser.id]
    );
    const row = me.rows[0] || {};
    if (row.password_hash && row.password_hash.length > 0 && !row.auto_created_from) {
      // 已经真正设置过密码的用户应走改密接口
      return res.status(409).json({
        code: 'USER_HAS_PASSWORD',
        error: '您已设置过密码,请使用"修改密码"接口'
      });
    }
    const hash = await bcrypt.hash(password, 12);
    await global.pool.query(
      `UPDATE portal_users
       SET password_hash=$1, auto_created_from=NULL
       WHERE id=$2`,
      [hash, req.portalUser.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[auth/password/set] failed:', err);
    res.status(500).json({ error: '设置密码失败' });
  }
});

// GET /api/skillctl-token — 读库返回当前 skillctl Key(token/状态),不调 1Panel
router.get('/api/skillctl-token', verifyUser, async (req, res) => {
  try {
    const result = await global.pool.query(
      `SELECT skillctl_token, skillctl_key_id, skillctl_key_revision, skillctl_key_status
       FROM portal_users WHERE id = $1`,
      [req.portalUser.id]
    );
    const row = result.rows[0] || {};
    res.json({
      token: row.skillctl_token || '',
      keyId: row.skillctl_key_id || '',
      revision: row.skillctl_key_revision || 0,
      status: row.skillctl_key_status || '',
    });
  } catch (err) {
    console.error('获取 skillctl token 失败:', err);
    res.status(500).json({ error: '获取 skillctl token 失败' });
  }
});

// POST /api/skillctl-token — 新建 skillctl 登录 Key
// 1Panel 已废弃 enterprise/users/api/update,改用 auth 域的独立 Key 管理接口:
//   POST /api/v2/core/auth/api/keys/create
// 注意:create 语义是「新建一把 Key」而不是「轮换旧 Key」,若直接重复调用会堆积多把有效 Key,
// 因此生成前先 revoke 库里记录的旧 Key(失败仅告警,不阻断)。
router.post('/api/skillctl-token', verifyUser, async (req, res) => {
  try {
    if (!req.portalUser.panel_user_id) {
      return res.status(400).json({ error: '需要先关联 1Panel 用户' });
    }

    // 先撤销旧 Key,避免一人多把有效 Key
    const prev = await global.pool.query(
      'SELECT skillctl_key_id, skillctl_key_revision FROM portal_users WHERE id = $1',
      [req.portalUser.id]
    );
    const prevKeyId = prev.rows[0]?.skillctl_key_id || '';
    const prevRev = prev.rows[0]?.skillctl_key_revision || 0;
    if (prevKeyId) {
      try {
        await panel.post('/api/v2/core/auth/api/keys/revoke', { id: prevKeyId, revision: prevRev });
      } catch (e) {
        console.warn(`[skillctl-token] 撤销旧 Key 失败(继续新建) key_id=${prevKeyId}:`, e.message);
      }
    }

    let createRes;
    try {
      createRes = await panel.post('/api/v2/core/auth/api/keys/create', {
        name: `Portal 申请 ${req.portalUser.username}`,
        description: `通过 Portal 申请 (user=${req.portalUser.username})`,
        ipWhiteList: '0.0.0.0/0\n::/0',
        apiTrustedProxies: '',
        apiKeyValidityTime: 0,
        expiresAt: null,
        allowAppBinding: false,
        requestID: crypto.randomUUID(),
      });
    } catch (e) {
      console.error('[skillctl-token] 1Panel 网络异常:', e.message);
      return res.status(502).json({
        error: '1Panel 不可达,生成 Token 失败',
        reason: e.message,
        code: 'PANEL_UNREACHABLE',
      });
    }

    if (createRes.status < 200 || createRes.status >= 300) {
      console.error(`[skillctl-token] 1Panel HTTP ${createRes.status}, body=${JSON.stringify(createRes.data).slice(0, 300)}`);
      return res.status(502).json({
        error: `1Panel 拒绝生成 Token (HTTP ${createRes.status})`,
        reason: typeof createRes.data === 'object' ? (createRes.data?.message || createRes.data?.msg || JSON.stringify(createRes.data).slice(0, 200)) : String(createRes.data).slice(0, 200),
        code: 'PANEL_REJECTED',
      });
    }

    const biz = inspectPanelBiz(createRes);
    if (!biz.ok) {
      console.error(`[skillctl-token] 1Panel 业务失败 code=${biz.code} "${biz.message}", data=${JSON.stringify(createRes.data).slice(0, 300)}`);
      return res.status(502).json({
        error: '1Panel 拒绝生成 Token',
        reason: biz.message || `code=${biz.code}`,
        code: 'PANEL_REJECTED',
      });
    }

    const payload = getPanelPayload(createRes.data);
    // 文档未明确 create 的 data 结构(可能是裸字符串,也可能是 {id, revision, apiKey} 对象),两种都兼容
    const token = typeof payload === 'string'
      ? payload
      : (payload && (payload.apiKey || payload.key || payload.token)) || '';
    const keyId = payload && typeof payload === 'object'
      ? (payload.id || payload.keyId || payload.uuid || '')
      : '';
    const revision = payload && typeof payload === 'object' && Number.isInteger(payload.revision)
      ? payload.revision
      : 0;

    if (!token || typeof token !== 'string') {
      console.error(`[skillctl-token] create 未返回 token, user=${req.portalUser.id}, data=${JSON.stringify(createRes.data).slice(0, 400)}`);
      return res.status(502).json({
        error: '1Panel 未返回 Token',
        reason: 'create 响应 data 中无 apiKey',
        code: 'PANEL_SKILLCTL_TOKEN_FAILED',
      });
    }

    await global.pool.query(
      `UPDATE portal_users
       SET skillctl_token = $1, skillctl_key_id = $2, skillctl_key_revision = $3, skillctl_key_status = 'Enable'
       WHERE id = $4`,
      [token, keyId, revision, req.portalUser.id]
    );

    console.log(`[skillctl-token] 生成成功 user=${req.portalUser.id}(username=${req.portalUser.username}) panel_user_id=${req.portalUser.panel_user_id} key_id=${keyId || '(未返回)'} revision=${revision}`);
    res.json({ token, keyId, revision, status: 'Enable' });
  } catch (err) {
    console.error('生成 skillctl token 失败:', err);
    res.status(500).json({ error: '生成 skillctl token 失败: ' + err.message });
  }
});

// POST /api/skillctl-token/status — 启用/停用当前 Key
router.post('/api/skillctl-token/status', verifyUser, async (req, res) => {
  try {
    const targetStatus = req.body?.status === 'Disable' ? 'Disable' : 'Enable';
    const cur = await global.pool.query(
      'SELECT skillctl_key_id, skillctl_key_revision, skillctl_key_status FROM portal_users WHERE id = $1',
      [req.portalUser.id]
    );
    const keyId = cur.rows[0]?.skillctl_key_id || '';
    const rev = cur.rows[0]?.skillctl_key_revision || 0;
    if (!keyId) return res.status(400).json({ error: '尚未生成 Token,无法切换状态' });

    let r;
    try {
      r = await panel.post('/api/v2/core/auth/api/keys/status', { id: keyId, revision: rev, status: targetStatus });
    } catch (e) {
      console.error('[skillctl-token/status] 1Panel 网络异常:', e.message);
      return res.status(502).json({ error: '1Panel 不可达', reason: e.message, code: 'PANEL_UNREACHABLE' });
    }
    if (r.status < 200 || r.status >= 300) {
      console.error(`[skillctl-token/status] 1Panel HTTP ${r.status}, body=${JSON.stringify(r.data).slice(0, 300)}`);
      return res.status(502).json({ error: `1Panel 拒绝操作 (HTTP ${r.status})`, reason: String(JSON.stringify(r.data)).slice(0, 200), code: 'PANEL_REJECTED' });
    }
    const biz = inspectPanelBiz(r);
    if (!biz.ok) {
      console.error(`[skillctl-token/status] 1Panel 业务失败 code=${biz.code} "${biz.message}"`);
      return res.status(502).json({ error: '1Panel 拒绝操作', reason: biz.message || `code=${biz.code}`, code: 'PANEL_REJECTED' });
    }

    const payload = getPanelPayload(r.data);
    const newRev = payload && typeof payload === 'object' && Number.isInteger(payload.revision)
      ? payload.revision
      : rev + 1;
    await global.pool.query(
      'UPDATE portal_users SET skillctl_key_revision = $1, skillctl_key_status = $2 WHERE id = $3',
      [newRev, targetStatus, req.portalUser.id]
    );
    console.log(`[skillctl-token/status] user=${req.portalUser.id} key_id=${keyId} → ${targetStatus} revision=${newRev}`);
    res.json({ status: targetStatus, revision: newRev });
  } catch (err) {
    console.error('切换 skillctl token 状态失败:', err);
    res.status(500).json({ error: '切换状态失败: ' + err.message });
  }
});

// DELETE /api/skillctl-token — 撤销当前 Key 并清库
router.delete('/api/skillctl-token', verifyUser, async (req, res) => {
  try {
    const cur = await global.pool.query(
      'SELECT skillctl_key_id, skillctl_key_revision FROM portal_users WHERE id = $1',
      [req.portalUser.id]
    );
    const keyId = cur.rows[0]?.skillctl_key_id || '';
    const rev = cur.rows[0]?.skillctl_key_revision || 0;

    if (keyId) {
      let r;
      try {
        r = await panel.post('/api/v2/core/auth/api/keys/revoke', { id: keyId, revision: rev });
      } catch (e) {
        console.error('[skillctl-token/revoke] 1Panel 网络异常:', e.message);
        return res.status(502).json({ error: '1Panel 不可达', reason: e.message, code: 'PANEL_UNREACHABLE' });
      }
      if (r.status < 200 || r.status >= 300) {
        console.error(`[skillctl-token/revoke] 1Panel HTTP ${r.status}, body=${JSON.stringify(r.data).slice(0, 300)}`);
        return res.status(502).json({ error: `1Panel 拒绝撤销 (HTTP ${r.status})`, reason: String(JSON.stringify(r.data)).slice(0, 200), code: 'PANEL_REJECTED' });
      }
      const biz = inspectPanelBiz(r);
      if (!biz.ok) {
        console.error(`[skillctl-token/revoke] 1Panel 业务失败 code=${biz.code} "${biz.message}"`);
        return res.status(502).json({ error: '1Panel 拒绝撤销', reason: biz.message || `code=${biz.code}`, code: 'PANEL_REJECTED' });
      }
    }

    await global.pool.query(
      `UPDATE portal_users
       SET skillctl_token = '', skillctl_key_id = '', skillctl_key_revision = 0, skillctl_key_status = ''
       WHERE id = $1`,
      [req.portalUser.id]
    );
    console.log(`[skillctl-token/revoke] user=${req.portalUser.id} key_id=${keyId || '(无)'} 已撤销并清库`);
    res.json({ ok: true });
  } catch (err) {
    console.error('撤销 skillctl token 失败:', err);
    res.status(500).json({ error: '撤销失败: ' + err.message });
  }
});

// GET /api/usage/statistics — 当前用户的 Token 用量统计（代理 1Panel usage API）
// 内存缓存 30s，按用户+provider 维度，避免并发/频繁刷新重复打上游
const usageCache = new Map(); // key: `${provider}:${userId}` → { data, expireAt }
const usageInflight = new Map(); // 单飞：缓存未命中时并发请求共享同一次上游拉取
const USAGE_CACHE_TTL = 30 * 1000;

// 网关 /admin/overview/token-trend 是【全平台】滚动窗口，不支持 userId 过滤；
// 个人中心要的是「本人」趋势，因此按天调用 usage-statistics(userId + from/to) 自行汇总。
// 结果按 gateway_user_id + 窗口起点缓存，避免每次打开个人中心都打 30 次网关。
const userTrendCache = new Map(); // key: `${gwUserId}:${windowFrom}` → { data, expireAt }
const userTrendInflight = new Map(); // 单飞：同一账号同一窗口并发生拉时只打一轮网关请求
// 与 usageCache 同步过期：两者 TTL 不一致时，30~60s 内会「汇总已更新、趋势仍是旧值」，
// 页面卡片与柱状图短暂对不上；同 TTL 保证每次重算两者一起刷新
const USER_TREND_TTL = USAGE_CACHE_TTL;
const USER_TREND_DAYS = 30;

// 个人中心统计口径：网关 usage-statistics 不传 from/to 时是「最近 retentionDays 天」的
// 滚动窗口（网关默认 30 天，且 cleanup 会物理删除超期 call_logs）。此前不传 → 页面
// 卡片叫「总 Token」实际只是最近 30 天，窗口每天前移、老数据滑出，数字就会「越用越少」。
// 现在汇总与逐日趋势共用同一套窗口（北京时区「今天 00:00 往前 days-1 天」→ 现在），
// 保证「卡片汇总」与「柱状图逐日累加」严格对齐。
const USER_USAGE_WINDOW_DAYS = 30;

function userUsageWindow(days = USER_USAGE_WINDOW_DAYS) {
  const todayStr = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const todayStart = new Date(`${todayStr}T00:00:00+08:00`);
  return {
    from: new Date(todayStart.getTime() - (days - 1) * 86400000),
    to: new Date(),
    days,
  };
}

// 从网关响应 range 取实际生效的 [from, to)：网关会把超前的 to 钳制到它自己的 now，
// 若两边服务器时钟有偏差，直接用本地 winTo 会让趋势末段与汇总差几秒
function winFromRawRange(raw, fallback) {
  const f = Date.parse(raw?.range?.from), t = Date.parse(raw?.range?.to);
  return Number.isFinite(f) && Number.isFinite(t) && t > f
    ? { from: new Date(f), to: new Date(t) }
    : fallback;
}

async function buildUserDailyTrend(gw, gwUserId, win = null) {
  // 窗口起点进缓存 key：跨北京零点后窗口整体前移一天，不能复用昨天那套点
  const { from, to } = win || userUsageWindow(USER_TREND_DAYS);
  const cacheKey = `${gwUserId}:${from.toISOString()}`;
  const cached = userTrendCache.get(cacheKey);
  if (cached && cached.expireAt > Date.now()) return cached.data;
  if (userTrendInflight.has(cacheKey)) return userTrendInflight.get(cacheKey);

  const task = (async () => {
    // 网关管理域有全局限流（503 management_api_busy），逐日查询统一走
    // 低并发 + 503 退避重试的实现，避免整天数据被静默丢弃导致趋势图空白
    const points = await buildDailyUsageTrend(gw, { from, to, userId: gwUserId });
    // 同一账号只保留当前窗口的缓存，避免跨天遗留 key 无限增长
    for (const k of userTrendCache.keys()) {
      if (k.startsWith(`${gwUserId}:`)) userTrendCache.delete(k);
    }
    userTrendCache.set(cacheKey, { data: points, expireAt: Date.now() + USER_TREND_TTL });
    return points;
  })();
  userTrendInflight.set(cacheKey, task);
  try { return await task; } finally { userTrendInflight.delete(cacheKey); }
}

// 门户用户 → 网关用户 id。
// 与网关控制台口径保持一致：只取【当前绑定的 gateway_user_id】，
// 不再合并同名账号/已删除账号的历史用量，否则个人页数字会比网关后台多出一大截。
// 仅在尚未绑定 gateway_user_id（未同步）时，按用户名兜底解析一个 id。
async function resolveGatewayUserIds(gw, pu) {
  if (pu.gateway_user_id) return [pu.gateway_user_id];

  const raw = (pu.username || '').trim();
  if (!raw) return [];
  try {
    const list = (await gw.listUsers()) || [];
    const mapped = list
      .map(x => ({ gid: x.userId ?? x.id, gu: (x.username || '').trim() })) // listUsers() 返回的是 userId 字段
      .filter(x => Number.isFinite(x.gid) && x.gu);
    // 禁止裸 lower() 一对多匹配：门户/网关可能同时存在仅大小写不同的账号
    // (ZhaoLeiBo / zhaoleibo)，必须精确匹配优先，大小写不敏感仅在两侧都唯一时兜底
    const exact = mapped.filter(x => x.gu === raw);
    if (exact.length === 1) return [exact[0].gid];
    if (exact.length > 1) return [];
    const ci = mapped.filter(x => x.gu.toLowerCase() === raw.toLowerCase());
    if (ci.length === 1) return [ci[0].gid];
  } catch (e) {
    console.warn('个人中心解析网关用户失败:', e.message);
  }
  return [];
}

/** 多个账号的汇总相加 */
function sumSummaries(list) {
  const out = {};
  for (const s of list) {
    for (const [k, v] of Object.entries(s || {})) {
      if (typeof v === 'number') out[k] = (out[k] || 0) + v;
    }
  }
  return out;
}

/** 多个账号的分布按名称合并（模型/供应商） */
function mergeDist(rows) {
  const m = new Map();
  const NUM_FIELDS = ['requestCount', 'promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens'];
  for (const r of rows) {
    if (!r) continue;
    const k = r.name || r.key || '';
    const cur = m.get(k);
    if (!cur) {
      // 首项直接作为累计值落表：不能先 {...r} 再累加 r（会把首项数值翻倍）
      const base = { ...r };
      for (const f of NUM_FIELDS) base[f] = Number(r[f]) || 0;
      m.set(k, base);
      continue;
    }
    for (const f of NUM_FIELDS) cur[f] = (cur[f] || 0) + (Number(r[f]) || 0);
  }
  return Array.from(m.values()).sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0));
}

/** 多个账号的逐日趋势按日期合并 */
function mergeTrends(listOfPoints) {
  const m = new Map();
  const meta = new Map(); // name → { total, zeroed } 用于还原 zeroFilled 标记
  for (const pts of listOfPoints) {
    for (const p of (pts || [])) {
      const cur = m.get(p.name) || { name: p.name };
      for (const [k, v] of Object.entries(p)) {
        if (k === 'name') continue;
        if (typeof v === 'number') cur[k] = (cur[k] || 0) + v;
      }
      const mt = meta.get(p.name) || { total: 0, zeroed: 0 };
      mt.total += 1;
      if (p.zeroFilled) mt.zeroed += 1;
      meta.set(p.name, mt);
      m.set(p.name, cur);
    }
  }
  for (const [name, mt] of meta) {
    // 布尔值不参与累加，需显式还原：仅当该天所有账号都补零(无任何数值)才标「数据暂缺」，
    // 任一账号有真实数据时不能误标（否则前端会把真实数据日也提示成暂缺）
    const merged = m.get(name);
    const hasValue = (merged.requestCount || 0) + (merged.totalTokens || 0) > 0;
    if (!hasValue && mt.total > 0 && mt.zeroed === mt.total) merged.zeroFilled = true;
  }
  return Array.from(m.values()).sort((a, b) => a.name.localeCompare(b.name));
}

router.get('/api/usage/statistics', verifyUser, async (req, res) => {
  try {
    const providerName = await readProviderName(global.pool);
    const cacheKey = `${providerName}:${req.portalUser.id}`;
    // V2: 网关模式按 gateway_user_id 查网关统计并映射为门户结构（summary/trends/models/providers）
    if (providerName === 'ai-gateway') {
      const cached = usageCache.get(cacheKey);
      if (cached && cached.expireAt > Date.now()) {
        return res.json({ data: cached.data });
      }
      // 缓存未命中时并发请求共享同一 Promise：否则用户连点刷新/多标签页会同时触发
      // 多轮「30 天逐日查询」（每轮 30+ 次网关请求），直接撞满 management_api_busy 限流
      if (usageInflight.has(cacheKey)) {
        const data = await usageInflight.get(cacheKey);
        return res.json({ data });
      }
      const task = (async () => {
        const gw = await getGateway(global.pool);
        const ids = await resolveGatewayUserIds(gw, req.portalUser);
        if (!ids.length) {
          const err = new Error('尚未同步到独立网关');
          err.code = 'GATEWAY_USER_UNBOUND';
          throw err;
        }
        // 汇总/模型/供应商/趋势全部按本人账号统计
        // 显式传窗口且与逐日趋势共用同一套边界（不传时网关按自身 retentionDays 滚动,
        // 语义隐含且数字会随窗口滑动变小；窗口不一致则卡片总量 ≠ 柱状图累加）
        const { from: winFrom, to: winTo } = userUsageWindow();
        // 保留期可能被管理员改到 30 天以下（网关允许 1~365）, 此时显式窗口越界会 400:
        // 回落到「不传 from/to」= 网关默认窗口（= 当前 retentionDays）, 文案按实际窗口展示
        const fetchOne = async (id) => {
          const fbWin = { from: winFrom, to: winTo };
          try {
            const raw = await withBusyRetry(() => gw.getUsageStatistics({
              userId: id,
              from: winFrom.toISOString(),
              to: winTo.toISOString(),
            }));
            return { raw, win: winFromRawRange(raw, fbWin) };
          } catch (e) {
            // ai-gateway 适配器的错误对象把 HTTP 状态放在 e.status（不是 statusCode），
            // 两处都判；400 / code=invalid_request 都视为「窗口越界」走默认窗口回退
            if (e && (e.status === 400 || e.statusCode === 400 || e.code === 'invalid_request')) {
              console.warn(`[usage/statistics] 显式 ${USER_USAGE_WINDOW_DAYS} 天窗口被拒（保留期可能更短），回落网关默认窗口: ${e.message}`);
              const raw = await withBusyRetry(() => gw.getUsageStatistics({ userId: id }));
              // 回退后的趋势必须按网关实际生效的 range 逐日，否则仍请求 30 天区间会被连续
              // 400 拒掉，把保留期外的日期全标成「数据暂缺」（与汇总窗口也对不齐）
              return { raw, win: winFromRawRange(raw, fbWin) };
            }
            throw e;
          }
        };
        // 先拿汇总（决定每个账号实际生效的统计窗口），再按同一窗口逐日拉趋势：
        // 汇总与趋势共用同一对 from/to 时刻，柱状图累加严格等于卡片总量
        const fetched = await Promise.all(ids.map(async (id) => ({ id, ...(await fetchOne(id)) })));
        const raws = fetched.map(x => x.raw);
        const trendLists = await Promise.all(
          fetched.map(x => buildUserDailyTrend(gw, x.id, x.win).catch(() => []))
        );
        // 窗口天数 / 保留期以网关返回的 range 为准（管理员可把保留期改到 1~365 天）
        const firstRange = raws.find(r => r?.range)?.range;
        const rangeDays = (r) => {
          const f = Date.parse(r?.from), t = Date.parse(r?.to);
          if (!Number.isFinite(f) || !Number.isFinite(t) || t <= f) return null;
          // 窗口是「N-1 天前的 00:00 → 现在」，跨度 = N-1 天 + 当天已过小时数。
          // 必须向上取整：Math.round 在上午(不足半天)会算成 N-1，页面「近 N 天」随钟点跳变
          return Math.max(1, Math.ceil((t - f) / 86400000));
        };
        const windowDays = rangeDays(firstRange) || USER_USAGE_WINDOW_DAYS;
        const retentionDays = Number(firstRange?.retentionDays) || windowDays;
        const actualWin = (fetched.find(x => x.win) || {}).win || { from: winFrom, to: winTo };
        return {
          summary: sumSummaries(raws.map(r => mapSummary(r.summary))),
          trends: mergeTrends(trendLists),
          trendsMeta: { scope: 'user', accounts: ids.length },
          // 统计窗口元信息：前端据此把「总 Token」标成「近 N 天 Token」并提示保留期
          statsRange: {
            windowDays,
            retentionDays,
            from: actualWin.from.toISOString(),
            to: actualWin.to.toISOString(),
          },
          // 能力标记：网关 usage-statistics 没有失败请求维度（failedRequests 恒 0），
          // 前端不能用 0 冒充「零失败」，要显示「—」
          capabilities: { failedRequests: false },
          models: mergeDist(raws.flatMap(r => mapDistribution(r.models))),
          providers: mergeDist(raws.flatMap(r => mapDistribution(r.providers))),
        };
      })();
      usageInflight.set(cacheKey, task);
      let data;
      try {
        data = await task;
      } catch (e) {
        if (e && e.code === 'GATEWAY_USER_UNBOUND') {
          return res.json({ data: null, hint: e.message });
        }
        throw e;
      } finally {
        usageInflight.delete(cacheKey);
      }
      usageCache.set(cacheKey, { data, expireAt: Date.now() + USAGE_CACHE_TTL });
      return res.json({ data });
    }

    if (!req.portalUser.panel_user_id) {
      return res.json({ data: null, hint: '尚未关联 1Panel 用户' });
    }

    // 命中缓存直接返回
    const cached = usageCache.get(cacheKey);
    if (cached && cached.expireAt > Date.now()) {
      return res.json({ data: cached.data });
    }

    let usageRes;
    try {
      usageRes = await panel.post('/api/v2/core/enterprise/ai-proxy/usage/statistics', {
        info: '',
        userId: req.portalUser.panel_user_id,
        provider: '',
        model: '',
      });
    } catch (e) {
      console.error('[usage/statistics] 1Panel 网络异常:', e.message);
      return res.status(502).json({ error: '1Panel 不可达', code: 'PANEL_UNREACHABLE' });
    }

    if (usageRes.status < 200 || usageRes.status >= 300) {
      return res.status(502).json({ error: `1Panel 返回 HTTP ${usageRes.status}`, code: 'PANEL_REJECTED' });
    }

    const biz = inspectPanelBiz(usageRes);
    if (!biz.ok) {
      return res.status(502).json({ error: '1Panel 业务错误', reason: biz.message, code: 'PANEL_REJECTED' });
    }

    const payload = getPanelPayload(usageRes.data);
    const dataRaw = payload && typeof payload === 'object' ? payload : {};
    // 只返回前端需要的字段，过滤掉 name 为空的脏条目
    const clean = (arr) =>
      Array.isArray(arr) ? arr.filter(v => v && v.name) : [];

    const data = {
      summary: dataRaw.summary || null,
      trends: clean(dataRaw.trends),
      models: clean(dataRaw.models),
      providers: clean(dataRaw.providers),
    };

    // 写入缓存
    usageCache.set(cacheKey, { data, expireAt: Date.now() + USAGE_CACHE_TTL });

    res.json({ data });
  } catch (err) {
    console.error('获取用量统计失败:', err);
    res.status(500).json({ error: '获取用量统计失败' });
  }
});

// GET /api/version — 返回当前版本号(不带 v 前缀,前端展示时自行加 v)
// 优先读 APP_VERSION 环境变量(Docker 构建时由 CI 传 DOCKER_IMAGE_TAG 注入,
// CI tag 形如 v1.0.5 带前缀,这里统一去掉),本地开发无该变量时 fallback 到 server/package.json
const pkg = require('../package.json');
router.get('/api/version', (req, res) => {
  const raw = process.env.APP_VERSION || pkg.version || '';
  res.json({ version: String(raw).replace(/^v/i, '') });
});

// 当前用户权限（前端 UI 控制）
router.get('/api/my/permissions', verifyUser, async (req, res) => {
  const { getUserPermissions } = require('../lib/permission');
  const data = await getUserPermissions(req.portalUser.id);
  res.json(data);
});

module.exports = router;
