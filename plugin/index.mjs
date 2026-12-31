import { isDeepStrictEqual } from 'node:util'

// 《金庸群侠传2·白盒江湖MVP》宿主侧插件
// 双状态空间：LLM 文字空间为权威，官方 MVU + 统一 when 条件世界书数据库 + 硬规则工具与交互 UI

export const name = 'dsh-card-jinyong2-mvp'
export const inject = ['tavern']

const REALM_NAMES = [
  '', '三流武人', '二流好手', '一流高手', '绝顶高手', '武林宗师', '天下绝伦',
]
const SKILL_EXP_THRESHOLDS = [0, 0, 20, 60, 120, 200, 300, 420, 560, 740, 1100]
function realmFromLevel(lv) {
  const n = Math.max(1, Number(lv) || 1)
  if (n >= 25) return '天下绝伦'
  if (n >= 20) return '武林宗师'
  if (n >= 15) return '绝顶高手'
  if (n >= 10) return '一流高手'
  if (n >= 5) return '二流好手'
  return '三流武人'
}
function realmTierFromLevel(lv) {
  const n = Math.max(1, Number(lv) || 1)
  if (n >= 25) return 6
  if (n >= 20) return 5
  if (n >= 15) return 4
  if (n >= 10) return 3
  if (n >= 5) return 2
  return 1
}

// 地点拓扑不再硬编码，统一从世界书 [dsht-map] + [dsht-npc] 条目实时解析！
const FALLBACK_LOCATION_META = {
  '衡阳城郊·自家茅屋': { areaType: '城镇安全区' },
  '衡阳·客栈': { areaType: '城镇安全区' },
}

const HEALTH_PATH = '/侠客/气血'
const DIRECT_BATTLE_REPORT = 'direct-battle-report'

function statPointer(path) {
  return path?.replace(/^\/stat_data(?=\/|$)/, '')
}

function touchesHealth(path) {
  const pointer = statPointer(path)
  return pointer === '' || pointer === '/侠客' || pointer === HEALTH_PATH
}

function healthAfterMedicine(healed, { appliedOperations, llmOperations, toolOperations }) {
  const touches = op => touchesHealth(op.path) || (op.op === 'move' && touchesHealth(op.from))
  if (toolOperations.some(touches)) return healed
  const writes = appliedOperations.filter(touches)
  // 绝对值已经是候选终值；只对明确的扣血 delta 更换计算起点。
  const proposals = llmOperations.filter(touches)
  if (proposals.length === 1 && proposals[0].op === 'replace' &&
      writes.length === 1 && writes[0].op === 'replace' && statPointer(writes[0].path) === HEALTH_PATH &&
      Number.isFinite(writes[0].value)) return writes[0].value
  if (!writes.every(op => statPointer(op.path) === HEALTH_PATH &&
      op.op === 'delta' && Number.isFinite(op.value) && op.value < 0)) return healed
  return writes.reduce((hp, op) => Number((hp + op.value).toPrecision(12)), healed)
}

const SHOP_CATALOG = {
  '金创药': { price: 15, kind: 'med', desc: '战斗中或行囊服用恢复 55 气血并止血' },
  '小还丹': { price: 25, kind: 'med', desc: '恢复 40 气血与 45 内力' },
  '生生造化丹': { price: 65, kind: 'med', desc: '疗伤圣药：恢复 100 气血、60 内力并解毒' },
  '霹雳弹': { price: 30, kind: 'throw', desc: '暗器：战斗中造成 40~50 点破防爆裂伤害并附加灼伤' },
  '精钢长剑': { price: 80, kind: 'equip', slot: '兵器', label: '精钢长剑（攻+14）' },
  '软猬护心甲': { price: 90, kind: 'equip', slot: '护具', label: '软猬护心甲（防+12）' },
}

// 武学目录统一从世界书 [dsht-武学] 条目实时解析

const DEFAULT_STAT_DATA = {
  侠客: {
    姓名: '无名少侠',
    门派: '江湖散人',
    称号: '寒门孝子',
    悟性: 65,
    侠义: 50,
    声望: 0,
    境界: '三流武人',
    等级: 1,
    经验: 0,
    升级经验: 100,
    修习点: 0,
    气血: 120,
    气血上限: 120,
    内力: 80,
    内力上限: 80,
    银两: 5,
    伤势: '完好',
    综合战力: 22,
  },
  位置: { 当前地点: '衡阳城郊·荒林', 区域类型: '野外险地' },
  武学: {
    内功: '无',
    轻功: '无',
    外功: {},
    外功熟练度: {},
  },
  装备: { 兵器: '无（徒手）', 护具: '粗布劲装（防+3）' },
  行囊: { 金创药: 1, 小还丹: 0, 生生造化丹: 0, 霹雳弹: 0, 金盆洗手帖: 0, 笑傲江湖曲谱: 0 },
  剧情: {
    序幕救母: '进行中',
    田伯光风波: '未触发',
    金盆洗手帖: '未触发',
    刘府金盆洗手: '未触发',
  },
  结识豪侠: {},
}

function parseBonus(text, regex) {
  const m = String(text || '').match(regex)
  return m ? Number(m[1]) || 0 : 0
}

function calcCombatPower(level, weapon, armor) {
  const lv = Math.max(1, Number(level) || 1)
  const atk = 14 + lv * 5 + parseBonus(weapon, /攻\+(\d+)/)
  const def = 4 + lv * 2 + parseBonus(armor, /防\+(\d+)/)
  return atk + def
}

function buildFighterFromStat(statData, martialMap = {}) {
  const h = statData?.侠客 || DEFAULT_STAT_DATA.侠客
  const eq = statData?.装备 || DEFAULT_STAT_DATA.装备
  const bag = statData?.行囊 || DEFAULT_STAT_DATA.行囊
  const arts = statData?.武学 || DEFAULT_STAT_DATA.武学
  const extObj = arts.外功 && typeof arts.外功 === 'object' ? arts.外功 : {}
  const lv = Math.max(1, Number(h.等级) || 1)
  const tier = realmTierFromLevel(lv)
  const maxHp = Math.max(80, Number(h.气血上限) || (100 + lv * 20))
  const maxMp = Math.max(50, Number(h.内力上限) || (65 + lv * 15))
  const hasQinggong = String(arts.轻功 || '').includes('身法') || String(arts.轻功 || '').includes('凌波')
  const agility = Math.max(15, Math.min(95, (Number(h.身法) || (22 + lv * 3)) + (hasQinggong ? 24 : 0)))
  const atk = 14 + lv * 5 + parseBonus(eq.兵器, /攻\+(\d+)/)
  const def = 4 + lv * 2 + parseBonus(eq.护具, /防\+(\d+)/)
  const expMap = arts.外功熟练度 || {}
  const basicRank = Math.max(1, Math.min(10, Number(arts.基础拳脚重数) || 1))
  const basicExp = Math.max(0, Number(expMap['普通攻击']) || 0)

  const moves = Object.entries(extObj)
    .filter(([k, v]) => !k.startsWith('$') && Number(v) > 0)
    .map(([name, rank]) => {
      const meta = martialMap[name] || { name, kind: '外功', mpCost: 12, basePow: 20, effect: '', desc: '武学招式', body: '' }
      const rk = Math.max(1, Math.min(10, Number(rank) || 1))
      return {
        name,
        rank: rk,
        exp: Math.max(SKILL_EXP_THRESHOLDS[rk] || 0, Number(expMap[name]) || 0),
        mpCost: meta.mpCost ?? 12,
        basePow: meta.basePow ?? 22,
        effect: meta.effect || '',
        desc: meta.desc || '武学招式',
      }
    })
  return {
    name: h.姓名 || '无名少侠',
    sect: h.门派 || '江湖散人',
    realm: h.境界 || realmFromLevel(lv),
    realmLevel: tier,
    level: lv,
    agility,
    wuxing: Number(h.悟性) || 65,
    basicRank,
    basicExp,
    neigong: arts.内功 || '无',
    qinggong: arts.轻功 || '无',
    hp: Math.max(1, Math.min(maxHp, Number(h.气血) || maxHp)),
    maxHp,
    mp: Math.max(0, Math.min(maxMp, Number(h.内力) || maxMp)),
    maxMp,
    atk,
    def,
    moves,
    hasFleeBoost: String(arts.轻功 || '').includes('华山身法'),
    inventory: {
      '金创药': Math.max(0, Number(bag['金创药']) || 0),
      '小还丹': Math.max(0, Number(bag['小还丹']) || 0),
      '生生造化丹': Math.max(0, Number(bag['生生造化丹']) || 0),
      '霹雳弹': Math.max(0, Number(bag['霹雳弹']) || 0),
    },
  }
}

