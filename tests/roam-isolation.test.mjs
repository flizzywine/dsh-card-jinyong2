import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const hostRoot = process.env.DSH_TAVERN_ROOT
if (!hostRoot) throw new Error('Set DSH_TAVERN_ROOT to the DSH Tavern source checkout')
const hostImport = path => import(pathToFileURL(resolve(hostRoot, path)).href)
const { createTavernPluginApi } = await hostImport('tavern-plugin/lib/plugin-api.js')
const { createPluginData } = await hostImport('tavern-plugin/lib/domain/plugin-data.js')
const { createPluginMedia } = await hostImport('tavern-plugin/lib/domain/plugin-media.js')
const { createProfileDataStore } = await hostImport('tavern-plugin/lib/profile-data-store.js')
const { createMvuSettlementModule } = await hostImport('tavern-plugin/lib/domain/mvu-background-settlement.js')
const { createPlayerActions } = await hostImport('tavern-plugin/lib/domain/player-actions.js')
const { createPlayHandlers } = await hostImport('tavern-plugin/lib/rpc/play.js')
const { createTurnOrchestrator } = await hostImport('tavern-plugin/lib/domain/turn-orchestration.js')
const { createStoryTimeline } = await hostImport('tavern-plugin/lib/domain/story-timeline.js')
const { createForegroundFrameBuilder } = await hostImport('tavern-plugin/lib/domain/agent-input-frame.js')
const { projectReplyLayers } = await hostImport('tavern-plugin/lib/domain/reply-presentation.js')
const { sessionEvents } = await hostImport('tavern-plugin/lib/domain/session-events.js')
const { assistantResultForTurn } = await hostImport('tavern-plugin/lib/domain/session-turn-result.js')
const { createLocalMvuRuntime } = await hostImport('bin/lib/mvu-json-patch.mjs')
const { generateSchema } = await hostImport('tavern-plugin/lib/domain/mvu-schema.generated.js')
const { resolveMvuClassification } = await hostImport('tavern-plugin/lib/domain/mvu-classification.js')
const original = process.env.JINYONG2_PLUGIN
const { apply, name } = await import(original ? pathToFileURL(resolve(original)).href : '../plugin/index.mjs')
const cardDefinition = JSON.parse(await readFile(new URL('../card.json', import.meta.url), 'utf8'))
const card = { path: 'cards/jinyong2.json', name: '金庸群侠传2' }
const entries = cardDefinition.data.character_book.entries
const init = JSON.parse(entries.find(entry => /^\[initvar\]/i.test(entry.comment ?? entry.title)).content)

function game(suffix, silver) {
  const sessionId = 'game-' + suffix
  const chatId = 'chat-' + suffix
  const variables = structuredClone(init.stat_data ? init : { stat_data: init })
  variables.stat_data.侠客.银两 = silver
  return { sessionId, chatId, branchId: 'shared-branch', latest: 3, rows: new Map([
    [3, { sessionId, chatId, turn: 3, key: suffix + '-3', text: '走进客栈。', card, variables }]
  ]) }
}

