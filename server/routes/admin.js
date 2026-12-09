const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const storage = require('../lib/storage');
const panelApi = require('../lib/1panel-api');
const { verifyUser, requirePermission } = require('../auth');
const { panel, getPanelPayload, getPanelItems, getPanelRoles, syncSkillsFromPanel, syncMcpsFromPanel, syncPanelGroups, findPanelUser, createPanelUser } = require('../panel');
const { syncModels, syncGroups } = require('../lib/gateway-sync');
const { getGateway, resolveProviderName, readProviderName } = require('../lib/gateway');
const { toNum, mapSummary, mapDistribution, mapTrends } = require('../lib/gateway/usage-mapper');
const { escapeLike } = require('../lib/sql-like');
const { buildDailyUsageTrend } = require('../lib/gateway/usage-trend');
const { withBusyRetry, sleep } = require('../lib/gateway/busy-retry');
const { inspectPanelBiz } = require('../lib/panel-biz');
const bcrypt = require('bcrypt');
const oauthRegistry = require('../oauth');

const router = express.Router();

// 生成短 taskId
function genTaskId() {
  return 'tsk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function isPanelRecordNotFound(err) {
  return String(err?.message || '').toLowerCase().includes('record not found');
}

function isNetworkError(message) {
  return /ECONN|ETIMEDOUT|ENOTFOUND|timeout/i.test(String(message || ''));
}

function normalizeSkillText(value) {
  return String(value || '').toLowerCase().replace(/\.zip$/i, '').trim();
}

function getPanelSkillId(item) {
  return item?.id || item?.ID || item?.skillId || item?.skill_id || item?.recordId || item?.record_id || null;
}

function panelSkillMatches(item, { skillId, title, packageName }) {
  const wanted = [skillId, title, packageName, normalizeSkillText(packageName)]
    .filter(Boolean)
    .map(normalizeSkillText);
  const actual = [
    item.id,
    item.name,
    item.title,
    item.slug,
    item.skillId,
    item.packageName,
    item.fileName,
    item.filename,
    item.displayName,
  ]
    .filter(Boolean)
    .map(normalizeSkillText);
  return actual.some(v => wanted.includes(v));
}

async function resolvePanelSkillId({ skillId, title, packageName }) {
  const PAGE_SIZE = 100;
  const terms = [normalizeSkillText(packageName), skillId, title, packageName, '']
    .filter((v, i, arr) => v !== undefined && v !== null && arr.indexOf(v) === i);

  for (const info of terms) {
    let page = 1;
    let fetched = 0;
    while (page < 50) {
      const response = await panel.post('/api/v2/core/enterprise/skills-hub/search', {
        page, pageSize: PAGE_SIZE, info,
      });
      const biz = inspectPanelBiz(response);
      if (response.status < 200 || response.status >= 300 || !biz.ok) {
        throw new Error(biz.message || `1Panel search HTTP=${response.status} code=${biz.code}`);
      }
      const items = getPanelItems(response.data);
      const found = items.find(item => panelSkillMatches(item, { skillId, title, packageName }));
      const foundId = getPanelSkillId(found);
      if (foundId) return foundId;
      if (info && items.length === 1) {
        const onlyId = getPanelSkillId(items[0]);
        if (onlyId) return onlyId;
      }

      fetched += items.length;
      const payload = response.data && typeof response.data === 'object' ? response.data.data : response.data;
      const total = typeof payload?.total === 'number' ? payload.total : fetched;
      if (fetched >= total || items.length < PAGE_SIZE) break;
      page++;
    }
  }

  return null;
}

/**
 * 解析指定「版本」的 1Panel version id。
 * 1Panel 版本管理: 同一技能每个版本有独立 id, status 操作(approve/reject/publish)需按版本 id,
 * 不能拿 search 返回的最新技能 id 去操作旧版本(会报 only pending skills can be approved)。
 */
async function resolvePanelVersionId({ skillId, title, packageName, version }) {
  // 先拿最新技能 id(versions 接口用它查版本历史)
  const latestId = await resolvePanelSkillId({ skillId, title, packageName });
  if (!latestId) return null;

  try {
    const verRes = await panel.post('/api/v2/core/enterprise/skills-hub/versions', { id: latestId });
    const biz = inspectPanelBiz(verRes);
    if (verRes.status >= 200 && verRes.status < 300 && biz.ok) {
      const versions = getPanelItems(verRes.data) || [];
      const matched = versions.find(v => String(v.version) === String(version));
      const vid = matched ? getPanelSkillId(matched) : null;
      if (vid) return vid;
    }
  } catch (e) {
    console.warn('[resolvePanelVersionId] 查询版本历史失败:', e.message);
  }
  // 回退: 拿不到版本历史时用最新技能 id(保持旧行为)
  return latestId;
}

/**
 * 拿指定技能的最新发布版本(1Panel versions 里 isLatestPublished=true 的那条)。
 * 返回 { version, id }, 用于 skills 表 version + panel_skill_id 展示:
 * 审核旧版本时不应把 skills 的 version/panel_skill_id 覆盖成旧版本的值。
 *
 * 注意 isLatest ≠ isLatestPublished: isLatest 标记的是"全版本最新"(含 pending),
 * 存在待审新版本时会拿到 pending 版本的 id —— 它不是线上真实版本, 直接对它
 * publish 会被 1Panel 拒绝("only approved or disabled skills can be published")。
 * 所以优先取已发布版本; 版本记录缺 status/isLatestPublished 字段时才退回旧行为。
 */
async function getLatestPanelVersion({ skillId, title, packageName }) {
  const latestId = await resolvePanelSkillId({ skillId, title, packageName });
  if (!latestId) return null;
  try {
    const verRes = await panel.post('/api/v2/core/enterprise/skills-hub/versions', { id: latestId });
    const biz = inspectPanelBiz(verRes);
    if (verRes.status >= 200 && verRes.status < 300 && biz.ok) {
      const versions = getPanelItems(verRes.data) || [];
      const publishedList = versions.filter(v =>
        v && (v.isLatestPublished === true || v.isLatestPublished === 'true' || v.status === 'published'));
      let latest = publishedList.find(v => v.isLatestPublished === true || v.isLatestPublished === 'true') || publishedList[0];
      if (!latest) {
        // 兜底: 版本记录缺 status/isLatestPublished 字段时退回旧行为
        latest = versions.find(v => v.isLatest === true || v.isLatest === 'true') || versions[0];
      }
      if (!latest) return null;
      return {
        version: String(latest.version || ''),
        id: getPanelSkillId(latest) || latestId,
      };
    }
  } catch (e) {
    console.warn('[getLatestPanelVersion] 查询版本历史失败:', e.message);
  }
  return null;
}

/**
 * 上下架前按远端版本状态决定动作目标。
 * 背景: 1Panel 每个版本是独立记录(id 独立), 本地 skills.panel_skill_id 可能指向
 * pending 版本, 远端也可能已处于目标状态(同步误下架后再点上架)。盲目 publish/disable
 * 会撞 1Panel 状态机 400: publish 只接受 approved/disabled 的版本。
 * 返回:
 *   { action: 'noop', targetId }    远端已是目标状态(publish: 已有 published 版本;
 *                                   disable: 无任何 published 版本), 本地只需翻 is_active。
 *                                   targetId = 最新发布版本 id(对齐本地 panel_skill_id 用), 可为 null
 *   { action: 'operate', targetId } 需对该版本 id 执行状态操作:
 *                                   publish → 最新 approved 版本; disable → 最新 published 版本
 *   null                            远端版本状态查不到(网络/接口失败), 调用方回退旧行为
 * 抛错: publish 时远端所有版本都还是 pending(没有任何可上架版本)——这是必然失败的
 * 操作, 提前给出明确错误, 而不是等 1Panel 返回一句含糊的 400
 */
async function resolveToggleTarget({ skillId, title, packageName, panelSkillId, operate }) {
  let versions = [];
  try {
    const latestId = (await resolvePanelSkillId({ skillId, title, packageName })) || panelSkillId;
    if (!latestId) return null;
    const verRes = await panel.post('/api/v2/core/enterprise/skills-hub/versions', { id: latestId });
    const biz = inspectPanelBiz(verRes);
    if (verRes.status < 200 || verRes.status >= 300 || !biz.ok) return null;
    versions = getPanelItems(verRes.data) || [];
  } catch (e) {
    console.warn('[toggle-skill] 查询远端版本状态失败, 回退直接操作存量 id:', e.message);
    return null;
  }
  // versions 列表顺序无保证: 有 isLatestPublished 标记的以标记为准,
  // 否则按 createdAt 倒序取最新(防 publish/disable 打到旧版本)
  const tsOf = v => Date.parse(String((v && (v.createdAt || v.created_at)) || '')) || 0;
  const published = versions.filter(v => v && v.status === 'published');
  const latestOf = (list) =>
    list.find(v => v.isLatestPublished === true || v.isLatestPublished === 'true')
    || [...list].sort((a, b) => tsOf(b) - tsOf(a))[0];
  if (operate === 'publish') {
    if (published.length > 0) {
      return { action: 'noop', targetId: getPanelSkillId(latestOf(published)) };
    }
    const approved = versions.filter(v => v && v.status === 'approved').sort((a, b) => tsOf(b) - tsOf(a));
    if (approved.length > 0) {
      return { action: 'operate', targetId: getPanelSkillId(approved[0]) };
    }
    const err = new Error('1Panel 端该技能没有可上架的版本(所有版本均待审核), 请先完成版本审核');
    err.code = 'PANEL_SKILL_PUBLISH_FAILED';
    throw err;
  }
  // disable: 只下架最新发布版本(用户当前看到的那个)
  if (published.length > 0) {
    return { action: 'operate', targetId: getPanelSkillId(latestOf(published)) };
  }
  return { action: 'noop', targetId: null };
}

async function operatePanelSkillStatus(panelSkillId, operate, errorCode) {
  const response = await panel.post('/api/v2/core/enterprise/skills-hub/status', {
    id: panelSkillId,
    operate,
  });
  const biz = inspectPanelBiz(response);
  if (response.status < 200 || response.status >= 300 || !biz.ok) {
    const reason = biz.message || `HTTP ${response.status} code=${biz.code}`;
    const err = new Error(reason);
    err.code = errorCode;
    throw err;
  }
  return response.data;
}

function approvePanelSkill(panelSkillId) {
  return operatePanelSkillStatus(panelSkillId, 'approve', 'PANEL_SKILL_APPROVE_FAILED');
}

function rejectPanelSkill(panelSkillId) {
  return operatePanelSkillStatus(panelSkillId, 'reject', 'PANEL_SKILL_REJECT_FAILED');
}

function publishPanelSkill(panelSkillId) {
  return operatePanelSkillStatus(panelSkillId, 'publish', 'PANEL_SKILL_PUBLISH_FAILED');
}

function disablePanelSkill(panelSkillId) {
  return operatePanelSkillStatus(panelSkillId, 'disable', 'PANEL_SKILL_DISABLE_FAILED');
}

async function operatePanelSkillStatusWithResolve({ panelSkillId, operate, errorCode, skillRef, preferResolve = false }) {
  // 有 version 时解析到指定版本的 id(1Panel 版本管理); 否则解析到最新技能 id
  const resolveTargetId = () => skillRef?.version
    ? resolvePanelVersionId({ ...skillRef, version: skillRef.version })
    : resolvePanelSkillId(skillRef);

  let targetId = panelSkillId;
  if (preferResolve) {
    const resolvedId = await resolveTargetId();
    if (resolvedId) targetId = resolvedId;
  }

  try {
    return {
      panelSkillId: targetId,
      data: await operatePanelSkillStatus(targetId, operate, errorCode),
      resolved: targetId !== panelSkillId,
    };
  } catch (err) {
    if (!isPanelRecordNotFound(err)) throw err;
    const resolvedId = await resolveTargetId();
    if (!resolvedId) throw err;
    return {
      panelSkillId: resolvedId,
      data: await operatePanelSkillStatus(resolvedId, operate, errorCode),
      resolved: resolvedId !== panelSkillId,
    };
  }
}

async function deletePanelSkill(panelSkillId) {
  const response = await panel.post('/api/v2/core/enterprise/skills-hub/delete', { id: panelSkillId });
  const biz = inspectPanelBiz(response);
  if (response.status < 200 || response.status >= 300 || !biz.ok) {
    // 1Panel 若已不存在该技能(record not found), 视为删除成功, 不阻断删除流程
    if (biz.message && /not found|不存在|未找到/i.test(String(biz.message))) {
      return response.data;
    }
    const reason = biz.message || `HTTP ${response.status} code=${biz.code}`;
    const err = new Error(reason);
    err.code = 'PANEL_SKILL_DELETE_FAILED';
    throw err;
  }
  return response.data;
}

/**
 * 解 zip 包探测 type / runtime,审核时调用一次,结果落 skills 表
 * 失败时返回默认值 { type: 'prompt', runtime: null }——保持与旧 manifest 接口兜底语义一致
 * 不抛错,以免阻断审核主流程
 */
async function detectSkillType(filePath) {
  if (!filePath) return { type: 'prompt', runtime: null };
  try {
    const AdmZip = require('adm-zip');
    const fileBuffer = await storage.download(filePath);
    const zip = new AdmZip(fileBuffer);
    const entries = zip.getEntries().map(e => e.entryName);

    const hasPy = entries.some(e => e.endsWith('.py'));
    const hasNode = entries.some(e => e === 'package.json');
    const hasRequirements = entries.some(e => e === 'requirements.txt');

    if (hasRequirements || hasPy) return { type: 'script', runtime: 'python' };
    if (hasNode) return { type: 'script', runtime: 'node' };
    return { type: 'prompt', runtime: null };
  } catch (err) {
    console.warn('[approve] zip 类型探测失败,回退默认值:', err.message);
    return { type: 'prompt', runtime: null };
  }
}

// 注意：管理员登录已统一到 /api/auth/login
// 普通用户和管理员使用同一个登录接口
// 登录后根据返回的 role 字段判断权限

// 验证管理员 token 中间件