export function apply(ctx) {
  const tavern = ctx.tavern
  if (!tavern || tavern.apiVersion < 2) return
  const structuredBattle = tavern.capabilities?.toolSettlementResults === 1
  const durableDirectBattle = ['publishOutput', 'readOutput', 'getTimeline'].every(key => typeof tavern[key] === 'function')

  // 显式单局轮次状态机（杜绝轮间瞬态闪现、跨轮数据串位与异步竞态）：
  // phase: 'idle'（稳定态，可为最新轮展示抉择卡） | 'in_turn'（轮前行动/战斗结算/正文流式进行中，禁止为旧轮计算任何新抉择卡）
  const turnScratch = new Map() // gameId -> 本轮工作变量、正文基线及行动来源
  const roamBuffer = new Map() // gameId -> 本轮漫游日志和待写入的差分
  const roamByChat = new Map() // 宿主结算按 chatId 定位，两张表引用同一个缓冲记录
  const pendingActivities = new Map()
  const recentActivityByGame = new Map()
  const modelToolCalls = new Map()
  const modelToolBatches = new Map()
  let modelToolSequence = 0

  function atBase(record, state) {
    return record && state && record.baseTurn === state.turn && record.baseVersion === state.textVersion
  }

  function clearRoam(gameId) {
    const roam = roamBuffer.get(gameId)
    if (roam?.chatId && roamByChat.get(roam.chatId) === roam) roamByChat.delete(roam.chatId)
    roamBuffer.delete(gameId)
  }

  function clearWorkingTurn(gameId) {
    clearRoam(gameId)
    turnScratch.delete(gameId)
    modelToolBatches.delete(gameId)
  }

  function discardBattle(gameId) {
    const pending = pendingActivities.get(gameId)
    if (pending) {
      pendingActivities.delete(gameId)
      pending.reject(new Error('交锋所属剧情已变化'))
      void tavern.publishState({ gameId, name: 'jy-activity', data: null }).catch(() => {})
    }
    recentActivityByGame.delete(gameId)
  }

  tavern.onTimelineChanged?.(({ gameId, kind }) => {
    if (kind !== 'fork') {
      clearWorkingTurn(gameId)
      if (kind !== 'regenerate' || pendingActivities.has(gameId)) discardBattle(gameId)
    }
  })
  tavern.onGameRemoved?.(({ gameId }) => clearWorkingTurn(gameId))
  try {
    tavern.on?.('turn-discarded', ({ gameId }) => {
      if (turnScratch.get(gameId)?.foregroundRequest) turnScratch.delete(gameId)
      discardBattle(gameId)
    })
  } catch {}

  function panelConsumptions(statData) {
    return Array.isArray(statData?.jyPanelConsumptions) ? statData.jyPanelConsumptions : []
  }

  function applyPointerSet(stat, setMap) {
    if (!stat || !setMap || typeof setMap !== 'object') return
    for (const [rawPath, val] of Object.entries(setMap)) {
      const parts = String(rawPath).replace(/^\/+/, '').split('/').filter(Boolean)
      if (!parts.length) continue
      let cur = stat
      for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}
        cur = cur[parts[i]]
      }
      cur[parts[parts.length - 1]] = val
    }
  }

  function isGameInTurn(gameId) {
    return turnScratch.get(gameId)?.phase === 'in_turn'
  }

  function getEffectiveStatData(gameId, fallbackStat) {
    const scratch = gameId ? turnScratch.get(gameId) : null
    if (scratch?.statData && scratch.phase === 'in_turn') return scratch.statData
    return fallbackStat || scratch?.statData || null
  }

  async function isOwnGame(gameId) {
    if (!gameId) return false
    try {
      const cardId = await tavern.getGameCardId({ gameId })
      return Boolean(cardId)
    } catch {
      return false
    }
  }

  async function readWorkingStatData(gameId, state, { ignorePrepared = false } = {}) {
    const ts = state ?? await tavern.getTurnState({ gameId }).catch(() => null)
    const turn = Number(ts?.turn) || 0
    const previous = turnScratch.get(gameId)
    const cached = ignorePrepared && previous?.preparedAction ? null : previous
    const roam = roamBuffer.get(gameId)
    if (atBase(cached, ts) && (cached.phase === 'in_turn' || (roam?.ready && atBase(roam, ts)))) {
      return cached.statData
    }
    if (!ts?.settled && cached?.phase === 'in_turn' && cached.baseTurn + 1 === turn && cached.baseTurn > 0) {
      const base = await tavern.getTurn({ gameId, turn: cached.baseTurn }).catch(() => null)
      if (atBase(cached, base) && turnScratch.get(gameId) === cached) return cached.statData
    }

    // 旧版 gameData.statData 没有正文版本，不能确认属于当前剧情线。
    let official = ts?.variables?.stat_data
    for (let t = turn; !official && t >= 1; t--) {
      const rec = await tavern.getTurn({ gameId, turn: t }).catch(() => null)
      if (!rec?.textVersion || (t === turn && rec.textVersion !== ts.textVersion)) continue
      official = rec.variables?.stat_data
    }
    const stat = structuredClone(official || DEFAULT_STAT_DATA)
    // 兼容旧存档地点名。
    if (stat.位置?.当前地点 === '衡阳·回雁客栈') stat.位置.当前地点 = '衡阳·客栈'
    if (stat.位置?.当前地点 === '衡阳·回雁客栈二楼') stat.位置.当前地点 = '衡阳·客栈二楼'
    return stat
  }

  async function syncStatToOfficialMvu(gameId, statData, expected) {
    if (typeof tavern.setVariables !== 'function' || !gameId || !statData) return false
    try {
      const ts = await tavern.getTurnState({ gameId })
      if (!ts || !ts.settled || !ts.turn || !ts.textVersion || (expected && !atBase(expected, ts))) return false
      const rec = await tavern.getTurn({ gameId, turn: ts.turn }).catch(() => null)
      if (rec?.textVersion !== ts.textVersion || !rec.variables?.stat_data) return false
      const curVars = structuredClone(rec.variables)
      curVars.stat_data = JSON.parse(JSON.stringify(statData))
      await tavern.setVariables({ gameId, turn: ts.turn, textVersion: ts.textVersion, variables: curVars })
      return true
    } catch {
      return false
    }
  }

  async function publishBattleScratch(gameId, statData, ts, { phase, hardSet, foregroundRequest }) {
    const turn = Number(ts?.turn) || 0
    const prevScratch = turnScratch.get(gameId)
    const nextPhase = phase || prevScratch?.phase || 'idle'
    turnScratch.set(gameId, {
      baseTurn: prevScratch?.phase === 'in_turn' ? prevScratch.baseTurn : turn,
      baseVersion: prevScratch?.phase === 'in_turn' ? prevScratch.baseVersion : ts?.textVersion,
      statData,
      phase: nextPhase,
      preparedAction: prevScratch?.preparedAction,
      foregroundRequest,
      hardSet: hardSet ? { ...(prevScratch?.hardSet || {}), ...hardSet } : prevScratch?.hardSet,
    })
    await tavern.publishState({ gameId, name: 'jy-state', data: { statData } }).catch(() => {})
  }

  // 1. 官方 MVU 控制器：派生综合战力 + 消费地图/行囊行动小卡片
  if (tavern.capabilities?.mvuController === 1 && typeof tavern.registerMvuController === 'function') {
    try {
      tavern.registerMvuController({
        name: 'jinyong2-mvp-derived',
        classification: { '/jyPanelConsumptions': 'code' },
        async tick(mvuCtx) {
          const pa = mvuCtx?.playerAction
          const action = pa?.name === 'jianghu_action' ? pa.data : null
          let setMap = action?.set ? { ...action.set } : null
          let medicineHealth = action?.medicineHealth === true
          // 若玩家未点按钮而是直接在输入框打字发送，自动把静默累积的场景漫游状态差分并入官方 MVU
          if (!setMap && mvuCtx?.chatId && mvuCtx.branchId) {
            const buf = roamByChat.get(mvuCtx.chatId)
            if (buf?.branchId === mvuCtx.branchId && buf.targetTurn === mvuCtx.turn && Object.keys(buf.mvuSet).length) {
              const base = await tavern.getTurn({ gameId: buf.gameId, turn: buf.baseTurn }).catch(() => null)
              if (atBase(buf, base) && roamByChat.get(mvuCtx.chatId) === buf) {
                setMap = { ...buf.mvuSet }
                medicineHealth = buf.medicineHealth === true
              }
            }
          }
          const CANONICAL_LOCS = new Set([
            '衡阳城郊·自家茅屋', '衡阳城郊·荒林', '衡阳城·长街', '衡阳·客栈',
            '衡阳·客栈二楼', '衡阳·回春医馆', '衡阳·刘正风府邸', '华山派·正气堂', '华山·思过崖',
          ])
          const snapLoc = (raw) => {
            const s = String(raw || '').trim()
            if (!s || CANONICAL_LOCS.has(s)) return s
            if (/二楼/.test(s)) return '衡阳·客栈二楼'
            if (/客栈/.test(s)) return '衡阳·客栈'
            if (/医馆/.test(s)) return '衡阳·回春医馆'
            if (/刘府|刘正风/.test(s)) return '衡阳·刘正风府邸'
            if (/思过崖|华山之巅/.test(s)) return '华山·思过崖'
            if (/华山|正气堂/.test(s)) return '华山派·正气堂'
            if (/茅屋|主角家/.test(s)) return '衡阳城郊·自家茅屋'
            if (/城外|官道|城墙|荒林|山林|野外|树林/.test(s)) return '衡阳城郊·荒林'
            if (/衡阳/.test(s)) return '衡阳城·长街'
            return '衡阳城郊·荒林'
          }
          const root = mvuCtx.state || {}
          if (medicineHealth && Number.isFinite(setMap?.[HEALTH_PATH])) {
            setMap[HEALTH_PATH] = healthAfterMedicine(setMap[HEALTH_PATH], mvuCtx)
          }
          // These are successful tool outputs that were adopted with this reply.
          // A background delta or an identifier in prose cannot attest another injury.
          for (const result of mvuCtx.toolSettlementResults || []) {
            if (result.tool === 'jy_battle' && result.data?.kind === 'battle' && Number.isFinite(result.data.set?.[HEALTH_PATH])) {
              setMap = { ...setMap, ...result.data.set }
            }
          }
          const operations = []
          // 只有写入正式正文的行动会进入 tick；消费跟该版正文的 MVU 一起提交。
          if (pa?.name === 'jianghu_action' && pa.requestId && Array.isArray(pa.data?.panelIds) && pa.data.panelIds.length) {
            const previous = panelConsumptions(root).filter(item => !pa.data.panelIds.includes(item?.panelId))
            operations.push({
              op: Object.hasOwn(root, 'jyPanelConsumptions') ? 'replace' : 'add',
              path: '/jyPanelConsumptions',
              value: [...previous, ...pa.data.panelIds.map(panelId => ({ panelId, turn: mvuCtx.turn, requestId: pa.requestId }))],
            })
          }
          const curLocVal = root?.位置?.当前地点
          // 无论本轮是否来自玩家行动，只要 MVU 写入了枚举表之外的野地名，强制压缩回 9 个标准枚举值之一
          if (curLocVal && !CANONICAL_LOCS.has(curLocVal)) {
            const snapped = snapLoc(curLocVal)
            operations.push({ op: 'replace', path: '/位置/当前地点', value: snapped })
            if (snapped === '衡阳城郊·荒林') operations.push({ op: 'replace', path: '/位置/区域类型', value: '野外险地' })
          }
          if (!setMap || !Object.keys(setMap).length) {
            return operations.length ? { operations } : undefined
          }
          // 位置变量由「程序 + LLM 共管」：若本轮后台 MVU LLM 已根据正文末尾剧情把主角移动到了新地点，tick 不得把它覆盖回战前/开场地点！
          const llmTouchedLoc = (Array.isArray(mvuCtx?.llmOperations) ? mvuCtx.llmOperations : [])
            .some(op => {
              const p = String(op?.path || '').replace(/^\/stat_data(?=\/|$)/, '')
              return p === '/位置/当前地点' || p === '/位置'
            })
          for (const [rawPath, value] of Object.entries(setMap)) {
            if (llmTouchedLoc && (rawPath === '/位置/当前地点' || rawPath === '/位置/区域类型')) continue
            const parts = String(rawPath).replace(/^\/+/, '').split('/').filter(Boolean)
            if (!parts.length) continue
            let cur = root
            let exists = true
            for (const seg of parts) {
              if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, seg)) {
                cur = cur[seg]
              } else {
                exists = false
                break
              }
            }
            operations.push({ op: exists ? 'replace' : 'add', path: rawPath, value })
          }
          return { operations }
        },
        derived: {
          '/侠客/综合战力': {
            deps: ['/侠客/等级', '/装备/兵器', '/装备/护具'],
            onPanelEdit: true,
            compute: ({ get }) => calcCombatPower(get('/侠客/等级') || 1, get('/装备/兵器'), get('/装备/护具')),
          },
        },
      })
    } catch {}
  }

  // 1.5 注册 PlayerAction：支持地图移动、客栈歇脚、买卖、吃药、穿戴与多动作 batch 组合
  if (tavern.capabilities?.playerAction === 1 && typeof tavern.registerPlayerAction === 'function') {
    try {
      const runSingleAction = (stat, p, mapNodes) => {
        const h = stat.侠客 || (stat.侠客 = { ...DEFAULT_STAT_DATA.侠客 })
        const bag = stat.行囊 || (stat.行囊 = {})
        const eq = stat.装备 || (stat.装备 = {})
        const locObj = stat.位置 || (stat.位置 = {})
        const kind = String(p?.kind || '')
        const set = {}

        const areaTypeOf = loc => mapNodes?.[loc]?.areaType || FALLBACK_LOCATION_META[loc]?.areaType || '城镇安全区'
        const hasLoc = loc => Boolean(loc && (mapNodes?.[loc] || FALLBACK_LOCATION_META[loc]))

        const moveTo = loc => {
          if (!hasLoc(loc)) return
          locObj.当前地点 = loc
          locObj.区域类型 = areaTypeOf(loc)
          set['/位置/当前地点'] = loc
          set['/位置/区域类型'] = locObj.区域类型
        }

        if (kind === 'move') {
          const loc = String(p.location || '')
          if (!hasLoc(loc)) throw new Error(`未知地点：${loc}`)
          moveTo(loc)
          const note = String(p.note || '').trim()
          return {
            text: note ? `前往【${loc}】，${note}` : `动身前往【${loc}】。`,
            set,
            prompt: `【江湖行迹已确认】主角已抵达「${loc}」（${areaTypeOf(loc)}）。请自然描绘此地氛围与在场人物${note ? `，并承接主角意图：${note}` : ''}。`,
          }
        }

        if (kind === 'inn_rest') {
          moveTo('衡阳·客栈')
          const isFree = stat?.剧情?.刘府金盆洗手 !== '已完成'
          const cost = isFree ? 0 : 10
          const silver = Number(h.银两) || 0
          if (silver < cost) throw new Error(`银两不足：客栈住店歇脚需 ${cost} 两，当前仅余 ${silver} 两`)
          h.银两 = silver - cost
          h.气血 = Number(h.气血上限) || 120
          h.内力 = Number(h.内力上限) || 80
          h.伤势 = '完好'
          set['/侠客/银两'] = h.银两
          set['/侠客/气血'] = h.气血
          set['/侠客/内力'] = h.内力
          set['/侠客/伤势'] = '完好'
          return {
            text: isFree
              ? '在客栈免费开房歇息一晚，恢复气血与内力。'
              : '在客栈付十两银子开房歇息一晚，恢复气血与内力。',
            set,
            prompt: isFree
              ? `【客栈歇脚已结算】刘三爷金盆洗手期间本店食宿免费（余银 ${h.银两} 两），气血与内力已回满，伤势痊愈。`
              : `【客栈歇脚已结算】花费 10 两银子（余 ${h.银两} 两），气血与内力已回满，伤势痊愈。`,
          }
        }

        if (kind === 'shop_buy') {
          const item = String(p.item || '')
          const qty = Math.max(1, Math.min(10, Number(p.quantity) || 1))
          const info = SHOP_CATALOG[item]
          if (!info) throw new Error(`未知商品：${item}`)
          const total = info.price * qty
          const silver = Number(h.银两) || 0
          if (silver < total) throw new Error(`银两不足：需要 ${total} 两，当前仅余 ${silver} 两`)
          moveTo(info.kind === 'med' ? '衡阳·回春医馆' : '衡阳城·市集长街')
          h.银两 = silver - total
          bag[item] = (Number(bag[item]) || 0) + qty
          set['/侠客/银两'] = h.银两
          set[`/行囊/${item}`] = bag[item]
          return {
            text: `花费 ${total} 两银子购入【${item}×${qty}】。`,
            set,
            prompt: `【交易已硬结算】已扣除 ${total} 两银子（余 ${h.银两} 两），行囊现有 ${item}×${bag[item]}。`,
          }
        }

        if (kind === 'equip') {
          const item = String(p.item || '')
          const info = SHOP_CATALOG[item]
          if (!info || info.kind !== 'equip') throw new Error(`不可装备：${item}`)
          const owned = Number(bag[item]) || 0
          if (owned <= 0) throw new Error(`行囊中没有「${item}」`)
          bag[item] = owned - 1
          eq[info.slot] = info.label
          set[`/行囊/${item}`] = bag[item]
          set[`/装备/${info.slot}`] = info.label
          return {
            text: `换上【${info.label}】。`,
            set,
            prompt: `【装备更换已硬结算】已穿戴「${info.label}」至「${info.slot}」位。`,
          }
        }

        if (kind === 'use_item') {
          const item = String(p.item || '')
          const owned = Number(bag[item]) || 0
          if (owned <= 0) throw new Error(`行囊中没有「${item}」`)
          bag[item] = owned - 1
          set[`/行囊/${item}`] = bag[item]
          const maxHp = Number(h.气血上限) || 120
          const maxMp = Number(h.内力上限) || 80
          // 药物没有改变的数值不应覆盖随后发生的剧情变化。
          const updateHero = (key, value) => {
            if (h[key] !== value) set[`/侠客/${key}`] = value
            h[key] = value
          }
          if (item === '金创药') {
            updateHero('气血', Math.min(maxHp, (Number(h.气血) || maxHp) + 55))
            if (h.气血 >= maxHp * 0.7) updateHero('伤势', '完好')
            return { text: '服下【金创药】疗伤。', set, prompt: `【服药已结算】金创药 -1，气血恢复至 ${h.气血}/${maxHp}。` }
          }
          if (item === '小还丹') {
            updateHero('气血', Math.min(maxHp, (Number(h.气血) || maxHp) + 40))
            updateHero('内力', Math.min(maxMp, (Number(h.内力) || maxMp) + 45))
            return { text: '服下【小还丹】回气调息。', set, prompt: `【服药已结算】小还丹 -1，气血 ${h.气血}/${maxHp}，内力 ${h.内力}/${maxMp}。` }
          }
          if (item === '生生造化丹') {
            updateHero('气血', Math.min(maxHp, (Number(h.气血) || maxHp) + 100))
            updateHero('内力', Math.min(maxMp, (Number(h.内力) || maxMp) + 60))
            updateHero('伤势', '完好')
            return { text: '服下疗伤圣药【生生造化丹】。', set, prompt: `【服药已结算】生生造化丹 -1，气血 ${h.气血}/${maxHp}，内力 ${h.内力}/${maxMp}，伤势痊愈。` }
          }
          return { text: `动用行囊中的【${item}】。`, set, prompt: `【物品消耗已结算】${item} -1，请结合场景描写效果。` }
        }

        if (kind === 'challenge_enemy') {
          const loc = String(p.location || '')
          if (hasLoc(loc)) moveTo(loc)
          const target = String(p.target || '江湖恶徒').trim()
          const title = String(p.title || '江湖好手').trim()
          const hp = Number(p.hp) || 90
          const atk = Number(p.atk) || 14
          return {
            text: `主动上前挑战【${target}】以磨砺武艺！`,
            set,
            prompt: `【主动挑战已确认】主角在「${locObj.当前地点}」主动向「${target}（${title}）」发起交锋练级。请立即调用 jy_battle(enemy_name="${target}", enemy_title="${title}", enemy_hp=${hp}, enemy_atk=${atk}) 进入硬规则回合制战斗！`,
          }
        }

        if (kind === 'interact_npc') {
          const loc = String(p.location || '')
          if (hasLoc(loc)) moveTo(loc)
          const npc = String(p.npc || '').trim()
          const intent = String(p.intent || '上前拱手交谈').trim()
          return {
            text: `上前找【${npc}】，${intent}。`,
            set,
            prompt: `【NPC 交互已确认】主角在「${locObj.当前地点}」主动上前与「${npc}」交互，意图：${intent}。请自然推进与该人物的对话、切磋或拜师剧情。`,
          }
        }

        if (kind === 'story_choice') {
          const loc = String(p.location || '')
          if (loc && hasLoc(loc)) moveTo(loc)
          const label = String(p.label || '做出抉择').trim()
          const summary = String(p.summary || label).trim()
          const moveNote = loc && hasLoc(loc) ? `主角已动身抵达「${locObj.当前地点}」（${locObj.区域类型}）。` : ''
          return {
            text: summary,
            set,
            prompt: `【剧情选项已确认】${moveNote}主角选择了「${label}」：${summary}。请承接这一选择自然推进剧情并按规则结算相关工具与变量。`,
          }
        }

        if (kind === 'battle_report') {
          const outcomeLabel = String(p.outcomeLabel || '交锋结束').trim()
          const textReport = String(p.textReport || outcomeLabel).trim()
          if (p.mvuSet && typeof p.mvuSet === 'object') {
            Object.assign(set, p.mvuSet)
            applyPointerSet(stat, set)
          }
          return {
            text: `刚刚结束了一场江湖交锋：${outcomeLabel}。`,
            set,
            prompt: `【硬规则回合制战斗已结算，无需再次调用 jy_battle】\n${textReport}\n\n请直接承接以上战斗结果与交战过程，自然描写战后剧情发展与人物反应。`,
          }
        }

        if (kind === 'scene_session') {
          const logs = Array.isArray(p.logs) ? p.logs.map(s => String(s || '').trim()).filter(Boolean) : []
          if (p.mvuSet && typeof p.mvuSet === 'object') {
            applyPointerSet(stat, p.mvuSet)
            Object.assign(set, p.mvuSet)
          }
          const finalLoc = String(p.finalLocation || stat?.位置?.当前地点 || '')
          if (finalLoc && hasLoc(finalLoc)) moveTo(finalLoc)
          const deepTalk = p.deepTalk && p.deepTalk.npc ? p.deepTalk : null
          const shortSummary = logs.length
            ? logs.slice(0, 4).join('；') + (logs.length > 4 ? ` 等共 ${logs.length} 项` : '')
            : (deepTalk ? `在【${locObj.当前地点}】上前与【${deepTalk.npc}】深入交谈` : `在【${locObj.当前地点}】漫游一番`)
          const logBlock = logs.length
            ? logs.map((l, i) => `${i + 1}. ${l}`).join('\n')
            : '（无额外前置步骤）'
          const deepNote = deepTalk
            ? `\n\n【收尾重点·深入交谈】主角最终停留在「${locObj.当前地点}」，正面向「${deepTalk.npc}」展开深入交流（意图：${deepTalk.intent || '交谈推进剧情'}）。请自然铺开对话并推进对应剧情。`
            : `\n\n【收尾状态】主角当前停留在「${locObj.当前地点}」（气血 ${h.气血}/${h.气血上限}，内力 ${h.内力}/${h.内力上限}，银两 ${h.银两} 两）。请将上述连续行迹自然融合成一段流畅的武侠正文，无需重复结算已完成的数值变动。`
          return {
            text: `完成本段江湖行程：${shortSummary}。`,
            set,
            prompt: `【过程型场景交互已硬结算（共 ${logs.length} 步）】\n以下交互已在前端 2.5D 场景中按顺序完成且数值全部硬结算完毕：\n${logBlock}${deepNote}`,
          }
        }

        throw new Error(`不支持的江湖行动类型：${kind}`)
      }

      tavern.registerPlayerAction({
        name: 'jianghu_action',
        async prepare({ gameId, requestId, payload, state }) {
          if (!await isOwnGame(gameId)) throw new Error('非本人物卡对局')
          const tsPrep = state ?? await tavern.getTurnState({ gameId }).catch(() => null)
          const baseTurn = Number(tsPrep?.turn) || 0
          const previousScratch = turnScratch.get(gameId)
          const uncommittedAction = previousScratch?.preparedAction && atBase(previousScratch, tsPrep)
          const roam = roamBuffer.get(gameId)
          const pendingRoam = atBase(roam, tsPrep) ? roam : null
          const stat = JSON.parse(JSON.stringify(await readWorkingStatData(gameId, tsPrep, { ignorePrepared: true })))
          if (uncommittedAction) applyPointerSet(stat, pendingRoam?.mvuSet)
          const { nodes: mapNodes } = await loadMapFromWorldbook(gameId, stat)
          let p = payload || {}
          if (durableDirectBattle && p.kind === 'battle_report') {
            const [report, timeline] = await Promise.all([
              tavern.readOutput({ gameId, turn: baseTurn, plugin: name, name: DIRECT_BATTLE_REPORT }),
              tavern.getTimeline({ gameId }),
            ])
            if (report?.turn !== baseTurn || report.textVersion !== tsPrep?.textVersion ||
                !timeline.branchId || report.value?.branchId !== timeline.branchId ||
                !p.activityId || report.value.activityId !== p.activityId || requestId !== p.activityId) {
              throw new Error('没有属于当前正文的交锋战报，请刷新后重试')
            }
            p = { ...report.value.summary, kind: 'battle_report' }
          }
          const batch = p.kind === 'batch' && Array.isArray(p.actions) && p.actions.length
          const actions = batch ? p.actions.slice(0, 6) : [p]
          if (durableDirectBattle && batch && actions.some(action => action?.kind === 'battle_report')) {
            throw new Error('交锋战报需要单独提交')
          }
          const requestedPanels = new Set(actions.flatMap(action => Array.isArray(action?.panelIds) && action.kind === 'battle_report'
            ? action.panelIds
            : [action?.panelId]).filter(id => typeof id === 'string' && id))
          const panelIds = requestedPanels.size
            ? Object.keys((await loadUiPanelsFromWorldbook(gameId)).panels).filter(id => requestedPanels.has(id))
            : []
          const consumption = panelIds.length ? { panelIds } : {}
          if (batch) {
            const combinedSet = { ...pendingRoam?.mvuSet }
            const texts = []
            const prompts = []
            let medicineHealth = pendingRoam?.medicineHealth === true
            for (const sub of actions) {
              const r = runSingleAction(stat, sub, mapNodes)
              if (Object.hasOwn(r.set, HEALTH_PATH)) medicineHealth = sub.kind === 'use_item'
              Object.assign(combinedSet, r.set)
              texts.push(r.text)
              prompts.push(r.prompt)
            }
            turnScratch.set(gameId, { baseTurn, baseVersion: tsPrep?.textVersion, statData: stat, phase: 'in_turn', preparedAction: true, hardSet: combinedSet })
            await tavern.publishState({ gameId, name: 'jy-state', data: { statData: stat } }).catch(() => {})
            return {
              text: texts.join('随后'),
              data: { kind: 'batch', set: combinedSet,
                ...(medicineHealth && !actions.some(sub => sub.kind === 'battle_report') ? { medicineHealth } : {}),
                ...consumption },
              prompt: `【本轮组合江湖行动已全部硬结算（共 ${texts.length} 项）】\n${prompts.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n请在一轮连贯武侠正文中自然承接上述行动。`,
            }
          }
          const single = runSingleAction(stat, p, mapNodes)
          const medicineHealth = Object.hasOwn(single.set, HEALTH_PATH)
            ? p.kind === 'use_item'
            : p.kind !== 'battle_report' && pendingRoam?.medicineHealth === true
          // 自动合并静默累积的场景漫游日志与状态差分，同时写入可见输入气泡 (mergedText) 与模型提示词 (mergedPrompt)
          const priorSet = !uncommittedAction && atBase(previousScratch, tsPrep) ? previousScratch.hardSet : null
          let mergedSet = { ...priorSet, ...single.set }
          let mergedText = single.text
          let mergedPrompt = single.prompt
          if (pendingRoam && (pendingRoam.logs.length || Object.keys(pendingRoam.mvuSet).length)) {
            mergedSet = { ...pendingRoam.mvuSet, ...mergedSet }
            if (p.kind !== 'scene_session' && pendingRoam.logs.length) {
              const trail = pendingRoam.logs.join('；')
              mergedText = `${trail}；随后${single.text}`
              mergedPrompt = `【本轮前置场景交互已全部硬结算（共 ${pendingRoam.logs.length} 步，请在正文开头自然交代主角一路行踪，切勿跳过直接凭空瞬移）】\n${pendingRoam.logs.map((l, i) => `${i + 1}. ${l}`).join('\n')}\n\n${single.prompt}`
            }
            pendingRoam.targetTurn = baseTurn + 1
          }
          turnScratch.set(gameId, { baseTurn, baseVersion: tsPrep?.textVersion, statData: stat, phase: 'in_turn', preparedAction: true, hardSet: mergedSet })
          await tavern.publishState({ gameId, name: 'jy-state', data: { statData: stat } }).catch(() => {})
          return { text: mergedText, data: { kind: p.kind, set: mergedSet, ...(medicineHealth ? { medicineHealth } : {}), ...consumption }, prompt: mergedPrompt }
        },
      })
    } catch {}
  }

  // 2. 通用世界书条件引擎（when / weight / boost / module），驱动所有非常驻条目、[plot_dag]、[tool_module]、[world_event]
  function readStatPath(statData, dotPath) {
    const rawPath = String(dotPath || '').trim()
    if (rawPath.startsWith('剧情.')) {
      const key = rawPath.slice('剧情.'.length).trim()
      if (/^liufu_/.test(key)) return getCompletedPlotIds(statData).has(key)
    }
    const parts = rawPath.split('.').filter(Boolean)
    let cur = statData
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object') return undefined
      cur = cur[p]
    }
    return cur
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

  function parseRuleEntry(entry) {
    const rawTitle = String(entry.title || entry.comment || '').trim()
    const title = rawTitle.replace(/^\[[^\]]+\]\s*/i, '').trim() || rawTitle || '未命名'
    const text = String(entry.content || '')
    const sepIdx = text.indexOf('\n---')
    // 无 `---` 分隔线的纯键值条目（如 [dsht-choice] / [dsht-npc]）同样解析头部元信息与 when 条件
    const isKeyValOnly = sepIdx < 0 && /^(id|map|mode|when|condition|条件|priority|title|option|npc|enemy)\s*:/im.test(text)
    const header = sepIdx >= 0 ? text.slice(0, sepIdx) : (isKeyValOnly ? text : '')
    const body = (sepIdx >= 0 ? text.slice(sepIdx + 4) : (isKeyValOnly ? '' : text)).trim()

    let baseWeight = 10
    let moduleName = ''
    const meta = {}
    const conditions = []
    const boosts = []

    for (const rawLine of header.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      const colon = line.indexOf(':')
      if (colon < 0) continue
      const key = line.slice(0, colon).trim().toLowerCase()
      const val = line.slice(colon + 1).trim()
      meta[key] = val
      if (key === 'weight' || key === '权重') {
        const n = Number(val)
        if (Number.isFinite(n) && n >= 0) baseWeight = n
      } else if (key === 'when' || key === 'condition' || key === '条件') {
        if (val && val !== '无' && val.toLowerCase() !== 'none') conditions.push(val)
      } else if (key === 'boost' || key === '加权') {
        const bm = val.match(/^(.+?)\s*=>\s*([+-]?\d+)$/)
        if (bm) boosts.push({ expr: bm[1].trim(), delta: Number(bm[2]) || 0 })
      } else if (key === 'module') {
        moduleName = val
      }
    }
    const plotId = String(meta.id || '').trim()
    const endCond = String(meta.end || meta['结束'] || '').trim()
    const sideEffect = String(meta['side-effect'] || meta.side_effect || '').trim()
    const repeatable = String(meta.repeatable || '').toLowerCase() === 'true'
    let chance = 1
    if (meta.chance !== undefined && meta.chance !== '') {
      const rawChance = String(meta.chance).trim()
      const parsedChance = rawChance.endsWith('%') ? Number(rawChance.slice(0, -1)) / 100 : Number(rawChance)
      if (Number.isFinite(parsedChance) && parsedChance >= 0 && parsedChance <= 1) chance = parsedChance
    }
    const cooldown = Math.max(0, Number(meta.cooldown) || 0)
    return { title, rawTitle, enabled: entry.enabled !== false, baseWeight, module: moduleName, meta, conditions, boosts, plotId, endCond, sideEffect, repeatable, chance, cooldown, body }
  }

  // 每局每轮的随机 [dsht-plot] 抽签缓存（保证同一轮前台引导与后台 end: 判定看到同一个结果，刷新不漂移）
  const turnPlotRollByGame = new Map()
  const repeatableCooldownByGame = new Map()

  function resolveActivePlotRefs(gameId, entries, effStat, doneSet, turnNum) {
    const detRefs = new Set()
    const randCandidates = []
    const cdMap = repeatableCooldownByGame.get(gameId) || {}

    for (const entry of entries) {
      if (!entry) continue
      const label = String(entry.title || entry.comment || '').trim()
      if (!/^\[(dsht-plot|plot|plot_dag)\]/i.test(label)) continue
      const parsed = parseRuleEntry(entry)
      if (!isPlotNodeActive(parsed, effStat, doneSet)) continue
      if (parsed.chance >= 1) {
        detRefs.add(entry.ref)
      } else if (parsed.chance > 0) {
        const lastDone = Number(cdMap[parsed.plotId || parsed.rawTitle] || 0)
        if (parsed.cooldown > 0 && lastDone > 0 && turnNum - lastDone < parsed.cooldown) continue
        randCandidates.push({ entry, parsed })
      }
    }

    const activeRefs = new Set(detRefs)
    // 主线/必触发剧情优先：本轮没有必触发 [dsht-plot] 时，才从随机池按 chance 最多抽中 1 条
    if (detRefs.size === 0 && randCandidates.length > 0) {
      const cacheKey = `${turnNum}:${randCandidates.map(c => c.entry.ref).join(',')}`
      let cached = turnPlotRollByGame.get(gameId)
      if (!cached || cached.key !== cacheKey) {
        let pickedRef = null
        let pickedMeta = null
        // 独立概率筛出命中集合，再按 chance 加权取 1 条（保证 O(1)）
        const hits = randCandidates.filter(c => Math.random() < c.parsed.chance)
        if (hits.length > 0) {
          const total = hits.reduce((s, c) => s + c.parsed.chance, 0)
          let r = Math.random() * total
          for (const h of hits) {
            r -= h.parsed.chance
            if (r <= 0) { pickedRef = h.entry.ref; pickedMeta = h.parsed; break }
          }
          if (!pickedRef) { pickedRef = hits[0].entry.ref; pickedMeta = hits[0].parsed }
        }
        cached = {
          key: cacheKey,
          pickedRef,
          pickedId: pickedMeta?.plotId || '',
          repeatable: Boolean(pickedMeta?.repeatable),
          prevCount: pickedMeta?.plotId ? (Number(effStat?.剧情?.[pickedMeta.plotId]) || 0) : 0,
        }
        turnPlotRollByGame.set(gameId, cached)
      }
      if (cached.pickedRef) activeRefs.add(cached.pickedRef)
    }
    return activeRefs
  }

  // 读取已完成的细粒度剧情节点（统一存放在 /剧情/<id> = true，并平滑兼容旧存档枚举）
  function getCompletedPlotIds(statData) {
    const done = new Set()
    const plot = statData?.剧情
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

  // 判定某个 [dsht-plot] 是否处于活跃状态（未完成 + when 条件满足）
  function isPlotNodeActive(parsed, statData, doneSet = getCompletedPlotIds(statData)) {
    if (!parsed || !parsed.enabled) return false
    if (parsed.plotId && !parsed.repeatable && doneSet.has(parsed.plotId)) return false
    if (!parsed.plotId && !parsed.conditions.length) return false
    return parsed.conditions.every(c => evalConditionExpr(statData, c))
  }

  async function listGameWorldbookEntries(gameId) {
    if (tavern.capabilities?.boundWorldbookEntries === 1 && typeof tavern.worldbook?.listEntries === 'function') {
      return await tavern.worldbook.listEntries(gameId).catch(() => [])
    }
    if (typeof tavern.getGameCardId === 'function' && typeof tavern.readWorldbook === 'function') {
      const card = await tavern.getGameCardId({ gameId }).catch(() => null)
      if (card) {
        const wb = await tavern.readWorldbook({ card }).catch(() => null)
        return wb?.entries || []
      }
    }
    return []
  }

  async function loadMapFromWorldbook(gameId, statData) {
    const wbEntries = await listGameWorldbookEntries(gameId)
    const nodes = {}
    const regionMap = new Map()

    for (const entry of wbEntries) {
      if (!entry || entry.enabled === false) continue
      const label = String(entry.title || entry.comment || '').trim()
      if (!/^\[dsht-(map|地图)\]/i.test(label)) continue
      const parsed = parseRuleEntry(entry)
      const text = String(entry.content || '')
      const sepIdx = text.indexOf('\n---')
      const header = sepIdx >= 0 ? text.slice(0, sepIdx) : text

      const m = parsed.meta || {}
      const id = parsed.title
      const region = m.region || '江湖'
      const regionIcon = m.region_icon || '🧭'
      const areaType = m.area_type || '城镇安全区'
      const icon = m.icon || '📍'
      const short = m.short || id.split('·').pop() || id
      const isEntry = String(m.is_entry || '').toLowerCase() === 'true'
      const exits = String(m.exits || '').split(/[,，]/).map(s => s.trim()).filter(Boolean)
      const facilities = String(m.facility || '').split(/[,，]/).map(s => s.trim()).filter(Boolean)
      const entities = []

      for (const rawLine of header.split('\n')) {
        const line = rawLine.trim()
        const colon = line.indexOf(':')
        if (colon < 0) continue
        const key = line.slice(0, colon).trim().toLowerCase()
        const val = line.slice(colon + 1).trim()
        if (key === 'npc') {
          const parts = val.split('|').map(s => s.trim())
          let pos = null
          const rest = []
          for (const p of parts) {
            const pm = p.match(/^@(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/)
            if (pm) pos = { x: Number(pm[1]), y: Number(pm[2]) }
            else rest.push(p)
          }
          const [name, eIcon, tag, intent, cond] = rest
          if (name && (!cond || evalConditionExpr(statData, cond))) {
            entities.push({ kind: 'npc', name, icon: eIcon || '💬', tag: tag || '江湖人士', intent: intent || '上前交谈', ...(pos || {}) })
          }
        } else if (key === 'enemy') {
          const parts = val.split('|').map(s => s.trim())
          let pos = null
          const rest = []
          for (const p of parts) {
            const pm = p.match(/^@(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/)
            if (pm) pos = { x: Number(pm[1]), y: Number(pm[2]) }
            else rest.push(p)
          }
          const [name, eIcon, tag, hp, atk, cond] = rest
          if (name && (!cond || evalConditionExpr(statData, cond))) {
            entities.push({ kind: 'enemy', name, icon: eIcon || '⚔️', tag: tag || '江湖对手', hp: Number(hp) || 90, atk: Number(atk) || 14, ...(pos || {}) })
          }
        }
      }

      const node = { id, region, regionIcon, areaType, icon, short, isEntry, exits, facilities, entities }
      nodes[id] = node
      if (!regionMap.has(region)) {
        regionMap.set(region, { id: region, name: region, icon: regionIcon, badge: areaType, entry: id })
      } else if (isEntry) {
        regionMap.get(region).entry = id
      }
    }

    // 独立映射层：[dsht-npc]（按剧情拆分，支持 map:/when:/mode:/npc:/enemy: 单条格式，并兼容旧 [地图名 | 条件] 块格式）
    for (const entry of wbEntries) {
      if (!entry || entry.enabled === false) continue
      const label = String(entry.title || entry.comment || '').trim()
      if (!/^\[dsht-npc\]/i.test(label)) continue
      const text = String(entry.content || '')
      let curBlock = null
      const blocks = []
      const isSingleEntry = /^map\s*:/im.test(text)
      if (isSingleEntry) {
        curBlock = { mapId: '', cond: '', mode: 'merge', entities: [] }
        blocks.push(curBlock)
      }
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#') || line === '---') continue
        const bm = !isSingleEntry && line.match(/^\[(.+?)\s*\|\s*(.+?)\]$/)
        if (bm) {
          curBlock = { mapId: bm[1].trim(), cond: bm[2].trim(), mode: 'merge', entities: [] }
          blocks.push(curBlock)
          continue
        }
        if (!curBlock) continue
        const colon = line.indexOf(':')
        if (colon < 0) continue
        const key = line.slice(0, colon).trim().toLowerCase()
        const val = line.slice(colon + 1).trim()
        if (key === 'map') {
          curBlock.mapId = val
        } else if (key === 'when' || key === 'condition' || key === '条件') {
          curBlock.cond = curBlock.cond ? `${curBlock.cond} && ${val}` : val
        } else if (key === 'mode') {
          curBlock.mode = val.toLowerCase() === 'replace' ? 'replace' : 'merge'
        } else if (key === 'npc') {
          const parts = val.split('|').map(s => s.trim())
          let pos = null
          const rest = []
          for (const p of parts) {
            const pm = p.match(/^@(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/)
            if (pm) pos = { x: Number(pm[1]), y: Number(pm[2]) }
            else rest.push(p)
          }
          const [name, eIcon, tag, intent] = rest
          if (name) curBlock.entities.push({ kind: 'npc', name, icon: eIcon || '💬', tag: tag || '江湖人士', intent: intent || '上前交谈', ...(pos || {}) })
        } else if (key === 'enemy') {
          const parts = val.split('|').map(s => s.trim())
          let pos = null
          const rest = []
          for (const p of parts) {
            const pm = p.match(/^@(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/)
            if (pm) pos = { x: Number(pm[1]), y: Number(pm[2]) }
            else rest.push(p)
          }
          const [name, eIcon, tag, hp, atk] = rest
          if (name) curBlock.entities.push({ kind: 'enemy', name, icon: eIcon || '⚔️', tag: tag || '江湖对手', hp: Number(hp) || 90, atk: Number(atk) || 14, ...(pos || {}) })
        }
      }
      for (const blk of blocks) {
        const node = nodes[blk.mapId]
        if (!node) continue
        if (blk.cond && !evalConditionExpr(statData, blk.cond)) continue
        if (blk.mode === 'replace') {
          node.entities = [...blk.entities]
        } else {
          const merged = [...node.entities]
          for (const ent of blk.entities) {
            const idx = merged.findIndex(x => x.name === ent.name)
            if (idx >= 0) merged[idx] = ent
            else merged.push(ent)
          }
          node.entities = merged
        }
      }
    }

    const curLoc = String(statData?.位置?.当前地点 || '衡阳·客栈').trim()
    function resolveMapNode(loc) {
      if (nodes[loc]) return nodes[loc]
      // 容错匹配：MVU 可能写简称「衡阳城」「客栈」「二楼」「刘府」「华山派」等，绝不误退回 Object.values(nodes)[0]
      const list = Object.values(nodes)
      const byShort = list.find(n => n.short === loc)
      if (byShort) return byShort
      if (/二楼/.test(loc)) return nodes['衡阳·客栈二楼'] || list.find(n => n.id.includes('二楼'))
      if (/客栈/.test(loc)) return nodes['衡阳·客栈'] || list.find(n => n.id.includes('客栈'))
      if (/医馆/.test(loc)) return nodes['衡阳·回春医馆'] || list.find(n => n.id.includes('医馆'))
      if (/刘府|刘正风/.test(loc)) return nodes['衡阳·刘正风府邸'] || list.find(n => n.id.includes('刘正风'))
      if (/思过崖|华山之巅/.test(loc)) return nodes['华山·思过崖'] || list.find(n => n.id.includes('思过崖'))
      if (/华山|正气堂/.test(loc)) return nodes['华山派·正气堂'] || list.find(n => n.id.includes('正气堂'))
      if (/茅屋|主角家/.test(loc)) return nodes['衡阳城郊·自家茅屋'] || list.find(n => n.id.includes('茅屋'))
      if (/荒林/.test(loc)) return nodes['衡阳城郊·荒林'] || list.find(n => n.id.includes('荒林'))
      if (/衡阳/.test(loc)) return nodes['衡阳城·长街'] || list.find(n => n.id.includes('衡阳城'))
      return list.find(n => loc.includes(n.short) || n.id.includes(loc)) || nodes['衡阳城·长街'] || list[0] || null
    }
    const currentNode = resolveMapNode(curLoc)
    const nearby = (currentNode?.exits || []).map(targetId => {
      const t = nodes[targetId]
      return t
        ? { id: t.id, short: t.short, icon: t.icon, region: t.region, crossRegion: t.region !== currentNode.region }
        : { id: targetId, short: targetId.split('·').pop() || targetId, icon: '🚪', region: '', crossRegion: true }
    })

    return {
      nodes,
      currentNode,
      nearby,
      regions: [...regionMap.values()],
    }
  }

  async function loadMartialCatalogFromWorldbook(gameId) {
    const wbEntries = await listGameWorldbookEntries(gameId)
    const map = {}
    for (const entry of wbEntries) {
      if (!entry) continue
      const label = String(entry.title || entry.comment || '').trim()
      if (!/^\[dsht-武学\]/i.test(label)) continue
      const parsed = parseRuleEntry(entry)
      const m = parsed.meta || {}
      map[parsed.title] = {
        name: parsed.title,
        kind: m.type || '外功',
        weapon: m.weapon || '',
        mpCost: Number.isFinite(Number(m.mp)) ? Number(m.mp) : 12,
        basePow: Number.isFinite(Number(m.power)) ? Number(m.power) : 22,
        effect: m.effect || '',
        multBonus: Number(m.mult_bonus) || 0,
        hpBonus: Number(m.hp_bonus) || 0,
        mpBonus: Number(m.mp_bonus) || 0,
        fleeBonus: Number(m.flee_bonus) || 0,
        learnWhen: m.learn_when || '',
        body: parsed.body,
        desc: parsed.body.split('\n')[0] || '江湖武学',
      }
    }
    return map
  }

  async function checkToolModuleAccess(gameId, statData, moduleName) {
    const wbEntries = await listGameWorldbookEntries(gameId)
    for (const entry of wbEntries) {
      if (!entry) continue
      const label = String(entry.title || entry.comment || '').trim()
      if (!/^\[(tool_module|dynamic_tool)\]/i.test(label)) continue
      const parsed = parseRuleEntry(entry)
      if (parsed.module !== moduleName) continue
      const ok = parsed.enabled && parsed.conditions.every(c => evalConditionExpr(statData, c))
      return { allowed: ok, conditionText: parsed.conditions.join(' && ') || 'enabled' }
    }
    return { allowed: true, conditionText: '' }
  }

  async function evaluatePlotDag(gameId, statData) {
    const wbEntries = await listGameWorldbookEntries(gameId)
    const doneSet = getCompletedPlotIds(statData)
    const nodes = []
    for (const entry of wbEntries) {
      if (!entry) continue
      const label = String(entry.title || entry.comment || '').trim()
      if (!/^\[(dsht-plot|plot|plot_dag)\]/i.test(label)) continue
      const parsed = parseRuleEntry(entry)
      const active = isPlotNodeActive(parsed, statData, doneSet)
      nodes.push({
        id: parsed.plotId || parsed.title,
        title: parsed.title,
        done: Boolean(parsed.plotId && doneSet.has(parsed.plotId)),
        active,
        conditionText: parsed.conditions.join(' && ') || 'true',
      })
    }
    return nodes
  }

  // 2.5 通用世界书闸门：统一处理前台 [dsht-plot]/[dynamic_tool]/[dsht-*] 与后台 O(1) 判定([mvu_update] + 活跃 plot end)
  if (tavern.capabilities?.worldbookGate === 1 && typeof tavern.registerWorldbookGate === 'function') {
    try {
      tavern.registerWorldbookGate(async ({ gameId, stage, statData, entries }) => {
        const patch = {}
        const effStat = getEffectiveStatData(gameId, statData)
        const doneSet = getCompletedPlotIds(effStat)
        const tsGate = await tavern.getTurnState({ gameId }).catch(() => null)
        const gateTurn = Number(tsGate?.turn) || 1
        const activePlotRefs = resolveActivePlotRefs(gameId, entries, effStat, doneSet, gateTurn)
        if (stage !== 'foreground') {
          for (const entry of entries) {
            if (!entry || entry.constant) continue
            const label = String(entry.title || entry.comment || '').trim()
            if (/^\[mvu_update\]/i.test(label)) {
              const parsed = parseRuleEntry(entry)
              if (!parsed.conditions.length) continue
              const ok = parsed.conditions.every(c => evalConditionExpr(effStat, c))
              patch[entry.ref] = ok ? { enabled: true, constant: true, content: parsed.body } : false
              continue
            }
            if (/^\[(dsht-plot|plot|plot_dag)\]/i.test(label)) {
              const parsed = parseRuleEntry(entry)
              if (!parsed.plotId || !parsed.endCond || !activePlotRefs.has(entry.ref)) { patch[entry.ref] = false; continue }
              const effectHint = parsed.sideEffect ? `，并执行：${parsed.sideEffect}` : ''
              if (parsed.repeatable) {
                const prevCount = Number(effStat?.剧情?.[parsed.plotId]) || 0
                const nextCount = prevCount + 1
                patch[entry.ref] = {
                  enabled: true,
                  constant: true,
                  content: `【剧情判定 · ${parsed.plotId}（可重复）】若本轮正文中已真实发生：${parsed.endCond} → 将 /剧情/${parsed.plotId} 设为 ${nextCount}（累计触发次数 +1）${effectHint}。若本轮尚未发生（如玩家拖延、旁观未推进或走偏），则不要写入。`,
                }
              } else {
                patch[entry.ref] = {
                  enabled: true,
                  constant: true,
                  content: `【剧情判定 · ${parsed.plotId}】若本轮正文中已真实发生：${parsed.endCond} → 将 /剧情/${parsed.plotId} 设为 true${effectHint}。若本轮尚未发生（如玩家拖延、旁观未推进或走偏），则不要写入。`,
                }
              }
            }
          }
          return patch
        }
        for (const entry of entries) {
          if (!entry) continue
          const label = String(entry.title || entry.comment || '').trim()
          if (/^\[dsht-npc\]/i.test(label)) {
            const parsed = parseRuleEntry(entry)
            const targetMap = String(parsed.meta?.map || '').trim()
            const curLoc = String(effStat?.位置?.当前地点 || '').trim()
            const condOk = parsed.enabled && parsed.conditions.length > 0 && parsed.conditions.every(c => evalConditionExpr(effStat, c))
            const onStage = Boolean(targetMap && curLoc === targetMap && condOk)
            if (!onStage) {
              patch[entry.ref] = false
            } else {
              const names = String(entry.content || '').split('\n')
                .map(l => l.trim().match(/^(?:npc|enemy)\s*:\s*([^|]+)/i)?.[1]?.trim())
                .filter(Boolean)
              patch[entry.ref] = {
                enabled: true,
                constant: true,
                content: names.length ? `【${targetMap}·当前在场人物】${names.join('、')}` : '',
              }
            }
            continue
          }
          if (/^\[dsht-(map|地图)\]/i.test(label)) {
            const parsed = parseRuleEntry(entry)
            const ok = parsed.enabled && parsed.conditions.every(c => evalConditionExpr(effStat, c))
            patch[entry.ref] = ok ? { enabled: true, constant: true, content: parsed.body } : false
            continue
          }
          if (/^\[dsht-(武学|choice|界面)\]/i.test(label)) {
            const parsed = parseRuleEntry(entry)
            const hasCond = parsed.conditions.length > 0
            const ok = parsed.enabled && (hasCond ? parsed.conditions.every(c => evalConditionExpr(effStat, c)) : !/^\[dsht-(choice|界面)\]/i.test(label))
            patch[entry.ref] = ok
            continue
          }
          if (/^\[(dsht-plot|plot|plot_dag)\]/i.test(label)) {
            const parsed = parseRuleEntry(entry)
            const ok = activePlotRefs.has(entry.ref)
            patch[entry.ref] = ok ? { enabled: true, constant: true, content: parsed.body } : false
            continue
          }
          if (/^\[constant_tool\]/i.test(label)) {
            const parsed = parseRuleEntry(entry)
            patch[entry.ref] = parsed.enabled ? { enabled: true, constant: true, content: parsed.body } : false
            continue
          }
          if (entry.constant) continue
          const parsed = parseRuleEntry(entry)
          if (!parsed.conditions.length) continue
          const ok = parsed.conditions.every(c => evalConditionExpr(effStat, c))
          patch[entry.ref] = ok ? { enabled: true, constant: true, content: parsed.body } : false
        }
        return patch
      })
    } catch {}
  }

  // 3. 每轮轻量状态速览（工具说明已统一收口到世界书 [tool_module] 分组：4 个常驻基础工具 + 按 when 挂载的非常驻场景模块）
  tavern.turnSection({
    name: 'jinyong2-mvp-rules',
    position: 'after',
    text: async ({ gameId }) => {
      if (!await isOwnGame(gameId)) return ''
      const stat = await readWorkingStatData(gameId)
      const h = stat.侠客 || {}
      let out = `【金庸群侠传2 · 当前状态】${h.姓名 || '无名少侠'}（${h.门派 || '江湖散人'}｜${h.境界 || '三流武人'}｜气血 ${h.气血 ?? 120}/${h.气血上限 ?? 120}｜内力 ${h.内力 ?? 80}/${h.内力上限 ?? 80}｜银两 ${h.银两 ?? 50}｜声望 ${h.声望 ?? 5}｜侠义 ${h.侠义 ?? 10}）。`
      // 若玩家在上一轮场景 UI 中进行了无感知连续交互，且本轮是直接打字发送的，自动附带过程日志并绑定本轮 MVU 落盘
      if (roamBuffer.has(gameId) && !isGameInTurn(gameId)) {
        const ts = await tavern.getTurnState({ gameId }).catch(() => null)
        const roam = roamBuffer.get(gameId)
        if (atBase(roam, ts) && roam.logs.length) {
          roam.targetTurn = ts.turn + 1
          out += `\n\n【刚刚完成的场景交互（已硬结算，无需重复结算数值，请自然融入本轮正文）】\n${roam.logs.map((l, i) => `${i + 1}. ${l}`).join('\n')}`
        }
      }
      return out
    },
  })

  async function launchInteractiveActivity(gameId, activityPayload, signal, battleInput) {
    const existing = pendingActivities.get(gameId)
    if (existing) {
      existing.reject(new Error('已被新的交互请求替代'))
      pendingActivities.delete(gameId)
    }
    const { activityId } = activityPayload
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        if (pendingActivities.get(gameId)?.activityId === activityId) {
          pendingActivities.delete(gameId)
          void tavern.publishState({ gameId, name: 'jy-activity', data: null }).catch(() => {})
        }
        reject(new Error('玩家已中止本次交互'))
      }
      if (signal) {
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
      }
      pendingActivities.set(gameId, {
        activityId,
        kind: activityPayload.kind,
        payload: activityPayload,
        signal,
        battleInput,
        resolve: val => { signal?.removeEventListener?.('abort', onAbort); resolve(val) },
        reject: err => { signal?.removeEventListener?.('abort', onAbort); reject(err) },
      })
      void tavern.publishState({ gameId, name: 'jy-activity', data: activityPayload }).catch(() => {})
    })
  }

  // 4. 注册 6 个硬规则工具（jy_* 命名空间）
  if (typeof tavern.registerTool === 'function') {
    // 4.1 武侠回合制战斗 jy_battle
    tavern.registerTool({
      name: 'jy_battle',
      description: '触发硬规则武侠回合制战斗：在正文楼层嵌出遭遇战卡片，玩家点击进入对角交锋 UI（使用已学外功招式/内力/药品/轻功）；打完后返回自然语言战果与交战日志。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['enemy_name', 'opening_narration'],
        properties: {
          enemy_name: { type: 'string', description: '对手名号，如“吊睛猛虎”“田伯光”“费彬”“木高峰”' },
          enemy_title: { type: 'string', description: '对手外号或境界，如“万里独行”“大嵩阳手”' },
          enemy_hp: { type: 'integer', minimum: 50, maximum: 400, description: '敌方气血上限（猛虎约105，田伯光约125，费彬约150，木高峰约165）' },
          enemy_atk: { type: 'integer', minimum: 10, maximum: 50, description: '敌方攻击力（猛虎约15，田伯光约18，费彬约22，木高峰约24）' },
          opening_narration: { type: 'string', description: '交手前的一句氛围描写（60字内）' },
        },
      },
      timeoutMs: 600000,
      modes: ['play'],
      instruction: async ({ gameId } = {}) =>
        (await isOwnGame(gameId)) ? '【武侠战斗 jy_battle】凡涉及动手过招、生死搏杀或切磋比武，必须调用 jy_battle，严禁口胡胜负。' : '',
      when: async ({ agent, signal } = {}) => !signal?.aborted && await isOwnGame(agent?.session?.id),
      ...(structuredBattle ? {
        output: {
          schema: { type: 'object', required: ['text', 'battle'], properties: { text: { type: 'string' }, battle: { type: 'object' } } },
          render: (_args, result) => [{ type: 'text', text: result.text }],
        },
        settlementResult: result => result.battle,
      } : {}),
      async execute(args = {}, execCtx = {}) {
        const gameId = String(execCtx?.agent?.session?.id || '').trim()
        if (!gameId) throw new Error('无法定位当前对局')
        const foreground = execCtx.foreground
        const scratch = turnScratch.get(gameId)
        const earlier = foreground?.requestId && scratch?.foregroundRequest === foreground.requestId ? scratch.statData : null
        const prior = !earlier && foreground?.replacingTurn > 1
          ? await tavern.getTurn({ gameId, turn: foreground.replacingTurn - 1 })
          : null
        const stat = structuredClone(earlier || prior?.variables?.stat_data || await readWorkingStatData(gameId))
        const martialMap = await loadMartialCatalogFromWorldbook(gameId)
        const fighter = buildFighterFromStat(stat, martialMap)
        const hp = Math.max(50, Math.min(400, Number(args.enemy_hp) || (90 + fighter.realmLevel * 22)))
        const atk = Math.max(10, Math.min(50, Number(args.enemy_atk) || (13 + fighter.realmLevel * 4)))
        const enemy = {
          name: String(args.enemy_name || '江湖恶徒').slice(0, 20),
          title: String(args.enemy_title || REALM_NAMES[Math.min(5, fighter.realmLevel + 1)] || '二流好手').slice(0, 16),
          hp, maxHp: hp, atk, def: Math.max(4, fighter.realmLevel * 2),
        }
        const result = await launchInteractiveActivity(gameId, {
          status: 'pending',
          activityId: `jy_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          kind: 'battle',
          enemy,
          player: fighter,
          openingNarration: String(args.opening_narration || `${enemy.name}冷笑一声，招式已凌空递来！`).slice(0, 120),
          createdAt: Date.now(),
        }, execCtx.signal, { stat, foreground })
        return structuredBattle ? result : result.text
      },
    })

    // （主线复刻阶段暂不挂载自创随机世界事件工具 jy_world_event）
  }

  async function loadUiPanelsFromWorldbook(gameId) {
    const entries = await listGameWorldbookEntries(gameId)
    const panels = {}
    let turn1Default = null
    for (const e of entries) {
      const label = String(e.title || e.comment || e.name || '').trim()
      if (!/^\[dsht-(choice|界面)\]/i.test(label)) continue
      const meta = {}
      const options = []
      for (const line of String(e.content || '').split(/\r?\n/)) {
        const om = line.match(/^\s*option\s*[:：]\s*(.+)$/i)
        if (om) {
          const parts = om[1].split('|').map(s => s.trim())
          if (parts[0]) {
            options.push({
              label: parts[0],
              icon: parts[1] || '✦',
              tag: parts[2] || '',
              kind: parts[3] || 'choice',
              target: parts[4] || '',
              summary: parts[5] || parts[0],
              hp: parts[6] ? Number(parts[6]) : undefined,
              atk: parts[7] ? Number(parts[7]) : undefined,
              location: parts[8] || '',
            })
          }
          continue
        }
        const km = line.match(/^\s*([a-zA-Z0-9_]+)\s*[:：]\s*(.+)$/)
        if (km) meta[km[1].toLowerCase()] = km[2].trim()
      }
      const id = String(meta.id || label.replace(/^\[dsht-(choice|界面)\]\s*/i, '').trim()).trim()
      if (!id) continue
      const panelObj = {
        id,
        title: String(meta.title || id).trim(),
        subtitle: String(meta.subtitle || '').trim(),
        when: String(meta.when || meta.condition || '').trim(),
        priority: Number(meta.priority) || 10,
        turn1Default: String(meta.turn1_default || '').toLowerCase() === 'true',
        options,
      }
      panels[id] = panelObj
      if (panelObj.turn1Default && !turn1Default) turn1Default = panelObj
    }
    return { panels, turn1Default }
  }

  async function matchUiPanelForState(gameId, statData, currentTurn = 1) {
    const { panels } = await loadUiPanelsFromWorldbook(gameId)
    const matched = Object.values(panels)
      .filter(panel => panel.options.length && panel.when && evalConditionExpr(statData, panel.when))
      .sort((a, b) => (b.priority || 10) - (a.priority || 10))
    for (const panel of matched) {
      const receipt = panelConsumptions(statData).find(item => item?.panelId === panel.id)
      if (receipt?.requestId && Number.isSafeInteger(receipt.turn) && receipt.turn > 0 && receipt.turn <= currentTurn) {
        // 后续快照可能保留更早的消费。只有该轮当前正文的正式快照也确认它，才隐藏面板。
        const origin = await tavern.getTurn({ gameId, turn: receipt.turn }).catch(() => null)
        if (origin?.textVersion && panelConsumptions(origin.variables?.stat_data).some(item => isDeepStrictEqual(item, receipt))) continue
      }
      return panel
    }
    return null
  }

  // 4.4 通过宿主统一万能工具 invoke_tool 注册非常驻场景模块（clinic_brew / shop / martial / reward）
  function collectToolChanges(before, after, changes, path = []) {
    for (const [key, value] of Object.entries(after)) {
      const nextPath = [...path, key]
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        collectToolChanges(before?.[key], value, changes, nextPath)
      } else if (!isDeepStrictEqual(before?.[key], value)) {
        changes.set(JSON.stringify(nextPath), { path: nextPath, value })
      }
    }
  }

  function withToolValue(root, [key, ...rest], value) {
    const child = root && Object.hasOwn(root, key) ? root[key] : undefined
    return { ...root, [key]: rest.length ? withToolValue(child, rest, value) : value }
  }

  async function settleToolReceipts({ gameId, turn, textVersion, variables }) {
    if (typeof tavern.list !== 'function' || typeof tavern.update !== 'function') return
    const saved = await tavern.readGameData({ gameId }).catch(() => null)
    const draft = saved?.modelToolDraft
    if (draft?.gameId !== gameId || draft.baseTurn + 1 !== turn || !Array.isArray(draft.changes)) return
    const batch = modelToolBatches.get(gameId)
    const base = await tavern.getTurn({ gameId, turn: draft.baseTurn }).catch(() => null)
    if (!atBase(draft, base)) return
    const official = variables?.stat_data
    const valueAt = (root, path) => path.reduce((value, key) => value?.[key], root)
    // 整批比对最终值，两笔购买可以共用一份正式变量快照。
    const cards = (await tavern.list({ gameId, turn }).catch(() => [])).filter(card =>
      card.current && card.textVersion === textVersion && card.kind === 'dsh-card-jinyong2-mvp/receipt' &&
      card.data?.draftId === draft.id && card.data.settlement === 'pending'
    )
    const matches = batch?.id === draft.id && modelToolBatches.get(gameId) === batch &&
      cards.some(card => card.data.draftRevision === draft.revision) && official && base.variables?.stat_data &&
      draft.changes.some(({ path, value }) => !isDeepStrictEqual(valueAt(base.variables.stat_data, path), value)) &&
      draft.changes.every(({ path, value }) => isDeepStrictEqual(valueAt(official, path), value))
    for (const card of cards) {
      await tavern.update(card.id, {
        data: { ...card.data, settlement: matches ? 'matched' : 'unconfirmed' },
      }).catch(() => {})
    }
    if (batch?.id === draft.id && modelToolBatches.get(gameId) === batch) modelToolBatches.delete(gameId)
  }

  if (typeof tavern.registerDynamicTool === 'function') {
    function registerModelTool({ name, description, execute }) {
      tavern.registerDynamicTool({ name, description, async execute(params, { gameId, signal } = {}) {
        if (!gameId) return '无法定位本局，操作未提交。'
        const run = async () => {
          const state = await tavern.getTurnState({ gameId })
          if (signal?.aborted || !state.turn || !state.textVersion) return '当前轮次不可用，操作未提交。'
          let batch = modelToolBatches.get(gameId)
          if (!atBase(batch, state)) {
            batch = { baseTurn: state.turn, baseVersion: state.textVersion, id: null, changes: [] }
            modelToolBatches.set(gameId, batch)
          }
          const isCurrent = async () => {
            const now = await tavern.getTurnState({ gameId })
            return !signal?.aborted && modelToolBatches.get(gameId) === batch && atBase(batch, now)
          }
          const saved = await tavern.readGameData({ gameId }) || {}
          const working = await readWorkingStatData(gameId, state)
          const before = batch.changes.reduce((stat, { path, value }) => withToolValue(stat, path, value), working)
          const access = await checkToolModuleAccess(gameId, before, name)
          if (!access.allowed) return `模块「${name}」当前未挂载（未满足世界书条件 when: ${access.conditionText}），请先前往对应地点或满足条件。`
          const stat = structuredClone(before)
          const result = await execute(params, { gameId, stat, pending: Boolean(batch.id) })
          if (typeof result === 'string') return result
          const revision = ++modelToolSequence
          const draftId = batch.id ?? `${Date.now()}-${revision}`
          const changes = new Map(batch.changes.map(change => [JSON.stringify(change.path), change]))
          collectToolChanges(before, stat, changes)
          const draft = { gameId, id: draftId, revision, baseTurn: state.turn, baseVersion: state.textVersion, changes: [...changes.values()] }
          if (!await isCurrent()) return '本轮已变化，操作未提交。'
          try {
            await tavern.saveGameData({ gameId, data: { ...saved, modelToolDraft: draft } })
          } catch {
            return '暂存写入失败，本次操作未提交。'
          }
          if (!await isCurrent()) return '本轮已变化，操作未提交。'
          batch.id = draftId
          batch.changes = draft.changes
          const pendingCard = card => ({ ...card, data: { ...card.data, draftId, draftRevision: revision, settlement: 'pending' } })
          return {
            text: `待正式结算：${result.text} 以上为本次工具的计算结果，正式变量尚未确认。`,
            ...(result.inlineCard ? { inlineCard: pendingCard(result.inlineCard) } : {}),
            ...(result.inlineCards ? { inlineCards: result.inlineCards.map(pendingCard) } : {}),
          }
        }
        // 同一局连续或并行调用以最后一笔成功暂存为基准。
        const call = (modelToolCalls.get(gameId) ?? Promise.resolve()).then(run)
          .catch(() => '读取本局状态失败，操作未提交。')
        modelToolCalls.set(gameId, call)
        try {
          return await call
        } finally {
          if (modelToolCalls.get(gameId) === call) modelToolCalls.delete(gameId)
        }
      } })
    }

    registerModelTool({
      name: 'clinic_brew',
      description: '回春医馆 · 药炉煎药/施针疗伤',
      execute(params, { stat }) {
        const mode = String(params.mode || 'heal')
        const h = stat.侠客
        const bag = stat.行囊 || (stat.行囊 = {})
        if (mode === 'heal') {
          const cost = 12
          if ((Number(h.银两) || 0) < cost) return `诊金不足：施针调理需 ${cost} 两银子，当前仅余 ${h.银两 ?? 0} 两。`
          h.银两 -= cost
          h.气血 = Number(h.气血上限) || 120
          h.内力 = Number(h.内力上限) || 80
          h.伤势 = '完好'
          return {
            text: `回春医馆施针花费 ${cost} 两银子（余 ${h.银两} 两），气血与内力回满，伤势转为完好。`,
            inlineCard: {
              kind: 'dsh-card-jinyong2-mvp/receipt',
              anchor: '施针|疗伤|伤势|气血|回春医馆',
              data: {
                kind: 'clinic',
                icon: '🩺',
                badge: '回春施针',
                title: '伤势尽复 · 气血内力回满',
                effects: [`气血 ${h.气血}/${h.气血上限}`, `内力 ${h.内力}/${h.内力上限}`, `银两 -${cost}两（余 ${h.银两}两）`],
              },
            },
          }
        }
        const pill = String(params.pill || '金创药')
        const cost = pill === '小还丹' ? 18 : 10
        if ((Number(h.银两) || 0) < cost) return `药材费不足：借炉煎制【${pill}】需 ${cost} 两银子，当前仅余 ${h.银两 ?? 0} 两。`
        h.银两 -= cost
        const bonus = Math.random() < 0.35 ? 2 : 1
        bag[pill] = (Number(bag[pill]) || 0) + bonus
        return {
          text: `药炉煎制花费 ${cost} 两银子，成药【${pill}×${bonus}】${bonus > 1 ? '（火候绝佳，额外多成一剂！）' : ''}，结算后余银 ${h.银两} 两，行囊 ${pill}×${bag[pill]}。`,
          inlineCard: {
            kind: 'dsh-card-jinyong2-mvp/receipt',
            anchor: `${pill}|药炉|成药|煎制`,
            data: {
              kind: 'clinic',
              icon: '🧪',
              badge: '药炉成丹',
              title: `炼成【${pill} × ${bonus}】`,
              effects: [`行囊现有 ${pill}×${bag[pill]}`, `银两 -${cost}两（余 ${h.银两}两）`],
              flavor: bonus > 1 ? '火候绝佳，药炉额外多成一剂！' : '',
            },
          },
        }
      },
    })

    registerModelTool({
      name: 'shop',
      description: '衡阳市集/医馆买卖',
      execute(params, { stat, pending }) {
        const action = String(params.action || 'list')
        const bag = stat.行囊 || (stat.行囊 = {})
        if (action === 'list') {
          const lines = Object.entries(SHOP_CATALOG).map(([k, v]) => `- ${k}（${v.price}两）：${v.label || v.desc}`)
          return `货单（${pending ? '待结算余银' : '当前银两'}：${stat.侠客?.银两 ?? 0} 两）：\n${lines.join('\n')}`
        }
        const item = String(params.item || '').trim()
        const qty = Math.max(1, Math.min(10, Number(params.quantity) || 1))
        const info = SHOP_CATALOG[item]
        if (!info) return `未售卖「${item}」，可选：${Object.keys(SHOP_CATALOG).join('、')}。`
        if (action === 'buy') {
          const total = info.price * qty
          const silver = Number(stat.侠客?.银两) || 0
          if (silver < total) return `银两不足：购入 ${item}×${qty} 需 ${total} 两，当前仅余 ${silver} 两。`
          stat.侠客.银两 = silver - total
          bag[item] = (Number(bag[item]) || 0) + qty
          return {
            text: `花费 ${total} 两购入【${item}×${qty}】，结算后余银 ${stat.侠客.银两} 两，行囊 ${item}×${bag[item]}。`,
            inlineCard: {
              kind: 'dsh-card-jinyong2-mvp/receipt',
              anchor: `${item}|银两|购入`,
              data: {
                kind: 'shop',
                icon: '💰',
                badge: '江湖交易',
                title: `购入【${item} × ${qty}】`,
                effects: [`花费 ${total}两（余 ${stat.侠客.银两}两）`, `行囊现有 ${item}×${bag[item]}`],
                flavor: info.label || info.desc || '',
              },
            },
          }
        }
        const owned = Number(bag[item]) || 0
        if (owned < qty) return `出售失败：行囊中仅有 ${item}×${owned}。`
        const gain = Math.max(1, Math.floor(info.price * 0.5)) * qty
        bag[item] = owned - qty
        stat.侠客.银两 = (Number(stat.侠客?.银两) || 0) + gain
        return {
          text: `卖出【${item}×${qty}】得银 ${gain} 两，结算后余银 ${stat.侠客.银两} 两，行囊 ${item}×${bag[item]}。`,
          inlineCard: {
            kind: 'dsh-card-jinyong2-mvp/receipt',
            anchor: `${item}|卖出|银两`,
            data: {
              kind: 'shop',
              icon: '🪙',
              badge: '市集售出',
              title: `售出【${item} × ${qty}】`,
              effects: [`得银 +${gain}两（余 ${stat.侠客.银两}两）`],
            },
          },
        }
      },
    })

    registerModelTool({
      name: 'martial',
      description: '武学研习与查阅 [dsht-武学]',
      async execute(params, { gameId, stat }) {
        const action = String(params.action || 'learn')
        const martialMap = await loadMartialCatalogFromWorldbook(gameId)
        const skill = String(params.skill_name || '').trim()
        const info = martialMap[skill]
        if (!info) return `世界书 [dsht-武学] 中暂未收录「${skill}」，当前收录：${Object.keys(martialMap).join('、')}。`
        if (action === 'inspect') {
          return `【武学典籍 · ${info.name}（${info.kind}）】\n${info.body}\n（耗内 ${info.mpCost}，威力 ${info.basePow}${info.learnWhen ? `，修习门槛：${info.learnWhen}` : ''}）`
        }
        const cards = []
        if (params.join_sect) {
          stat.侠客.门派 = String(params.join_sect).trim()
          if (stat.侠客.门派.includes('华山') && stat.剧情) stat.剧情.华山拜师 = '已完成'
          cards.push({
            kind: 'dsh-card-jinyong2-mvp/receipt',
            anchor: `${stat.侠客.门派}|拜师|门下`,
            data: {
              kind: 'sect',
              icon: '🏯',
              badge: '拜入名门',
              title: `正式拜入【${stat.侠客.门派}】`,
              effects: ['门派身份已更新'],
            },
          })
        }
        if (info.learnWhen && !evalConditionExpr(stat, info.learnWhen)) {
          return `暂未满足研习【${skill}】的门槛（要求：${info.learnWhen}）。`
        }
        const arts = stat.武学 || (stat.武学 = { 内功: '吐纳心法（1重）', 轻功: '无', 外功: {} })
        if (info.kind === '内功') {
          arts.内功 = `${skill}（1重）`
          if (info.hpBonus) { stat.侠客.气血上限 = (Number(stat.侠客.气血上限) || 120) + info.hpBonus; stat.侠客.气血 = stat.侠客.气血上限 }
          stat.侠客.内力上限 = (Number(stat.侠客.内力上限) || 80) + (info.mpBonus || 25)
          stat.侠客.内力 = stat.侠客.内力上限
          cards.push({
            kind: 'dsh-card-jinyong2-mvp/receipt',
            anchor: `${skill}|心法|内功`,
            data: {
              kind: 'martial',
              icon: '📜',
              badge: '习得内功',
              title: skill,
              subtitle: '第 1 重 · 丹田周天已成',
              effects: [
                `内力上限 → ${stat.侠客.内力上限}`,
                ...(info.hpBonus ? [`气血上限 → ${stat.侠客.气血上限}`] : []),
                '内力已回满',
              ],
              flavor: info.body || info.desc || '',
            },
          })
          return {
            text: `改修【${skill}】，内力上限升至 ${stat.侠客.内力上限}。\n\n武学风味（供正文演绎）：\n${info.body}`,
            inlineCards: cards,
          }
        }
        if (info.kind === '轻功') {
          arts.轻功 = `${skill}（1重）`
          cards.push({
            kind: 'dsh-card-jinyong2-mvp/receipt',
            anchor: `${skill}|轻功|身法`,
            data: {
              kind: 'martial',
              icon: '💨',
              badge: '习得轻功',
              title: skill,
              subtitle: '第 1 重 · 身法精进',
              effects: ['集气与脱身身法提升'],
              flavor: info.body || info.desc || '',
            },
          })
          return {
            text: `研习轻功【${skill}】。\n\n武学风味（供正文演绎）：\n${info.body}`,
            inlineCards: cards,
          }
        }
        const ext = arts.外功 || (arts.外功 = {})
        const nextRank = Math.min(10, (Number(ext[skill]) || 0) + 1)
        ext[skill] = nextRank
        if (skill === '独孤九剑' && stat.剧情) stat.剧情.思过崖终局 = '结局A·独孤传人'
        cards.push({
          kind: 'dsh-card-jinyong2-mvp/receipt',
          anchor: `${skill}|剑法|刀法|拳法`,
          data: {
            kind: 'martial',
            icon: '⚔️',
            badge: nextRank === 1 ? '习得武学' : '武学精进',
            title: `${skill} · 第 ${nextRank} 重`,
            subtitle: `耗内 ${info.mpCost ?? 12} · 威力 ${info.basePow ?? 22}`,
            effects: [
              nextRank === 1 ? '已解锁至战斗招式栏' : `招式境界提升至第 ${nextRank} 重`,
              ...(skill === '独孤九剑' ? ['解锁终局：独孤传人'] : []),
            ],
            flavor: info.body || info.desc || '',
          },
        })
        return {
          text: `研习【${skill}】至第 ${nextRank} 重。\n\n武学风味（供正文演绎）：\n${info.body}`,
          inlineCards: cards,
        }
      },
    })

    registerModelTool({
      name: 'reward',
      description: '剧情银两、丹药或关键信物入账，自动在对应正文段落下方渲染武侠通告卡片',
      execute(params, { stat }) {
        const silver = Math.max(0, Math.min(500, Math.round(Number(params.silver) || 0)))
        const item = String(params.item || '').trim()
        const qty = Math.max(1, Math.min(20, Math.round(Number(params.quantity) || 1)))
        const source = String(params.source || '').trim()
        if (!silver && !item) return '请至少传入 silver（银两数）或 item（物品名）。'
        const h = stat.侠客 || (stat.侠客 = {})
        const bag = stat.行囊 || (stat.行囊 = {})
        if (item === '金盆洗手帖' && ((Number(bag.金盆洗手帖) || 0) > 0 || stat.剧情?.金盆洗手帖 === '已获得' || stat.剧情?.jinpen_invite === 'true')) {
          return '主角此前已持有【金盆洗手帖】，无需重复入账，也无需再弹出获得卡片。'
        }
        if (item === '笑傲江湖曲谱' && (Number(bag.笑傲江湖曲谱) || 0) > 0) {
          return '主角此前已持有【笑傲江湖曲谱】，无需重复入账，也无需再弹出获得卡片。'
        }
        const effects = []
        if (silver > 0) {
          h.银两 = (Number(h.银两) || 0) + silver
          effects.push(`银两 +${silver} 两（当前共 ${h.银两} 两）`)
        }
        if (item) {
          bag[item] = (Number(bag[item]) || 0) + qty
          effects.push(`获得【${item} × ${qty}】`)
          if (item === '笑傲江湖曲谱') {
            if (!stat.剧情) stat.剧情 = {}
            stat.剧情.liufu_chase_forest = 'true'
            stat.剧情.liufu_feibin_battle = 'true'
            stat.剧情.liufu_music_score = 'true'
            stat.剧情.刘府金盆洗手 = '已完成'
            bag.金盆洗手帖 = 0
          }
        }
        const title = silver > 0 && item
          ? `银两 ${silver} 两 · ${item}`
          : silver > 0 ? `银两 ${silver} 两` : `${item}${qty > 1 ? ` × ${qty}` : ''}`
        const customAnchor = String(params.anchor || '').trim()
        const sourceTail = source
          ? source.split(/[，,、；;：:\s]+|(?:相赠|所赠|赠予|赠送|奉上|遗留|掉落|交付|给予|留下)/).map(s => s.trim()).filter(s => s.length >= 2 && s.length <= 6)
          : []
        const anchorCandidates = Array.from(new Set([
          customAnchor,
          item,
          /[丹药散丸膏胶露]/.test(item) ? '灵药|疗伤药|伤药|丹药|药瓶|瓷瓶|玉瓶|药丸|秘药' : '',
          /[帖柬]/.test(item) ? '请帖|红帖|请柬|拜帖|信物' : '',
          /曲谱|乐谱|琴谱|箫谱/.test(item) ? '曲谱|琴谱|箫谱|乐谱' : '',
          /秘籍|心法|剑谱|拳谱|刀谱|经/.test(item) ? '秘籍|剑谱|拳谱|心法|典籍' : '',
          silver > 0 ? `${silver}两|散碎银子|碎银|银子|银两|盘缠` : '',
          ...sourceTail,
        ].filter(Boolean))).join('|')
        return {
          text: `剧情入账：${effects.join('，')}${source ? `（来源：${source}）` : ''}。`,
          inlineCard: {
            kind: 'dsh-card-jinyong2-mvp/receipt',
            anchor: anchorCandidates,
            data: {
              kind: 'shop',
              icon: silver > 0 && !item ? '🪙' : '🎁',
              badge: silver > 0 && !item ? '获得银两' : '获得物品',
              title,
              subtitle: source || '剧情入账',
              effects,
            },
          },
        }
      },
    })
  }

  // 5. 浏览器侧 RPC
  tavern.handle('dsh-card-jinyong2-mvp/record-roam-step', async ({ gameId, log, mvuDelta, finalLocation, medicine } = {}) => {
    if (!await isOwnGame(gameId)) return { ok: false }
    const state = await tavern.getTurnState({ gameId }).catch(() => null)
    if (!state?.turn || !state.textVersion || isGameInTurn(gameId)) return { ok: false, syncedMvu: false }
    let buf = roamBuffer.get(gameId)
    if (!atBase(buf, state)) {
      clearRoam(gameId)
      buf = { gameId, baseTurn: state.turn, baseVersion: state.textVersion, logs: [], mvuSet: {}, ready: false }
      roamBuffer.set(gameId, buf)
    }
    const identity = buf.chatId ? buf : await tavern.getTimeline?.({ gameId }).catch(() => null)
    const stat = JSON.parse(JSON.stringify(await readWorkingStatData(gameId, state)))
    const current = await tavern.getTurnState({ gameId }).catch(() => null)
    if (!atBase(buf, current) || roamBuffer.get(gameId) !== buf || isGameInTurn(gameId)) {
      return { ok: false, syncedMvu: false }
    }
    const delta = mvuDelta && typeof mvuDelta === 'object' ? mvuDelta : {}
    applyPointerSet(stat, delta)
    if (finalLocation) {
      if (!stat.位置) stat.位置 = {}
      stat.位置.当前地点 = String(finalLocation)
    }
    const updates = { ...buf.mvuSet, ...delta }
    if (finalLocation) updates['/位置/当前地点'] = String(finalLocation)
    const syncedMvu = await syncStatToOfficialMvu(gameId, stat, buf)
    if (roamBuffer.get(gameId) !== buf) return { ok: syncedMvu, syncedMvu }
    if (identity?.gameId === gameId && identity.chatId && identity.branchId) {
      buf.chatId = identity.chatId
      buf.branchId = identity.branchId
      roamByChat.set(buf.chatId, buf)
    } else if (!syncedMvu) {
      clearRoam(gameId)
      return { ok: false, syncedMvu }
    }
    const cleanLog = String(log || '').trim()
    if (cleanLog && buf.logs[buf.logs.length - 1] !== cleanLog) buf.logs.push(cleanLog)
    if (Object.hasOwn(delta, HEALTH_PATH)) {
      buf.medicineHealth = Object.hasOwn(SHOP_CATALOG, medicine) && SHOP_CATALOG[medicine].kind === 'med' &&
        Object.hasOwn(delta, `/行囊/${medicine}`)
    }
    if (syncedMvu) buf.medicineHealth = false
    buf.mvuSet = syncedMvu ? {} : updates
    buf.ready = true
    turnScratch.set(gameId, { baseTurn: buf.baseTurn, baseVersion: buf.baseVersion, statData: stat, phase: 'idle' })
    await tavern.publishState({ gameId, name: 'jy-state', data: { statData: stat } }).catch(() => {})
    return { ok: true, count: buf.logs.length, syncedMvu }
  })

  tavern.handle('dsh-card-jinyong2-mvp/get-state', async ({ gameId } = {}) => {
    if (!await isOwnGame(gameId)) return null
    const statData = await readWorkingStatData(gameId)
    const pending = pendingActivities.get(gameId)
    const [plotDag, mapInfo] = await Promise.all([
      evaluatePlotDag(gameId, statData),
      loadMapFromWorldbook(gameId, statData),
    ])
    return {
      statData,
      pendingActivity: pending ? pending.payload : null,
      plotDag,
      mapData: {
        currentNode: mapInfo.currentNode,
        nearby: mapInfo.nearby,
        regions: mapInfo.regions,
      },
    }
  })

  tavern.handle('dsh-card-jinyong2-mvp/start-direct-battle', async ({ gameId, enemy: enemyArg, panelId } = {}) => {
    if (!await isOwnGame(gameId)) throw new Error('非本人物卡对局')
    const state = await tavern.getTurnState({ gameId })
    if (!state.settled || !state.textVersion || state.busy) throw new Error('请等待本轮结算后再开始交锋')
    const branchId = durableDirectBattle ? (await tavern.getTimeline({ gameId })).branchId : null
    const stat = await readWorkingStatData(gameId, state)
    const martialMap = await loadMartialCatalogFromWorldbook(gameId)
    const fighter = buildFighterFromStat(stat, martialMap)
    const hp = Math.max(50, Math.min(400, Number(enemyArg?.hp) || (90 + fighter.realmLevel * 22)))
    const atk = Math.max(10, Math.min(60, Number(enemyArg?.atk) || (13 + fighter.realmLevel * 4)))
    const enemyName = String(enemyArg?.name || '江湖恶徒').slice(0, 20)
    const enemyAgility = /田伯光/.test(enemyName) ? 68 : /虎/.test(enemyName) ? 52 : /费彬/.test(enemyName) ? 46 : Math.min(60, 24 + fighter.realmLevel * 5)
    const enemy = {
      name: enemyName,
      title: String(enemyArg?.title || REALM_NAMES[Math.min(5, fighter.realmLevel + 1)] || '二流好手').slice(0, 16),
      hp, maxHp: hp, atk, def: Math.max(4, fighter.realmLevel * 2), agility: enemyAgility,
    }
    const storyDefeat = Boolean(enemyArg?.storyDefeat)
      || (/虎/.test(enemyName) && stat?.剧情?.序幕救母 === '进行中')
      || (/田伯光/.test(enemyName) && stat?.剧情?.田伯光风波 === '未触发')
      || (/费彬/.test(enemyName) && (stat?.剧情?.liufu_escape === true || stat?.剧情?.liufu_escape === 'true'))
    const activityId = `jy_dir_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const payload = {
      status: 'pending',
      direct: true,
      storyDefeat,
      panelId: String(panelId || ''),
      activityId,
      kind: 'battle',
      location: String(enemyArg?.location || stat?.位置?.当前地点 || ''),
      enemy,
      fighter,
      openingNarration: String(enemyArg?.summary || `${enemy.name}气势汹汹扑面而来，交锋一触即发！`),
    }
    pendingActivities.set(gameId, {
      activityId,
      kind: 'battle',
      direct: true,
      branchId,
      baseTurn: state.turn,
      baseVersion: state.textVersion,
      payload,
      resolve: () => {},
      reject: () => {},
    })
    return { ok: true, activity: payload }
  })

  tavern.handle('dsh-card-jinyong2-mvp/spend-xxd', async ({ gameId } = {}) => {
    if (!await isOwnGame(gameId)) throw new Error('非本人物卡对局')
    const state = await tavern.getTurnState({ gameId })
    if (!state.settled || state.busy || isGameInTurn(gameId)) throw new Error('请等待本轮结算后再修习')
    const stat = structuredClone(await readWorkingStatData(gameId, state))
    const h = stat.侠客 || (stat.侠客 = {})
    const arts = stat.武学 || (stat.武学 = { 内功: '无', 轻功: '无', 外功: {}, 外功熟练度: {} })
    const xxd = Number(h.修习点) || 0
    if (xxd <= 0) throw new Error('当前没有可用的修习点（升级后获得）')
    const curNei = String(arts.内功 || '无')
    if (!curNei || curNei === '无') throw new Error('尚未习得任何内功心法')
    const m = curNei.match(/^(.+?)（(\d+)重）$/)
    const baseName = m ? m[1] : curNei
    const curLv = m ? Number(m[2]) : 1
    if (curLv >= 5) throw new Error(`【${baseName}】已修习至第 5 重圆满！`)
    const nextLv = curLv + 1
    h.修习点 = xxd - 1
    arts.内功 = `${baseName}（${nextLv}重）`
    // 1:1 复刻原版 Button#729 (lv_tunaXF) / Button#774 (lv_huashanXF) 成长公式
    const isZixia = /紫霞/.test(baseName)
    const isHuashan = /华山/.test(baseName)
    const mpGain = nextLv * (isZixia ? 60 : isHuashan ? 40 : 25)
    const hpGain = nextLv * (isZixia ? 50 : isHuashan ? 45 : 20)
    h.内力上限 = (Number(h.内力上限) || 80) + mpGain
    h.气血上限 = (Number(h.气血上限) || 120) + hpGain
    h.内力 = h.内力上限
    h.气血 = h.气血上限
    if (!await syncStatToOfficialMvu(gameId, stat, { baseTurn: state.turn, baseVersion: state.textVersion })) {
      return { ok: false, message: '修习未提交，修习点与内功以正式变量为准。' }
    }
    await tavern.publishState({ gameId, name: 'jy-state', data: { statData: stat } }).catch(() => {})
    return { ok: true, message: `耗费 1 修习点，【${baseName}】升至第 ${nextLv} 重！（气血上限 +${hpGain}，内力上限 +${mpGain}）`, statData: stat }
  })

  tavern.handle('dsh-card-jinyong2-mvp/resolve-activity', async ({ gameId, activityId, resolution } = {}) => {
    if (!await isOwnGame(gameId)) throw new Error('非本人物卡对局')
    const pending = pendingActivities.get(gameId)
    if (!pending || pending.activityId !== activityId) throw new Error('该次交互已过期或已结算')
    pendingActivities.delete(gameId)

    const state = await tavern.getTurnState({ gameId }).catch(() => null)
    if (pending.direct && (!atBase(pending, state) || state.busy)) throw new Error('交锋所属正文已变化，请刷新后重试')
    const stat = structuredClone(pending.battleInput?.stat ?? await readWorkingStatData(gameId, state))
    const h = stat.侠客
    const bag = stat.行囊 || (stat.行囊 = {})
    const res = resolution || {}
    const logs = Array.isArray(res.rawLogs) ? res.rawLogs.slice(-24) : []

    for (const [k, used] of Object.entries(res.usedItems || {})) {
      if (bag[k] !== undefined) bag[k] = Math.max(0, (Number(bag[k]) || 0) - (Number(used) || 0))
    }
    const consumedText = Object.entries(res.usedItems || {})
      .filter(([, n]) => Number(n) > 0)
      .map(([k, n]) => `${k}×${n}`)
      .join('、') || '无'

    const enemyName = pending.payload?.enemy?.name || '对手'
    const enemyTitle = pending.payload?.enemy?.title || '江湖好手'
    const enemyMaxHp = Number(pending.payload?.enemy?.maxHp) || 100
    const enemyAtk = Number(pending.payload?.enemy?.atk) || 16
    const battleLoc = String(pending.payload?.location || '').trim()
    if (battleLoc) {
      stat.位置 = { 当前地点: battleLoc, 区域类型: /荒林|山林|野外/.test(battleLoc) ? '野外险地' : (stat.位置?.区域类型 || '城镇安全区') }
    }
    const outcome = ['victory', 'flee', 'defeat'].includes(res.outcome) ? res.outcome : 'flee'
    h.气血 = Math.max(1, Math.min(Number(h.气血上限) || 120, Number(res.playerHp) || Number(h.气血) || 60))
    h.内力 = Math.max(0, Math.min(Number(h.内力上限) || 80, Number(res.playerMp) || 0))
    if (outcome === 'defeat') {
      const isTbgStoryDefeat = /田伯光/.test(enemyName) && stat?.剧情?.田伯光风波 === '未触发'
      h.气血 = isTbgStoryDefeat ? 1 : Math.max(12, Math.round((Number(h.气血上限) || 120) * 0.15))
      h.伤势 = '重伤'
    } else {
      h.伤势 = outcome === 'flee' || h.气血 < (Number(h.气血上限) || 120) * 0.45 ? '负伤' : '完好'
    }

    // 1. 1:1 复刻原版：同步战斗中累积的普通攻击（Button#2450 基础拳脚）与外功熟练度/重数突破
    const arts = stat.武学 || (stat.武学 = { 内功: '无', 轻功: '无', 外功: {}, 外功熟练度: {} })
    const ext = arts.外功 || (arts.外功 = {})
    const expMap = arts.外功熟练度 || (arts.外功熟练度 = {})
    const skillUpNotes = []
    if (res.basicProgress && Number(res.basicProgress.exp) > (Number(expMap['普通攻击']) || 0)) {
      const prevExp = Number(expMap['普通攻击']) || 0
      const prevRank = Math.max(1, Number(arts.基础拳脚重数) || 1)
      const nextExp = Number(res.basicProgress.exp) || prevExp
      let nextRank = Math.max(prevRank, Math.min(10, Number(res.basicProgress.rank) || prevRank))
      const basicTh = [0, 0, 10, 30, 60, 100, 150, 210, 280, 360, 500]
      while (nextRank < 10 && nextExp >= basicTh[nextRank + 1]) nextRank += 1
      expMap['普通攻击'] = nextExp
      arts.基础拳脚重数 = nextRank
      if (nextRank > prevRank) {
        skillUpNotes.push(`【普通攻击（基础拳脚）】修为突破至第 ${nextRank} 重！`)
      } else {
        const nextNeed = nextRank < 10 ? basicTh[nextRank + 1] : nextExp
        skillUpNotes.push(`【普通攻击】修为 +${nextExp - prevExp}（${nextExp}/${nextNeed}）`)
      }
    }
    for (const mp of (Array.isArray(res.moveProgress) ? res.moveProgress : [])) {
      if (!mp?.name || ext[mp.name] === undefined) continue
      const prevRank = Number(ext[mp.name]) || 1
      const prevExp = Number(expMap[mp.name]) || 0
      const nextExp = Math.max(prevExp, Number(mp.exp) || 0)
      let nextRank = Math.max(prevRank, Math.min(10, Number(mp.rank) || prevRank))
      while (nextRank < 10 && nextExp >= SKILL_EXP_THRESHOLDS[nextRank + 1]) nextRank += 1
      expMap[mp.name] = nextExp
      ext[mp.name] = nextRank
      if (nextRank > prevRank) {
        skillUpNotes.push(`【${mp.name}】熟练度突破至第 ${nextRank} 重！`)
      } else if (nextExp > prevExp) {
        const nextNeed = nextRank < 10 ? SKILL_EXP_THRESHOLDS[nextRank + 1] : nextExp
        skillUpNotes.push(`【${mp.name}】熟练度 +${nextExp - prevExp}（${nextExp}/${nextNeed}）`)
      }
    }

    // 2. 1:1 复刻原版 sp3629：战后经验 (JYZ) 与升级 (LV +1 / 修习点 XXD +1 / 气血上限成长)
    let gainExp = 0
    if (outcome === 'victory') {
      gainExp = Math.max(45, Math.round(enemyMaxHp * 0.55 + enemyAtk * 2.5))
    } else if (outcome === 'defeat' && /虎/.test(enemyName)) {
      gainExp = 25
    }
    let lvUps = 0
    let hpGainedTotal = 0
    if (gainExp > 0) {
      h.等级 = Math.max(1, Number(h.等级) || 1)
      h.经验 = (Number(h.经验) || 0) + gainExp
      h.升级经验 = h.等级 * 100
      while (h.经验 >= h.升级经验) {
        h.经验 -= h.升级经验
        h.等级 += 1
        h.升级经验 = h.等级 * 100
        h.修习点 = (Number(h.修习点) || 0) + 1
        const hpStep = h.等级 <= 10 ? 20 : h.等级 <= 20 ? 50 : 100
        h.气血上限 = (Number(h.气血上限) || 120) + hpStep
        h.内力上限 = (Number(h.内力上限) || 80) + 15
        h.气血 = h.气血上限
        h.内力 = h.内力上限
        h.伤势 = '完好'
        h.境界 = realmFromLevel(h.等级)
        lvUps += 1
        hpGainedTotal += hpStep
      }
    }

    let lootNote = ''
    if (outcome === 'victory') {
      const gainSilver = 18 + (Number(h.等级) || 1) * 6
      const isVillain = /贼|匪|恶|费彬|田伯光|嵩山/.test(`${enemyName}${enemyTitle}`)
      const gainRep = /费彬|田伯光/.test(enemyName) ? 10 : 5
      const gainChiv = isVillain ? 5 : 0
      h.银两 = (Number(h.银两) || 0) + gainSilver
      h.声望 = (Number(h.声望) || 0) + gainRep
      if (gainChiv > 0) h.侠义 = (Number(h.侠义) || 50) + gainChiv
      lootNote = `战后收获：经验 +${gainExp}${lvUps > 0 ? `（升至 Lv.${h.等级}！修习点 +${lvUps}，气血上限 +${hpGainedTotal}）` : ''}，银两 +${gainSilver} 两，声望 +${gainRep}${gainChiv > 0 ? `，侠义 +${gainChiv}` : ''}。`
    } else if (outcome === 'defeat' && /虎/.test(enemyName)) {
      h.声望 = (Number(h.声望) || 0) + 2
      lootNote = `虽力战不敌，临危不惧的胆气仍获经验 +${gainExp}、江湖声望 +2。`
    } else if (outcome === 'defeat' && /田伯光/.test(enemyName) && stat?.剧情?.田伯光风波 === '未触发') {
      h.侠义 = (Number(h.侠义) || 50) + 5
      h.声望 = (Number(h.声望) || 0) + 5
      if (stat.剧情) stat.剧情.田伯光风波 = '街头初败'
      stat.位置 = { 当前地点: '衡阳·客栈', 区域类型: '城镇安全区' }
      lootNote = '田伯光留了一手，将你打成重伤留一丝血（1点气血）后冷笑离去追赶仪琳（随后挟持仪琳至客栈二楼）。侠义 +5、声望 +5！主角咬牙暗誓一雪前耻，强撑着步入客栈一楼。'
    }
    if (/费彬/.test(enemyName) && (outcome === 'victory' || outcome === 'defeat')) {
      if (!stat.剧情) stat.剧情 = {}
      stat.剧情.liufu_chase_forest = 'true'
      stat.剧情.liufu_feibin_battle = 'true'
      if (outcome === 'defeat') {
        lootNote = '危急之际林外忽响凄清胡琴声，衡山掌门「潇湘夜雨」莫大先生薄剑藏锋杀出惊退费彬解围！重伤的曲洋与刘正风气息渐弱，即将临终托付《笑傲江湖曲谱》。'
      } else {
        lootNote = `${lootNote} 大嵩阳手费彬倒地伏诛（f2003），重伤的曲洋与刘正风气息渐弱，正待将《笑傲江湖曲谱》托付于你！`
      }
    }
    if (skillUpNotes.length) {
      logs.push(`武学精进：${skillUpNotes.join('；')}`)
    }
    if (gainExp > 0) {
      logs.push(`经验结算：+${gainExp}（当前 Lv.${h.等级 || 1} · ${h.经验 || 0}/${h.升级经验 || 100}${lvUps > 0 ? ` · 升级！修习点 +${lvUps}` : ''}）`)
    }
    const outcomeLabel =
      outcome === 'victory' ? `击败${enemyName}（胜出${lvUps > 0 ? ` · 升至Lv.${h.等级}` : ''}）` : outcome === 'flee' ? `施展轻功摆脱${enemyName}（脱身）` : `不敌${enemyName}负伤退走（落败）`
    const martialMap = await loadMartialCatalogFromWorldbook(gameId)
    const usedMoveNames = Array.isArray(res.usedMoves) ? [...new Set(res.usedMoves)] : []
    const flavorLines = usedMoveNames
      .map(n => martialMap[n]?.body ? `- 【${n}】：${martialMap[n].body}` : '')
      .filter(Boolean)
    const textReport = [
      `交锋结果：${outcomeLabel}，共 ${res.rounds || 1} 回合（对手：${enemyName}·${enemyTitle}）。`,
      `战后状态：${h.姓名}（Lv.${h.等级 || 1} · ${h.境界}），气血 ${h.气血}/${h.气血上限}，内力 ${h.内力}/${h.内力上限}，经验 ${h.经验 || 0}/${h.升级经验 || 100}，修习点 ${h.修习点 || 0}，伤势：${h.伤势}。`,
      `本战消耗：${consumedText}。${lootNote ? ' ' + lootNote : ''}`,
      ...(skillUpNotes.length ? [`武学熟练度：${skillUpNotes.join('；')}`] : []),
      ...(flavorLines.length ? ['', '本战施展武学参考（供招式演绎）：', ...flavorLines] : []),
      '',
      '交战日志：',
      ...logs.map(l => `- ${l}`),
    ].join('\n')
    // 构建权威 MVU 差分，由 battle_report 交给官方 mvuController 原子落盘，消灭双状态漂移
    const mvuSet = {
      '/侠客/气血': h.气血,
      '/侠客/气血上限': h.气血上限,
      '/侠客/内力': h.内力,
      '/侠客/内力上限': h.内力上限,
      '/侠客/伤势': h.伤势,
      '/侠客/等级': h.等级 ?? 1,
      '/侠客/经验': h.经验 ?? 0,
      '/侠客/升级经验': h.升级经验 ?? 100,
      '/侠客/修习点': h.修习点 ?? 0,
      '/侠客/境界': h.境界 || '三流武人',
      '/侠客/银两': h.银两 ?? 0,
      '/侠客/声望': h.声望 ?? 0,
      '/侠客/侠义': h.侠义 ?? 50,
    }
    if (stat.位置?.当前地点) {
      mvuSet['/位置/当前地点'] = stat.位置.当前地点
      mvuSet['/位置/区域类型'] = stat.位置.区域类型 || '城镇安全区'
    }
    if (stat.剧情?.田伯光风波) mvuSet['/剧情/田伯光风波'] = stat.剧情.田伯光风波
    if (/费彬/.test(enemyName) && (outcome === 'victory' || outcome === 'defeat')) {
      mvuSet['/剧情/liufu_chase_forest'] = true
      mvuSet['/剧情/liufu_feibin_battle'] = true
    }
    for (const [k, v] of Object.entries(ext)) mvuSet[`/武学/外功/${k}`] = v
    for (const [k, v] of Object.entries(expMap)) mvuSet[`/武学/外功熟练度/${k}`] = v
    if (arts.基础拳脚重数) mvuSet['/武学/基础拳脚重数'] = arts.基础拳脚重数
    for (const [k, used] of Object.entries(res.usedItems || {})) {
      if (Number(used) > 0 && bag[k] !== undefined) mvuSet[`/行囊/${k}`] = bag[k]
    }

    const panelIds = pending.direct ? [
      pending.payload.panelId,
      /田伯光/.test(enemyName) && stat.剧情?.田伯光风波 && stat.剧情.田伯光风波 !== '未触发' ? 'tbg_choice' : '',
      /虎/.test(enemyName) ? 'prologue_fight_tiger' : '',
      /费彬/.test(enemyName) ? 'feibin_choice' : '',
    ].filter(Boolean) : []
    const summary = { kind: 'battle', outcome, outcomeLabel, rounds: res.rounds || 1, hpAfter: `${h.气血}/${h.气血上限}`, consumedItems: consumedText, logs, textReport, mvuSet, panelIds }

    const tsNow = await tavern.getTurnState({ gameId }).catch(() => null)
    if (pending.signal?.aborted) throw new Error('玩家已中止本次交互')
    if (pending.direct && (!atBase(pending, tsNow) || tsNow.busy)) throw new Error('交锋所属正文已变化，请刷新后重试')
    if (pending.direct && durableDirectBattle) {
      const { branchId } = await tavern.getTimeline({ gameId })
      if (!branchId || branchId !== pending.branchId) throw new Error('交锋所属剧情线已变化，请刷新后重试')
      try {
        await tavern.publishOutput({ gameId, turn: tsNow.turn, textVersion: tsNow.textVersion, name: DIRECT_BATTLE_REPORT,
          value: { activityId, branchId, summary } })
      } catch (error) {
        const current = await tavern.getTurnState({ gameId }).catch(() => null)
        if (!pendingActivities.has(gameId) && atBase(pending, current)) pendingActivities.set(gameId, pending)
        throw error
      }
    }
    recentActivityByGame.set(gameId, summary)
    const curTurnNow = Number(tsNow?.turn) || 1
    // 直入战斗结束立刻进入 in_turn 态，防止在 submitAction 发出前的 200ms 窗口内把战后新状态闪成旧轮的抉择卡！
    await publishBattleScratch(gameId, stat, tsNow, {
      phase: pending.direct ? 'in_turn' : undefined,
      hardSet: pending.direct ? mvuSet : undefined,
      foregroundRequest: pending.battleInput?.foreground?.requestId,
    })
    await tavern.publishState({ gameId, name: 'jy-activity', data: null }).catch(() => {})
    pending.resolve({ text: summary.textReport, battle: { kind: 'battle', set: mvuSet } })
    return {
      ok: true,
      summary,
      ...(pending.direct && durableDirectBattle ? { activityId } : {}),
      direct: Boolean(pending.direct),
      turn: curTurnNow,
      textVersion: tsNow?.textVersion || null,
    }
  })

  async function buildMapDataPayload(gameId, mapInfo, statData) {
    const h = statData?.侠客 || {}
    // 自动预判：哪些地点踏入后会触发 [dsht-plot] 剧情化交互（零硬编码，完全由世界书 when: 决定）
    const wbEntries = await listGameWorldbookEntries(gameId)
    const plotEntries = wbEntries
      .filter(e => e && e.enabled !== false && /^\[(dsht-plot|plot|plot_dag)\]/i.test(String(e.title || e.comment || '').trim()))
      .map(parseRuleEntry)
    const doneSet = getCompletedPlotIds(statData)
    const plotLocations = []
    for (const [locId, node] of Object.entries(mapInfo.nodes || {})) {
      const simStat = {
        ...statData,
        位置: { ...(statData?.位置 || {}), 当前地点: locId, 区域类型: node.areaType || '城镇安全区' },
      }
      if (plotEntries.some(p => isPlotNodeActive(p, simStat, doneSet))) {
        plotLocations.push(locId)
      }
    }
    return {
      currentNode: mapInfo.currentNode,
      nearby: mapInfo.nearby,
      regions: mapInfo.regions,
      allNodes: mapInfo.nodes,
      plotLocations,
      statBrief: {
        hp: Number(h.气血) || 120,
        maxHp: Number(h.气血上限) || 120,
        mp: Number(h.内力) || 80,
        maxMp: Number(h.内力上限) || 80,
        silver: Number(h.银两) || 0,
        medical: Number(h.医疗) || 10,
        injury: h.伤势 || '完好',
        freeInn: statData?.剧情?.刘府金盆洗手 !== '已完成',
        tbgStage: statData?.剧情?.田伯光风波 || '未触发',
        liufuStage: statData?.剧情?.刘府金盆洗手 || '未触发',
        hasJinpenInvite: statData?.剧情?.金盆洗手帖 === '已获得' || Number(statData?.行囊?.金盆洗手帖) > 0 || statData?.剧情?.刘府金盆洗手 === '已完成',
        bag: { ...(statData?.行囊 || {}) },
      },
    }
  }

  tavern.onTurnSettled(async ({ gameId, turn, textVersion, variables }) => {
    if (!await isOwnGame(gameId)) return
    const isCurrent = async () => {
      const state = await tavern.getTurnState({ gameId }).catch(() => null)
      return Boolean(textVersion && state?.turn === turn && state.textVersion === textVersion)
    }
    if (!await isCurrent()) return
    await settleToolReceipts({ gameId, turn, textVersion, variables })
    if (!await isCurrent()) return
    if (roamBuffer.get(gameId)?.baseTurn < turn) clearRoam(gameId)
    if (turnScratch.get(gameId)?.baseTurn < turn) turnScratch.delete(gameId)
    const prevRoll = turnPlotRollByGame.get(gameId)
    turnPlotRollByGame.delete(gameId)
    const fresh = await readWorkingStatData(gameId)
    if (prevRoll?.pickedId && prevRoll.repeatable) {
      const afterCnt = Number(fresh?.剧情?.[prevRoll.pickedId]) || 0
      if (afterCnt > (Number(prevRoll.prevCount) || 0)) {
        const cdMap = repeatableCooldownByGame.get(gameId) || {}
        cdMap[prevRoll.pickedId] = Number(turn) || 1
        repeatableCooldownByGame.set(gameId, cdMap)
      }
    }
    const recent = recentActivityByGame.get(gameId)
    const [autoUi, mapInfo] = await Promise.all([
      matchUiPanelForState(gameId, fresh, turn),
      loadMapFromWorldbook(gameId, fresh),
    ])
    const mapData = await buildMapDataPayload(gameId, mapInfo, fresh)
    if (!await isCurrent()) return
    // turnData 只持久化不可变的历史战报 activity；内嵌奖励/武学卡已由宿主 inlineCard 原生落盘
    if (recent) {
      recentActivityByGame.delete(gameId)
      await tavern.saveTurnData({ gameId, turn, textVersion, data: { activity: recent } }).catch(() => {})
      if (!await isCurrent()) return
      await tavern.publishState({ gameId, name: 'jy-turn-activity', data: { turn, activity: recent } }).catch(() => {})
    }
    // 行动抉择卡与在场场景地图全局唯一，只广播给最新轮 (turn)
    await tavern.publishState({ gameId, name: 'jy-turn-ui', data: { turn, textVersion, uiPanel: autoUi, mapData } }).catch(() => {})
    if (await isCurrent()) await tavern.publishState({ gameId, name: 'jy-state', data: { statData: fresh } }).catch(() => {})
  })

  tavern.handle('dsh-card-jinyong2-mvp/get-turn-activity', async ({ gameId, turn, latest } = {}) => {
    if (!await isOwnGame(gameId) || !turn) return { activity: null, uiPanel: null, mapData: null }
    const reqTurn = Number(turn)
    const ts = await tavern.getTurnState({ gameId }).catch(() => null)
    const latestTurn = Number(ts?.turn) || 1
    const rec = await tavern.readTurnData({ gameId, turn: reqTurn }).catch(() => null)
    let activity = rec && Number(rec.turn) === reqTurn && rec.data?.activity ? rec.data.activity : null
    const scratch = turnScratch.get(gameId)
    // 正文写完立刻出智能 UI，不等后台 MVU 结算完成：
    // - 仅当处于 in_turn 且请求的是旧楼层（reqTurn <= scratch.baseTurn）时拦截，避免新状态闪现到旧楼层；
    // - 对刚写完正文的新楼层（reqTurn > scratch.baseTurn，或非 in_turn 且为最新楼层），立即用当前最新工作态 statData 派生 uiPanel 与 mapData；
    // - 后台结算完成后 onTurnSettled 会再推送一次 jy-turn-ui，若有位置/剧情变化则无缝刷新。
    const isOldFloorDuringInTurn = Boolean(scratch?.phase === 'in_turn' && reqTurn <= (Number(scratch.baseTurn) || 0))
    const isCurrentLatestFloor = reqTurn === latestTurn || (latest === true && reqTurn >= latestTurn)
    let uiPanel = null
    let mapData = null
    if (isCurrentLatestFloor && !isOldFloorDuringInTurn) {
      if (!activity && recentActivityByGame.has(gameId) && reqTurn > (Number(scratch?.baseTurn) || 0)) {
        activity = recentActivityByGame.get(gameId)
      }
      const stat = await readWorkingStatData(gameId, ts)
      const [matched, mapInfo] = await Promise.all([
        matchUiPanelForState(gameId, stat, reqTurn),
        loadMapFromWorldbook(gameId, stat),
      ])
      mapData = await buildMapDataPayload(gameId, mapInfo, stat)
      if (matched) {
        uiPanel = matched
      } else if (reqTurn === 1) {
        const { turn1Default } = await loadUiPanelsFromWorldbook(gameId)
        uiPanel = turn1Default || null
      }
      const current = await tavern.getTurnState({ gameId }).catch(() => null)
      if (current?.turn !== ts?.turn || current?.textVersion !== ts?.textVersion) {
        return { activity: null, uiPanel: null, mapData: null }
      }
    }
    return { activity, uiPanel, mapData }
  })

  ctx.effect?.(() => () => {
    for (const [, p] of pendingActivities) {
      try { p.reject(new Error('插件已卸载')) } catch {}
    }
    pendingActivities.clear()
  })
}