async function setup(t, { legacy = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'jinyong2-roam-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createProfileDataStore({ dataRoot: root })
  const data = createPluginData({ store })
  const a = game('a', 50)
  const b = game('b', 80)
  const games = new Map([a, b].map(item => [item.sessionId, item]))
  const current = id => {
    const g = games.get(id)
    return g.rows.get(g.latest)
  }
  const captures = []
  const tools = new Map()
  const media = createPluginMedia({ store })
  const fixture = { allowImmediateWrite: false, timeline: async g => ({ gameId: g.sessionId, chatId: g.chatId, branchId: g.branchId }) }
  function mount() {
    const api = createTavernPluginApi({
      runningUserPlugins: new Map([[name, { runtimeName: name, origin: 'card' }]]),
      cardScope: async () => new Map([[name, { cards: [card.path] }]]),
      cardPathOf: async id => games.has(id) ? card.path : null,
      resolveGame: async id => games.get(id),
      ...(!legacy ? { async readForegroundToolScope(id) {
        const g = games.get(id)
        return { chatId: g.chatId, branchId: g.branchId, replacingTurn: g.replacingTurn }
      } } : {}),
      readTurnState: async id => ({ ...current(id), settled: !!current(id).variables }),
      readTurn: async (id, turn) => games.get(id).rows.get(turn) ?? null,
      readLatestSettledTurn: async id => games.get(id).notify ?? (current(id).variables ? current(id) : null),
      readStreamingTurn: async id => current(id).turn + 1,
      currentKey: async (id, turn) => games.get(id).rows.get(turn)?.key ?? null,
      getTimeline: async id => fixture.timeline(games.get(id)),
      readVariables: async material => {
        if (fixture.unreadableVariables?.(material)) throw new Error('Fixture: snapshot unavailable')
        return material.variables
      },
      writeVariables: async (material, variables) => {
        if (!fixture.allowImmediateWrite) throw new Error('Fixture: official immediate write unavailable')
        material.variables = variables
      },
      data: { ...data, async saveGame(input) {
        if (fixture.failPluginWrite) throw new Error('Fixture: plugin write failed')
        await fixture.beforePluginWrite?.(input)
        await data.saveGame(input)
        if (fixture.failPluginAck) throw new Error('Fixture: plugin write acknowledgement lost')
      } },
      media,
      tools: { register: definition => tools.set(definition.name, definition) },
      worldBooks: { read: async () => ({ entries }) }
    })
    const tavern = Object.create(api.service, { ctx: { value: { fiber: { name } } } })
    apply({ tavern })
    return { api, tavern }
  }
  let mounted = mount()
  const start = async (g, key = g.sessionId + '-4', text = '走进客栈。') => {
    let sections
    const play = createPlayHandlers({
      str: value => String(value ?? ''),
      ctx: { get: () => ({
        async prompt({ sessionId, content }) {
          sections = await mounted.api.turnContext({ gameId: sessionId, turn: g.latest + 1, input: content[0].text })
          const row = { ...current(sessionId), turn: g.latest + 1, key, text, variables: null }
          g.rows.set(++g.latest, row)
        }
      }) }
    })
    await play.sendPlayerInput({ sessionId: g.sessionId, text: '继续前行。' })
    return sections
  }
  async function settle(g, { playerAction, operations = [], runModel = false, browserRuntime } = {}) {
    const row = current(g.sessionId)
    const previous = g.rows.get(g.latest - 1)
    const runtime = browserRuntime || createLocalMvuRuntime()
    const mvu = createMvuSettlementModule({
      model: { async run({ onToolCall }) {
        assert.equal(runModel, true, 'resuming a submission must not call a model')
        await onToolCall({ name: 'mvu_submit_update', arguments: { operations } })
        return { text: '' }
      } },
      runtime: { async settleMvuUpdate(request) {
        captures.push({ id: request.sessionId, command: request.command })
        return runtime.settleMvuUpdate(request)
      } }
    })
    const mvuControllers = await mounted.api.mvuControllersFor(g.sessionId)
    const input = {
      operationId: g.sessionId + '-mvu', chatId: g.chatId, branchId: g.branchId, sessionId: g.sessionId,
      turn: row.turn, basedOnRevision: row.turn, messageId: browserRuntime ? 2 : 0, swipeId: 0, storyText: row.text, currentVariables: previous.variables,
      playerAction: playerAction ?? row.playerAction, toolSettlementResults: row.toolSettlementResults,
      variableSchema: previous.variables.schema, mvuControllers,
      variableClassification: resolveMvuClassification({ pluginClassification: mvuControllers.map(controller => controller.classification).filter(Boolean) }),
    }
    const result = runModel
      ? await mvu.settleVariables(input)
      : await mvu.resumeVariables({ ...input, submission: { operations } })
    if (!fixture.failOfficialSave && ['updated', 'empty', 'unchanged'].includes(result.receipt.status)) {
      const path = g.chatId + '-' + row.turn + '.json'
      await store.writeJson(path, result.variables)
      row.variables = await store.readJson(path)
    }
    return result
  }
  async function notify(g, row = current(g.sessionId)) {
    g.notify = row
    await mounted.api.turnSettled(g.sessionId)
    delete g.notify
  }
  const readState = g => mounted.api.callHandler(name + '/get-state', { gameId: g.sessionId })
  const prepare = async (g, payload, { abort = false, body } = {}) => {
    const row = current(g.sessionId)
    const chat = { id: g.chatId, cardPath: card.path, timeline: { branchId: g.branchId, revision: row.turn }, messages: [] }
    let playerAction, committed
    const actions = createPlayerActions({
      read: async () => chat,
      prepare: mounted.api.preparePlayerAction,
      prompt(sessionId, requestId, userText) {
        if (!abort && body !== undefined) {
          committed = commitForeground(g, { requestId, userText, text: body, playerActions: actions })
          return committed
        }
        const input = { sessionId, requestId, userText, turn: row.turn + 1 }
        actions.actionFor(input, chat, row.variables)
        if (abort) {
          actions.finish(input, new Error('fixture: interrupted before assistant reply'))
          return
        }
        playerAction = actions.actionFor(input, chat, row.variables, true)
        actions.finish(input)
      }
    })
    await createPlayHandlers({ playerActions: actions }).submitPlayerAction({
      sessionId: g.sessionId, plugin: name, name: 'jianghu_action', requestId: payload.activityId || g.sessionId + '-action',
      payload: { turn: row.turn, textVersion: row.key, ...payload }
    })
    return committed ? (await committed).playerAction : playerAction
  }
  async function commitForeground(g, { requestId, userText = '继续。', text, pluginResults, playerActions }) {
    const row = current(g.sessionId)
    let chat = {
      id: g.chatId, sessionId: g.sessionId, cardPath: card.path, cardName: card.name, mode: 'story',
      timeline: { schemaVersion: 1, branchId: g.branchId, revision: row.turn },
      mvu: { enabled: true, owner: 'official' }, macroState: { local: {}, global: {} },
      messages: [{ role: 'assistant', turn: row.turn, text: row.text, swipeId: 0, variables: [row.variables] }],
    }
    const file = g.chatId + '-formal-foreground.json'
    const orchestrator = createTurnOrchestrator({
      timeline: createStoryTimeline(), frameBuilder: createForegroundFrameBuilder(), projectReply: projectReplyLayers, playerActions,
      planner: { plan: async () => ({ text: '' }) },
      store: {
        chatForSession: async () => structuredClone(chat), readCard: async () => card,
        async writeChat(saved) { await store.writeJson(file, saved); chat = saved },
        async updateChat(_id, update) {
          const saved = await update(structuredClone(chat))
          if (saved) await this.writeChat(saved)
          return structuredClone(chat)
        },
      },
    })
    const input = { sessionId: g.sessionId, userText, requestId, turn: row.turn + 1 }
    await orchestrator.prepare(input)
    await orchestrator.finalize({ ...input, assistantText: text, pluginResults })
    const saved = (await store.readJson(file)).messages.at(-1)
    assert.equal(saved.mvu.pending, true)
    g.rows.set(++g.latest, { ...row, ...saved, key: saved.messageUid, variables: null })
    return saved
  }
  return Object.assign(fixture, {
    a, b, games, data, captures, start, settle, notify, readState, prepare,
    commitForeground,
    battleTool: () => tools.get('jy_battle'),
    async reloadForeground(g) {
      const stored = (await store.readJson(g.chatId + '-formal-foreground.json')).messages.at(-1)
      current(g.sessionId).toolSettlementResults = stored.toolSettlementResults
      current(g.sessionId).playerAction = stored.playerAction
      mounted = mount()
    },
    call: (g, handler, input = {}) => mounted.api.callHandler(name + '/' + handler, { gameId: g.sessionId, ...input }),
    readPanel: async g => (await mounted.api.callHandler(name + '/get-turn-activity', {
      gameId: g.sessionId, turn: g.latest, latest: true,
    })).uiPanel,
    pluginFile: g => readFile(join(root, data.pathFor(g.chatId))),
    restart: () => { mounted = mount() },
    async reopenSettled(g) {
      current(g.sessionId).variables = await store.readJson(g.chatId + '-' + g.latest + '.json')
      mounted = mount()
    },
    getApi: () => mounted.api,
    getTavern: () => mounted.tavern,
    tool: (g, module, params) => tools.get('invoke_tool').execute(
      { module, params }, { agent: { session: { id: g.sessionId } } }
    ),
    receipts: g => mounted.tavern.list({ gameId: g.sessionId }),
    streamed: g => media.listStreaming({ sessionId: g.sessionId, turn: g.latest + 1 }),
    train: g => mounted.api.callHandler(name + '/spend-xxd', { gameId: g.sessionId }),
    roam: g => mounted.api.callHandler(name + '/record-roam-step', {
      gameId: g.sessionId, log: '在客栈花费 10 两', mvuDelta: { '/侠客/银两': 40 }, finalLocation: '衡阳·客栈'
    })
  })
}

const silver = variables => variables.stat_data.侠客.银两
const shown = view => view.statData.侠客.银两
const pluginState = (h, g, event) => h.getApi().pluginState(g.sessionId, name, event)
const shadow = (h, g) => h.data.readGame({ chatId: g.chatId, owner: name })
const buy = (h, g) => h.tool(g, 'shop', { action: 'buy', item: '金创药' })
function openShop(g) {
  const stat = g.rows.get(3).variables.stat_data
  Object.assign(stat.位置, { 当前地点: '衡阳·回春医馆', 区域类型: '城镇安全区' })
  stat.行囊.金创药 = 1
  return stat
}

function purchaseOperations(silver, quantity) {
  return [
    { op: 'replace', path: '/侠客/银两', value: silver },
    { op: 'replace', path: '/行囊/金创药', value: quantity },
  ]
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await delay(5)
  }
  assert.fail('timed out waiting for plugin publication')
}

