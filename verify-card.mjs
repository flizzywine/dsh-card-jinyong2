// 《金庸群侠传2·白盒江湖MVP》自动原作一致性与剧情可达性校验器
// 每次 build.mjs 打包前自动运行，任一失败立即中断打包。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function readStatPath(statData, dotPath) {
  const parts = String(dotPath || '').trim().split('.').filter(Boolean)
  let cur = statData
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = cur[p]
  }
  return cur
}

function setStatPath(statData, dotPath, value) {
  const parts = String(dotPath || '').trim().split('.').filter(Boolean)
  let cur = statData
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}
    cur = cur[parts[i]]
  }
  cur[parts[parts.length - 1]] = value
}

function evalSingleCondition(statData, expr) {
  const raw = String(expr || '').trim()
  if (!raw || raw === '无' || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'true') return true
  if (raw.toLowerCase() === 'false') return false
  const mContain = raw.match(/^(.+?)\s+(!contains|not\s+contains|contains|不包含|包含)\s+(.+)$/i)
  if (mContain) {
    const actual = String(readStatPath(statData, mContain[1]) ?? '')
    const op = mContain[2].toLowerCase().replace(/\s+/g, ' ')
    const target = mContain[3].trim()
    const isNeg = op === '!contains' || op === 'not contains' || op === '不包含'
    return isNeg ? !actual.includes(target) : actual.includes(target)
  }
  const m = raw.match(/^(.+?)\s*(==|!=|>=|<=|>|<)\s*(.+)$/)
  if (!m) return false
  const actual = readStatPath(statData, m[1])
  const op = m[2]
  const rawExpected = m[3].trim()
  const numA = Number(actual)
  const numB = Number(rawExpected)
  const bothNum = actual !== undefined && actual !== '' && !Number.isNaN(numA) && !Number.isNaN(numB)
  if (op === '==') return String(actual ?? '') === rawExpected
  if (op === '!=') return String(actual ?? '') !== rawExpected
  if (bothNum) {
    if (op === '>=') return numA >= numB
    if (op === '<=') return numA <= numB
    if (op === '>') return numA > numB
    if (op === '<') return numA < numB
  }
  return false
}

function evalConditionExpr(statData, expr) {
  const parts = String(expr || '').split('&&').map(s => s.trim()).filter(Boolean)
  if (!parts.length) return true
  return parts.every(p => evalSingleCondition(statData, p))
}

function parseEntry(entry) {
  const rawTitle = String(entry.comment || entry.title || '').trim()
  const text = String(entry.content || '')
  const sepIdx = text.indexOf('\n---')
  const header = sepIdx >= 0 ? text.slice(0, sepIdx) : text
  const body = sepIdx >= 0 ? text.slice(sepIdx + 4).trim() : text.trim()
  const meta = {}
  const conditions = []
  const options = []
  for (const rawLine of header.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const om = line.match(/^option\s*[:：]\s*(.+)$/i)
    if (om) {
      const parts = om[1].split('|').map(s => s.trim())
      if (parts[0]) {
        options.push({
          label: parts[0],
          icon: parts[1] || '',
          tag: parts[2] || '',
          kind: parts[3] || 'choice',
          target: parts[4] || '',
          summary: parts[5] || '',
          location: parts[8] || '',
        })
      }
      continue
    }
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const val = line.slice(colon + 1).trim()
    meta[key] = val
    if (key === 'when' || key === 'condition' || key === '条件') {
      if (val && val !== '无' && val.toLowerCase() !== 'none') conditions.push(val)
    }
  }
  const plotId = String(meta.id || '').trim()
  const endCond = String(meta.end || meta['结束'] || '').trim()
  return { rawTitle, header, body, meta, conditions, options, plotId, endCond, enabled: entry.enabled !== false }
}