router.get('/api/admin/submissions', verifyUser, requirePermission('skill:review'), async (req, res) => {
  try {
    const result = await global.pool.query(`
      SELECT *
      FROM skill_submissions
      WHERE status = 'pending'
      ORDER BY submitted_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching submissions:', err);
    res.status(500).json({ error: '获取待审核列表失败' });
  }
});

// 提交新技能（待审核）

router.post('/api/admin/approve/:id', verifyUser, requirePermission('skill:review'), async (req, res) => {
  try {
    const { id } = req.params;
    const reviewer = 'admin'; // 简化处理，实际可以从 token 中获取

    // 获取待审核的技能
    const submission = await global.pool.query(
      'SELECT * FROM skill_submissions WHERE id = $1',
      [id]
    );

    if (submission.rowCount === 0) {
      return res.status(404).json({ error: '提交记录不存在' });
    }

    const skill = submission.rows[0];

    // 如果该提交已同步到 1Panel,先让 1Panel 后台审核通过,再发布上架。
    // 两步都成功后再写本地 approved/active,避免本地已上线但远端未发布。
    let panelApproveData = null;
    let panelPublishData = null;
    let effectivePanelSkillId = skill.panel_skill_id || null;
    if (skill.panel_skill_id) {
      try {
        const approved = await operatePanelSkillStatusWithResolve({
          panelSkillId: skill.panel_skill_id,
          operate: 'approve',
          errorCode: 'PANEL_SKILL_APPROVE_FAILED',
          skillRef: { skillId: skill.skill_id, title: skill.title, packageName: skill.package_name, version: skill.version },
          preferResolve: true,
        });
        panelApproveData = approved.data;
        effectivePanelSkillId = approved.panelSkillId;

        const published = await operatePanelSkillStatusWithResolve({
          panelSkillId: effectivePanelSkillId,
          operate: 'publish',
          errorCode: 'PANEL_SKILL_PUBLISH_FAILED',
          skillRef: { skillId: skill.skill_id, title: skill.title, packageName: skill.package_name, version: skill.version },
        });
        panelPublishData = published.data;
        effectivePanelSkillId = published.panelSkillId;
      } catch (e) {
        console.error('[approve] 1Panel 技能审核/发布失败:', e.message);
        return res.status(502).json({
          error: '1Panel 技能审核/发布失败',
          reason: e.message,
          code: e.code || 'PANEL_SKILL_APPROVE_FAILED',
        });
      }
    }

    // 审核时一次性探测 zip 类型并落表,后续 CLI manifest 请求直接读字段,无需再下载 zip
    const detected = await detectSkillType(skill.file_path);
    const panelApprovedStatus = skill.panel_skill_id ? 'published' : (skill.panel_status || null);

    // 展示版本 + panel_skill_id 都用 1Panel 最新发布版本(isLatest),
    // 避免审核旧版本时把 skills 的 version/panel_skill_id 覆盖成旧版本的值
    let displayVersion = skill.version;
    let displayPanelSkillId = effectivePanelSkillId;
    if (skill.panel_skill_id) {
      const latest = await getLatestPanelVersion({ skillId: skill.skill_id, title: skill.title, packageName: skill.package_name });
      if (latest) {
        displayVersion = latest.version;
        if (latest.id) displayPanelSkillId = latest.id;
      }
    }

    // ===== 绑定原有技能行做版本迭代, 而不是新建同名行 =====
    // 同一技能的已有行有两种形态:
    //   - 本地已上架: id/slug = 技能名(此前也是门户提交审批上架的)
    //   - 1Panel 同步来: id/slug = '1panel-<远端id>/<技能名>'(source='panel')
    // 旧行为 INSERT..ON CONFLICT (id) 只能命中第一种; 原技能是 panel 同步行时
    // 会新建一个同名本地行, 下轮 sync 的 dupDeactivation 又把原 panel 行当重复
    // 下架 —— 表现为"原技能被下架, 顶上来一个同名新技能"。
    // 这里先按技能名(含 1panel- 前缀形态)与本次远端记录 id 找原行, 命中就在原行上
    // 迭代版本(保住下载量/标签/版本历史/资源组授权), 都未命中才插入新行。
    // 排序: 本地行 > panel 行; 同为 panel 行时优先非本次版本 id 的(更早的原行,
    // 防极端并发下 sync 先插入的同 id 新行被误选)。
    const existingSkill = await global.pool.query(
      `SELECT id, source, slug, panel_skill_id
       FROM skills
       WHERE id = $1 OR slug = $1 OR slug = '1panel-' || $1 OR panel_skill_id = $2
       ORDER BY (source = 'local') DESC, (id = $1) DESC,
                (panel_skill_id = $2) ASC NULLS LAST, created_at ASC
       LIMIT 1`,
      [skill.skill_id, displayPanelSkillId || null]
    );

    let effectiveSkillId = skill.skill_id;
    if (existingSkill.rowCount > 0) {
      const orig = existingSkill.rows[0];
      effectiveSkillId = orig.id;
      // slug 仅在原行为 1panel- 前缀形态时纠正为技能名(转为门户本地托管,
      // 后续 sync 走 dup-skip 回写分支持续迭代版本); 其他形态不动, 防撞 slug 唯一约束
      const newSlug = orig.slug === `1panel-${skill.skill_id}` ? (skill.slug || skill.skill_id) : orig.slug;
      // install_url 按生效 slug 派生(panel 行去前缀后仍指向自己的下载地址)
      const newInstallUrl = `/api/skills/${newSlug}/download`;
      await global.pool.query(`
        UPDATE skills SET
          title = $2, slug = $3,
          description = COALESCE($4, description),
          avatar = COALESCE($5, avatar),
          avatar_color = COALESCE($6, avatar_color),
          version = $7, category = $8, author = $9,
          install_command = COALESCE($10, install_command),
          install_url = $11,
          file_path = $12, type = $13, runtime = $14,
          source = 'local',
          panel_skill_id = COALESCE($15, panel_skill_id),
          panel_status = COALESCE($16, panel_status),
          is_active = TRUE,
          updated_at = CURRENT_DATE
        WHERE id = $1
      `, [orig.id, skill.title, newSlug, skill.description,
          skill.avatar, skill.avatar_color, displayVersion, skill.category,
          skill.author, skill.install_command, newInstallUrl, skill.file_path,
          detected.type, detected.runtime, displayPanelSkillId || null, panelApprovedStatus]);

      // panel_skill_id 换 id 时搬移 resource_tags(对齐 syncSkillsFromPanel 的 dup-skip 分支):
      // 新 id 上可能已挂同标签(历史孪生 panel 行), 先删冲突再搬, 防撞主键
      if (orig.panel_skill_id && displayPanelSkillId && orig.panel_skill_id !== displayPanelSkillId) {
        await global.pool.query(`
          DELETE FROM resource_tags
          WHERE resource_type = 'skill' AND resource_id = $2
            AND tag_id IN (SELECT tag_id FROM resource_tags WHERE resource_type = 'skill' AND resource_id = $1)
        `, [orig.panel_skill_id, displayPanelSkillId]);
        await global.pool.query(`
          UPDATE resource_tags SET resource_id = $2
          WHERE resource_type = 'skill' AND resource_id = $1
        `, [orig.panel_skill_id, displayPanelSkillId]);
      }
    } else {
      // 无任何同身份行: 全新技能插入（使用 COALESCE 处理可能的 NULL 值）
      await global.pool.query(`
        INSERT INTO skills (
          id, title, slug, description, avatar, avatar_color,
          downloads, stars, version, category, tag, author,
          install_command, install_url, file_path, type, runtime,
          source, panel_skill_id, panel_status,
          created_at, updated_at, is_active
        ) VALUES (
          $1, $2, $3,
          COALESCE($4, ''),
          COALESCE($5, 'S'),
          COALESCE($6, 'av-teal'),
          0, 0,
          COALESCE($7, 'v1.0.0'),
          $8,
          NULL,
          $9,
          COALESCE($10, ''),
          COALESCE($11, ''),
          $12,
          $13, $14,
          'local', $15, $16,
          CURRENT_DATE, CURRENT_DATE, TRUE
        )
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          description = EXCLUDED.description,
          version = EXCLUDED.version,
          file_path = EXCLUDED.file_path,
          type = EXCLUDED.type,
          runtime = EXCLUDED.runtime,
          source = EXCLUDED.source,
          panel_skill_id = EXCLUDED.panel_skill_id,
          panel_status = EXCLUDED.panel_status,
          is_active = TRUE,
          updated_at = CURRENT_DATE
      `, [skill.skill_id, skill.title, skill.slug, skill.description,
          skill.avatar, skill.avatar_color, displayVersion, skill.category,
          skill.author, skill.install_command, skill.install_url, skill.file_path,
          detected.type, detected.runtime, displayPanelSkillId || null, panelApprovedStatus]);
    }

    // 更新提交记录状态
    await global.pool.query(`
      UPDATE skill_submissions
      SET status = 'approved', reviewed_by = $2, reviewed_at = CURRENT_TIMESTAMP,
          panel_status = COALESCE($3, panel_status),
          panel_raw_data = CASE
            WHEN $4::jsonb = '{}'::jsonb THEN panel_raw_data
            ELSE COALESCE(panel_raw_data, '{}'::jsonb) || $4::jsonb
          END,
          panel_skill_id = COALESCE($5, panel_skill_id)
      WHERE id = $1
    `, [id, reviewer, panelApprovedStatus, (panelApproveData || panelPublishData) ? { approve: panelApproveData, publish: panelPublishData } : {}, effectivePanelSkillId || null]);

    // 记录版本历史(挂在真实技能行上: 原行为 1panel 同步行转换而来时,
    // 其 id 是 '1panel-<远端id>' 而非技能名, skill_versions.skill_id 外键指向 skills.id)
    await global.pool.query(`
      INSERT INTO skill_versions (skill_id, version, file_path, description)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (skill_id, version) DO UPDATE SET
        file_path = EXCLUDED.file_path,
        description = EXCLUDED.description
    `, [effectiveSkillId, skill.version || 'v1.0.0', skill.file_path, skill.description || '']);

    res.json({ success: true, message: '审核通过，技能已上线' });
  } catch (err) {
    console.error('Error approving skill:', err);
    res.status(500).json({ error: '审核失败' });
  }
});

// 拒绝技能
router.post('/api/admin/reject/:id', verifyUser, requirePermission('skill:review'), async (req, res) => {
  try {
    const { id } = req.params;
    const { note } = req.body;
    const reviewer = 'admin';

    const submission = await global.pool.query(
      'SELECT skill_id, title, package_name, panel_skill_id, panel_status, version FROM skill_submissions WHERE id = $1',
      [id]
    );
    if (submission.rowCount === 0) {
      return res.status(404).json({ error: '提交记录不存在' });
    }

    const row = submission.rows[0];
    const panelSkillId = row.panel_skill_id;
    let effectivePanelSkillId = panelSkillId || null;
    let panelRejectData = null;
    if (panelSkillId) {
      try {
        const rejected = await operatePanelSkillStatusWithResolve({
          panelSkillId,
          operate: 'reject',
          errorCode: 'PANEL_SKILL_REJECT_FAILED',
          skillRef: { skillId: row.skill_id, title: row.title, packageName: row.package_name, version: row.version },
          preferResolve: true,
        });
        panelRejectData = rejected.data;
        effectivePanelSkillId = rejected.panelSkillId;
      } catch (e) {
        console.error('[reject] 1Panel 技能驳回失败:', e.message);
        return res.status(502).json({
          error: '1Panel 技能驳回失败',
          reason: e.message,
          code: e.code || 'PANEL_SKILL_REJECT_FAILED',
        });
      }
    }

    await global.pool.query(`
      UPDATE skill_submissions
      SET status = 'rejected', reviewed_by = $3, review_note = $2, reviewed_at = CURRENT_TIMESTAMP,
          panel_status = $4,
          panel_raw_data = COALESCE(panel_raw_data, '{}'::jsonb) || $5::jsonb,
          panel_skill_id = COALESCE($6, panel_skill_id)
      WHERE id = $1
    `, [id, note, reviewer, effectivePanelSkillId ? 'rejected' : (row.panel_status || null), panelRejectData ? { reject: panelRejectData } : {}, effectivePanelSkillId || null]);

    res.json({ success: true, message: '已拒绝' });
  } catch (err) {
    console.error('Error rejecting skill:', err);
    res.status(500).json({ error: '操作失败', reason: err.message });
  }
});

// 获取审核历史（分页 + 状态筛选 + 各状态计数）
router.get('/api/admin/submissions/all', verifyUser, requirePermission('skill:review'), async (req, res) => {
  try {
    const { status = 'all', page = '1', limit = '20' } = req.query;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 20));
    const offset = (pageNum - 1) * limitNum;

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (status && status !== 'all') {
      whereClause += ` AND s.status = $${paramIndex}`;
      params.push(status);
      paramIndex++;
    }

    // COUNT(*) OVER() 单次 SQL 完成计数 + 分页
    const query = `
      SELECT s.*,
        CASE
          WHEN s.status = 'approved' THEN '已通过'
          WHEN s.status = 'rejected' THEN '已拒绝'
          WHEN s.status = 'deleted' THEN '已删除'
          ELSE '待审核'
        END as status_text,
        COUNT(*) OVER() AS _total
      FROM skill_submissions s
      ${whereClause}
      ORDER BY s.submitted_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    params.push(limitNum, offset);

    const result = await global.pool.query(query, params);
    const total = result.rows.length > 0 ? parseInt(result.rows[0]._total) : 0;
    const data = result.rows.map(({ _total, ...row }) => row);

    // 各状态计数(供前端 tab 徽标/统计), 独立于分页
    const countsResult = await global.pool.query(
      `SELECT status, COUNT(*)::int AS cnt FROM skill_submissions GROUP BY status`
    );
    const counts = { pending: 0, approved: 0, rejected: 0 };
    for (const r of countsResult.rows) {
      if (r.status in counts) counts[r.status] = r.cnt;
    }

    res.json({
      data,
      counts,
      pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) },
    });
  } catch (err) {
    console.error('Error fetching submission history:', err);
    res.status(500).json({ error: '获取审核历史失败' });
  }
});

// ============ API 路由 ============

// 健康检查