test('商店两笔购买按待结算数值累加，只有核对正式变量后才确认两张回执', async t => {
  const h = await setup(t)
  const { a } = h
  const base = openShop(a)
  const [first, second] = await Promise.all([buy(h, a), buy(h, a)])
  assert.match(first, /待正式结算.*余银 35.*金创药×2/)
  assert.match(second, /待正式结算.*余银 20.*金创药×3/)
  assert.match(await h.tool(a, 'shop', { action: 'list' }), /待结算余银：20/)
  assert.deepEqual(h.streamed(a).map(card => card.data.settlement), ['pending', 'pending'])
  assert.equal(await pluginState(h, a, 'jy-state'), null)
  assert.deepEqual([base.侠客.银两, base.行囊.金创药], [50, 1])
  assert.equal(shown(await h.readState(a)), 50)
  await h.start(a)
  await h.settle(a, { operations: purchaseOperations(20, 3), runModel: true })
  await h.notify(a)
  await waitFor(async () => (await h.receipts(a)).filter(card => card.data.settlement === 'matched').length === 2)
  const outcome = a.rows.get(4).variables.stat_data
  assert.deepEqual([outcome.侠客.银两, outcome.行囊.金创药], [20, 3])
  h.restart()
  assert.equal(shown(await h.readState(a)), 20)
  assert.deepEqual((await h.receipts(a)).map(card => card.data.settlement), ['matched', 'matched'])
})

test('模型仍可出售，可信玩家购买仍按原行动入口写入', async t => {
  const h = await setup(t)
  const { a, b } = h
  openShop(a)
  openShop(b)
  const sale = await h.tool(a, 'shop', { action: 'sell', item: '金创药' })
  assert.match(sale, /待正式结算.*余银 57.*金创药×0/)
  const playerAction = await h.prepare(b, { kind: 'shop_buy', item: '金创药' })
  await h.start(a)
  await h.start(b)
  await h.settle(a, { operations: purchaseOperations(57, 0) })
  await h.notify(a)
  await waitFor(async () => (await h.receipts(a))[0]?.data.settlement === 'matched')
  const purchase = await h.settle(b, { playerAction })
  assert.equal(purchase.receipt.status, 'updated')
  assert.equal(silver(purchase.variables), 65)
  assert.equal(purchase.variables.stat_data.行囊.金创药, 2)
})

for (const scenario of ['后台没有提交交易', '只提交银两', '正式写入失败']) {
  test(`商店回执在${scenario}时不确认成功`, async t => {
    const h = await setup(t)
    const { a } = h
    openShop(a)
    assert.match(await buy(h, a), /待正式结算/)
    await h.start(a)
    h.failOfficialSave = scenario === '正式写入失败'
    const operations = scenario === '后台没有提交交易' ? []
      : scenario === '只提交银两' ? purchaseOperations(35, 2).slice(0, 1) : purchaseOperations(35, 2)
    await h.settle(a, { operations })
    await h.notify(a)
    await waitFor(async () => (await h.receipts(a))[0]?.data.settlement === 'unconfirmed')
    const actual = (a.rows.get(4).variables ?? a.rows.get(3).variables).stat_data
    assert.deepEqual([actual.侠客.银两, actual.行囊.金创药], [scenario === '只提交银两' ? 35 : 50, 1])
    h.restart()
    assert.equal(shown(await h.readState(a)), actual.侠客.银两)
    assert.equal((await h.receipts(a))[0].data.settlement, 'unconfirmed')
  })
}

test('插件第二笔写入异常时没有新增回执，也不扣掉余银或覆盖第一笔暂存', async t => {
  const h = await setup(t)
  const { a } = h
  openShop(a)
  assert.match(await buy(h, a), /待正式结算.*余银 35/)
  const saved = await shadow(h, a)
  h.failPluginWrite = true
  assert.match(await buy(h, a), /暂存写入失败.*未提交/)
  assert.deepEqual(await shadow(h, a), saved)
  assert.equal(h.streamed(a).length, 1)
  h.failPluginWrite = false
  assert.match(await buy(h, a), /待正式结算.*余银 20.*金创药×3/)
  h.restart()
  assert.equal(shown(await h.readState(a)), 50)
  assert.match(await buy(h, a), /待正式结算.*余银 35.*金创药×2/)
})

test('插件写入后确认丢失，下一笔只重算已经收到回执的购买', async t => {
  const h = await setup(t)
  const { a } = h
  openShop(a)
  assert.match(await buy(h, a), /待正式结算.*余银 35/)
  h.failPluginAck = true
  assert.match(await buy(h, a), /暂存写入失败.*未提交/)
  assert.equal(h.streamed(a).length, 1)
  h.failPluginAck = false
  assert.match(await buy(h, a), /待正式结算.*余银 20.*金创药×3/)
  await h.start(a)
  await h.settle(a, { operations: purchaseOperations(20, 3) })
  await h.notify(a)
  await waitFor(async () => (await h.receipts(a)).filter(card => card.data.settlement === 'matched').length === 2)
})

test('医馆和剧情入账共用真实的待结算与暂存失败回执', async t => {
  const h = await setup(t)
  const { a } = h
  const stat = openShop(a)
  stat.侠客.气血 = 60
  assert.match(await h.tool(a, 'clinic_brew', { mode: 'heal' }), /待正式结算.*余 38 两/)
  h.failPluginWrite = true
  assert.match(await h.tool(a, 'reward', { silver: 20 }), /暂存写入失败.*未提交/)
  assert.equal(h.streamed(a).length, 1)
  assert.equal(stat.侠客.气血, 60)
  h.failPluginWrite = false
  assert.match(await h.tool(a, 'reward', { silver: 20 }), /待正式结算.*当前共 58 两/)
  assert.equal(shown(await h.readState(a)), 50)
})