export function verifyCard({ quiet = false } = {}) {
  const card = JSON.parse(fs.readFileSync(path.join(__dirname, 'card.json'), 'utf8'))
  const truth = JSON.parse(fs.readFileSync(path.join(__dirname, 'swf-ground-truth.json'), 'utf8'))
  const indexSource = fs.readFileSync(path.join(__dirname, 'plugin/index.mjs'), 'utf8')
  const clientSource = fs.readFileSync(path.join(__dirname, 'plugin/client.js'), 'utf8')
  const entries = card.data?.character_book?.entries || []
  const parsed = entries.map(parseEntry)
  const byTitle = new Map(parsed.map(e => [e.rawTitle, e]))

  const errors = []
  const assert = (cond, msg) => { if (!cond) errors.push(msg) }

  // 0. 读取 [initvar]
  const initEntry = parsed.find(e => /^\[initvar\]/i.test(e.rawTitle))
  assert(Boolean(initEntry), '缺少 [initvar] 初始变量条目')
  const initStat = initEntry ? JSON.parse(entries.find(e => (e.comment || e.title) === initEntry.rawTitle).content) : {}

  // 1. 收集地图、出场映射、剧情与界面
  const mapNodes = new Map()
  const castBlocks = []
  const uiPanels = new Map()
  const plotEntries = []
  const mvuEntries = []
  for (const e of parsed) {
    if (!e.enabled) continue
    if (/^\[dsht-map\]/i.test(e.rawTitle)) {
      const id = e.rawTitle.replace(/^\[dsht-map\]\s*/i, '').trim()
      const baseEntities = []
      for (const rawLine of e.header.split('\n')) {
        const line = rawLine.trim()
        const colon = line.indexOf(':')
        if (colon < 0) continue
        const key = line.slice(0, colon).trim().toLowerCase()
        const val = line.slice(colon + 1).trim()
        if (key === 'npc' || key === 'enemy') {
          const parts = val.split('|').map(s => s.trim())
          assert(!parts.some(p => /^剧情\./.test(p)), `地图 [${id}] 仍混入了剧情条件「${line}」，请迁入 [dsht-npc]`)
          const posToken = parts.find(p => /^@/.test(p))
          assert(Boolean(posToken && /^@\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?$/.test(posToken)), `地图 [${id}] 人物「${parts[0]}」缺少合法站位坐标 @x,y`)
          if (parts[0]) baseEntities.push({ kind: key, name: parts[0] })
        }
      }
      mapNodes.set(id, { ...e, baseEntities })
    } else if (/^\[dsht-npc\]/i.test(e.rawTitle)) {
      const rawEntry = entries.find(x => (x.comment || x.title) === e.rawTitle)
      const rawText = String(rawEntry?.content || '')
      const isSingle = /^map\s*:/im.test(rawText)
      let cur = isSingle ? { source: e.rawTitle, mapId: '', cond: '', mode: 'merge', entities: [] } : null
      if (cur) castBlocks.push(cur)
      for (const rawLine of rawText.split('\n')) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#') || line === '---') continue
        const bm = !isSingle && line.match(/^\[(.+?)\s*\|\s*(.+?)\]$/)
        if (bm) {
          cur = { source: e.rawTitle, mapId: bm[1].trim(), cond: bm[2].trim(), mode: 'merge', entities: [] }
          castBlocks.push(cur)
          continue
        }
        if (!cur) continue
        const colon = line.indexOf(':')
        if (colon < 0) continue
        const key = line.slice(0, colon).trim().toLowerCase()
        const val = line.slice(colon + 1).trim()
        if (key === 'map') cur.mapId = val
        else if (key === 'when' || key === 'condition' || key === '条件') cur.cond = cur.cond ? `${cur.cond} && ${val}` : val
        else if (key === 'mode') cur.mode = val.toLowerCase() === 'replace' ? 'replace' : 'merge'
        else if (key === 'npc' || key === 'enemy') {
          const parts = val.split('|').map(s => s.trim())
          const name = parts[0]
          const posToken = parts.find(p => /^@/.test(p))
          assert(Boolean(posToken && /^@\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?$/.test(posToken)), `[dsht-npc] [${cur.mapId || e.rawTitle}] 人物「${name}」缺少合法站位坐标 @x,y`)
          if (name) cur.entities.push({ kind: key, name })
        }
      }
    } else if (/^\[dsht-choice\]/i.test(e.rawTitle)) {
      const id = e.meta.id || e.rawTitle.replace(/^\[dsht-choice\]\s*/i, '').trim()
      uiPanels.set(id, { ...e, id, priority: Number(e.meta.priority) || 10 })
    } else if (/^\[dsht-plot\]/i.test(e.rawTitle)) {
      plotEntries.push(e)
    } else if (/^\[mvu_update\]/i.test(e.rawTitle)) {
      mvuEntries.push(e)
    }
  }

  // Suite 1: 地图拓扑 & 界面目标 & when 路径校验
  const baseMvu = byTitle.get('[mvu_update] 基础状态同步')
  for (const [id, node] of mapNodes.entries()) {
    assert(Boolean(baseMvu && baseMvu.body.includes(id)), `[mvu_update] 基础状态同步 枚举表缺少地图节点「${id}」`)
    const exits = String(node.meta.exits || '').split(/[,，]/).map(s => s.trim()).filter(Boolean)
    for (const ex of exits) {
      assert(mapNodes.has(ex), `地图 [${id}] 的出口「${ex}」不存在于 [dsht-map] 中`)
    }
  }
  for (const [id, panel] of uiPanels.entries()) {
    for (const opt of panel.options) {
      if (opt.kind === 'move' && opt.target) {
        assert(mapNodes.has(opt.target), `界面 [${id}] 选项「${opt.label}」的移动目标「${opt.target}」不存在于 [dsht-map]`)
      }
      if (opt.location) {
        assert(mapNodes.has(opt.location), `界面 [${id}] 选项「${opt.label}」的地点「${opt.location}」不存在于 [dsht-map]`)
      }
    }
  }
  for (const e of parsed) {
    if (e.meta.ui_ref) {
      const um = String(e.meta.ui_ref).trim().match(/^client\.js#([A-Za-z0-9_]+)$/)
      assert(Boolean(um), `条目 [${e.rawTitle}] 的 ui_ref 格式须为 client.js#<组件名>（当前: ${e.meta.ui_ref}）`)
      if (um) {
        assert(new RegExp(`function\\s+${um[1]}\\s*\\(`).test(clientSource), `条目 [${e.rawTitle}] 的 ui_ref「${e.meta.ui_ref}」在 plugin/client.js 中未找到`)
      }
    }
    for (const cond of e.conditions) {
      for (const atom of cond.split('&&').map(s => s.trim()).filter(Boolean)) {
        const m = atom.match(/^(.+?)\s*(!contains|not\s+contains|contains|不包含|包含|==|!=|>=|<=|>|<)\s*(.+)$/i)
        if (!m) {
          errors.push(`条目 [${e.rawTitle}] 的 when 条件语法无法解析: "${atom}"`)
          continue
        }
        const varPath = m[1].trim()
        const isDynamicMapChild = /^(武学\.外功|武学\.外功熟练度|结识豪侠|剧情)\.[^.]+$/.test(varPath)
        const checkPath = isDynamicMapChild ? varPath.split('.').slice(0, -1).join('.') : varPath
        assert(readStatPath(initStat, checkPath) !== undefined, `条目 [${e.rawTitle}] 的 when 字段「${varPath}」在 [initvar] 中不存在`)
      }
    }
  }

  for (const blk of castBlocks) {
    assert(mapNodes.has(blk.mapId), `[dsht-npc] 映射目标地图「${blk.mapId}」不存在于 [dsht-map]`)
    for (const atom of blk.cond.split('&&').map(s => s.trim()).filter(Boolean)) {
      const m = atom.match(/^(.+?)\s*(!contains|not\s+contains|contains|不包含|包含|==|!=|>=|<=|>|<)\s*(.+)$/i)
      assert(Boolean(m), `[dsht-npc] [${blk.mapId}] 的条件无法解析: "${atom}"`)
      if (m) {
        const varPath = m[1].trim()
        const isDynamicMapChild = /^(武学\.外功|武学\.外功熟练度|结识豪侠|剧情)\.[^.]+$/.test(varPath)
        const checkPath = isDynamicMapChild ? varPath.split('.').slice(0, -1).join('.') : varPath
        assert(readStatPath(initStat, checkPath) !== undefined, `[dsht-npc] [${blk.mapId}] 的条件字段「${varPath}」在 [initvar] 中不存在`)
      }
    }
  }

  function resolveEntitiesFor(mapId, stat) {
    const node = mapNodes.get(mapId)
    if (!node) return []
    let list = [...node.baseEntities]
    for (const blk of castBlocks) {
      if (blk.mapId !== mapId) continue
      if (!evalCondWithPlot(stat, blk.cond)) continue
      if (blk.mode === 'replace') list = [...blk.entities]
      else {
        for (const ent of blk.entities) {
          const idx = list.findIndex(x => x.name === ent.name)
          if (idx >= 0) list[idx] = ent
          else list.push(ent)
        }
      }
    }
    return list.map(x => x.name)
  }

  // 细粒度 [dsht-plot] 节点校验（ID 唯一、有 end、when 中引用的 剧情.<id> 无悬空且无环）
  const plotNodes = new Map()
  for (const p of plotEntries) {
    if (p.meta.chance !== undefined && p.meta.chance !== '') {
      const raw = String(p.meta.chance).trim()
      const v = raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : Number(raw)
      assert(Number.isFinite(v) && v > 0 && v <= 1, `[dsht-plot] [${p.rawTitle}] 的 chance「${raw}」须在 (0, 1] 或 1%-100% 范围内`)
    }
    if (!p.plotId) continue
    assert(!plotNodes.has(p.plotId), `[dsht-plot] 节点 ID 重复: ${p.plotId}`)
    assert(Boolean(p.endCond), `[dsht-plot] 节点 [${p.plotId}] 缺少 end: 结束判定条件`)
    plotNodes.set(p.plotId, p)
  }
  const depsById = new Map()
  for (const [id, node] of plotNodes.entries()) {
    const deps = []
    for (const c of node.conditions) {
      for (const m of c.matchAll(/剧情\.([a-zA-Z0-9_]+)\s*(==|!=)\s*true/g)) {
        const refId = m[1]
        assert(plotNodes.has(refId), `[dsht-plot] 节点 [${id}] 的 when 引用了不存在的剧情节点「${refId}」`)
        if (m[2] === '==') deps.push(refId)
      }
    }
    depsById.set(id, deps)
  }
  const visitState = new Map()
  function hasCycle(id) {
    const st = visitState.get(id) || 0
    if (st === 1) return true
    if (st === 2) return false
    visitState.set(id, 1)
    for (const dep of depsById.get(id) || []) {
      if (hasCycle(dep)) return true
    }
    visitState.set(id, 2)
    return false
  }
  for (const id of plotNodes.keys()) {
    assert(!hasCycle(id), `[dsht-plot] 剧情依赖存在环路（涉及节点 ${id}）`)
  }

  function getCompletedPlotIds(stat) {
    const done = new Set()
    const plot = stat?.剧情
    if (plot && typeof plot === 'object') {
      for (const [k, v] of Object.entries(plot)) {
        if (k === '$meta') continue
        if (v === true || v === 'true' || v === 1) done.add(k)
      }
    }
    const liufu = String(plot?.刘府金盆洗手 || '')
    if (liufu === '进行中') done.add('liufu_feibin_arrive')
    else if (liufu === '大厅生变') { done.add('liufu_feibin_arrive'); done.add('liufu_escape') }
    else if (liufu === '密林遇费彬') { done.add('liufu_feibin_arrive'); done.add('liufu_escape'); done.add('liufu_chase_forest') }
    else if (liufu === '已完成') {
      done.add('liufu_feibin_arrive'); done.add('liufu_escape'); done.add('liufu_chase_forest')
      done.add('liufu_feibin_battle'); done.add('liufu_music_score')
    }
    return done
  }

  function evalCondWithPlot(stat, expr) {
    const expanded = JSON.parse(JSON.stringify(stat || {}))
    expanded.剧情 = { ...(expanded.剧情 || {}) }
    for (const id of getCompletedPlotIds(stat)) expanded.剧情[id] = true
    return evalConditionExpr(expanded, expr)
  }

  function isPlotActive(p, stat, doneSet) {
    if (p.plotId && doneSet.has(p.plotId)) return false
    if (!p.plotId && !p.conditions.length) return false
    return p.conditions.every(c => evalCondWithPlot(stat, c))
  }

  // Suite 2: 全主线状态机逐步可达性 & 剧情/UI/地图人物出场模拟
  for (const step of truth.timelineSteps || []) {
    const stat = JSON.parse(JSON.stringify(initStat))
    for (const [k, v] of Object.entries(step.patch || {})) setStatPath(stat, k, v)
    const doneSet = getCompletedPlotIds(stat)

    const hitPlots = plotEntries.filter(p => isPlotActive(p, stat, doneSet)).map(p => p.rawTitle)
    const activeNodeCount = plotEntries.filter(p => p.plotId && isPlotActive(p, stat, doneSet)).length
    assert(activeNodeCount <= 2, `[${step.id}] [dsht-plot] 活跃节点超过 O(1) 阈值（当前 ${activeNodeCount} 个）`)
    if (step.expectPlot) {
      assert(hitPlots.includes(step.expectPlot), `[${step.id}] ${step.name}：预期注入剧情「${step.expectPlot}」，实际命中: [${hitPlots.join(', ') || '无'}]`)
    } else if (step.expectPlot === null) {
      assert(hitPlots.length === 0, `[${step.id}] ${step.name}：预期不命中主线剧情，实际命中: [${hitPlots.join(', ')}]`)
    }

    const hitUis = [...uiPanels.values()]
      .filter(p => p.options.length > 0 && p.conditions.length > 0 && p.conditions.every(c => evalCondWithPlot(stat, c)))
      .sort((a, b) => b.priority - a.priority)
    const topUi = hitUis[0] || null
    if (step.expectUi) {
      assert(topUi?.id === step.expectUi, `[${step.id}] ${step.name}：预期弹出界面「${step.expectUi}」，实际命中: ${topUi?.id || '无'}`)
      if (topUi && step.expectUiOptionCount !== undefined) {
        assert(topUi.options.length === step.expectUiOptionCount, `[${step.id}] 界面 [${topUi.id}] 预期 ${step.expectUiOptionCount} 个选项，实际 ${topUi.options.length} 个`)
      }
      if (topUi && Array.isArray(step.expectUiKeywords)) {
        const joined = topUi.options.map(o => `${o.label} ${o.summary}`).join(' | ')
        for (const kw of step.expectUiKeywords) {
          assert(joined.includes(kw), `[${step.id}] 界面 [${topUi.id}] 缺少原作选项关键词「${kw}」`)
        }
      }
    } else if (step.expectUi === null) {
      assert(topUi === null, `[${step.id}] ${step.name}：预期自由探索态不弹强制抉择卡，实际命中: ${topUi?.id}`)
    }

    if (step.expectMvu) {
      const hitMvus = mvuEntries.filter(m => m.conditions.every(c => evalConditionExpr(stat, c))).map(m => m.rawTitle)
      assert(hitMvus.includes(step.expectMvu), `[${step.id}] ${step.name}：预期后台激活「${step.expectMvu}」，实际命中: [${hitMvus.join(', ') || '无'}]`)
    }

    const curLoc = stat?.位置?.当前地点
    if (curLoc && Array.isArray(step.expectEntities)) {
      const actual = resolveEntitiesFor(curLoc, stat)
      for (const name of step.expectEntities) {
        assert(actual.includes(name), `[${step.id}] ${step.name}（${curLoc}）：预期出场人物含「${name}」，实际出场: [${actual.join(', ') || '无'}]`)
      }
    }
    if (curLoc && Array.isArray(step.forbidEntities)) {
      const actual = resolveEntitiesFor(curLoc, stat)
      for (const name of step.forbidEntities) {
        assert(!actual.includes(name), `[${step.id}] ${step.name}（${curLoc}）：禁止出现人物「${name}」，实际出场: [${actual.join(', ') || '无'}]`)
      }
    }
  }

  // Suite 3: SWF 对白锚点与防串线/防幻觉检查
  for (const chk of truth.swfDialogueChecks || []) {
    const e = byTitle.get(chk.entry)
    assert(Boolean(e), `SWF 对白检查目标条目不存在: ${chk.entry}`)
    if (!e) continue
    for (const phrase of chk.mustContain || []) {
      assert(e.body.includes(phrase), `条目 [${chk.entry}] 缺少 SWF 原作锚点文本: 「${phrase}」`)
    }
  }
  for (const rule of truth.antiHallucinationRules || []) {
    const e = byTitle.get(rule.entry)
    assert(Boolean(e), `防幻觉规则目标条目不存在: ${rule.entry}`)
    if (!e) continue
    for (const bad of rule.headerMustNotContain || []) {
      assert(!e.header.includes(bad), `条目 [${rule.entry}] 头部违规包含: 「${bad}」`)
    }
    for (const bad of rule.mustNotContain || []) {
      assert(!e.body.includes(bad) && !e.header.includes(bad), `条目 [${rule.entry}] 违规包含过时设定: 「${bad}」`)
    }
  }

  // Suite 4: 插件源码状态跃迁对齐校验
  assert(
    indexSource.includes("stat.剧情.田伯光风波 = '街头初败'"),
    "plugin/index.mjs 街头战败后必须将 田伯光风波 设为 '街头初败'（不可提前跳过客栈二楼二段剧情）"
  )

  if (errors.length) {
    const report = `❌ 原作一致性与剧情门控校验失败（共 ${errors.length} 项）：\n` + errors.map((e, i) => `  ${i + 1}. ${e}`).join('\n')
    throw new Error(report)
  }
  if (!quiet) {
    console.log(`✅ 原作一致性与剧情可达性校验通过（${truth.timelineSteps.length} 步全主线仿真 + ${truth.swfDialogueChecks.length} 组 SWF 对白锚点 + 地图/变量/源码门禁全部绿灯）`)
  }
  return true
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyCard()
}