router.get('/api/admin/skills', verifyUser, requirePermission('skill:review'), async (req, res) => {
  try {
    const { status = 'all', page = '1', limit = '20', search = '', category = 'all' } = req.query;

    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 20));
    const offset = (pageNum - 1) * limitNum;

    // 构建 WHERE 条件
    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (status === 'active') {
      whereClause += ' AND is_active = TRUE';
    } else if (status === 'inactive') {
      whereClause += ' AND is_active = FALSE';
    }

    if (category && category !== 'all') {
      whereClause += ` AND category = $${paramIndex}`;
      params.push(category);
      paramIndex++;
    }

    if (search) {
      whereClause += ` AND (title ILIKE $${paramIndex} OR id ILIKE $${paramIndex} OR author ILIKE $${paramIndex})`;
      params.push(`%${escapeLike(search)}%`);
      paramIndex++;
    }

    // 用 COUNT(*) OVER() 合并计数和分页，单次 SQL 完成
    const query = `
      SELECT
        id, title, slug, description, avatar, avatar_color,
        downloads, stars, version, category, tag, author,
        install_command as "installCommand",
        install_url as "installUrl",
        created_at as "createdAt",
        updated_at as "updatedAt",
        is_active,
        COUNT(*) OVER() AS _total
      FROM skills
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    params.push(limitNum, offset);

    const result = await global.pool.query(query, params);
    const total = result.rows.length > 0 ? parseInt(result.rows[0]._total) : 0;
    const data = result.rows.map(({ _total, ...row }) => row);

    // 上架/下架计数: 忽略 status 筛选(这两个数字跨状态), 但跟随 category/search
    const statsWhere = ['1=1'];
    const statsParams = [];
    let sp = 1;
    if (category && category !== 'all') {
      statsWhere.push(`category = $${sp}`); statsParams.push(category); sp++;
    }
    if (search) {
      statsWhere.push(`(title ILIKE $${sp} OR id ILIKE $${sp} OR author ILIKE $${sp})`);
      statsParams.push(`%${escapeLike(search)}%`); sp++;
    }
    const statsResult = await global.pool.query(
      `SELECT COUNT(*) FILTER (WHERE is_active = TRUE)::int AS active, COUNT(*) FILTER (WHERE is_active = FALSE)::int AS inactive FROM skills WHERE ${statsWhere.join(' AND ')}`,
      statsParams
    );
    const stats = statsResult.rows[0] || { active: 0, inactive: 0 };

    res.json({
      data,
      stats,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
        hasMore: pageNum * limitNum < total
      }
    });
  } catch (err) {
    console.error('Error fetching admin skills:', err);
    res.status(500).json({ error: '获取技能列表失败' });
  }
});

// 更新技能信息
router.put('/api/admin/skills/:id', verifyUser, requirePermission('skill:edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      category,
      install_command,
      install_url,
      version,
      // 支持前端驼峰命名
      installCommand,
      installUrl,
    } = req.body;

    // 兼容前端驼峰命名
    const cmd = install_command || installCommand;
    const url = install_url || installUrl;

    const result = await global.pool.query(`
      UPDATE skills
      SET
        title = $2,
        description = $3,
        category = $4,
        install_command = $5,
        install_url = $6,
        version = $7,
        updated_at = CURRENT_DATE
      WHERE id = $1
      RETURNING *
    `, [id, title, description, category, cmd, url, version]);

    if (result.rowCount === 0) {
      return res.status(404).json({ error: '技能不存在' });
    }

    res.json({ success: true, skill: result.rows[0] });
  } catch (err) {
    console.error('Error updating skill:', err);
    res.status(500).json({ error: '更新失败' });
  }
});

// 下架/上架技能
router.post('/api/admin/skills/:id/toggle', verifyUser, requirePermission('skill:publish'), async (req, res) => {
  try {
    const { id } = req.params;

    const current = await global.pool.query(
      'SELECT id, title, is_active, panel_skill_id FROM skills WHERE id = $1',
      [id]
    );

    if (current.rowCount === 0) {
      return res.status(404).json({ error: '技能不存在' });
    }

    const skill = current.rows[0];
    const nextActive = !skill.is_active;
    const operate = nextActive ? 'publish' : 'disable';
    let effectivePanelSkillId = skill.panel_skill_id || null;
    let effectivePanelStatus = null;

    if (skill.panel_skill_id) {
      // 先按远端版本状态决定动作: 盲目 publish 会撞 1Panel 状态机
      // ("only approved or disabled skills can be published") —— 本地存的是
      // pending 版本 id 或远端已是 published 时都会失败。
      let target;
      try {
        target = await resolveToggleTarget({
          skillId: skill.id,
          title: skill.title,
          packageName: skill.title,
          panelSkillId: skill.panel_skill_id,
          operate,
        });
      } catch (e) {
        console.error(`[toggle-skill] 1Panel 技能${nextActive ? '上架' : '下架'}失败:`, e.message);
        return res.status(502).json({
          error: `1Panel 技能${nextActive ? '上架' : '下架'}失败`,
          reason: e.message,
          code: e.code || (nextActive ? 'PANEL_SKILL_PUBLISH_FAILED' : 'PANEL_SKILL_DISABLE_FAILED'),
        });
      }

      if (target && target.action === 'noop') {
        // 远端已是目标状态(典型: 同步误下架后技能在 1Panel 端仍是 published), 本地只需翻回 is_active;
        // 顺带把 panel_skill_id 对齐到远端真实版本 id, panel_status 写远端真实状态
        if (target.targetId) effectivePanelSkillId = target.targetId;
        effectivePanelStatus = nextActive ? 'published' : null;
      } else {
        const targetId = target ? target.targetId : skill.panel_skill_id;
        try {
          const operated = await operatePanelSkillStatus(targetId, operate,
            nextActive ? 'PANEL_SKILL_PUBLISH_FAILED' : 'PANEL_SKILL_DISABLE_FAILED');
          effectivePanelSkillId = targetId;
          effectivePanelStatus = nextActive ? 'published' : 'disabled';
          console.log(`[toggle-skill] 1Panel 技能状态操作成功: id=${targetId} operate=${operate}`, operated && operated.code !== undefined ? `code=${operated.code}` : '');
        } catch (e) {
          console.error(`[toggle-skill] 1Panel 技能${nextActive ? '上架' : '下架'}失败:`, e.message);
          return res.status(502).json({
            error: `1Panel 技能${nextActive ? '上架' : '下架'}失败`,
            reason: e.message,
            code: e.code || (nextActive ? 'PANEL_SKILL_PUBLISH_FAILED' : 'PANEL_SKILL_DISABLE_FAILED'),
          });
        }
      }
    }

    const result = await global.pool.query(`
      UPDATE skills
      SET is_active = $2,
          panel_status = COALESCE($3, panel_status),
          panel_skill_id = COALESCE($4, panel_skill_id),
          updated_at = CURRENT_DATE
      WHERE id = $1
      RETURNING id, is_active
    `, [id, nextActive, effectivePanelStatus, effectivePanelSkillId]);

    const status = result.rows[0].is_active ? '上架' : '下架';
    res.json({ success: true, message: `技能已${status}`, is_active: result.rows[0].is_active });
  } catch (err) {
    console.error('Error toggling skill:', err);
    res.status(500).json({ error: '操作失败' });
  }
});

// 删除技能
router.delete('/api/admin/skills/:id', verifyUser, requirePermission('skill:delete'), async (req, res) => {
  try {
    const { id } = req.params;

    // 先查询技能信息，获取文件路径和 1Panel 远端 id
    const result = await global.pool.query('SELECT file_path, panel_skill_id FROM skills WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: '技能不存在' });
    }

    const skill = result.rows[0];

    // 有远端关联时先删 1Panel,成功后再删本地,避免本地没了但 1Panel 仍残留
    if (skill.panel_skill_id) {
      try {
        await deletePanelSkill(skill.panel_skill_id);
      } catch (e) {
        console.error('[delete-skill] 1Panel 技能删除失败:', e.message);
        return res.status(502).json({
          error: '1Panel 技能删除失败',
          reason: e.message,
          code: e.code || 'PANEL_SKILL_DELETE_FAILED',
        });
      }
    }

    if (skill.file_path) {
      // 删除存储文件（本地或 COS）
      await storage.delete(skill.file_path);
    }

    await global.pool.query(`
      UPDATE skill_submissions
      SET status = 'deleted',
          reviewed_at = CURRENT_TIMESTAMP,
          review_note = COALESCE(NULLIF(review_note, ''), '管理员已删除该技能')
      WHERE skill_id = $1
        AND status = 'approved'
    `, [id]);

    // 清理标签关联(通用表无 FK 级联到 skills,手动清理防孤儿行)
    if (skill.panel_skill_id) {
      await global.pool.query("DELETE FROM resource_tags WHERE resource_type = 'skill' AND resource_id = $1", [skill.panel_skill_id]);
    }
    await global.pool.query('DELETE FROM skills WHERE id = $1', [id]);

    res.json({ success: true, message: '技能已删除' });
  } catch (err) {
    console.error('Error deleting skill:', err);
    res.status(500).json({ error: '删除失败' });
  }
});

// ============ 系统配置 API ============

// 获取存储配置
router.get('/api/admin/config', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    res.json(storage.getConfig());
  } catch (err) {
    console.error('Error fetching config:', err);
    res.status(500).json({ error: '获取配置失败' });
  }
});

// 保存存储配置
router.post('/api/admin/config', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const { storageType, cosSecretId, cosSecretKey, cosBucket, cosRegion, localPath } = req.body;

    const configs = [
      ['storage_type', storageType || 'local'],
      ['cos_secret_id', cosSecretId || ''],
      ['cos_secret_key', cosSecretKey || ''],
      ['cos_bucket', cosBucket || ''],
      ['cos_region', cosRegion || 'ap-guangzhou'],
      ['local_path', localPath || ''],
    ];

    for (const [key, value] of configs) {
      await global.pool.query(`
        INSERT INTO system_config (key, value, updated_at)
        VALUES ($1, $2, CURRENT_TIMESTAMP)
        ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP
      `, [key, value]);
    }

    // 热重载存储配置
    await storage.reload(global.pool);

    res.json({ success: true, message: '配置已保存', config: storage.getConfig() });
  } catch (err) {
    console.error('Error saving config:', err);
    res.status(500).json({ error: '保存配置失败' });
  }
});

// 测试 COS 连接
router.post('/api/admin/config/test-cos', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const { cosSecretId, cosSecretKey, cosBucket, cosRegion } = req.body;

    if (!cosSecretId || !cosSecretKey || !cosBucket || !cosRegion) {
      return res.status(400).json({ success: false, error: '请填写完整的 COS 配置' });
    }

    // 如果 secretKey 是掩码值（****开头），使用后端存储的真实值
    let realSecretKey = cosSecretKey;
    if (cosSecretKey.startsWith('****')) {
      const rawConfig = storage.getRawConfig();
      realSecretKey = rawConfig.cosSecretKey;
    }

    const COS = require('cos-nodejs-sdk-v5');
    const client = new COS({ SecretId: cosSecretId, SecretKey: realSecretKey });

    // 尝试 headBucket 验证连接和权限
    await new Promise((resolve, reject) => {
      client.headBucket(
        { Bucket: cosBucket, Region: cosRegion },
        (err) => (err ? reject(err) : resolve())
      );
    });

    res.json({ success: true, message: 'COS 连接成功' });
  } catch (err) {
    const msg = err.statusCode === 403 ? '密钥无权限' :
                err.statusCode === 404 ? 'Bucket 不存在' :
                err.message || '连接失败';
    res.json({ success: false, error: msg });
  }
});

// ============ 1Panel 网关配置 API ============

// 获取 1Panel 配置(含同步开关、间隔、最近一次同步时间)
router.get('/api/admin/panel-config', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const [cfgRes, syncRes, panelRoles] = await Promise.all([
      global.pool.query("SELECT key, value FROM system_config WHERE key LIKE 'panel_%' OR key = 'site_skillctl_doc_url'"),
      global.pool.query(`
        SELECT sync_type, created_at, status, message, total_count, success_count
        FROM portal_sync_log
        WHERE sync_type IN ('models', 'skills', 'mcps', 'groups')
        ORDER BY created_at DESC
        LIMIT 40
      `),
      // 优先实时查询 1Panel，失败时从本地缓存读取
      (async () => {
        try {
          return await getPanelRoles();
        } catch {
          const cached = await global.pool.query(
            "SELECT value FROM system_config WHERE key = 'panel_roles_cache'"
          );
          if (cached.rowCount > 0) {
            try { return JSON.parse(cached.rows[0].value); } catch { return []; }
          }
          return [];
        }
      })(),
    ]);

    const map = {};
    for (const row of cfgRes.rows) map[row.key] = row.value;
    const panelCfg = panelApi.getConfig();

    // 取每个 sync_type 的最近一条
    const lastSync = {};
    for (const row of syncRes.rows) {
      if (!lastSync[row.sync_type]) lastSync[row.sync_type] = row;
    }

    res.json({
      baseUrl: map.panel_base_url || panelCfg.baseUrl,
      apiKey: panelCfg.apiKey, // 已脱敏
      apiKeyConfigured: panelCfg.apiKeyConfigured,
      timeout: parseInt(map.panel_api_timeout || panelCfg.timeout, 10),
      syncEnabled: map.panel_sync_enabled !== 'false',
      syncIntervalMinutes: parseInt(map.panel_sync_interval_minutes || '10', 10),
      panelUserRoleId: parseInt(map.panel_user_role_id || '4', 10),
      skillctlDocUrl: map.site_skillctl_doc_url || '',
      panelRoles,
      lastSync,
    });
  } catch (err) {
    console.error('Error fetching panel config:', err);
    res.status(500).json({ error: '获取 1Panel 配置失败' });
  }
});

// ─── 模型管理扩展（广场字段编辑）──────────────────────────────

// 管理员查看模型列表（含广场字段 + 标签，不分页全量）
router.get('/api/admin/models', verifyUser, requirePermission('model:view'), async (req, res) => {
  try {
    const r = await global.pool.query(`
      SELECT id, group_name, model_name, provider, model_type, is_active,
             api_model_name, display_name, description, context_window, max_output_tokens,
             cache_enabled, multimodal, tool_calling, image_input, sort_order, is_public, invocation_formats
      FROM portal_models
      WHERE is_active = TRUE
      ORDER BY sort_order, group_name, model_name
    `);
    // 批量拉标签
    const ids = r.rows.map(m => m.id);
    let tagMap = {};
    if (ids.length) {
      const t = await global.pool.query(`
        SELECT rt.resource_id AS model_id, t.id, t.name, t.color
        FROM resource_tags rt
        JOIN tags t ON t.id = rt.tag_id AND t.is_active = TRUE
        WHERE rt.resource_type = 'model' AND rt.resource_id = ANY($1)
        ORDER BY t.sort_order, t.name
      `, [ids]);
      for (const row of t.rows) (tagMap[row.model_id] ??= []).push({ id: row.id, name: row.name, color: row.color });
    }
    for (const m of r.rows) m.tags = tagMap[m.id] || [];
    res.json({ data: r.rows });
  } catch (e) {
    console.error('[admin] GET models error:', e);
    res.status(500).json({ error: '获取模型列表失败', reason: e.message });
  }
});

// 管理员编辑模型广场字段
router.patch('/api/admin/models/:id', verifyUser, requirePermission('model:edit'), async (req, res) => {
  try {
    const { id } = req.params;
    const ALLOWED = ['api_model_name', 'display_name', 'description', 'context_window', 'max_output_tokens', 'cache_enabled', 'multimodal', 'tool_calling', 'image_input', 'sort_order', 'is_public', 'invocation_formats'];
    const sets = [], vals = [];
    let idx = 1;
    for (const k of ALLOWED) {
      if (req.body[k] !== undefined) {
        sets.push(`${k} = $${idx++}`);
        vals.push(k === 'invocation_formats' ? JSON.stringify(req.body[k]) : req.body[k]);
      }
    }
    if (!sets.length) return res.status(400).json({ error: '无有效字段' });
    sets.push(`updated_at = CURRENT_TIMESTAMP`);
    vals.push(id);
    const r = await global.pool.query(`UPDATE portal_models SET ${sets.join(', ')} WHERE id = $${idx} RETURNING id, model_name`, vals);
    if (!r.rowCount) return res.status(404).json({ error: '模型不存在' });
    res.json({ ok: true, data: r.rows[0] });
  } catch (e) {
    console.error('[admin] PATCH model error:', e);
    res.status(500).json({ error: '更新模型失败', reason: e.message });
  }
});

// 获取「调用示例」配置(管理员视图,允许编辑)
router.get('/api/admin/model-example', verifyUser, requirePermission('system:config'), async (req, res) => {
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
    console.error('Error fetching model example config:', err);
    res.status(500).json({ error: '获取调用示例配置失败' });
  }
});

// 保存「调用示例」配置
router.post('/api/admin/model-example', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const { endpoint, template } = req.body;
    // 简单校验:endpoint 非空且像 URL,template 非空
    if (typeof endpoint !== 'string' || !endpoint.trim()) {
      return res.status(400).json({ error: '调用地址不能为空' });
    }
    if (!/^https?:\/\//i.test(endpoint.trim())) {
      return res.status(400).json({ error: '调用地址需以 http:// 或 https:// 开头' });
    }
    if (typeof template !== 'string' || !template.trim()) {
      return res.status(400).json({ error: '示例模板不能为空' });
    }

    const configs = [
      ['model_example_endpoint', endpoint.trim()],
      ['model_example_template', template],
    ];
    for (const [key, value] of configs) {
      await global.pool.query(`
        INSERT INTO system_config (key, value, updated_at)
        VALUES ($1, $2, CURRENT_TIMESTAMP)
        ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP
      `, [key, value]);
    }
    res.json({ success: true, message: '调用示例配置已保存' });
  } catch (err) {
    console.error('Error saving model example config:', err);
    res.status(500).json({ error: '保存调用示例配置失败' });
  }
});

// ─── 调用方式管理 ───────────────────────────────────

router.get('/api/admin/invocation-formats', verifyUser, requirePermission('invocation_format:view'), async (req, res) => {
  try {
    const r = await global.pool.query(
      'SELECT id, name, method, endpoint, sort_order, is_active, created_at, updated_at FROM invocation_formats ORDER BY sort_order, id'
    );
    res.json({ data: r.rows });
  } catch (e) {
    res.status(500).json({ error: '获取调用方式失败', reason: e.message });
  }
});

router.post('/api/admin/invocation-formats', verifyUser, requirePermission('invocation_format:create'), async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const method = String(req.body.method || 'POST').trim().toUpperCase();
    const endpoint = String(req.body.endpoint || '').trim();
    const sort_order = Number.isFinite(Number(req.body.sort_order)) ? Number(req.body.sort_order) : 0;
    if (!name) return res.status(400).json({ error: '名称不能为空' });
    if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) return res.status(400).json({ error: 'HTTP 方法无效' });
    // 重名检查（UNIQUE 约束兜底，这里提前给友好提示）
    const dup = await global.pool.query('SELECT id FROM invocation_formats WHERE name = $1', [name]);
    if (dup.rowCount) return res.status(409).json({ error: '名称已存在' });
    const r = await global.pool.query(
      'INSERT INTO invocation_formats (name, method, endpoint, sort_order) VALUES ($1, $2, $3, $4) RETURNING *',
      [name, method, endpoint, sort_order]
    );
    res.status(201).json({ data: r.rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: '名称已存在' });
    res.status(500).json({ error: '创建失败', reason: e.message });
  }
});

router.patch('/api/admin/invocation-formats/:id', verifyUser, requirePermission('invocation_format:edit'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    // 改名时检查重名
    if (req.body.name !== undefined) {
      const newName = String(req.body.name).trim();
      if (!newName) return res.status(400).json({ error: '名称不能为空' });
      const dup = await global.pool.query('SELECT id FROM invocation_formats WHERE name = $1 AND id != $2', [newName, id]);
      if (dup.rowCount) return res.status(409).json({ error: '名称已存在' });
    }
    const sets = [], vals = [];
    let idx = 1;
    if (req.body.name !== undefined) { sets.push(`name = $${idx++}`); vals.push(String(req.body.name).trim()); }
    if (req.body.method !== undefined) {
      const m = String(req.body.method).trim().toUpperCase();
      if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(m)) return res.status(400).json({ error: 'HTTP 方法无效' });
      sets.push(`method = $${idx++}`); vals.push(m);
    }
    if (req.body.endpoint !== undefined) { sets.push(`endpoint = $${idx++}`); vals.push(String(req.body.endpoint).trim()); }
    if (req.body.sort_order !== undefined) { sets.push(`sort_order = $${idx++}`); vals.push(Number(req.body.sort_order) || 0); }
    if (req.body.is_active !== undefined) { sets.push(`is_active = $${idx++}`); vals.push(!!req.body.is_active); }
    if (!sets.length) return res.status(400).json({ error: '无有效字段' });
    sets.push('updated_at = CURRENT_TIMESTAMP');
    vals.push(id);
    const r = await global.pool.query(`UPDATE invocation_formats SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`, vals);
    if (!r.rowCount) return res.status(404).json({ error: '调用方式不存在' });
    res.json({ data: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: '更新失败', reason: e.message });
  }
});

router.delete('/api/admin/invocation-formats/:id', verifyUser, requirePermission('invocation_format:delete'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const r = await global.pool.query('DELETE FROM invocation_formats WHERE id = $1 RETURNING id', [id]);
    if (!r.rowCount) return res.status(404).json({ error: '调用方式不存在' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: '删除失败', reason: e.message });
  }
});

// ─── 1Panel 配置 ───────────────────────────────────

// 保存 1Panel 配置
router.post('/api/admin/panel-config', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const {
      baseUrl, apiKey, timeout,
      syncEnabled, syncIntervalMinutes, panelUserRoleId,
      skillctlDocUrl,
    } = req.body;

    const configs = [['panel_base_url', baseUrl || '']];

    // apiKey 是 **** 掩码 → 不更新(保留旧值);否则覆盖
    if (apiKey && !apiKey.startsWith('****')) {
      configs.push(['panel_api_key', apiKey]);
    }
    if (timeout !== undefined && timeout !== null) {
      const t = parseInt(timeout, 10);
      if (!Number.isNaN(t) && t > 0) configs.push(['panel_api_timeout', String(t)]);
    }
    if (typeof syncEnabled === 'boolean') {
      configs.push(['panel_sync_enabled', syncEnabled ? 'true' : 'false']);
    }
    if (syncIntervalMinutes !== undefined && syncIntervalMinutes !== null) {
      const m = parseInt(syncIntervalMinutes, 10);
      if (!Number.isNaN(m) && m > 0) configs.push(['panel_sync_interval_minutes', String(m)]);
    }
    if (panelUserRoleId !== undefined && panelUserRoleId !== null) {
      const r = parseInt(panelUserRoleId, 10);
      if (!Number.isNaN(r) && r > 0) configs.push(['panel_user_role_id', String(r)]);
    }
    if (skillctlDocUrl !== undefined && skillctlDocUrl !== null) {
      configs.push(['site_skillctl_doc_url', String(skillctlDocUrl).trim()]);
    }

    for (const [key, value] of configs) {
      await global.pool.query(`
        INSERT INTO system_config (key, value, updated_at)
        VALUES ($1, $2, CURRENT_TIMESTAMP)
        ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP
      `, [key, value]);
    }

    // 热重载 1Panel API 客户端配置(会触发调度器重启)
    await panelApi.reload(global.pool);

    res.json({ success: true, message: '1Panel 配置已保存' });
  } catch (err) {
    console.error('Error saving panel config:', err);
    res.status(500).json({ error: '保存 1Panel 配置失败' });
  }
});

// 测试 1Panel 连接(用传入的配置临时测试,不持久化)
router.post('/api/admin/panel-config/test', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const { baseUrl, apiKey, timeout } = req.body;
    if (!baseUrl) {
      return res.json({ success: false, error: '请填写 1Panel 网关地址' });
    }

    // 掩码 apiKey 时用 DB 里的真实值
    let realKey = apiKey;
    if (!realKey || realKey.startsWith('****')) {
      const raw = panelApi.getRawConfig();
      realKey = raw.apiKey;
    }
    if (!realKey) {
      return res.json({ success: false, error: '请填写 API Key' });
    }

    // 用 panel.post 但临时覆盖 baseUrl/apiKey
    const response = await panel.post(
      '/api/v2/core/enterprise/ai-proxy/backends/search',
      { page: 1, pageSize: 10, info: '' },
      { baseUrl, apiKey: realKey, timeout: timeout || 10000 }
    );
    if (response.status >= 200 && response.status < 300) {
      const items = getPanelItems(response.data);
      res.json({ success: true, message: `连接成功,发现 ${items.length} 个 AI 网关` });
    } else {
      res.json({ success: false, error: `HTTP ${response.status}` });
    }
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// 立即同步(手动触发,不等定时器)
router.post('/api/admin/panel-config/sync-now', verifyUser, requirePermission('system:config'), async (req, res) => {
  const startTime = Date.now();
  console.log('[admin] 管理员触发手动同步,userId=', req.user?.id, '|', new Date().toISOString());
  try {
    // 并发跑模型 + 技能 + MCP + 用户组/模型组 + 用户 + 角色同步,失败不互相影响
    // 用户同步也纳入:gateway 模式下从独立网关拉用户+Key;1Panel 模式下从 1Panel 拉
    const [modelsResult, skillsResult, mcpsResult, groupsResult, usersResult, rolesResult] = await Promise.allSettled([
      syncModels(),   // V2: 按 gateway_provider 分支(1panel → 1Panel 链路; ai-gateway → 独立网关)
      syncSkillsFromPanel(),
      syncMcpsFromPanel(),
      syncGroups(),   // V2: 组域同步同样按 provider 分支(1panel → syncPanelGroups; ai-gateway → 网关组缓存+归属回填)
      doSyncUsers(),  // V2: 按 gateway_provider 分支(1panel → 原 V1 链路; ai-gateway → syncGatewayUsers)
      // 同步角色列表并缓存到本地（方便管理后台加载最新数据）
      (async () => {
        const roles = await getPanelRoles();
        const cacheKey = 'panel_roles_cache';
        if (roles.length > 0) {
          await global.pool.query(`
            INSERT INTO system_config (key, value, updated_at)
            VALUES ($1, $2, CURRENT_TIMESTAMP)
            ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP
          `, [cacheKey, JSON.stringify(roles)]);
          return { ok: true, count: roles.length };
        }
        return { ok: false, error: '角色列表为空' };
      })(),
    ]);

    const summary = {
      models: modelsResult.status === 'fulfilled'
        ? { ...modelsResult.value, ok: true }
        : { ok: false, error: modelsResult.reason?.message },
      skills: skillsResult.status === 'fulfilled'
        ? { ...skillsResult.value, ok: true }
        : { ok: false, error: skillsResult.reason?.message },
      mcps: mcpsResult.status === 'fulfilled'
        ? { ...mcpsResult.value, ok: true }
        : { ok: false, error: mcpsResult.reason?.message },
      groups: groupsResult.status === 'fulfilled'
        ? { ...groupsResult.value, ok: true }
        : { ok: false, error: groupsResult.reason?.message },
      users: usersResult.status === 'fulfilled'
        ? { ...usersResult.value, ok: true }
        : { ok: false, error: usersResult.reason?.message },
      roles: rolesResult.status === 'fulfilled'
        ? rolesResult.value
        : { ok: false, error: rolesResult.reason?.message },
    };

    // 同步后补充各表当前活跃记录数(供前端展示「同步 X / 当前 Y」)
    try {
      const [mCount, sCount, cCount] = await Promise.all([
        global.pool.query('SELECT count(*) c FROM portal_models WHERE is_active = TRUE'),
        global.pool.query("SELECT count(*) c FROM skills WHERE source = 'panel' AND is_active = TRUE"),
        global.pool.query('SELECT count(*) c FROM portal_mcps WHERE is_active = TRUE'),
      ]);
      if (summary.models.ok) summary.models.activeCount = parseInt(mCount.rows[0].c);
      if (summary.skills.ok) summary.skills.activeCount = parseInt(sCount.rows[0].c);
      if (summary.mcps.ok) summary.mcps.activeCount = parseInt(cCount.rows[0].c);
    } catch { /* 计数查询失败不影响同步结果 */ }

    // 打印汇总日志，方便运维一眼看出哪个子任务失败
    console.log('[admin] sync-now 结果:', JSON.stringify(summary), `| 耗时 ${Date.now() - startTime}ms`);

    // 默认资源组: 同步后把新增资源(model/skill/mcp)自动追加到默认组 items(只增不删,幂等)
    try {
      const { syncDefaultGroupItems } = require('../lib/default-group');
      const dg = await syncDefaultGroupItems(global.pool);
      summary.defaultGroup = { ok: true, added: dg.added, total: dg.total };
    } catch (e) {
      summary.defaultGroup = { ok: false, error: e.message };
    }

    res.json({
      success: true,
      elapsedMs: Date.now() - startTime,
      ...summary,
    });
  } catch (err) {
    console.error('Error sync-now:', err);
    res.status(500).json({ error: '同步失败: ' + err.message });
  }
});

// ============ 数据统计 API ============

// 获取管理后台统计数据
router.get('/api/admin/stats', verifyUser, requirePermission('user:view'), async (req, res) => {
  try {
    // 5 个查询互相独立，并发执行可显著降低 P99
    const [
      skillsStats,
      submissionStats,
      recentSkills,
      categoryStats,
      topAuthors,
    ] = await Promise.all([
      global.pool.query(`
        SELECT
          COUNT(*) as total,
          COUNT(CASE WHEN is_active THEN 1 END) as active,
          COUNT(CASE WHEN NOT is_active THEN 1 END) as inactive,
          SUM(downloads) as total_downloads
        FROM skills
      `),
      global.pool.query(`
        SELECT
          COUNT(*) as total,
          COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending,
          COUNT(CASE WHEN status = 'approved' THEN 1 END) as approved,
          COUNT(CASE WHEN status = 'rejected' THEN 1 END) as rejected
        FROM skill_submissions
      `),
      global.pool.query(`
        SELECT DATE(created_at) as date, COUNT(*) as count
        FROM skills
        WHERE created_at >= CURRENT_DATE - INTERVAL '7 days'
        GROUP BY DATE(created_at)
        ORDER BY date
      `),
      global.pool.query(`
        SELECT category, COUNT(*) as count
        FROM skills
        WHERE is_active = TRUE
        GROUP BY category
        ORDER BY count DESC
      `),
      global.pool.query(`
        SELECT author, COUNT(*) as skill_count
        FROM skills
        WHERE is_active = TRUE
        GROUP BY author
        ORDER BY skill_count DESC
        LIMIT 10
      `),
    ]);

    res.json({
      skills: skillsStats.rows[0],
      submissions: submissionStats.rows[0],
      recent: recentSkills.rows,
      categories: categoryStats.rows,
      topAuthors: topAuthors.rows,
    });
  } catch (err) {
    console.error('Error fetching admin stats:', err);
    res.status(500).json({ error: '获取统计数据失败' });
  }
});



function isRemoteRecordNotFound(message) {
  const msg = String(message || '').toLowerCase();
  return msg.includes('record not found')
      || msg.includes('记录未能')
      || msg.includes('不存在')
      || msg.includes('not found');
}

// 从 1Panel user 对象提取中文名：description 格式为 "通过AI网关创建：张三"
function extractDisplayName(pu) {
  const desc = String(pu.description || '').trim();
  const prefix = '通过AI网关创建：';
  if (desc.startsWith(prefix)) return desc.slice(prefix.length).trim();
  if (desc.length > 0) return desc;
  return null;
}
router.get('/api/admin/portal-users/map', verifyUser, requirePermission('user:view'), async (req, res) => {
  try {
    const result = await global.pool.query(
      `SELECT id, panel_user_id, COALESCE(NULLIF(display_name, ''), name) AS display_name
       FROM portal_users
       WHERE status = 'active'
       ORDER BY id`
    );
    const map = {};
    for (const row of result.rows) {
      map[row.id] = row.display_name;
      if (row.panel_user_id) map[`panel_${row.panel_user_id}`] = row.display_name;
    }
    res.json(map);
  } catch (err) {
    console.error('获取用户中文名映射失败:', err);
    res.status(500).json({ error: '获取用户中文名映射失败' });
  }
});

// ============ V2 网关模式：数据统计 ============

/**
 * 网关模式统计：GET /admin/usage-statistics（汇总+分布）+ 逐日汇总趋势（buildDailyTrend）。
 * 映射为门户统计页（1Panel 口径）结构。差异处理：
 *   - 计数为十进制字符串 → 数值；inputTokens/outputTokens → promptTokens/completionTokens
 *   - 网关无失败请求维度 → failedRequests=0（失败率卡片恒 0.0）
 *   - 分布映射：accounts←upstreamAccounts、groups←userGroups（对齐 1Panel 维度语义）
 *   - 无 rankUsers 端点 → 用 users[] 分布组装排行，回填门户用户 id（红榜 tooltip 显示中文名）
 *   - 趋势：改为逐日汇总，选哪个月就拉哪个月，和 summary 口径严格对齐
 */

/** 给定网关 + 时间区间 + 可选 userId → 逐日 trend 点
 *  时区按 Asia/Shanghai 切日. 区间超出网关保留期时对应天为 0. */
async function buildDailyTrend(gw, from, to, gwUserId) {
  // 逐日查询统一走低并发 + 503 退避实现（网关管理域有全局限流，
  // 原来并发 6 且静默丢失败天，会导致趋势图整段空白）
  return buildDailyUsageTrend(gw, { from, to, userId: gwUserId });
}

// 网关统计「汇总+趋势」短缓存。背景：统计页一次加载会并发两个请求
// （Top10 descending + Bottom10 ascending），两者只有排行排序方向不同，
// 底层都是同一份 30 天主汇总(1 次) + 逐日趋势(~30 次) —— 不缓存就是 ~62 次
// 网关聚合查询/一次页面加载，足以把网关写死的 5s 统计超时(statisticsReadTimeout)
// 顶爆，主汇总 500 → 整页 502。缓存 key 只含 from/to/userId（决定网关返回内容的
// 全部变量），排行分页/排序按请求参数现算（纯内存切片，零成本）。
// 存 Promise 以去重并发：并发的第二个请求直接等第一个的结果，不重复打网关。
const gwStatsCache = new Map(); // key: 量化(from)|量化(to)|uid|flags → { statsRes, trendRes, expireAt } 或 { promise }
const GW_STATS_TTL = 30 * 1000;
const GW_STATS_KEY_BUCKET = 30 * 1000;
// 时间戳按 30s 桶量化后作为 key: handler 里 to=now/retentionFloor 都是每请求现取的,
// 毫秒级精度会让并发的 Top/Bottom 请求 key 各不相同, 缓存永远不命中
function quantizeTs(d) {
  return d ? new Date(Math.floor(d.getTime() / GW_STATS_KEY_BUCKET) * GW_STATS_KEY_BUCKET).toISOString() : '';
}

// 网关调用明细保留天数（GET /admin/call-log-settings，1~365，默认 30）。
// 统计区间必须按它钳制 —— 写死 30 会让管理员把保留期调大后门户仍只看得到 30 天。
let gwRetentionCache = { days: 0, expireAt: 0 };
const GW_RETENTION_TTL = 5 * 60 * 1000;
async function getGatewayRetentionDays(gw) {
  if (gwRetentionCache.days && gwRetentionCache.expireAt > Date.now()) return gwRetentionCache.days;
  let days = 30;
  try {
    const s = await gw.getCallLogSettings();
    const n = Number(s && s.retentionDays);
    if (Number.isFinite(n) && n >= 1) days = n;
  } catch (e) {
    console.warn('[gateway-stats] 读取保留期失败，按 30 天兜底:', e.message);
  }
  gwRetentionCache = { days, expireAt: Date.now() + GW_RETENTION_TTL };
  return days;
}

// ============ 用户排行：真实全量口径 ============
// 网关 usage-statistics 的 users[] 分布是「按 request_count DESC LIMIT 20」的固定 Top20
// （AI-Gateway statistics.go: usageDistributionLimit=20）。拿它排「用量 Top/Bottom 10」
// 会退化成「请求数前 20 人内部排序」—— Bottom10 根本不是全站用量最少的人。
// 这里改用 listUsers + 逐用户 usage-statistics 汇总出全量排行；用户数超阈值 / 超时 /
// 任一用户失败 → 回落分布口径，并用 rankMeta.source 让前端如实标注数据范围。
const rankCache = new Map(); // key: 量化(from)|量化(to) → { users, expireAt }
const RANK_CACHE_TTL = 60 * 1000;
const RANK_MAX_USERS = 60;
const RANK_CONCURRENCY = 3;
const RANK_CHUNK_GAP_MS = 60;
const RANK_DEADLINE_MS = 15000;

async function fetchPerUserRanking(gw, { from, to }) {
  const key = `${quantizeTs(from)}|${quantizeTs(to)}`;
  const cached = rankCache.get(key);
  if (cached) {
    // in-flight: Top/Bottom 两个并发请求共享同一次逐用户汇总，避免打两遍网关
    if (cached.promise) return cached.promise;
    if (cached.expireAt > Date.now()) return cached.users;
  }
  const promise = loadPerUserRanking(gw, { from, to }).then((users) => {
    if (users) {
      rankCache.set(key, { users, expireAt: Date.now() + RANK_CACHE_TTL });
      if (rankCache.size > 20) {
        for (const [k, v] of rankCache) if (!v.promise && v.expireAt <= Date.now()) rankCache.delete(k);
      }
    } else {
      rankCache.delete(key); // 回落分布口径的结果不缓存
    }
    return users;
  });
  rankCache.set(key, { promise });
  promise.catch(() => rankCache.delete(key));
  return promise;
}

async function loadPerUserRanking(gw, { from, to }) {
  let list = [];
  try {
    list = (await gw.listUsers()) || [];
  } catch (e) {
    console.warn('[gateway-rank] 拉取网关用户列表失败，排行回落分布口径:', e.message);
    return null;
  }
  const ids = list.map(u => u.userId ?? u.id).filter(Number.isFinite);
  if (!ids.length || ids.length > RANK_MAX_USERS) {
    console.warn(`[gateway-rank] 用户数 ${ids.length} 超出上限 ${RANK_MAX_USERS}，排行回落分布口径`);
    return null;
  }
  const nameOf = new Map(list.map(u => [u.userId ?? u.id, u.username || u.name || '']));

  const deadlineAt = Date.now() + RANK_DEADLINE_MS;
  const users = [];
  for (let i = 0; i < ids.length; i += RANK_CONCURRENCY) {
    if (Date.now() >= deadlineAt) {
      console.warn(`[gateway-rank] 超过总时限 ${RANK_DEADLINE_MS}ms，排行回落分布口径`);
      return null;
    }
    const chunk = ids.slice(i, i + RANK_CONCURRENCY);
    const results = await Promise.allSettled(chunk.map(id => withBusyRetry(() => gw.getUsageStatistics({
      ...(from ? { from: from.toISOString() } : {}),
      ...(to ? { to: to.toISOString() } : {}),
      userId: id,
    }), { maxRetry: 3, baseMs: 200 })));
    // 任一用户失败都不可信（榜单会缺人）→ 整体回落分布口径
    if (results.some(r => r.status !== 'fulfilled')) {
      console.warn('[gateway-rank] 逐用户汇总失败，排行回落分布口径:',
        results.find(r => r.status !== 'fulfilled')?.reason?.message);
      return null;
    }
    results.forEach((r, idx) => {
      const s = mapSummary(r.value && r.value.summary);
      users.push({ gatewayUserId: chunk[idx], name: nameOf.get(chunk[idx]) || '', ...s });
    });
    if (i + RANK_CONCURRENCY < ids.length) await sleep(RANK_CHUNK_GAP_MS);
  }

  return users;
}

function fetchGwStatsCached(gw, { from, to, gwUserId, needStats, needTrend }) {
  // flags 必须进 key: 钻取未同步用户时 needStats=false(gwUserId 也是 null),
  // 若与全局请求共享 key, 会命中全局缓存返回全部用户排行 —— 恰好绕过「避免新用户看到全局数据」的闸门
  const cacheKey = `${quantizeTs(from)}|${quantizeTs(to)}|${gwUserId ?? ''}|s${needStats ? 1 : 0}t${needTrend ? 1 : 0}`;
  const cached = gwStatsCache.get(cacheKey);
  if (cached) {
    // in-flight 标记：首个请求还在路上，后续并发请求共享同一个 Promise
    if (cached.promise) return cached.promise;
    if (cached.expireAt > Date.now()) return Promise.resolve([cached.statsRes, cached.trendRes]);
  }

  const promise = Promise.all([
    needStats
      // 管理域限流（503 management_api_busy）会让主汇总在几十毫秒内直接失败，
      // 把整个统计接口打成 502 → 前端误报「尚未配置」。这里必须带退避重试：
      // 页面一次加载并发主/升序两路请求 + 趋势逐日调用，撞限流是常态而非异常。
      ? withBusyRetry(() => gw.getUsageStatistics({
          ...(from ? { from: from.toISOString() } : {}),
          ...(to ? { to: to.toISOString() } : {}),
          ...(gwUserId ? { userId: gwUserId } : {}),
        }), {
          maxRetry: 5,
          baseMs: 300,
          onRetry: (e, attempt) => console.warn(`[gateway-stats] 主汇总第 ${attempt} 次重试: ${e.message}`),
        })
      : Promise.resolve(null),
    needTrend
      ? buildDailyTrend(gw, from, to, gwUserId).catch(e => {
          console.warn('网关逐日趋势拉取失败（不阻断统计）:', e.message);
          return [];
        })
      : Promise.resolve([]),
  ]).then(([statsRes, trendRes]) => {
    gwStatsCache.set(cacheKey, { statsRes, trendRes, expireAt: Date.now() + GW_STATS_TTL });
    // 防膨胀：不同月份/用户组合会累积，超过阈值时清掉过期项
    if (gwStatsCache.size > 50) {
      for (const [k, v] of gwStatsCache) if (!v.promise && v.expireAt <= Date.now()) gwStatsCache.delete(k);
    }
    return [statsRes, trendRes];
  });
  // 先以 in-flight 标记占位（并发去重的关键），失败不缓存：立刻移除，下一个请求可重试
  gwStatsCache.set(cacheKey, { promise });
  promise.catch(() => gwStatsCache.delete(cacheKey));
  return promise;
}

async function gatewayUsageStatisticsHandler(req, res) {
  try {
    const { userId, gatewayUserId, startTime, endTime, rankPage, rankPageSize, rankOrderBy, rankOrder } = req.query;
    const gw = await getGateway(global.pool);

    // 网关侧用户 id: 排行榜里的网关用户直接用 gatewayUserId（不依赖门户映射）；
    // 门户 id（panel_user_id 优先, portal_users.id 兜底）→ 反查 gateway_user_id
    let gwUserId = null;
    const uid = parseInt(userId, 10);
    const directGwId = parseInt(gatewayUserId, 10);
    if (Number.isFinite(directGwId)) {
      gwUserId = directGwId;
    } else if (Number.isFinite(uid)) {
      const r = await global.pool.query(
        `SELECT gateway_user_id FROM portal_users
         WHERE (panel_user_id = $1 OR id = $1) AND gateway_user_id IS NOT NULL
         ORDER BY (panel_user_id = $1) DESC LIMIT 1`,
        [uid]
      );
      gwUserId = r.rows[0]?.gateway_user_id ?? null;
      // 兜底: 门户用户没同步网关 id（同步链路漏了）时, 用 username 去网关用户表里对一次
      if (!gwUserId && typeof gw.listUsers === 'function') {
        try {
          const pu = await global.pool.query(
            `SELECT username FROM portal_users
             WHERE panel_user_id = $1 OR id = $1
             ORDER BY (panel_user_id = $1) DESC LIMIT 1`,
            [uid]
          );
          const uname = (pu.rows[0]?.username || '').trim();
          if (uname) {
            const list = await gw.listUsers();
            // 网关里可能存在大小写不同的同名账号（如企业微信 SSO 建的 zhaoleibo 与门户建的 ZhaoLeiBo），
            // 先精确匹配 username，再退化为忽略大小写，避免匹配到没有用量的那个
            const exact = (list || []).find(x => (x.username || '').trim() === uname);
            const loose = exact || (list || []).find(x =>
              (x.username || '').trim().toLowerCase() === uname.toLowerCase() ||
              (x.name || '').trim().toLowerCase() === uname.toLowerCase()
            );
            if (loose) {
              const gid = loose.userId ?? loose.id;
              if (Number.isFinite(gid)) gwUserId = gid;
            }
          }
        } catch (e) {
          console.warn('门户用户兜底匹配网关用户失败（不阻断统计）:', e.message);
        }
      }
    }

    const mapDist = mapDistribution;

    // 网关统计只保留最近 retentionDays 天（网关设置，可调 1~365）: from/to 超出窗口直接 400
    // invalid_request, 因此按真实保留期钳制; 钳制后区间为空（所选月份完全在窗口外）则不查网关,
    // 返回空数据。留 1 小时安全余量: 网关以「收到请求的时刻 - retentionDays」判定边界,
    // 网络延迟会让「恰好 = 本地 now - retentionDays」的 from 落在边界外触发 400
    const RETENTION_MARGIN_MS = 3600 * 1000;
    const now = new Date();
    const retentionDays = await getGatewayRetentionDays(gw);
    const retentionFloor = new Date(now.getTime() - retentionDays * 24 * 3600 * 1000 + RETENTION_MARGIN_MS);
    const parseTs = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    let from = parseTs(startTime);
    let to = parseTs(endTime);
    if (from && from < retentionFloor) from = retentionFloor;
    if (to && to > now) to = now;
    const rangeEmpty = !!(from && to && from.getTime() >= to.getTime());

    // 汇总+分布（钻取用户未同步到网关时不调网关, 返回空数据）；趋势是否调用:
    //   - 未指定 userId → 拉全局 trend（正常）
    //   - 指定 userId 但 gwUserId 映射失败 → trend 也不拉（返回空数组）, 避免新用户看到全局数据
    //   - 指定 userId 且 gwUserId 映射成功 → 仍拉全局 trend（网关 trend 不支持 userId 过滤）, 但 meta 里标记
    const needStats = (gwUserId || !Number.isFinite(uid)) && !rangeEmpty;
    // trend 改为逐日汇总，和 summary 用同一套 from/to + gwUserId 过滤 → 口径严格对齐
    // 区间为空或钻取用户但 gwUserId 映射失败 → trend 也不拉
    const needTrend = !rangeEmpty && (!Number.isFinite(uid) || !!gwUserId);
    const [statsRes, trendRes] = await fetchGwStatsCached(gw, { from, to, gwUserId, needStats, needTrend });

    const raw = statsRes || {};
    // 是否钻取了单用户（有 userId 且 gwUserId 映射成功）: trend 为全局视角, 需标记让前端知道
    const isUserDrilldown = Number.isFinite(uid) && !!gwUserId;

    // 排行数据源: 全局视角才需要（钻取单用户无排行意义）。
    // 优先用「逐用户汇总」拿到真实全量排行；失败/用户过多则回落网关 users[] 分布（仅 Top20）
    let rankMeta = { source: 'distribution-top20', limit: 20 };
    let perUserRanks = null;
    if (needStats && !gwUserId) {
      perUserRanks = await fetchPerUserRanking(gw, { from, to });
      if (perUserRanks) rankMeta = { source: 'per-user', total: perUserRanks.length };
    }

    // users[] 分布 → 排行（回填门户用户 id, 对齐 1Panel rankUsers 的 userId 语义）
    const gwUsers = Array.isArray(raw.users) ? raw.users : [];
    const baseRows = perUserRanks
      ? perUserRanks.map(u => ({
          id: u.gatewayUserId,
          name: u.name,
          requestCount: u.requestCount,
          inputTokens: u.promptTokens,
          outputTokens: u.completionTokens,
          cachedTokens: u.cachedTokens,
        }))
      : gwUsers;
    const gwIds = baseRows.map(u => u.id).filter(Number.isFinite);
    const portalMap = new Map(); // gateway_user_id -> { panel_user_id, id, username }
    if (gwIds.length) {
      const r = await global.pool.query(
        'SELECT gateway_user_id, panel_user_id, id, username FROM portal_users WHERE gateway_user_id = ANY($1)',
        [gwIds]
      );
      for (const row of r.rows) portalMap.set(row.gateway_user_id, row);
    }
    let rankUsers = baseRows.map(u => {
      const p = portalMap.get(u.id) || null;
      const promptTokens = toNum(u.inputTokens);
      const completionTokens = toNum(u.outputTokens);
      return {
        // 门户已映射 → 门户 id（1Panel 语义）; 未映射 → null, 但保留 gatewayUserId 供钻取
        userId: p ? ((p.panel_user_id ?? p.id) ?? null) : null,
        gatewayUserId: u.id,
        name: p ? p.username : (u.name || `网关用户 #${u.id}`),
        // 未同步到门户的用户（新建后没同步/已删）: 保留展示, 前端可标记, 钻取走 gatewayUserId
        unmapped: !p,
        requestCount: toNum(u.requestCount),
        promptTokens,
        completionTokens,
        // 总量口径: 输入 + 输出, 缓存独立
        totalTokens: promptTokens + completionTokens,
        cachedTokens: toNum(u.cachedTokens),
      };
    });
    // 排行分页: Top10 = rankOrder=descending, Bottom10 = ascending（与 1Panel 口径一致）
    const sortKey = rankOrderBy === 'requestCount' ? 'requestCount' : 'totalTokens';
    const dir = rankOrder === 'ascending' ? 1 : -1;
    rankUsers.sort((a, b) => ((a[sortKey] || 0) - (b[sortKey] || 0)) * dir);
    const page = Math.max(1, parseInt(rankPage || '1', 10) || 1);
    const size = Math.max(1, parseInt(rankPageSize || '10', 10) || 10);
    const rankTotal = rankUsers.length;
    rankUsers = rankUsers.slice((page - 1) * size, page * size);

    res.json({
      summary: mapSummary(raw.summary),
      // buildDailyTrend 已产出和 mapSummary 同结构的点（name/promptTokens/completionTokens/totalTokens...）
      trends: Array.isArray(trendRes) ? trendRes : [],
      providers: mapDist(raw.providers),
      models: mapDist(raw.models),
      accounts: mapDist(raw.upstreamAccounts),
      groups: mapDist(raw.userGroups),
      rankUsers,
      rankTotal,
      // 排行数据源: per-user = 全量真实排行; distribution-top20 = 网关分布仅含请求数 Top20
      rankMeta,
      // 能力标记：网关统计无失败请求维度，frontend 显示「—」而不是 0
      capabilities: { failedRequests: false },
      trendsMeta: {
        source: 'gateway-daily-agg',
        retentionDays,
        // range: 实际时间范围摘要，帮助前端展示/排查
        range: {
          from: from ? from.toISOString() : null,
          to: to ? to.toISOString() : null,
          clamped: !!(from && from.getTime() !== (parseTs(startTime)?.getTime?.() ?? from.getTime())),
        },
        // 钻取用户时 trend 和 summary 一样是按该用户过滤的
        userScope: gwUserId ? 'per-user' : 'global',
        note: gwUserId
          ? '趋势与汇总按所选用户过滤（逐日汇总）'
          : `趋势与汇总按所选月份范围（逐日汇总）；网关仅保留最近 ${retentionDays} 天，超出部分无数据则显示空`,
      },
    });
  } catch (err) {
    console.error('网关统计获取失败:', err);
    // provider 一并回传: 前端据此区分「配置缺失 / 连不上 / 接口报错」，不再一律显示「尚未配置」
    const provider = 'ai-gateway';
    if (err.code === 'unreachable' || err.code === 'timeout') {
      return res.status(502).json({ error: '独立网关不可达', reason: err.message, code: 'GATEWAY_UNREACHABLE', provider });
    }
    if (err.code === 'config_missing' || err.code === 'config_invalid') {
      return res.status(502).json({ error: '独立网关配置缺失', reason: err.message, code: 'GATEWAY_CONFIG_MISSING', provider });
    }
    res.status(502).json({ error: '获取统计数据失败', reason: err.message, code: 'GATEWAY_STATS_FAILED', provider });
  }
}