test('暂存写入期间回退换分支时，旧购买不生成回执也不进入新分支预算', async t => {
  const h = await setup(t)
  const { a } = h
  openShop(a)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  h.beforePluginWrite = async () => {
    entered.resolve()
    await resume.promise
  }
  const buying = buy(h, a)
  await entered.promise
  a.branchId = 'new-branch'
  await h.getApi().timelineChanged(a.sessionId, { kind: 'rollback', turn: 3 })
  resume.resolve()
  assert.match(await buying, /本轮已变化.*未提交/)
  assert.equal(h.streamed(a).length, 0)
  assert.match(await buy(h, a), /待正式结算.*余银 35/)
})

test('直接修习的成功回执以正式写入为准，失败不广播也不扣点', async t => {
  const h = await setup(t)
  const { a } = h
  const stat = a.rows.get(3).variables.stat_data
  stat.侠客.修习点 = 1
  stat.武学.内功 = '吐纳心法（1重）'
  const failed = await h.train(a)
  assert.equal(failed.ok, false)
  assert.match(failed.message, /未提交/)
  assert.equal(stat.侠客.修习点, 1)
  assert.equal(await pluginState(h, a, 'jy-state'), null)
  h.allowImmediateWrite = true
  assert.equal((await h.train(a)).ok, true)
  assert.equal(a.rows.get(3).variables.stat_data.侠客.修习点, 0)
  assert.equal(a.rows.get(3).variables.stat_data.武学.内功, '吐纳心法（2重）')
})

test('同轮 A 有待结算漫游差分，B 结算和重开时保持独立，A 的差分仍落盘', async t => {
  const h = await setup(t)
  const { a, b } = h
  const roam = await h.roam(a)
  assert.equal(roam.syncedMvu, false)
  assert.equal(shown(await h.readState(a)), 40)
  assert.match(JSON.stringify(await h.start(a)), /客栈花费 10 两/)
  assert.doesNotMatch(JSON.stringify(await h.start(b)), /客栈花费 10 两/)
  const resultB = await h.settle(b)
  await h.notify(b)
  await waitFor(() => pluginState(h, b, 'jy-state'))
  const beforeReopen = {
    formal: silver(resultB.variables), saved: await shadow(h, b), shown: shown(await h.readState(b)),
    published: shown(await pluginState(h, b, 'jy-state')),
    map: (await pluginState(h, b, 'jy-turn-ui')).mapData.statBrief.silver
  }
  const resultA = await h.settle(a)
  await h.notify(a)
  await waitFor(() => pluginState(h, a, 'jy-turn-ui'))
  h.restart()
  const afterReopen = { a: shown(await h.readState(a)), b: shown(await h.readState(b)) }
  assert.deepEqual({ beforeReopen, afterReopen, a: silver(resultA.variables) }, {
    beforeReopen: { formal: 80, saved: null, shown: 80, published: 80, map: 80 }, afterReopen: { a: 40, b: 80 }, a: 40
  })
  assert.doesNotMatch(h.captures.find(item => item.id === b.sessionId).command, /银两/)
  assert.match(h.captures.find(item => item.id === a.sessionId).command, /银两/)
})

test('同一局重生成、回退换分支与分叉不继承原轮漫游差分', async t => {
  for (const kind of ['regenerate', 'rollback', 'fork', 'branch-without-notice']) await t.test(kind, async t => {
    const h = await setup(t)
    const { a } = h
    assert.equal((await h.roam(a)).ok, true)
    await h.start(a)
    if (kind === 'fork') {
      const fork = game('fork', 50)
      h.games.set(fork.sessionId, fork)
      await h.data.copyForFork({ sourceChatId: a.chatId, targetChatId: fork.chatId, keyMap: new Map() })
      await h.getApi().timelineChanged(fork.sessionId, { kind, turn: 3, fromGameId: a.sessionId })
      assert.equal(await shadow(h, fork), null)
      await h.start(fork)
      assert.equal(silver((await h.settle(fork)).variables), 50)
      assert.equal(silver((await h.settle(a)).variables), 40)
      return
    }
    if (kind === 'rollback') {
      a.latest = 3
      a.branchId = 'new-branch'
      await h.getApi().timelineChanged(a.sessionId, { kind, turn: 3 })
      await h.start(a, 'new-4')
    } else if (kind === 'regenerate') {
      a.rows.get(4).key = 'regenerated-4'
      await h.getApi().timelineChanged(a.sessionId, { kind, turn: 4 })
    } else {
      a.branchId = 'new-branch'
    }
    assert.equal(shown(await h.readState(a)), 50)
    assert.equal(silver((await h.settle(a)).variables), 50)
  })
})

test('正文换版本后迟到的结算通知不清除新版本的漫游，也不广播旧轮 UI', async t => {
  const h = await setup(t)
  const { a } = h
  const previous = structuredClone(a.rows.get(3))
  a.rows.get(3).key = 'replacement-3'
  assert.equal((await h.roam(a)).ok, true)
  const quiet = Promise.withResolvers()
  const originalReadState = h.getTavern().getTurnState
  h.getTavern().getTurnState = async args => {
    const state = await originalReadState.call(h.getTavern(), args)
    quiet.resolve()
    return state
  }
  await h.notify(a, previous)
  await quiet.promise
  assert.equal(await pluginState(h, a, 'jy-turn-ui'), null)
  assert.match(JSON.stringify(await h.start(a)), /客栈花费 10 两/)
  assert.equal(silver((await h.settle(a)).variables), 40)
})

test('读取身份期间换分支的请求失效，另一对话继续结算', async t => {
  const h = await setup(t)
  const { a, b } = h
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  h.timeline = async g => {
    const snapshot = { gameId: g.sessionId, chatId: g.chatId, branchId: g.branchId }
    entered.resolve()
    await release.promise
    return snapshot
  }
  const roam = h.roam(a)
  await entered.promise
  a.branchId = 'new-branch'
  await h.getApi().timelineChanged(a.sessionId, { kind: 'rollback', turn: 3 })
  await h.start(b)
  assert.equal(silver((await h.settle(b)).variables), 80)
  release.resolve()
  assert.deepEqual(await roam, { ok: false, syncedMvu: false })
  assert.equal(shown(await h.readState(a)), 50)
  assert.equal(await pluginState(h, a, 'jy-state'), null)
})

test('宿主无法证明漫游身份时，只接受已经成功的同局正式即时写入', async t => {
  const h = await setup(t)
  const { a, b } = h
  for (const timeline of [
    async () => { throw new Error('旧宿主不支持或读取失败') },
    async () => ({ gameId: b.sessionId, chatId: b.chatId, branchId: b.branchId })
  ]) {
    h.timeline = timeline
    assert.deepEqual(await h.roam(a), { ok: false, syncedMvu: false })
    assert.equal(shown(await h.readState(a)), 50)
  }
  h.allowImmediateWrite = true
  assert.equal((await h.roam(a)).syncedMvu, true)
  assert.equal(silver(a.rows.get(3).variables), 40)
  await h.start(a)
  await h.start(b)
  assert.equal(silver((await h.settle(b)).variables), 80)
  assert.equal(silver((await h.settle(a)).variables), 40)
})

test('插件重启仅从正式变量恢复漫游，未写入的差分不会回到新插件实例', async t => {
  const h = await setup(t)
  const { a } = h
  assert.equal((await h.roam(a)).ok, true)
  h.restart()
  assert.equal(shown(await h.readState(a)), 50)
  assert.equal(await shadow(h, a), null)
  h.allowImmediateWrite = true
  assert.equal((await h.roam(a)).syncedMvu, true)
  h.restart()
  assert.equal(shown(await h.readState(a)), 40)
})

const hpPath = '/侠客/气血'
const loseHealth = value => ({ op: 'delta', path: hpPath, value: -value })

async function replayWithOfficialMvu(g, savedReply, run) {
  if (process.env.JINYONG2_OFFICIAL_MVU !== '1') return run()
  const base = g.rows.get(3).variables
  const { withOfficialMvuBrowser } = await hostImport('tests/fixtures/official-mvu-browser.mjs')
  return withOfficialMvuBrowser({
    chat: { id: g.chatId, sessionId: g.sessionId, mode: 'story', mvu: { enabled: true, owner: 'official' },
      timeline: { branchId: g.branchId, revision: 4 }, messages: [
        { role: 'assistant', greeting: true, turn: 3, text: '等待交手。', swipeId: 0, variables: [base] },
        { role: 'user', text: '继续。' }, savedReply,
      ] },
    card, worldbook: { name: '金庸群侠传2', entries: [{ uid: 1, name: '[initvar]初始值', enabled: true, content: JSON.stringify(base.stat_data) }] },
  }, run)
}

function setMedicineBaseline(g, hp) {
  const stat = g.rows.get(3).variables.stat_data
  Object.assign(stat.侠客, { 气血: hp, 气血上限: 120, 伤势: hp < 84 ? '负伤' : '完好' })
  stat.行囊.金创药 = 2
}

async function assertHealthSettlement(h, g, result, hp, medicines = 1) {
  assert.equal(result.receipt.status, 'updated', JSON.stringify(result.receipt.failures))
  const change = result.receipt.changes.find(item => item.path === '/stat_data' + hpPath)
  assert.equal(change?.after, String(hp), JSON.stringify(result.receipt.changes))
  const saved = g.rows.get(4).variables.stat_data
  assert.equal(saved.侠客.气血, hp)
  assert.equal(saved.行囊.金创药, medicines)
  await h.notify(g)
  await waitFor(async () => (await pluginState(h, g, 'jy-turn-ui'))?.textVersion === g.rows.get(4).key)
  const published = (await pluginState(h, g, 'jy-state')).statData
  assert.equal(published.侠客.气血, hp)
  assert.equal(published.行囊.金创药, medicines)
  await h.reopenSettled(g)
  const reopened = (await h.readState(g)).statData
  assert.equal(reopened.侠客.气血, hp)
  assert.equal(reopened.行囊.金创药, medicines)
}

test('服药封顶后结算独立正文伤害，失败后同轮重试只扣一次药和气血', async t => {
  for (const [initial, healed, final] of [[60, 115, 95], [90, 120, 100]]) {
    await t.test(String(initial), async t => {
      const h = await setup(t)
      const { a } = h
      setMedicineBaseline(a, initial)
      const playerAction = await h.prepare(a, { kind: 'use_item', item: '金创药' })
      assert.equal(playerAction.data.set[hpPath], healed)
      await h.start(a, 'medicine-4', '服药后，退避时被门上断木划伤。')
      const operations = [loseHealth(20)]
      h.failOfficialSave = true
      const first = await h.settle(a, { playerAction, operations, runModel: true })
      assert.equal(first.variables.stat_data.侠客.气血, final)
      assert.equal(a.rows.get(4).variables, null)
      assert.equal(a.rows.get(3).variables.stat_data.侠客.气血, initial)
      assert.equal(a.rows.get(3).variables.stat_data.行囊.金创药, 2)
      h.failOfficialSave = false
      h.restart()
      const retried = await h.settle(a, { playerAction, operations })
      await assertHealthSettlement(h, a, retried, final)
    })
  }
})

test('侧栏服药即时和延迟写入对正文伤害得到相同的正式结算', async t => {
  for (const immediate of [true, false]) {
    for (const [initial, healed, final] of [[60, 115, 95], [90, 120, 100], [120, 120, 100]]) {
      await t.test(`${immediate ? '即时' : '延迟'} ${initial}`, async t => {
        const h = await setup(t)
        const { a } = h
        h.allowImmediateWrite = immediate
        setMedicineBaseline(a, initial)
        const delta = { '/行囊/金创药': 1 }
        if (initial !== healed) delta[hpPath] = healed
        if (initial < 84) delta['/侠客/伤势'] = '完好'
        const receipt = await h.call(a, 'record-roam-step', {
          medicine: '金创药', log: '服药。', mvuDelta: delta,
        })
        assert.deepEqual(receipt, { ok: true, count: 1, syncedMvu: immediate })
        assert.equal(a.rows.get(3).variables.stat_data.侠客.气血, immediate ? healed : initial)
        assert.equal(a.rows.get(3).variables.stat_data.行囊.金创药, immediate ? 1 : 2)
        assert.equal((await h.readState(a)).statData.侠客.气血, healed)
        await h.start(a, 'sidebar-4', '服药后，退避时被门上断木划伤。')
        const result = await h.settle(a, { operations: [loseHealth(20)] })
        await assertHealthSettlement(h, a, result, final)
      })
    }
  }
})

test('正文明确提交绝对气血终值时原样结算', async t => {
  const h = await setup(t)
  const { a } = h
  setMedicineBaseline(a, 60)
  const playerAction = await h.prepare(a, { kind: 'use_item', item: '金创药' })
  await h.start(a, 'absolute-4', '服药之后另受新伤，最终气血为 78。')
  const result = await h.settle(a, { playerAction, operations: [{ op: 'replace', path: hpPath, value: 78 }] })
  await assertHealthSettlement(h, a, result, 78)
})