// 获取 1Panel AI 使用统计数据（代理透传）
router.get('/api/admin/usage-statistics', verifyUser, requirePermission('user:view'), async (req, res) => {
  // V2: 网关模式走独立网关统计接口并映射为门户统计页结构
  // 分流以 DB 里的 gateway_provider 为准（resolveProviderName），不用进程缓存，
  // 否则「已配置独立网关」的实例在缓存未建立时会误走 1Panel 分支 → 502 → 前端误报「尚未配置」
  if (await resolveProviderName(global.pool) === 'ai-gateway') {
    return gatewayUsageStatisticsHandler(req, res);
  }
  try {
    const { userId, startTime, endTime, rankPage, rankPageSize, rankOrderBy, rankOrder } = req.query;
    // 1Panel usage/statistics 支持的 body 参数:
    //   userId      - 服务端按用户筛选(钻取单用户)
    //   startTime/endTime - UTC ISO 时间范围(前端按北京月份换算, 选月份=按月范围请求;
    //                   不传=全量)。summary/trends/providers/models/accounts/groups 全部按此范围聚合
    //   rankPage/rankPageSize/rankOrderBy/rankOrder - 排行榜分页(返回 rankUsers 数组 + rankTotal)
    //                   Top10 用 rankOrder=descending, Bottom10 用 rankOrder=ascending, 各请求一次
    const body = { info: '', provider: '', model: '' };
    if (userId) {
      const uid = parseInt(userId, 10);
      if (Number.isFinite(uid)) body.userId = uid;
    }
    if (startTime) body.startTime = startTime;
    if (endTime) body.endTime = endTime;
    // 排行分页:有 rankOrderBy 才传(全部月份+无用户钻取时也带, 取 Top/Bottom 都靠它)
    if (rankPage) { const v = parseInt(rankPage, 10); if (Number.isFinite(v)) body.rankPage = v; }
    if (rankPageSize) { const v = parseInt(rankPageSize, 10); if (Number.isFinite(v)) body.rankPageSize = v; }
    if (rankOrderBy) body.rankOrderBy = rankOrderBy;
    if (rankOrder) body.rankOrder = rankOrder;
    const response = await panel.post('/api/v2/core/enterprise/ai-proxy/usage/statistics', body);

    if (response.status < 200 || response.status >= 300) {
      return res.status(response.status).json({
        error: '获取统计数据失败',
        reason: `1Panel HTTP ${response.status}`
      });
    }

    const biz = inspectPanelBiz(response);
    if (!biz.ok) {
      return res.status(502).json({
        error: '1Panel 业务错误',
        reason: biz.message,
        code: biz.code
      });
    }

    const payload = getPanelPayload(response.data);
    res.json(payload);
  } catch (err) {
    console.error('获取使用统计失败:', err);
    if (err.message.includes('ECONNREFUSED') || err.message.includes('ETIMEDOUT')) {
      return res.status(502).json({ error: '1Panel 不可达', reason: err.message, code: 'PANEL_UNREACHABLE', provider: '1panel' });
    }
    if (/请配置 PANEL_BASE_URL/.test(err.message)) {
      return res.status(502).json({ error: '1Panel 未配置', reason: err.message, code: 'PANEL_CONFIG_MISSING', provider: '1panel' });
    }
    res.status(500).json({ error: '获取使用统计失败', reason: err.message, provider: '1panel' });
  }
});