test('正式战报的伤害只扣一次，裸扣血 delta 无法区分战报复述与同值新伤', async t => {
  for (const story of ['回想方才交锋时的伤，并未再次受伤。', '交锋结束后，被倾倒的木架砸伤。']) {
    await t.test(story, async t => {
      const h = await setup(t)
      const { a } = h
      setMedicineBaseline(a, 60)
      const { activity } = await h.call(a, 'start-direct-battle', { enemy: { name: '江湖对手' } })
      const { activityId } = await h.call(a, 'resolve-activity', {
        activityId: activity.activityId, resolution: { outcome: 'flee', playerHp: 35, rawLogs: ['最后一击造成 20 点伤害。'] },
      })
      const playerAction = await h.prepare(a, { activityId, kind: 'battle_report' })
      assert.equal(playerAction.data.set[hpPath], 35)
      await h.start(a, 'report-4', story)
      const result = await h.settle(a, { playerAction, operations: [loseHealth(20)] })
      await assertHealthSettlement(h, a, result, 35, 2)
    })
  }
})

test('普通前台 jy_battle 用原生调用归属写入正式战报，重开及官方 MVU 重投保持 35', {
  skip: !process.env.DSH_BOOT_MODULE, timeout: 45_000,
}, async t => {
  const h = await setup(t)
  const { a } = h
  setMedicineBaseline(a, 60)
  const base = a.rows.get(3).variables
  base.schema = generateSchema(base.stat_data)
  Object.assign(base, { display_data: {}, delta_data: {}, initialized_lorebooks: {} })
  const { createBackgroundNativeRuntime } = await hostImport('tests/fixtures/background-native-runtime.mjs')
  let ctx
  const native = await createBackgroundNativeRuntime(process.env.DSH_BOOT_MODULE, {
    setupHost(host) {
      ctx = host
      host.on('tools/result', (exec, result) => h.getApi().foregroundPluginResults.observe(exec, result), { global: true })
      host.tools.register(h.battleTool())
    },
    modelResponse(input) {
      if (input.messages.some(message => message.role === 'tool')) return [{ type: 'text', text: '他想起交锋中最后一击，抽身退开。' }]
      return [{ type: 'tool-call', id: 'genuine-battle-call', name: 'jy_battle',
        arguments: '{"enemy_name":"江湖对手","opening_narration":"此路不通。"}' }]
    },
  })
  t.after(() => native.dispose())
  const handle = await ctx.agents.create({ sessionId: a.sessionId, agentOptions: { provider: 'scene-fixture', model: 'fixture-text' } })
  t.after(() => handle.dispose())
  const agent = handle.agent
  const requestId = 'battle-player-input'
  agent.followup({ id: 'battle-user', role: 'user', content: [{ type: 'text', text: '继续。' }], source: { kind: 'user', rpcId: requestId } })
  let activity
  await waitFor(async () => (activity = (await h.readState(a)).pendingActivity))
  assert.equal(activity.player.hp, 60)
  const { summary } = await h.call(a, 'resolve-activity', {
    activityId: activity.activityId,
    resolution: { outcome: 'flee', playerHp: 35, rawLogs: ['最后一击造成 20 点伤害。'] },
  })
  assert.equal(summary.hpAfter, '35/120')
  await agent.whenIdle()
  const turn = sessionEvents(agent.session).findLast(event => event.type === 'turn/start').data.turn
  const body = assistantResultForTurn(agent.session, turn)
  const pluginResults = h.getApi().foregroundPluginResults.collect(agent.session, turn, { replySeq: body.event.seq, requestId })
  assert.equal(pluginResults.length, 1)
  assert.equal(pluginResults[0].callId, 'genuine-battle-call')
  assert.equal(pluginResults[0].data.set[hpPath], 35)
  const savedReply = await h.commitForeground(a, { requestId, text: body.text, pluginResults })
  assert.equal(savedReply.toolSettlementResults[0].id, pluginResults[0].id)

  const settle = async runtime => {
    const propose = { operations: [loseHealth(20)], browserRuntime: runtime }
    await h.reloadForeground(a)
    h.failOfficialSave = true
    const first = await h.settle(a, { ...propose, runModel: true })
    assert.equal(first.variables.stat_data.侠客.气血, 35, JSON.stringify(first.receipt))
    assert.equal(a.rows.get(4).variables, null)
    await h.reloadForeground(a)
    h.failOfficialSave = false
    const retry = await h.settle(a, propose)
    await assertHealthSettlement(h, a, retry, 35, 2)
    const following = await h.getApi().turnContext({ gameId: a.sessionId, turn: 5, input: '继续' })
    assert.match(following.map(item => item.text).join('\n'), /气血 35\/120/)
  }
  await replayWithOfficialMvu(a, savedReply, settle)
})

test('旧宿主仍能执行普通 jy_battle 并得到字符串战报', async t => {
  const h = await setup(t, { legacy: true })
  const { a } = h
  setMedicineBaseline(a, 60)
  const tool = h.battleTool()
  assert.equal(tool.output.schema.type, 'string')
  const completion = tool.execute({ enemy_name: '江湖对手' }, { agent: { session: { id: a.sessionId } } })
  void completion.catch(() => {})
  let activity
  await waitFor(async () => (activity = (await h.readState(a)).pendingActivity))
  await h.call(a, 'resolve-activity', { activityId: activity.activityId, resolution: { outcome: 'flee', playerHp: 35 } })
  assert.match(await completion, /气血 35\/120/)
})

test('直入战报按交锋身份读回，重新生成的前台战斗从上一轮气血开始', async t => {
  const h = await setup(t)
  const { a } = h
  setMedicineBaseline(a, 60)
  const base = a.rows.get(3).variables
  base.schema = generateSchema(base.stat_data)
  Object.assign(base, { display_data: {}, delta_data: {}, initialized_lorebooks: {} })
  const { activity } = await h.call(a, 'start-direct-battle', { enemy: { name: '江湖对手' } })
  const { activityId } = await h.call(a, 'resolve-activity', {
    activityId: activity.activityId, resolution: { outcome: 'flee', playerHp: 35 },
  })
  h.restart()
  await assert.rejects(h.prepare(a, { kind: 'battle_report', activityId: 'forged' }), /没有属于当前正文的交锋战报/)
  const playerAction = await h.prepare(a, { kind: 'battle_report', activityId, mvuSet: { [hpPath]: 99 } },
    { body: '他脱身后想起交锋中的伤。' })
  assert.equal(playerAction.data.set[hpPath], 35)
  const savedReply = { ...a.rows.get(4), variables: [base] }
  await replayWithOfficialMvu(a, savedReply, async browserRuntime => {
    await h.reloadForeground(a)
    await assertHealthSettlement(h, a, await h.settle(a, { browserRuntime, operations: [loseHealth(20)] }), 35, 2)
  })
  const tool = h.battleTool()
  const completion = tool.execute({ enemy_name: '江湖对手' }, {
    agent: { session: { id: a.sessionId } }, foreground: { requestId: 'regen-fixture', replacingTurn: 4 },
  })
  void completion.catch(() => {})
  let rerun
  await waitFor(async () => (rerun = (await h.readState(a)).pendingActivity))
  assert.equal(rerun.player.hp, 60)
  await h.call(a, 'resolve-activity', { activityId: rerun.activityId, resolution: { outcome: 'flee', playerHp: 35 } })
  assert.equal((await completion).battle.set[hpPath], 35)
})

test('满血服金创药不覆盖模型同轮气血变化，仍扣药并写入声望', async t => {
  const h = await setup(t)
  const { a } = h
  const stat = a.rows.get(3).variables.stat_data
  Object.assign(stat.侠客, { 气血: 120, 气血上限: 120, 伤势: '完好', 声望: 0 })
  stat.行囊.金创药 = 2
  const playerAction = await h.prepare(a, { kind: 'use_item', item: '金创药' })
  await h.start(a)
  const result = await h.settle(a, { playerAction, operations: [
    { op: 'delta', path: '/侠客/气血', value: -20 },
    { op: 'delta', path: '/侠客/声望', value: 9 }
  ] })
  const saved = a.rows.get(4).variables?.stat_data
  assert.deepEqual({ status: result.receipt.status, hp: saved?.侠客.气血, rep: saved?.侠客.声望, medicine: saved?.行囊.金创药 }, {
    status: 'updated', hp: 100, rep: 9, medicine: 1
  }, JSON.stringify(result.receipt.failures))
})

test('受伤服金创药仍正常恢复气血并扣药', async t => {
  const h = await setup(t)
  const { a } = h
  const stat = a.rows.get(3).variables.stat_data
  Object.assign(stat.侠客, { 气血: 60, 气血上限: 120, 伤势: '负伤' })
  stat.行囊.金创药 = 2
  const playerAction = await h.prepare(a, { kind: 'use_item', item: '金创药' })
  await h.start(a)
  const result = await h.settle(a, { playerAction, runModel: true })
  const saved = a.rows.get(4).variables?.stat_data
  assert.equal(result.receipt.status, 'updated')
  assert.equal(saved.侠客.气血, 115)
  assert.equal(saved.侠客.伤势, '完好')
  assert.equal(saved.行囊.金创药, 1)
})

test('可信服药请求中止后重试，从已保存行囊扣一次并保留本局漫游差分', async t => {
  const h = await setup(t)
  const { a } = h
  a.rows.get(3).variables.stat_data.行囊.金创药 = 2
  assert.equal((await h.roam(a)).ok, true)
  const payload = { kind: 'use_item', item: '金创药' }
  await assert.rejects(h.prepare(a, payload, { abort: true }), /interrupted before assistant reply/)
  assert.equal(a.rows.get(3).variables.stat_data.行囊.金创药, 2)
  const playerAction = await h.prepare(a, payload)
  await h.start(a)
  const result = await h.settle(a, { playerAction })
  assert.equal(result.receipt.status, 'updated')
  assert.equal(result.variables.stat_data.行囊.金创药, 1)
  assert.equal(silver(result.variables), 40)
})

const innPanelId = 'tbg_2f_choice'
function setInnChoice(g) {
  const stat = g.rows.get(3).variables.stat_data
  stat.位置.当前地点 = '衡阳·客栈二楼'
  stat.剧情.田伯光风波 = '街头初败'
  return stat
}

async function pickInnChoice(h, g) {
  const panel = await h.readPanel(g)
  assert.equal(panel?.id, innPanelId)
  const { label, summary, target } = panel.options[0]
  return h.prepare(g, { kind: 'story_choice', panelId: panel.id, label, summary, location: target })
}

test('客栈二楼面板仅在有效的正式行动历史中消费，回退推进和分叉按各自正文恢复', async t => {
  const h = await setup(t)
  const { a, b } = h
  setInnChoice(a)
  setInnChoice(b)
  // 旧卡存档没有消费字段，保留宿主生成的封闭 schema 走正式 add 路径。
  const base = a.rows.get(3).variables
  base.schema = generateSchema(base.stat_data)
  assert.equal(base.schema.extensible, false)
  const playerAction = await pickInnChoice(h, a)
  await h.start(a, 'original-4')
  const original = await h.settle(a, { playerAction })
  assert.equal(original.receipt.status, 'updated', JSON.stringify(original.receipt))
  assert.equal(original.variables.stat_data.剧情.田伯光风波, '街头初败', '保留触发条件以单独核对面板消费')
  await h.notify(a)
  await waitFor(() => pluginState(h, a, 'jy-turn-ui'))
  assert.notEqual((await h.readPanel(a))?.id, innPanelId)
  assert.equal((await h.readPanel(b))?.id, innPanelId)

  const forkAt = async (turn, suffix) => {
    const fork = game(suffix, 0)
    fork.latest = turn
    const keyMap = new Map()
    fork.rows = new Map([...a.rows].filter(([n]) => n <= turn).map(([n, row]) => {
      const key = suffix + '-' + n
      keyMap.set(n + '\u0000' + row.key, key)
      return [n, { ...structuredClone(row), key, sessionId: fork.sessionId, chatId: fork.chatId }]
    }))
    h.games.set(fork.sessionId, fork)
    await h.data.copyForFork({ sourceChatId: a.chatId, targetChatId: fork.chatId, keyMap })
    return fork
  }
  const oldBranch = await forkAt(4, 'retained')
  const newBranch = await forkAt(3, 'before-choice')
  const oldFloor = a.rows.get(4)
  a.latest = 3
  a.rows.delete(4)
  a.branchId = 'rolled-back'
  await h.getApi().timelineChanged(a.sessionId, { kind: 'rollback', turn: 3 })
  assert.equal((await h.readPanel(a))?.id, innPanelId)
  await h.start(a, 'different-4')
  a.rows.get(4).text = '主角仍在客栈二楼观察。'
  await h.settle(a, { operations: [{ op: 'replace', path: '/侠客/银两', value: 66 }] })
  await h.notify(a, oldFloor)
  assert.equal((await h.readPanel(a))?.id, innPanelId)
  assert.deepEqual(original.variables.stat_data.jyPanelConsumptions, [
    { panelId: innPanelId, turn: 4, requestId: playerAction.requestId },
  ])
  h.restart()
  assert.equal((await h.readPanel(a))?.id, innPanelId)
  assert.equal(shown(await h.readState(a)), 66)
  assert.notEqual((await h.readPanel(oldBranch))?.id, innPanelId)
  await h.start(oldBranch, 'retained-5')
  await h.settle(oldBranch)
  assert.notEqual((await h.readPanel(oldBranch))?.id, innPanelId)
  h.unreadableVariables = row => row.key === 'retained-4'
  assert.equal((await h.readPanel(oldBranch))?.id, innPanelId)
  h.unreadableVariables = null
  assert.notEqual((await h.readPanel(oldBranch))?.id, innPanelId)
  assert.equal((await h.readPanel(newBranch))?.id, innPanelId)
  await h.start(newBranch, 'forked-new-4')
  await h.settle(newBranch)
  assert.equal((await h.readPanel(newBranch))?.id, innPanelId)
})