// 分页查询本地门户用户
router.get('/api/admin/portal-users', verifyUser, requirePermission('user:view'), async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize || '20', 10)));
    const keyword = String(req.query.keyword || '').trim();
    const sort = req.query.sort === 'asc' ? 'ASC' : 'DESC';
    const offset = (page - 1) * pageSize;
    const params = [];
    let where = '';
    if (keyword) {
      params.push(`%${escapeLike(keyword)}%`);
      where = `WHERE u.username ILIKE $${params.length} OR u.name ILIKE $${params.length}`;
    }

    const totalRes = await global.pool.query(`SELECT COUNT(*)::int AS total FROM portal_users u ${where}`, params);
    params.push(pageSize, offset);
    const result = await global.pool.query(`
      SELECT
        u.id, u.panel_user_id, u.gateway_user_id, u.gateway_user_group_id,
        u.username, u.name, u.role, u.status, u.is_portal_admin,
        u.last_login_at, u.created_at,
        COUNT(DISTINCT k.id)::int AS api_key_count,
        COUNT(DISTINCT s.id)::int AS submission_count,
        COALESCE(
          (SELECT json_agg(json_build_object('id', r.id, 'name', r.name) ORDER BY r.id)
           FROM user_roles ur JOIN roles r ON r.id = ur.role_id
           WHERE ur.user_id = u.id),
          '[]'::json
        ) AS user_roles
      FROM portal_users u
      LEFT JOIN portal_api_keys k ON k.user_id = u.id
      LEFT JOIN skill_submissions s ON s.submitted_by_user_id = u.id
      ${where}
      GROUP BY u.id
      ORDER BY u.created_at ${sort}, u.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `, params);

    const provider = await readProviderName(global.pool);

    res.json({ items: result.rows, total: totalRes.rows[0].total, page, pageSize, gateway_provider: provider });
  } catch (err) {
    console.error('获取用户列表失败:', err);
    res.status(500).json({ error: '获取用户列表失败' });
  }
});

// 删除本地用户（同时删除远端用户和 API Key）
router.delete('/api/admin/portal-users/:id', verifyUser, requirePermission('user:delete'), async (req, res) => {
  try {
    const userId = parseInt(req.params.id, 10);

    // 1. 查询本地用户及其 API Key
    const userRes = await global.pool.query('SELECT * FROM portal_users WHERE id = $1', [userId]);
    if (userRes.rowCount === 0) {
      return res.status(404).json({ error: '用户不存在' });
    }
    const localUser = userRes.rows[0];

    // 防超管被删除:非超管不能删除超管;不能删除自己
    if (localUser.is_portal_admin && !req.portalUser.is_portal_admin) {
      return res.status(403).json({ error: '不能删除超管' });
    }
    if (req.portalUser.id === userId) {
      return res.status(403).json({ error: '不能删除自己' });
    }

    // 2. 删除远端 API Key —— 并发删除,各 key 互不依赖
    // 单 key 失败不阻塞其他 key 和后续流程(语义与旧版串行 try/catch 一致)
    // V2: 网关模式按 gateway_key_id 删网关 Key; 1Panel 模式按 panel_key_id 删（原链路）
    if (await readProviderName(global.pool) === 'ai-gateway') {
      const gKeyRes = await global.pool.query(
        'SELECT gateway_key_id FROM portal_api_keys WHERE user_id = $1 AND gateway_key_id IS NOT NULL',
        [userId]
      );
      const gUid = localUser.gateway_user_id;
      if (gUid && gKeyRes.rowCount > 0) {
        const gw = await getGateway(global.pool);
        for (const row of gKeyRes.rows) {
          try {
            await gw.deleteUserKey(gUid, row.gateway_key_id);
          } catch (e) {
            // 404/网络异常跳过（对齐 1Panel 语义）; 其余失败阻断
            if (e.status === 404 || isNetworkError(e.message)) {
              console.warn(`网关 API Key ${row.gateway_key_id} 删除跳过: ${e.message}`);
              continue;
            }
            return res.status(502).json({ error: '网关 API Key 删除失败', reason: e.message, code: 'GATEWAY_USER_KEY_DELETE_FAILED' });
          }
        }
      }
    } else {
      const keyRes = await global.pool.query('SELECT panel_key_id FROM portal_api_keys WHERE user_id = $1', [userId]);
      const deleteKeyTasks = keyRes.rows
        .filter(row => row.panel_key_id)
        .map(async row => {
          try {
            const response = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/delete', { id: row.panel_key_id });
            const biz = inspectPanelBiz(response);
            if (response.status >= 200 && response.status < 300 && biz.ok) return;
            if (isRemoteRecordNotFound(biz.message)) {
              console.warn(`远端 API Key ${row.panel_key_id} 已不存在，跳过`);
              return;
            }
            throw new Error(biz.message || `API Key ${row.panel_key_id} 删除失败 HTTP=${response.status}`);
          } catch (e) {
            // 网络异常也算跳过，不给本地删除增加负担
            if (isNetworkError(e.message)) {
              console.warn(`远端 API Key ${row.panel_key_id} 不可达，跳过`);
              return;
            }
            throw e;
          }
        });
      try {
        await Promise.all(deleteKeyTasks);
      } catch (e) {
        console.error('远端 API Key 删除失败:', e.message);
        return res.status(502).json({ error: '远端 API Key 删除失败', reason: e.message, code: 'PANEL_USER_KEY_DELETE_FAILED' });
      }
    }

    // 3. 删除远端用户（远端已不存在时跳过，不阻断本地删除）
    // V2: 网关模式删网关用户; 1Panel 模式删 1Panel 用户（两套 id 并存, 各删各的）
    if (await readProviderName(global.pool) === 'ai-gateway') {
      if (localUser.gateway_user_id) {
        try {
          const gw = await getGateway(global.pool);
          await gw.deleteUser(localUser.gateway_user_id);
        } catch (e) {
          if (e.status === 404 || isNetworkError(e.message)) {
            console.warn(`网关用户 ${localUser.gateway_user_id} 删除跳过: ${e.message}`);
          } else {
            return res.status(502).json({ error: '网关用户删除失败', reason: e.message, code: 'GATEWAY_USER_DELETE_FAILED' });
          }
        }
      }
    } else if (localUser.panel_user_id) {
      try {
        const response = await panel.post('/api/v2/core/enterprise/users/del', { ids: [localUser.panel_user_id] });
        const biz = inspectPanelBiz(response);
        if (response.status >= 200 && response.status < 300 && biz.ok) {
          // 删除成功
        } else if (isRemoteRecordNotFound(biz.message)) {
          console.warn(`远端用户 ${localUser.panel_user_id} 已不存在，跳过`);
        } else {
          throw new Error(biz.message || `HTTP=${response.status} code=${biz.code}`);
        }
      } catch (e) {
        console.error('远端用户删除失败:', e.message);
        return res.status(502).json({ error: '远端用户删除失败', reason: e.message, code: 'PANEL_USER_DELETE_FAILED' });
      }
    }

    // 4. 删除本地记录（portal_api_keys 会被 CASCADE 自动删除）
    await global.pool.query('DELETE FROM portal_users WHERE id = $1', [userId]);

    res.json({ success: true, message: '用户已删除', deleted: { username: localUser.username, panelUserId: localUser.panel_user_id } });
  } catch (err) {
    console.error('删除用户失败:', err);
    res.status(500).json({ error: '删除用户失败' });
  }
});

// 从 1Panel 同步用户（异步任务模式）
// 切 1Panel 实例时：旧 host 的 active 用户自动禁用，新 host 的用户增量导入
router.post('/api/admin/portal-users/sync', verifyUser, requirePermission('user:edit'), async (req, res) => {
  const taskId = genTaskId();
  // 先落一条 running 任务
  await global.pool.query(
    `INSERT INTO portal_sync_tasks (task_id, type, status, message) VALUES ($1, 'users', 'running', $2)`,
    [taskId, '正在同步用户...']
  );

  // 立即返回 taskId，前端轮询 /api/admin/sync-tasks/:id
  res.json({ taskId, status: 'running', message: '任务已提交，正在后台同步...' });

  // 后台执行，不阻塞响应
  runUserSyncTask(taskId).catch(err => {
    console.error(`[sync-users:${taskId}] 后台同步异常:`, err.message);
  });
});

// 后台执行用户同步
async function runUserSyncTask(taskId) {
  const startTime = Date.now();
  try {
    const result = await doSyncUsers();
    const elapsed = Date.now() - startTime;
    await global.pool.query(
      `UPDATE portal_sync_tasks SET status = 'done', message = $2, result = $3, updated_at = CURRENT_TIMESTAMP WHERE task_id = $1`,
      [taskId, `同步完成，耗时 ${elapsed}ms`, result]
    );
  } catch (err) {
    await global.pool.query(
      `UPDATE portal_sync_tasks SET status = 'error', message = $2, updated_at = CURRENT_TIMESTAMP WHERE task_id = $1`,
      [taskId, err.message]
    );
  }
}