test('旧兜底和无版本消费记录保留原件，正式值缺读时不采用旧影子，恢复后读到重生成的 77 两', async t => {
  const h = await setup(t)
  const { a, b } = h
  const oldStat = structuredClone(setInnChoice(a))
  setInnChoice(b)
  oldStat.侠客.银两 = 9
  const original = { statData: oldStat, hardFallbackTurn: 3, consumedPanels: { [innPanelId]: 3 }, other: { keep: true } }
  await h.data.saveGame({ chatId: a.chatId, owner: name, data: original })
  const bytes = await h.pluginFile(a)
  const previous = structuredClone(a.rows.get(3))
  a.rows.set(2, { ...previous, turn: 2, key: 'a-2' })
  a.latest = 2
  await h.start(a, 'regenerated-3')
  const regenerated = a.rows.get(3)
  regenerated.text = '二楼再次传来举杯相劝的声音。'
  await h.getApi().timelineChanged(a.sessionId, { kind: 'regenerate', turn: 3 })
  const corrected = await h.settle(a, { operations: [{ op: 'replace', path: '/侠客/银两', value: 77 }] })
  assert.equal(corrected.receipt.status, 'updated', JSON.stringify(corrected.receipt))
  assert.equal(silver(corrected.variables), 77)
  assert.equal(shown(await h.readState(a)), 77)
  assert.equal((await h.readPanel(a))?.id, innPanelId)
  assert.equal(shown(await h.readState(b)), 80)

  h.unreadableVariables = row => row.key === regenerated.key
  assert.equal(shown(await h.readState(a)), 50)
  h.unreadableVariables = null
  assert.equal(shown(await h.readState(a)), 77)
  h.restart()
  assert.equal(shown(await h.readState(a)), 77)
  assert.equal((await h.readPanel(a))?.id, innPanelId)
  assert.deepEqual(await h.pluginFile(a), bytes)

  await h.data.saveGame({ chatId: a.chatId, owner: name, data: { statData: oldStat, consumedPanels: original.consumedPanels } })
  const withoutMarker = await h.pluginFile(a)
  h.unreadableVariables = row => row.key === regenerated.key
  assert.equal(shown(await h.readState(a)), 50)
  h.unreadableVariables = null
  assert.equal(shown(await h.readState(a)), 77)
  assert.equal((await h.readPanel(a))?.id, innPanelId)
  assert.deepEqual(await h.pluginFile(a), withoutMarker)
})

test('同轮重生成重放宿主的正式行动，失败提交和迟到结算无法消费新版本', async t => {
  const h = await setup(t)
  const { a } = h
  setInnChoice(a)
  const playerAction = await pickInnChoice(h, a)
  await h.start(a, 'failed-4')
  h.failOfficialSave = true
  await h.settle(a, { playerAction })
  assert.equal((await h.readPanel(a))?.id, innPanelId)
  assert.equal(await shadow(h, a), null)

  const failed = a.rows.get(4)
  a.latest = 3
  await h.start(a, 'regenerated-4')
  a.rows.get(4).text = '主角谢绝田伯光劝酒。'
  await h.getApi().timelineChanged(a.sessionId, { kind: 'regenerate', turn: 4 })
  h.failOfficialSave = false
  const saved = await h.settle(a, { playerAction })
  assert.equal(saved.receipt.status, 'updated', JSON.stringify(saved.receipt))
  await h.notify(a)
  await waitFor(async () => (await pluginState(h, a, 'jy-turn-ui'))?.textVersion === 'regenerated-4')
  await h.notify(a, failed)
  assert.equal((await pluginState(h, a, 'jy-turn-ui')).textVersion, 'regenerated-4')
  h.restart()
  assert.notEqual((await h.readPanel(a))?.id, innPanelId)
})

test('直接剧情战斗的面板随正式战报消费，过期的战斗结果无法绑定到新正文', async t => {
  const h = await setup(t)
  const { a, b } = h
  for (const g of [a, b]) {
    const stat = g.rows.get(3).variables.stat_data
    stat.位置.当前地点 = '衡阳城·长街'
    stat.剧情.序幕救母 = '已完成'
    stat.剧情.田伯光风波 = '未触发'
  }
  const startBattle = async g => {
    const panel = await h.readPanel(g)
    assert.equal(panel?.id, 'tbg_choice')
    const choice = panel.options.find(option => option.kind === 'challenge_enemy')
    return (await h.call(g, 'start-direct-battle', { panelId: panel.id, enemy: { name: choice.target, location: choice.location } })).activity
  }
  const completeBattle = (g, activity) => h.call(g, 'resolve-activity', {
    activityId: activity.activityId, resolution: { outcome: 'defeat', playerHp: 1 },
  })
  const valid = await startBattle(a)
  const stale = await startBattle(b)
  b.rows.get(3).key = 'regenerated-b-3'
  await h.getApi().timelineChanged(b.sessionId, { kind: 'regenerate', turn: 3 })
  await assert.rejects(completeBattle(b, stale), /该次交互已过期|交锋所属正文已变化/)
  assert.equal((await h.readPanel(b))?.id, 'tbg_choice')
  const { activityId } = await completeBattle(a, valid)
  const playerAction = await h.prepare(a, { activityId, kind: 'battle_report' })
  await h.start(a)
  const result = await h.settle(a, { playerAction })
  assert.equal(result.receipt.status, 'updated', JSON.stringify(result.receipt))
  assert.deepEqual(result.variables.stat_data.jyPanelConsumptions, [
    { panelId: 'tbg_choice', turn: 4, requestId: playerAction.requestId },
  ])
})