// 核心同步逻辑（提取为独立函数，前后台共用）
async function doSyncUsers() {
  // V2 分流:gateway_provider = 'ai-gateway' 时走网关链路,否则原 1Panel 链路(冻结)
  // 以 DB 为准（不用进程缓存）：缓存未建立时会把已配独立网关的实例判成 1Panel，
  // 从 1Panel 同步用户 → 门户里出现一批没有 gateway_user_id 的"半残"账号。
  const provider = await readProviderName(global.pool);
  if (provider === 'ai-gateway') {
    const { syncUsers: syncGatewayUsers } = require('../lib/gateway-sync');
    return await syncGatewayUsers();
  }

  // ============ 以下为 V1 1Panel 链路,冻结不动 ============
  const currentHost = (panel.getRawConfig() && panel.getRawConfig().baseUrl) || '';

  if (currentHost) {
    await global.pool.query(
      `UPDATE portal_users SET panel_host = $1 WHERE panel_host IS NULL AND panel_user_id IS NOT NULL`,
      [currentHost]
    );
    const disableResult = await global.pool.query(
      `UPDATE portal_users SET status = 'disabled'
       WHERE panel_host IS NOT NULL
         AND panel_host IS DISTINCT FROM $1
         AND status = 'active'
       RETURNING id`,
      [currentHost]
    );
    if (disableResult.rows.length > 0) {
      const ids = disableResult.rows.map(r => r.id);
      await global.pool.query(`DELETE FROM portal_api_keys WHERE user_id = ANY($1::int[])`, [ids]);
    }
  }

  const response = await panel.post('/api/v2/core/enterprise/users/search', {
    page: 1, pageSize: 200, info: '',
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error('1Panel 用户查询失败');
  }
  const biz = inspectPanelBiz(response);
  if (!biz.ok) {
    throw new Error('1Panel 业务错误: ' + biz.message);
  }
  let panelUsers = getPanelItems(response.data);
  // 翻全页（CLAUDE.md 规则 #3）：上一页返回满 200 才继续翻
  let userPage = 1;
  let lastBatchSize = panelUsers.length;
  while (lastBatchSize >= 200 && userPage < 50) {
    userPage++;
    const nextRes = await panel.post('/api/v2/core/enterprise/users/search', {
      page: userPage, pageSize: 200, info: '',
    });
    if (nextRes.status < 200 || nextRes.status >= 300) break;
    const nextBiz = inspectPanelBiz(nextRes);
    if (!nextBiz.ok) break;
    const items = getPanelItems(nextRes.data);
    lastBatchSize = items.length;
    if (items.length === 0) break;
    panelUsers.push(...items);
  }

  const localUsers = await global.pool.query(
    'SELECT id, username, panel_user_id, panel_host FROM portal_users'
  );
  const localByUsername = new Map();
  const localPanelIds = new Set();
  for (const row of localUsers.rows) {
    localByUsername.set(row.username.toLowerCase(), row);
    if (row.panel_user_id) localPanelIds.add(row.panel_user_id);
  }

  let synced = 0, bound = 0;
  for (const pu of panelUsers) {
    const name = String(pu.name || '').trim();
    if (!name) continue;
    const local = localByUsername.get(name.toLowerCase());

    if (local) {
      if (pu.id && (!local.panel_user_id || (local.panel_host && local.panel_host !== currentHost))) {
        await global.pool.query(
          'UPDATE portal_users SET panel_user_id = $1, display_name = $4, panel_host = $3, status = \'active\' WHERE id = $2',
          [pu.id, local.id, currentHost, extractDisplayName(pu) || local.display_name || null]
        );
        localByUsername.set(name.toLowerCase(), { ...local, panel_user_id: pu.id, panel_host: currentHost, status: 'active' });
        bound++;
      }
      continue;
    }

    if (!localPanelIds.has(pu.id)) {
      const DEFAULT_PWD = process.env.SYNC_USER_DEFAULT_PASSWORD || '';
      const passwordHash = await bcrypt.hash(DEFAULT_PWD, 12);
      try {
        const inserted = await global.pool.query(`
          INSERT INTO portal_users (panel_user_id, username, name, display_name, password_hash, role, status, panel_host, created_at)
          VALUES ($1, $2, $3, $4, $5, 'user', 'active', $6, CURRENT_TIMESTAMP)
          ON CONFLICT (username) DO NOTHING
          RETURNING id
        `, [pu.id, name, pu.name, extractDisplayName(pu), passwordHash, currentHost]);
        // 新同步用户默认分配内置 user 角色
        if (inserted.rowCount) {
          await global.pool.query(`
            INSERT INTO user_roles (user_id, role_id)
            SELECT $1, id FROM roles WHERE name = 'user' AND is_system = TRUE
            ON CONFLICT DO NOTHING
          `, [inserted.rows[0].id]);
        }
        synced++;
      } catch (e) {
        console.error(`同步用户 ${pu.name} 失败:`, e.message);
      }
    }
  }

  // 同步 API Key
  let keysSynced = 0;
  try {
    const allPanelKeys = [];
    let kPage = 1;
    const KEY_PAGE_SIZE = 100;
    let keysFetchComplete = false; // 是否完整拉完全部页(中途失败 break 时为 false,不可用于清理判断)
    while (kPage < 50) {
      const keyRes = await panel.post('/api/v2/core/enterprise/ai-proxy/api-keys/search', {
        page: kPage, pageSize: KEY_PAGE_SIZE, info: '',
      });
      const keyBiz = inspectPanelBiz(keyRes);
      if (keyRes.status < 200 || keyRes.status >= 300 || !keyBiz.ok) break;
      const items = getPanelItems(keyRes.data);
      allPanelKeys.push(...items);
      if (items.length < KEY_PAGE_SIZE) { keysFetchComplete = true; break; }
      kPage++;
    }
    const keyByPanelUser = new Map();
    for (const k of allPanelKeys) {
      if (k.userId && !keyByPanelUser.has(k.userId)) keyByPanelUser.set(k.userId, k);
    }
    const needingKeys = await global.pool.query(`
      SELECT pu.id, pu.panel_user_id FROM portal_users pu
      LEFT JOIN portal_api_keys pak ON pak.user_id = pu.id
      WHERE pu.panel_user_id IS NOT NULL AND pak.id IS NULL
    `);
    for (const user of needingKeys.rows) {
      const panelKey = keyByPanelUser.get(user.panel_user_id);
      if (!panelKey) continue;
      try {
        await global.pool.query(`
          INSERT INTO portal_api_keys (user_id, panel_key_id, panel_user_id, api_key_mask, api_key_cipher, group_id, status, remark, token_limit, raw_data, synced_at)
          VALUES ($1, $2, $3, $4, '', $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
        `, [user.id, panelKey.id, user.panel_user_id, panelKey.apiKeyMask || '', panelKey.groupId || 1, panelKey.status || 'Enable', panelKey.remark || '', panelKey.tokenLimit || 0, panelKey]);
        keysSynced++;
      } catch (e) {
        console.error(`[sync-users] 同步用户 ${user.id} API Key 失败:`, e.message);
      }
    }

    // 对账清理:管理员在 1Panel 端删除 key 后,本地 portal_api_keys 残留幽灵行
    // (用户个人中心会持续展示假数据)。仅在完整拉取成功时才清理:
    // - 完整拉取(含"远端确实 0 把 key"的健康空响应) → 不在远端 key 集合内的本地行都是幽灵
    // - 中途失败的部分数据 → 不清理,防止误删(与 CLAUDE.md 第6条"空响应不清表"同因)
    if (keysFetchComplete) {
      const remoteUserIds = [...keyByPanelUser.keys()].map(Number);
      const cleaned = await global.pool.query(`
        DELETE FROM portal_api_keys pak
        USING portal_users pu
        WHERE pak.user_id = pu.id AND pu.panel_user_id IS NOT NULL
          AND pak.panel_key_id IS NOT NULL AND pak.gateway_key_id IS NULL
          AND pu.panel_user_id <> ALL($1::int[])
      `, [remoteUserIds]);
      if (cleaned.rowCount > 0) {
        console.log(`[sync-users] 清理远端已删除的 API Key 幽灵记录 ${cleaned.rowCount} 条`);
      }
    } else {
      console.warn('[sync-users] API Key 分页拉取未完成,跳过幽灵记录清理(防止部分数据误删)');
    }
  } catch (e) {
    console.error('[sync-users] 批量同步 API Key 失败:', e.message);
  }

  return { synced, bound, keysSynced, message: `同步完成，新增 ${synced} 个，补全绑定 ${bound} 个，同步 Key ${keysSynced} 个` };
}

// 查询同步任务状态
router.get('/api/admin/sync-tasks/:taskId', verifyUser, requirePermission('user:view'), async (req, res) => {
  try {
    const { taskId } = req.params;
    const result = await global.pool.query(
      'SELECT task_id, type, status, message, result, created_at, updated_at FROM portal_sync_tasks WHERE task_id = $1',
      [taskId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: '任务不存在' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('查询同步任务失败:', err);
    res.status(500).json({ error: '查询同步任务失败' });
  }
});

// 管理员修改用户密码（支持批量，同时同步到 1Panel 远端）
router.post('/api/admin/portal-users/password', verifyUser, requirePermission('user:password'), async (req, res) => {
  try {
    const { user_ids, new_password } = req.body;

    if (!new_password || new_password.length < 6) {
      return res.status(400).json({ error: '密码长度不能少于 6 位' });
    }

    if (!user_ids || !Array.isArray(user_ids) || user_ids.length === 0) {
      return res.status(400).json({ error: '请指定用户' });
    }

    const hash = await bcrypt.hash(new_password, 12);
    let success = 0, failed = 0;

    for (const userId of user_ids) {
      try {
        const userRes = await global.pool.query('SELECT * FROM portal_users WHERE id = $1', [userId]);
        if (userRes.rowCount === 0) { failed++; continue; }
        const localUser = userRes.rows[0];

        // 防提权:非超管不能重置超管的密码
        if (localUser.is_portal_admin && !req.portalUser.is_portal_admin) {
          failed++; continue;
        }

        // 非超管操作者只能重置目标用户角色权限 ⊆ 自己权限的用户的密码
        if (!req.portalUser.is_portal_admin) {
          const { getUserPermissions } = require('../lib/permission');
          const { permissions: myPerms } = await getUserPermissions(req.portalUser.id);
          const mySet = new Set(myPerms);
          const targetPerms = await getUserPermissions(userId);
          const exceed = targetPerms.permissions.filter(k => !mySet.has(k));
          if (exceed.length > 0) {
            console.warn(`[password] 用户 ${userId} 的权限超出操作者范围, 跳过`);
            failed++; continue;
          }
        }

        // 同步更新远端密码（1Panel 的 users/update 要求 name 等字段不能为空，先 search 拿全量信息）
        if (localUser.panel_user_id) {
          try {
            const userInfoRes = await panel.post('/api/v2/core/enterprise/users/search', {
              page: 1,
              pageSize: 10,
              info: localUser.username || '',
            });
            const panelUsers = getPanelItems(userInfoRes.data);
            const panelUser = panelUsers.find(u => String(u.id) === String(localUser.panel_user_id));

            if (panelUser) {
              // 额外检查:1Panel 超管用户也不可被非 Portal 超管重置
              if (panelUser.isSuperAdmin && !req.portalUser.is_portal_admin) {
                console.warn(`[panel-password] 跳过 1Panel 超管用户 ${localUser.username}`);
                failed++; continue;
              }
              const encodedPassword = Buffer.from(new_password, 'utf-8').toString('base64');
              const panelRes = await panel.post('/api/v2/core/enterprise/users/update', {
                id: localUser.panel_user_id,
                name: panelUser.name || localUser.username,
                sessionTimeout: panelUser.sessionTimeout || 86400,
                isSuperAdmin: panelUser.isSuperAdmin || false,
                nodeRoles: (panelUser.nodeRoles || []).map(r => ({ nodeId: r.nodeId, roleId: r.roleId })),
                description: panelUser.description || '',
                createdAt: panelUser.createdAt,
                password: encodedPassword,
              });
              const biz = inspectPanelBiz(panelRes);
              if (panelRes.status < 200 || panelRes.status >= 300 || !biz.ok) {
                console.error(`[panel-password] 用户 ${userId} 远端密码同步失败: ${biz.reason || panelRes.status}`);
                failed++; continue;
              }
            } else {
              console.warn(`[panel-password] 1Panel 未找到用户 ${localUser.username} (Panel ID: ${localUser.panel_user_id})`);
              failed++; continue;
            }
          } catch (e) {
            console.error(`[panel-password] 用户 ${userId} 远端密码同步异常:`, e.message);
            failed++; continue;
          }
        }

        await global.pool.query('UPDATE portal_users SET password_hash = $1 WHERE id = $2', [hash, userId]);
        success++;
      } catch (e) {
        failed++;
        console.error(`用户 ${userId} 改密失败:`, e.message);
      }
    }

    res.json({ success, failed, total: user_ids.length, message: `成功 ${success} 个，失败 ${failed} 个` });
  } catch (err) {
    console.error('批量修改密码失败:', err);
    res.status(500).json({ error: '批量修改密码失败: ' + err.message });
  }
});

// ============ 1Panel 用户管理 (管理员) ============

// 获取 1Panel 所有用户
router.get('/api/admin/panel-users', verifyUser, requirePermission('user:batch-password'), async (req, res) => {
  try {
    const { roleId } = req.query;
    const response = await panel.post('/api/v2/core/enterprise/users/search', {
      page: 1,
      pageSize: 200,
      info: '',
    });

    if (response.status < 200 || response.status >= 300) {
      return res.status(response.status).json({ error: '1Panel 用户查询失败' });
    }

    let users = getPanelItems(response.data);
    // 翻全页（CLAUDE.md 规则 #3）：上一页返回满 200 才继续翻
    let panelPage = 1;
    let panelLastBatch = users.length;
    while (panelLastBatch >= 200 && panelPage < 50) {
      panelPage++;
      const nextRes = await panel.post('/api/v2/core/enterprise/users/search', {
        page: panelPage, pageSize: 200, info: '',
      });
      if (nextRes.status < 200 || nextRes.status >= 300) break;
      const nextBiz = inspectPanelBiz(nextRes);
      if (!nextBiz.ok) break;
      const items = getPanelItems(nextRes.data);
      panelLastBatch = items.length;
      if (items.length === 0) break;
      users.push(...items);
    }

    if (roleId) {
      const rid = parseInt(roleId, 10);
      users = users.filter(u =>
        Array.isArray(u.nodeRoles) && u.nodeRoles.some(r => r.roleId === rid)
      );
    }

    res.json({ total: users.length, users });
  } catch (err) {
    console.error('获取面板用户失败:', err);
    res.status(500).json({ error: '获取面板用户失败' });
  }
});

// 批量修改面板用户密码
router.post('/api/admin/panel-users/batch-password', verifyUser, requirePermission('user:batch-password'), async (req, res) => {
  try {
    const { password, roleId, userIds } = req.body;

    if (!password) {
      return res.status(400).json({ error: '请提供 password' });
    }

    if (!roleId && (!userIds || !userIds.length)) {
      return res.status(400).json({ error: '请提供 roleId 或 userIds' });
    }

    const response = await panel.post('/api/v2/core/enterprise/users/search', {
      page: 1,
      pageSize: 200,
      info: '',
    });

    if (response.status < 200 || response.status >= 300) {
      return res.status(response.status).json({ error: '1Panel 用户查询失败' });
    }

    let allUsers = getPanelItems(response.data);
    // 翻全页（CLAUDE.md 规则 #3）：上一页返回满 200 才继续翻
    let batchPage = 1;
    let batchLastBatch = allUsers.length;
    while (batchLastBatch >= 200 && batchPage < 50) {
      batchPage++;
      const nextRes = await panel.post('/api/v2/core/enterprise/users/search', {
        page: batchPage, pageSize: 200, info: '',
      });
      if (nextRes.status < 200 || nextRes.status >= 300) break;
      const nextBiz = inspectPanelBiz(nextRes);
      if (!nextBiz.ok) break;
      const items = getPanelItems(nextRes.data);
      batchLastBatch = items.length;
      if (items.length === 0) break;
      allUsers.push(...items);
    }

    let targets;
    if (userIds && userIds.length) {
      targets = allUsers.filter(u => userIds.includes(u.id));
    } else {
      const rid = parseInt(roleId, 10);
      targets = allUsers.filter(u =>
        Array.isArray(u.nodeRoles) && u.nodeRoles.some(r => r.roleId === rid)
      );
    }

    if (!targets.length) {
      return res.status(404).json({ error: '未找到匹配的用户' });
    }

    const encodedPassword = Buffer.from(password, 'utf-8').toString('base64');

    // 旧实现：for + await 串行调用 1Panel,N 个用户 = N × RTT
    // 新实现：分批并发(每批 BATCH_SIZE 个),用 Promise.allSettled 保证单个失败不影响其他
    // 注意:不能无脑全并发——1Panel 远端有 QPS 限制,且大量并发可能耗尽连接池
    const BATCH_SIZE = 10;
    const results = [];

    const runOne = async (user) => {
      try {
        // 防提权:非超管不能重置 1Panel 超管的密码
        if (user.isSuperAdmin && !req.portalUser.is_portal_admin) {
          console.warn(`[panel-batch-password] 跳过 1Panel 超管用户 ${user.id} (${user.name})`);
          return { id: user.id, name: user.name, success: false, error: '跳过超管用户' };
        }
        // 检查本地 portal_users 是否是超管(防 Portal 超管的 1Panel 账号被改)
        try {
          const localUser = await global.pool.query(
            'SELECT id, is_portal_admin FROM portal_users WHERE panel_user_id = $1',
            [user.id]
          );
          if (localUser.rowCount && localUser.rows[0].is_portal_admin && !req.portalUser.is_portal_admin) {
            console.warn(`[panel-batch-password] 跳过 Portal 超管对应的 1Panel 用户 ${user.id}`);
            return { id: user.id, name: user.name, success: false, error: '跳过 Portal 超管对应的 1Panel 用户' };
          }
        } catch (e) {
          console.warn(`[panel-batch-password] 查询本地用户失败: ${e.message}`);
        }
        const updateRes = await panel.post('/api/v2/core/enterprise/users/update', {
          id: user.id,
          name: user.name,
          sessionTimeout: user.sessionTimeout || 86400,
          isSuperAdmin: user.isSuperAdmin || false,
          nodeRoles: (user.nodeRoles || []).map(r => ({ nodeId: r.nodeId, roleId: r.roleId })),
          description: user.description || '',
          createdAt: user.createdAt,
          password: encodedPassword,
        });
        const biz = inspectPanelBiz(updateRes);
        const ok = updateRes.status >= 200 && updateRes.status < 300 && biz.ok;
        return { id: user.id, name: user.name, success: ok, status: updateRes.status, error: biz.ok ? '' : biz.message };
      } catch (err) {
        return { id: user.id, name: user.name, success: false, error: err.message };
      }
    };

    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      const batch = targets.slice(i, i + BATCH_SIZE);
      // Promise.all 这里是安全的,因为 runOne 内部已 try/catch,绝不会 reject
      const batchResults = await Promise.all(batch.map(runOne));
      results.push(...batchResults);
    }

    const successCount = results.filter(r => r.success).length;
    const failCount = results.length - successCount;

    res.json({
      total: results.length,
      success: successCount,
      failed: failCount,
      results,
    });
  } catch (err) {
    console.error('批量修改密码失败:', err);
    res.status(500).json({ error: '批量修改密码失败' });
  }
});

// ============ 静态文件服务 (生产环境) ============


// ============ 站点品牌 + 公告横幅 ============
// 品牌资源(logo / favicon)落地到 data/uploads/branding/, 走持久卷,
// 通过 app.js 里挂的 express.static('/uploads/branding') 对外可访问
const BRANDING_UPLOAD_DIR = path.join(__dirname, '../../data/uploads/branding');
if (!fs.existsSync(BRANDING_UPLOAD_DIR)) {
  fs.mkdirSync(BRANDING_UPLOAD_DIR, { recursive: true });
}

const brandingUpload = multer({
  storage: multer.diskStorage({
    destination: BRANDING_UPLOAD_DIR,
    filename: (req, file, cb) => {
      // logo / favicon 用固定前缀 + 时间戳, 避免缓存又便于追溯
      const kind = req.params.kind === 'favicon' ? 'favicon' : 'logo';
      const ext = path.extname(file.originalname).toLowerCase() || '.png';
      cb(null, `${kind}-${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB 上限
  fileFilter: (req, file, cb) => {
    const ok = /^image\/(png|jpe?g|svg\+xml|x-icon|vnd\.microsoft\.icon|webp)$/i.test(file.mimetype)
      || /\.(png|jpg|jpeg|svg|ico|webp)$/i.test(file.originalname);
    if (!ok) return cb(new Error('仅支持图片 (png/jpg/svg/ico/webp)'));
    cb(null, true);
  },
});

// HTML 黑名单过滤: admin 写公告时拦截最常见 XSS 向量
// 注意: admin 是被信任角色, 这里是「防止意外贴入恶意脚本」, 不是「防止 admin 越权」
function sanitizeAnnouncementHtml(html) {
  if (typeof html !== 'string') return '';
  let out = html;
  // 1. 删 <script>...</script> (含变体: <script src=...></script>)
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
  out = out.replace(/<script\b[^>]*\/?>/gi, '');
  // 2. 删 <iframe>/<object>/<embed>/<style> 这类危险标签
  out = out.replace(/<(iframe|object|embed|style|link|meta|base)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  out = out.replace(/<(iframe|object|embed|style|link|meta|base)\b[^>]*\/?>/gi, '');
  // 3. 删 on* 事件属性 (onclick / onerror / onload 等)
  out = out.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // 4. 拦截 javascript: 与 data: 协议 (避免 <a href="javascript:..."> 和 data: URI 注入)
  out = out.replace(/(href|src|formaction|action|xlink:href)\s*=\s*(["'])\s*(?:javascript|data|vbscript)\s*:/gi, '$1=$2#blocked:');
  return out;
}

// 获取站点品牌 (admin 视图)
router.get('/api/admin/branding', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const result = await global.pool.query(
      `SELECT key, value FROM system_config WHERE key IN ('site_name', 'site_logo', 'site_favicon')`
    );
    const map = {};
    for (const row of result.rows) map[row.key] = row.value;
    res.json({
      site_name:    map.site_name    || 'AI 门户',
      site_logo:    map.site_logo    || '',
      site_favicon: map.site_favicon || '',
    });
  } catch (err) {
    console.error('获取站点品牌失败:', err);
    res.status(500).json({ error: '获取站点品牌失败' });
  }
});

// 保存站点品牌
router.post('/api/admin/branding', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const { site_name, site_logo, site_favicon } = req.body || {};
    if (typeof site_name !== 'string' || !site_name.trim()) {
      return res.status(400).json({ error: '站点名不能为空' });
    }
    const configs = [
      ['site_name',    site_name.trim().slice(0, 100)],
      ['site_logo',    String(site_logo    || '').trim().slice(0, 500)],
      ['site_favicon', String(site_favicon || '').trim().slice(0, 500)],
    ];
    for (const [key, value] of configs) {
      await global.pool.query(
        `INSERT INTO system_config (key, value, updated_at)
         VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
        [key, value]
      );
    }
    // 品牌已落库,失效 index.html 注入缓存,让下次刷新首屏即显示新站名/favicon
    if (typeof req.app?.locals?.invalidateIndexCache === 'function') {
      req.app.locals.invalidateIndexCache();
    }
    res.json({ success: true, message: '站点品牌已保存' });
  } catch (err) {
    console.error('保存站点品牌失败:', err);
    res.status(500).json({ error: '保存站点品牌失败' });
  }
});

// 上传 logo / favicon
// 返回的 url 是站点绝对路径(/uploads/branding/...), 前端拼上 base 即可用
router.post('/api/admin/branding/upload/:kind', verifyUser, requirePermission('system:config'), (req, res) => {
  if (!['logo', 'favicon'].includes(req.params.kind)) {
    return res.status(400).json({ error: 'kind 仅支持 logo / favicon' });
  }
  brandingUpload.single('file')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || '上传失败' });
    }
    if (!req.file) {
      return res.status(400).json({ error: '未收到文件' });
    }
    const url = `/uploads/branding/${req.file.filename}`;
    res.json({ success: true, url, filename: req.file.filename });
  });
});

// 获取公告 (admin 视图)
router.get('/api/admin/announcement', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const result = await global.pool.query(
      `SELECT key, value FROM system_config
       WHERE key IN ('banner_enabled', 'banner_html', 'dialog_enabled', 'dialog_title', 'dialog_html', 'dialog_version')`
    );
    const map = {};
    for (const row of result.rows) map[row.key] = row.value;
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
    res.status(500).json({ error: '获取公告失败' });
  }
});

// 保存公告
// 注意: 保存时 dialog_version 自增, 让所有勾过「不再提示」的用户重新看到 dialog
router.post('/api/admin/announcement', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const {
      banner_enabled, banner_html,
      dialog_enabled, dialog_title, dialog_html,
    } = req.body || {};

    const cleanBanner = sanitizeAnnouncementHtml(banner_html || '');
    const cleanDialog = sanitizeAnnouncementHtml(dialog_html || '');
    const cleanTitle  = String(dialog_title || '').trim().slice(0, 200);

    const configs = [
      ['banner_enabled', banner_enabled === false ? 'false' : 'true'],
      ['banner_html',    cleanBanner],
      ['dialog_enabled', dialog_enabled === false ? 'false' : 'true'],
      ['dialog_title',   cleanTitle],
      ['dialog_html',    cleanDialog],
    ];
    for (const [key, value] of configs) {
      await global.pool.query(
        `INSERT INTO system_config (key, value, updated_at)
         VALUES ($1, $2, CURRENT_TIMESTAMP)
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = CURRENT_TIMESTAMP`,
        [key, value]
      );
    }
    // dialog_version 自增
    await global.pool.query(
      `UPDATE system_config
       SET value = (COALESCE(NULLIF(value, '')::int, 0) + 1)::text,
           updated_at = CURRENT_TIMESTAMP
       WHERE key = 'dialog_version'`
    );

    res.json({ success: true, message: '公告已保存' });
  } catch (err) {
    console.error('保存公告失败:', err);
    res.status(500).json({ error: '保存公告失败: ' + err.message });
  }
});

// ============================================================
// 管理员新增本地用户(OAuth 启用关闭自助注册后的唯一录入入口之一)
// 与 portal.js 的 /api/auth/register 保持同样的校验和 1Panel 同步逻辑
// ============================================================
router.post('/api/admin/portal-users', verifyUser, requirePermission('user:create'), async (req, res) => {
  try {
    const rawUsername = String(req.body.username || '').trim();
    const rawPassword = req.body.password;
    const rawName = String(req.body.name || '').trim() || rawUsername;
    const rawRole = String(req.body.role || 'user').trim();

    if (!rawUsername || rawUsername.length < 3 || rawUsername.length > 30) {
      return res.status(400).json({ error: '用户名需3-30位字符' });
    }
    if (!/^[\p{L}\p{N}_]+$/u.test(rawUsername)) {
      return res.status(400).json({ error: '用户名只能包含中文、英文、数字和下划线' });
    }
    if (!rawPassword || rawPassword.length < 6) {
      return res.status(400).json({ error: '密码至少6位' });
    }
    // RBAC 下 role='admin' 已失效（超管标记走 DB 设 is_portal_admin）
    if (rawRole !== 'user') {
      return res.status(400).json({ error: '角色只能是 user（RBAC 下超管标记请通过 DB 设置 is_portal_admin）' });
    }

    const existing = await global.pool.query(
      'SELECT id FROM portal_users WHERE username = $1', [rawUsername]
    );
    if (existing.rowCount > 0) {
      return res.status(409).json({ error: '用户名已存在' });
    }

    // 外部用户代建:按 provider 分支
    const provider = await readProviderName(global.pool);
    let panelUserId = null;
    let gatewayUserId = null;
    let gatewayUserGroupId = null;
    let sessionTimeout = 86400;
    let syncWarning = null;

    if (provider === 'ai-gateway') {
      try {
        const gw = await getGateway(global.pool);
        const created = await gw.createUser({ username: rawUsername, password: rawPassword, name: rawName });
        gatewayUserId = created.userId;
        gatewayUserGroupId = created.groupId ?? null;
        console.log(`[admin/portal-users] 网关创建用户成功: ${rawUsername} (gwId=${gatewayUserId}, groupId=${gatewayUserGroupId})`);
      } catch (gatewayErr) {
        console.error('[admin/portal-users] 网关创建用户失败:', gatewayErr.message);
        syncWarning = `网关创建用户失败: ${gatewayErr.message}，本地用户已创建但网关侧无此用户`;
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
            console.error('[admin/portal-users] 1Panel 创建用户失败,仍创建本地用户:', createErr.message);
            syncWarning = '1Panel 用户创建失败,本地用户已创建,请检查 1Panel 网络连接后重试';
          }
        }
      } catch (panelErr) {
        console.error('[admin/portal-users] 1Panel 查询用户失败,仍创建本地用户:', panelErr.message);
        syncWarning = '1Panel 用户查询失败,本地用户已创建,请检查 1Panel 网络连接后重试';
      }
    }

    const passwordHash = await bcrypt.hash(rawPassword, 12);
    const result = await global.pool.query(`
      INSERT INTO portal_users (panel_user_id, gateway_user_id, gateway_user_group_id, username, name, display_name, password_hash, session_timeout, status, role)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', 'user')
      RETURNING id, panel_user_id, gateway_user_id, username, name, role, status, last_login_at, created_at
    `, [panelUserId, gatewayUserId, gatewayUserGroupId, rawUsername, rawName, rawName, passwordHash, sessionTimeout]);

    const user = result.rows[0];
    // 新建用户默认分配内置 user 角色
    await global.pool.query(`
      INSERT INTO user_roles (user_id, role_id)
      SELECT $1, id FROM roles WHERE name = 'user' AND is_system = TRUE
      ON CONFLICT DO NOTHING
    `, [user.id]);
    res.json({
      user: {
        id: user.id,
        panel_user_id: user.panel_user_id,
        gateway_user_id: user.gateway_user_id,
        gateway_user_group_id: user.gateway_user_group_id,
        username: user.username,
        name: user.name,
        role: 'user',
        status: user.status,
        last_login_at: user.last_login_at,
        created_at: user.created_at,
      },
      ...(syncWarning ? { syncWarning } : {}),
    });
  } catch (err) {
    console.error('[admin/portal-users] 创建失败:', err);
    res.status(500).json({ error: '创建用户失败' });
  }
});

// ============================================================
// 第三方登录配置(管理员)
// ============================================================

function maskSecret(s) {
  if (!s || typeof s !== 'string') return '';
  if (s.length <= 4) return '***';
  return '***' + s.slice(-4);
}

router.get('/api/admin/oauth/providers', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const r = await global.pool.query(
      'SELECT provider, display_name, enabled, config, sort_order, updated_at FROM oauth_providers ORDER BY sort_order ASC'
    );
    const out = r.rows.map(row => {
      const adapter = oauthRegistry.getAdapter(row.provider);
      const config = { ...(row.config || {}) };
      if (adapter && adapter.configSchema) {
        for (const f of adapter.configSchema.fields) {
          if (f.sensitive && config[f.key]) {
            config[`${f.key}_masked`] = maskSecret(config[f.key]);
            delete config[f.key];
          }
        }
      }
      return {
        provider: row.provider,
        display_name: row.display_name,
        enabled: row.enabled,
        sort_order: row.sort_order,
        config,
        schema: adapter ? adapter.configSchema : null,
        updated_at: row.updated_at,
      };
    });
    res.json({ providers: out });
  } catch (err) {
    console.error('[admin/oauth/providers GET] failed:', err);
    res.status(500).json({ error: '查询失败' });
  }
});

router.put('/api/admin/oauth/providers/:provider', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const provider = req.params.provider;
    const adapter = oauthRegistry.getAdapter(provider);
    if (!adapter) {
      return res.status(404).json({ code: 'OAUTH_PROVIDER_NOT_FOUND', error: 'provider 未注册' });
    }
    const existing = await global.pool.query(
      'SELECT config FROM oauth_providers WHERE provider=$1', [provider]
    );
    if (existing.rowCount === 0) {
      return res.status(404).json({ code: 'OAUTH_PROVIDER_NOT_FOUND', error: 'provider 未注册' });
    }
    const oldConfig = existing.rows[0].config || {};

    const incoming = req.body.config || {};
    const merged = { ...oldConfig };
    for (const f of adapter.configSchema.fields) {
      const v = incoming[f.key];
      if (f.sensitive) {
        if (typeof v === 'string' && v.length > 0) merged[f.key] = v;
      } else if (typeof v !== 'undefined') {
        merged[f.key] = v;
      }
    }

    const wantEnabled = (req.body.enabled === true);
    if (wantEnabled) {
      for (const f of adapter.configSchema.fields) {
        if (f.required && !merged[f.key]) {
          return res.status(400).json({
            code: 'OAUTH_CONFIG_INVALID',
            error: `字段 ${f.label} 必填,启用前请先填写`
          });
        }
      }
    }

    const display_name = (typeof req.body.display_name === 'string')
      ? req.body.display_name : null;
    const sort_order = (typeof req.body.sort_order === 'number')
      ? req.body.sort_order : null;

    await global.pool.query(`
      UPDATE oauth_providers
      SET
        display_name = COALESCE($2, display_name),
        enabled = COALESCE($3, enabled),
        config = $4::jsonb,
        sort_order = COALESCE($5, sort_order),
        updated_at = CURRENT_TIMESTAMP
      WHERE provider = $1
    `, [provider, display_name, typeof req.body.enabled === 'boolean' ? req.body.enabled : null, JSON.stringify(merged), sort_order]);

    // 清缓存:若 secret 改了,旧 token 会用错的密钥继续 hit 缓存
    try {
      if (adapter && typeof adapter._getTokenCache === 'function') {
        const tc = adapter._getTokenCache();
        if (typeof tc.clear === 'function') {
          tc.clear(`${provider}:${merged.corpid}:${merged.agentid}`);
        }
      }
    } catch (e) {
      console.warn('[admin/oauth PUT] token cache clear failed (non-fatal):', e.message);
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[admin/oauth/providers PUT] failed:', err);
    res.status(500).json({ error: '保存失败' });
  }
});

router.post('/api/admin/oauth/providers/:provider/test', verifyUser, requirePermission('system:config'), async (req, res) => {
  try {
    const provider = req.params.provider;
    const adapter = oauthRegistry.getAdapter(provider);
    if (!adapter) {
      return res.status(404).json({ code: 'OAUTH_PROVIDER_NOT_FOUND', error: 'provider 未注册' });
    }

    const existing = await global.pool.query(
      'SELECT config FROM oauth_providers WHERE provider=$1', [provider]
    );
    const oldConfig = existing.rows[0]?.config || {};
    const incoming = req.body.config || {};
    const test = { ...oldConfig };
    for (const f of adapter.configSchema.fields) {
      const v = incoming[f.key];
      if (f.sensitive) {
        if (typeof v === 'string' && v.length > 0) test[f.key] = v;
      } else if (typeof v !== 'undefined') {
        test[f.key] = v;
      }
    }

    try {
      await adapter.testConnection(test);
      res.json({ ok: true });
    } catch (err) {
      console.error(`[admin/oauth/providers/${provider}/test] failed:`, err.message);
      res.json({ ok: false, code: 'OAUTH_TEST_FAILED', reason: err.message });
    }
  } catch (err) {
    console.error('[admin/oauth/providers/test] failed:', err);
    res.status(500).json({ error: '测试失败' });
  }
});

module.exports = router;
