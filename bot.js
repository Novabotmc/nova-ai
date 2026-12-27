const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const sleep = ms => new Promise(r => setTimeout(r, ms))

let host, port, owner, botName, version
let onLine = null
let sendStatus = null
const fs = require('fs')
const DIRS = [process.env.DATA_DIR, __dirname].filter(Boolean)
const findFile = (...names) => DIRS.flatMap(d => names.map(n => require('path').join(d, n))).find(f => fs.existsSync(f))
const keyFile = findFile('klucz.txt', 'klucz.txt.txt')
const API_KEY = keyFile ? fs.readFileSync(keyFile, 'utf8').replace(/[\s"'\uFEFF]/g, '') : ''
console.log(API_KEY
  ? `AI: klucz wczytany (${API_KEY.startsWith('sk-or-') ? 'OpenRouter' : 'Anthropic'})`
  : 'AI: BRAK pliku klucz.txt, działają tylko proste odpowiedzi')
const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout })
const ask = (q, def = '') => new Promise(res => rl.question(q, a => res(a.trim() || def)))

async function setup () {
  if (process.env.BOT_CONFIG) {   // uruchomienie z aplikacji (main.js)
    ;({ host, port, owner, botName, version } = JSON.parse(process.env.BOT_CONFIG))
    version = version || undefined
    rl.on('line', line => onLine?.(line.trim()))
    setInterval(() => sendStatus?.(), 1000).unref()
    return start()
  }
  host = await ask('Adres serwera [localhost]: ', 'localhost')
  port = await ask('Port (gra pokazuje go po otwarciu dla LAN) [25565]: ', '25565')
  while (!owner) owner = await ask('Twoj nick w grze: ')
  do {
    botName = await ask('Nazwa bota [AIBot]: ', 'AIBot')
  } while (!/^\w{3,16}$/.test(botName) && !console.log('3-16 znakow: litery, cyfry, _'))
  version = await ask('Wersja gry [wykryj sama]: ') || undefined
  rl.on('line', line => onLine?.(line.trim()))
  start()
}

const FOOD = ['cooked_beef', 'cooked_porkchop', 'golden_carrot', 'cooked_mutton', 'cooked_chicken', 'bread', 'baked_potato', 'apple', 'carrot', 'beef', 'porkchop', 'mutton']
const ARMOR = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' }
const TIERS = ['netherite', 'diamond', 'iron', 'chainmail', 'stone', 'golden', 'wooden', 'leather']

function start () {
  const bot = mineflayer.createBot({ host, port: Number(port), username: botName, version })
  bot.loadPlugin(pathfinder)

  let task = 0          // numer zadania; zmiana przerywa poprzednie
  let guard = false
  let eating = false
  let chatter = null
  let stuckTimer = null
  let busy = false        // kopie/craftuje: nic nie może zmieniać przedmiotu w ręce
  let lastHit = 0
  let defendUntil = 0
  let lastHealth = 20

  const say = (msg) => bot.chat(msg)
  const findPlayer = (nick = owner) => {
    const name = Object.keys(bot.players).find(n => n.toLowerCase() === nick.toLowerCase())
    return bot.players[name]?.entity
  }
  const rank = (item) => {
    const i = TIERS.findIndex(t => item.name.startsWith(t))
    return i === -1 ? TIERS.length : i
  }
  const best = (suffix) => bot.inventory.items()
    .filter(i => i.name.endsWith('_' + suffix))
    .sort((a, b) => rank(a) - rank(b))[0]

  function stop () {
    task++
    guard = false
    bot.pathfinder.setGoal(null)
    bot.stopDigging()
  }

  function follow ([nick]) {
    const target = findPlayer(nick)
    if (!target) return say(`Nie widzę gracza ${nick || owner}.`)
    bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true)
  }

  const placed = new Set()  // stoły i piece postawione przez bota
  const skip = new Set()  // bloki, do których nie dało się dojść

  const POWER = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden']
  function pickTool (block) {
    const kind = ['pickaxe', 'axe', 'shovel'].find(k => block.material?.includes('mineable/' + k))
    if (!kind) return null
    return bot.inventory.items()
      .filter(i => i.name.endsWith('_' + kind) && block.canHarvest(i.type))
      .sort((a, b) => POWER.indexOf(a.name.split('_')[0]) - POWER.indexOf(b.name.split('_')[0]))[0] ?? null
  }

  let lastSleepTry = 0

  async function leaveWater () {
    const shore = bot.findBlocks({ matching: b => b.boundingBox === 'block', maxDistance: 32, count: 600 })
      .find(p => bot.blockAt(p.offset(0, 1, 0))?.name === 'air' && bot.blockAt(p.offset(0, 2, 0))?.name === 'air')
    if (shore) await bot.pathfinder.goto(new goals.GoalBlock(shore.x, shore.y + 1, shore.z)).catch(() => {})
  }

  async function needs (id) {
    for (let i = 0; guard && i < 50 && id === task && bot.health > 4 && threat(8); i++) await sleep(300)
    if (bot.entity.isInWater) await leaveWater()
    if (guard && !bot.time.isDay && id === task && Date.now() - lastSleepTry > 30000) {
      lastSleepTry = Date.now()
      await sleepNow(id)
      while (bot.isSleeping && id === task) await sleep(2000)
    }
  }

  // Kopie jeden pasujący blok. Zwraca false, gdy nie ma już czego kopać.
  async function mineOne (match, id, at = null) {
    await needs(id)
    if (id !== task) return false
    const pos = at ?? bot.findBlocks({ matching: b => match(b.name), maxDistance: 96, count: 64 })
      .find(p => !skip.has(p.toString()) && bot.blockAt(p.offset(0, 1, 0))?.name !== 'water')
    if (!pos) return false
    try {
      await bot.pathfinder.goto(new goals.GoalLookAtBlock(pos, bot.world))
      if (id !== task) return false
      const block = bot.blockAt(pos)
      if (!block || !match(block.name)) return true
      while (eating) await sleep(200)
      busy = true
      bot.pathfinder.setGoal(null)
      const tool = pickTool(block)
      if (!tool && !block.canHarvest(null)) {
        busy = false
        if (await ensurePickaxe(block, id)) return mineOne(match, id, pos)
        say(`Nie mam dość dobrego narzędzia na ${block.name}.`)
        skip.add(pos.toString())
        return false
      }
      if (tool) await bot.equip(tool, 'hand')
      else await bot.unequip('hand')
      await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true)
      await bot.dig(block, true)   // trzyma przycisk aż blok zniknie
      await sleep(600)
      if (bot.blockAt(pos)?.name === block.name) {
        skip.add(pos.toString())
        say('Serwer nie pozwala tu kopać (ochrona spawnu lub terenu).')
        return false
      }
    } catch (err) {
      // przerwane przez walkę: spróbuje tego bloku jeszcze raz
      if (id === task && !/abort/i.test(err.message)) { skip.add(pos.toString()); console.log('Kopanie:', err.message) }
      return id === task
    } finally {
      busy = false
    }
    await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 1)).catch(() => {}) // zbierz drop
    return true
  }

  async function mine (name, amount) {
    if (!bot.registry.blocksByName[name]) return say(`Nie znam bloku "${name}" (np. oak_log).`)
    const id = task
    let done = 0
    while (done < amount && id === task && await mineOne(n => n === name, id)) done++
    if (id === task) say(`Koniec kopania ${name}, prób: ${done}/${amount}.`)
  }

  // ---------- etapy gry ----------
  const count = test => bot.inventory.items()
    .filter(i => typeof test === 'string' ? i.name === test : test(i.name))
    .reduce((sum, i) => sum + i.count, 0)

  function check (id) { if (id !== task) throw new Error('przerwane') }

  async function explore (turn) {
    await needs(task)
    const { x, y, z } = bot.entity.position
    const angle = turn * Math.PI / 2 + Math.random()
    await bot.pathfinder.goto(new goals.GoalNearXZ(x + Math.cos(angle) * 48, z + Math.sin(angle) * 48, 3)).catch(() => {})
  }

  async function gather (have, need, match, id) {
    let tries = 0
    let trips = 0
    while (have() < need) {
      check(id)
      if (tries++ > need * 4 + 16) throw new Error('nie udaje mi się zebrać surowca')
      if (await mineOne(match, id)) continue
      check(id)
      if (trips >= 8) throw new Error('nie znalazłem surowca mimo szukania')
      say('Szukam dalej...')
      await explore(trips++)
    }
  }

  async function craft (name, table = null) {
    const recipe = bot.recipesFor(bot.registry.itemsByName[name].id, null, 1, table)[0]
    if (!recipe) throw new Error('nie mogę zrobić ' + name)
    await bot.craft(recipe, 1, table)
  }

  async function planks (need, id) {
    const isPlank = n => n.endsWith('_planks')
    while (count(isPlank) < need) {
      await gather(() => count(n => n.endsWith('_log')), 1, n => n.endsWith('_log'), id)
      const log = bot.inventory.items().find(i => i.name.endsWith('_log'))
      await craft(log.name.replace('_log', '_planks'))
    }
  }

  async function sticks (need, id) {
    while (count('stick') < need) { await planks(2, id); await craft('stick') }
  }

  async function station (name) {
    const near = bot.findBlock({ matching: b => b.name === name, maxDistance: 4 })
    if (near) return near
    if (!count(name)) {
      if (name === 'crafting_table') await craft(name)
      else await craft(name, await station('crafting_table'))
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const base = bot.entity.position.floored()
      const spots = []
      for (const y of [0, 1]) for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) spots.push(base.offset(x, y, z))
      // najpierw wolne miejsca, potem te, które trzeba wykuć
      spots.sort((a, b) => (bot.blockAt(a)?.boundingBox === 'block') - (bot.blockAt(b)?.boundingBox === 'block'))
      for (const pos of spots) {
        busy = true
        try {
          bot.pathfinder.setGoal(null)
          const there = bot.blockAt(pos)
          if (there.boundingBox === 'block') {
            if (!natural(there.name) && !there.name.endsWith('_ore')) continue
            const t = pickTool(there)
            if (!t && !there.canHarvest(null) && there.name.endsWith('_ore')) continue
            if (t) await bot.equip(t, 'hand')
            await bot.dig(there, true)   // wykuwa wnękę w ścianie
            await sleep(300)
          }
          // stawia na dowolnej sąsiedniej ścianie, nie tylko na podłodze
          await placeAt(pos, n => n === name)
          await sleep(300)
        } catch (err) {
          console.log('Stawianie:', err.message)
        } finally {
          busy = false
        }
        if (bot.blockAt(pos)?.name === name) {
          placed.add(pos.toString())
          return bot.blockAt(pos)
        }
      }
      await explore(attempt)
    }
    throw new Error('nie mam gdzie postawić ' + name)
  }

  // zabiera z powrotem stół lub piec, który sam postawił
  async function pickUp (block, id) {
    if (!placed.has(block.position.toString())) return
    placed.delete(block.position.toString())
    await mineOneAt(block.position, id)
  }

  async function mineOneAt (pos, id) {
    const name = bot.blockAt(pos)?.name
    await mineOne(n => n === name, id, pos)
  }

  // ---------- budowanie ----------
  const natural = n => /air|grass|fern|dirt|stone$|sand|gravel|snow|leaves|flower|poppy|dandelion|podzol|andesite|diorite|granite|deepslate$|tuff/.test(n) &&
    !/cobblestone|brick|glass|smooth/.test(n)

  async function placeAt (pos, isMaterial) {
    if (bot.blockAt(pos)?.boundingBox === 'block') return
    const faces = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
    for (const [x, y, z] of faces) {
      const ref = bot.blockAt(pos.offset(x, y, z))
      if (ref?.boundingBox !== 'block') continue
      const item = bot.inventory.items().find(i => isMaterial(i.name))
      if (!item) throw new Error('skończył mi się materiał')
      await bot.equip(item, 'hand')
      await bot.placeBlock(ref, new Vec3(-x, -y, -z)).catch(err => console.log('Budowa:', err.message))
      return
    }
  }

  async function house (id) {
    const stoneHouse = count('cobblestone') >= 90
    const isMaterial = stoneHouse ? n => n === 'cobblestone' : n => n.endsWith('_planks')
    if (!stoneHouse) await planks(90, id)

    // szuka miejsca bez cudzych budowli
    let origin = null
    for (let attempt = 0; attempt < 6 && !origin; attempt++) {
      check(id)
      const start = bot.entity.position.floored()
      let free = true
      for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) for (let y = -1; y < 4; y++) {
        const b = bot.blockAt(start.offset(x - 2, y, z - 2))
        if (!b || !natural(b.name)) free = false
      }
      if (free) origin = start.offset(-2, 0, -2)
      else await explore(attempt)
    }
    if (!origin) throw new Error('nie znalazłem wolnego miejsca na dom')

    const center = origin.offset(2, 0, 2)
    await bot.pathfinder.goto(new goals.GoalBlock(center.x, center.y, center.z))
    check(id)
    say('Buduję domek...')
    busy = true
    try {
      bot.pathfinder.setGoal(null)
      // czyści teren
      for (let y = 3; y >= 0; y--) for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) {
        check(id)
        const b = bot.blockAt(origin.offset(x, y, z))
        if (b.boundingBox === 'block') await bot.dig(b, true)
      }
      const edge = (x, z) => x === 0 || x === 4 || z === 0 || z === 4
      const cells = []
      for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) cells.push([x, z])
      // podłoga, ściany (z otworem na drzwi), dach od brzegów do środka
      for (const [x, z] of cells) { check(id); await placeAt(origin.offset(x, -1, z), isMaterial) }
      for (let y = 0; y < 3; y++) {
        for (const [x, z] of cells) {
          check(id)
          if (edge(x, z) && !(x === 2 && z === 0 && y < 2)) await placeAt(origin.offset(x, y, z), isMaterial)
        }
      }
      const ring = ([x, z]) => Math.max(Math.abs(x - 2), Math.abs(z - 2))
      for (const [x, z] of [...cells].sort((a, b) => ring(b) - ring(a))) {
        check(id)
        await placeAt(origin.offset(x, 3, z), isMaterial)
      }
    } finally {
      busy = false
    }
    say(`Domek gotowy przy ${center}.`)
  }

  async function diamonds (id) {
    await progress(id)
    if (count('diamond_pickaxe')) return
    say('Szukam diamentów, to może potrwać.')
    await gather(() => count('diamond'), 3, n => n.endsWith('diamond_ore'), id)
    await tool('diamond_pickaxe', async () => {}, 3, 2, id)
  }

  async function tool (name, material, amount, stick, id) {
    if (count(name)) return
    await material()
    await sticks(stick, id)
    if (!count('crafting_table') && !bot.findBlock({ matching: b => b.name === 'crafting_table', maxDistance: 4 })) await planks(4, id)
    const table = await station('crafting_table')
    check(id)
    await craft(name, table)
    say('Zrobione: ' + name)
    await pickUp(table, id)
  }

  async function smelt (input, output, need, id) {
    need = Math.min(need, count(input))
    if (need <= 0) return
    await gather(() => count('coal'), Math.ceil(need / 8), n => n === 'coal_ore' || n === 'deepslate_coal_ore', id)
    if (!count('furnace') && !bot.findBlock({ matching: b => b.name === 'furnace', maxDistance: 4 })) {
      await gather(() => count('cobblestone'), 8, n => n === 'stone' || n === 'cobblestone', id)
    }
    const furnace = await bot.openFurnace(await station('furnace'))
    try {
      const item = n => bot.registry.itemsByName[n].id
      if (!furnace.fuelItem()) await furnace.putFuel(item('coal'), null, Math.ceil(need / 8))
      if (!furnace.inputItem()) await furnace.putInput(item(input), null, need)
      for (let i = 0; i < need * 11 + 10 && (furnace.outputItem()?.count ?? 0) < need; i++) { check(id); await sleep(1000) }
      if (furnace.outputItem()?.name === output) await furnace.takeOutput()
    } finally {
      furnace.close()
    }
    const used = bot.findBlock({ matching: b => b.name === 'furnace', maxDistance: 4 })
    if (used) await pickUp(used, id)
  }

  async function armor (id) {
    await progress(id)
    const parts = [['iron_sword', 2], ['iron_chestplate', 8], ['iron_leggings', 7], ['iron_helmet', 5], ['iron_boots', 4]]
    const worn = () => bot.inventory.slots.filter(Boolean).map(i => i.name)
    for (const [name, cost] of parts) {
      check(id)
      if (worn().includes(name) || worn().includes(name.replace('iron', 'diamond'))) continue
      const missing = cost - count('iron_ingot')
      if (missing > 0) {
        await gather(() => count('raw_iron'), missing, n => n === 'iron_ore' || n === 'deepslate_iron_ore', id)
        await smelt('raw_iron', 'iron_ingot', missing, id)
      }
      await tool(name, async () => {}, cost, name === 'iron_sword' ? 1 : 0, id)
      await equipArmor()
    }
  }

  async function hunt (id) {
    while (count('wheat') >= 3) {
      check(id)
      await craft('bread', await station('crafting_table'))
    }
    if (count(n => FOOD.includes(n)) >= 8) return say('Mam już jedzenie.')
    const animals = ['cow', 'pig', 'sheep']
    let trips = 0
    for (let killed = 0; killed < 4;) {
      check(id)
      const prey = bot.nearestEntity(e => animals.includes(e.name) && e.position.distanceTo(bot.entity.position) < 48)
      if (!prey) {
        if (trips >= 5) break
        await explore(trips++)
        continue
      }
      const weapon = best('sword') ?? best('axe')
      if (weapon) await bot.equip(weapon, 'hand')
      const until = Date.now() + 30000
      while (prey.isValid && Date.now() < until) {
        check(id)
        bot.pathfinder.setGoal(new goals.GoalFollow(prey, 2), true)
        if (prey.position.distanceTo(bot.entity.position) < 3) {
          await bot.lookAt(prey.position.offset(0, prey.height * 0.8, 0), true)
          bot.attack(prey)
        }
        await sleep(650)
      }
      const { x, y, z } = prey.position
      bot.pathfinder.setGoal(null)
      await sleep(500)
      await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 0)).catch(() => {})
      killed++
    }
    for (const [raw, done] of [['beef', 'cooked_beef'], ['porkchop', 'cooked_porkchop'], ['mutton', 'cooked_mutton']]) {
      await smelt(raw, done, count(raw), id)
    }
  }

  let making = false
  async function ensurePickaxe (block, id) {
    if (making || !block.material?.includes('mineable/pickaxe')) return false
    const works = name => block.canHarvest(bot.registry.itemsByName[name].id)
    making = true
    try {
      if (works('wooden_pickaxe')) {
        await tool('wooden_pickaxe', () => planks(9, id), 3, 2, id)
        return true
      }
    } finally {
      making = false
    }
    await progress(id)   // lepszy kilof: przechodzi etapy
    return Boolean(pickTool(block))
  }

  // ---------- wychodzenie z dziury ----------
  const solid = pos => bot.blockAt(pos)?.boundingBox === 'block'
  const trapped = () => {
    const p = bot.entity.position.floored()
    return [[1, 0], [-1, 0], [0, 1], [0, -1]]
      .every(([x, z]) => solid(p.offset(x, 0, z)) || solid(p.offset(x, 1, z)))
  }

  async function climbOut (id) {
    const isFill = n => /^(dirt|cobblestone|cobbled_deepslate|netherrack|andesite|diorite|granite|tuff)$|_planks$/.test(n)
    busy = true
    try {
      bot.pathfinder.setGoal(null)
      for (let i = 0; i < 40 && id === task && trapped(); i++) {
        const p = bot.entity.position.floored()
        const above = bot.blockAt(p.offset(0, 2, 0))
        if (above?.boundingBox === 'block') {
          const t = pickTool(above)
          if (t) await bot.equip(t, 'hand')
          await bot.dig(above, true)
        }
        let item = bot.inventory.items().find(x => isFill(x.name))
        if (!item) {   // bierze materiał ze ściany
          const wall = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => bot.blockAt(p.offset(x, 1, z)))
            .find(b => b && /^(dirt|grass_block|stone)$/.test(b.name))
          if (!wall) break
          const t = pickTool(wall)
          if (t) await bot.equip(t, 'hand')
          await bot.dig(wall, true)
          await sleep(800)
          item = bot.inventory.items().find(x => isFill(x.name))
          if (!item) continue
        }
        await bot.equip(item, 'hand')
        const under = bot.blockAt(p.offset(0, -1, 0))
        await bot.look(bot.entity.yaw, -Math.PI / 2, true)
        bot.setControlState('jump', true)
        for (let t = 0; t < 20 && bot.entity.position.y < p.y + 1; t++) await sleep(25)
        await bot.placeBlock(under, new Vec3(0, 1, 0)).catch(err => console.log('Wieża:', err.message))
        bot.setControlState('jump', false)
        await sleep(400)
      }
    } catch (err) {
      console.log('Wychodzenie:', err.message)
    } finally {
      bot.setControlState('jump', false)
      busy = false
    }
  }

  // jeśli idzie, a od 8 sekund stoi w miejscu, to utknął
  let lastPos = null
  let still = 0
  async function checkStuck () {
    if (!bot.entity || busy || eating || bot.targetDigBlock ||
        !(bot.pathfinder.isMoving() || (bot.pathfinder.goal && trapped()))) { still = 0; return }
    still = lastPos && bot.entity.position.distanceTo(lastPos) < 0.8 ? still + 1 : 0
    lastPos = bot.entity.position.clone()
    if (still < 4) return
    still = 0
    if (trapped()) return climbOut(task)
    bot.pathfinder.setGoal(null)   // zawraca i próbuje inaczej
    bot.setControlState('back', true)
    await sleep(800)
    bot.setControlState('back', false)
  }

  async function progress (id) {
    const stone = n => n === 'stone' || n === 'cobblestone'
    const cobble = need => () => gather(() => count('cobblestone'), need, stone, id)
    if (!count('iron_pickaxe')) {
      await planks(12, id)
      await sticks(6, id)
      if (!count('crafting_table') && !bot.findBlock({ matching: b => b.name === 'crafting_table', maxDistance: 4 })) {
        await planks(4, id)
        await craft('crafting_table')
      }
    }
    if (!count(n => n.endsWith('_pickaxe'))) await tool('wooden_pickaxe', () => planks(9, id), 3, 2, id)
    if (!count('iron_pickaxe')) await tool('stone_pickaxe', cobble(3), 3, 2, id)
    if (!count(n => /^(stone|iron|diamond|netherite)_axe$/.test(n))) await tool('stone_axe', cobble(3), 3, 2, id)
    if (!count(n => /^(stone|iron|diamond|netherite)_sword$/.test(n))) await tool('stone_sword', cobble(2), 2, 1, id)
    if (count('iron_pickaxe')) return
    if (count('iron_ingot') < 3) {
      const ore = () => count('raw_iron') + count('iron_ingot')
      await gather(ore, 3, n => n === 'iron_ore' || n === 'deepslate_iron_ore', id)
      await smelt('raw_iron', 'iron_ingot', 3 - count('iron_ingot'), id)
    }
    await tool('iron_pickaxe', async () => {}, 3, 2, id)
  }

  async function sleepNow (id) {
    const isBed = b => b.name.endsWith('_bed')
    let bed = bot.findBlock({ matching: isBed, maxDistance: 32 })
    if (!bed && count(n => n.endsWith('_bed'))) {
      await placeAt(bot.entity.position.floored().offset(1, 0, 0), n => n.endsWith('_bed'))
      await sleep(500)
      bed = bot.findBlock({ matching: isBed, maxDistance: 4 })
    }
    if (!bed) return say('Nie mam łóżka i nie widzę żadnego w pobliżu.')
    await bot.pathfinder.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2))
    check(id)
    try {
      await bot.sleep(bed)
      say('Dobranoc!')
    } catch (err) {
      say('Nie mogę teraz spać: ' + err.message)
    }
  }

  async function attackTarget (name, id) {
    if (!name) return say('Podaj cel: atakuj zombie albo atakuj <nick>.')
    if (name === owner.toLowerCase()) return say('Ciebie nie zaatakuję.')
    const target = findPlayer(name) ?? bot.nearestEntity(e => e.name === name && e.position.distanceTo(bot.entity.position) < 32)
    if (!target) return say('Nie widzę celu: ' + name)
    const weapon = best('sword') ?? best('axe')
    if (weapon) await bot.equip(weapon, 'hand')
    const until = Date.now() + 30000
    while (target.isValid && id === task && Date.now() < until && bot.health > 6) {
      bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true)
      if (target.position.distanceTo(bot.entity.position) < 3) {
        await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true)
        bot.attack(target)
      }
      await sleep(650)
    }
    if (id === task) bot.pathfinder.setGoal(null)
  }

  // ---------- duel: crystal + miecz ----------
  const have = name => bot.inventory.items().find(i => i.name === name)
  const holdItem = async name => {
    if (bot.heldItem?.name === name) return true
    const item = have(name)
    if (!item) return false
    await bot.equip(item, 'hand')
    return true
  }
  const totem = async () => {
    const t = have('totem_of_undying')
    if (t && bot.inventory.slots[45]?.name !== t.name) await bot.equip(t, 'off-hand')
  }

  function crystalBase (target) {
    const feet = target.position.floored()
    const me = bot.entity.position
    const spots = []
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (const y of [-1, 0]) {
      const p = feet.offset(x, y, z)
      const dist = p.offset(0.5, 1, 0.5).distanceTo(me)
      if (dist > 4.5 || dist < 2 || (!x && !z)) continue
      if (bot.blockAt(p.offset(0, 1, 0))?.name !== 'air') continue
      spots.push({ p, score: p.offset(0.5, 1, 0.5).distanceTo(target.position) })
    }
    spots.sort((a, b) => a.score - b.score)
    const ready = spots.find(s => ['obsidian', 'bedrock'].includes(bot.blockAt(s.p)?.name))
    if (ready) return { pos: ready.p, ready: true }
    const free = spots.find(s => bot.blockAt(s.p)?.name === 'air' && solid(s.p.offset(0, -1, 0)))
    return free && { pos: free.p, ready: false }
  }

  async function duel (nick = owner, id) {
    const target = findPlayer(nick)
    if (!target) return say('Nie widzę gracza ' + nick)
    await equipArmor()
    busy = true
    say(`Duel z ${nick}! Napisz "stop", żeby przerwać.`)
    let nextHit = 0
    let nextCrystal = 0
    let strafe = 'left'
    let turn = 0
    try {
      while (id === task && target.isValid && bot.health > 0) {
        try {
          await totem()
          const me = bot.entity.position
          const dist = me.distanceTo(target.position)
          if (bot.health < 12 && (have('golden_apple') || have('enchanted_golden_apple'))) {
            await holdItem(have('enchanted_golden_apple') ? 'enchanted_golden_apple' : 'golden_apple')
            await bot.consume()
            continue
          }
          // detonuje kryształ, który jest bliżej przeciwnika niż bota
          const crystal = bot.nearestEntity(e => /^end_?(er)?_?crystal$/i.test(e.name) &&
            e.position.distanceTo(me) < 4.5 && e.position.distanceTo(target.position) < 5)
          const safe = bot.health > 10 || bot.inventory.slots[45]?.name === 'totem_of_undying'
          if (crystal && safe && crystal.position.distanceTo(me) > 2) {
            await bot.lookAt(crystal.position.offset(0, 0.5, 0), true)
            bot.attack(crystal)
          } else if (!crystal && safe && dist < 6 && have('end_crystal') && Date.now() > nextCrystal) {
            nextCrystal = Date.now() + 500
            const base = crystalBase(target)
            if (base && !base.ready && await holdItem('obsidian')) {
              await placeAt(base.pos, n => n === 'obsidian')
              base.ready = true
            }
            if (base?.ready && await holdItem('end_crystal')) {
              const block = bot.blockAt(base.pos)
              if (['obsidian', 'bedrock'].includes(block.name)) {
                await bot.lookAt(base.pos.offset(0.5, 1, 0.5), true)
                bot.placeEntity(block, new Vec3(0, 1, 0)).catch(() => {})
              }
            }
          } else if (dist < 3 && Date.now() > nextHit) {
            const weapon = best('sword') ?? best('axe')
            if (weapon) await holdItem(weapon.name)
            bot.setControlState('jump', true)   // krytyk: uderza spadając
            await sleep(330)
            bot.setControlState('jump', false)
            await bot.lookAt(target.position.offset(0, 1.5, 0), true)
            if (bot.entity.position.distanceTo(target.position) < 3.2) bot.attack(target)
            nextHit = Date.now() + 350
          }
          // ruch: dogania z daleka, z bliska krąży
          if (dist > 4) bot.pathfinder.setGoal(new goals.GoalFollow(target, 3), true)
          else {
            bot.pathfinder.setGoal(null)
            await bot.lookAt(target.position.offset(0, 1.5, 0), true)
            if (++turn % 8 === 0) strafe = Math.random() < 0.5 ? 'left' : 'right'
            bot.setControlState('left', strafe === 'left')
            bot.setControlState('right', strafe === 'right')
          }
        } catch (err) {
          console.log('Duel:', err.message)
        }
        await sleep(100)
      }
    } finally {
      bot.clearControlStates()
      bot.pathfinder.setGoal(null)
      busy = false
    }
  }

  // ---------- AI steruje botem (tylko akcje z tej listy) ----------
  const SAFE_BLOCKS = /(_log|_ore)$|^(stone|sand|dirt|gravel)$/
  const notes = []   // wyniki ostatnich akcji

  async function aiStep (id) {
    const inv = bot.inventory.items().map(i => `${i.name}x${i.count}`).join(', ') || 'pusto'
    const state = `HP ${Math.round(bot.health)}/20, jedzenie ${bot.food}/20, pozycja ${bot.entity.position.floored()}, ` +
      `${bot.time.isDay ? 'dzień' : 'noc'}, ekwipunek: ${inv}, zbroja: ${bot.inventory.slots.slice(5, 9).filter(Boolean).map(i => i.name).join(', ') || 'brak'}`
    const answer = await askAI(`Stan: ${state}\nOstatnie akcje: ${notes.join(' | ') || 'brak'}\nWybierz następną akcję.`,
      'Sterujesz botem w Minecrafcie, cel to rozwijać się w stronę pokonania smoka. Akcje: ' +
      'przejdz (żelazny kilof), jedzenie, zbroja, diamenty, dom, zbieraj (arg: nazwa bloku po angielsku, np. oak_log, coal_ore), ' +
      'rozejrzyj, odloz, napisz (arg: wiadomość), czekaj. Nie powtarzaj akcji, która przed chwilą się nie udała. ' +
      'Odpowiedz wyłącznie JSON: {"akcja":"...","arg":"...","dlaczego":"..."}')
    check(id)
    const plan = JSON.parse(answer.match(/\{[\s\S]*\}/)?.[0] ?? 'null')
    if (!plan) throw new Error('AI nie zwróciło planu')
    const arg = String(plan.arg ?? '')
    const actions = {
      przejdz: () => progress(id),
      jedzenie: () => hunt(id),
      zbroja: () => armor(id),
      diamenty: () => diamonds(id),
      dom: () => house(id),
      zbieraj: async () => {
        if (!SAFE_BLOCKS.test(arg)) throw new Error('tego bloku nie wolno')
        for (let i = 0; i < 8 && id === task; i++) if (!await mineOne(n => n === arg, id)) { await explore(i); break }
      },
      rozejrzyj: () => explore(Math.floor(Math.random() * 4)),
      odloz: () => deposit(),
      napisz: async () => chatOut(arg),
      czekaj: () => sleep(20000)
    }
    if (!Object.hasOwn(actions, plan.akcja)) throw new Error('nieznana akcja: ' + plan.akcja)
    console.log(`AI wybrało: ${plan.akcja} ${arg} (${plan.dlaczego ?? ''})`)
    try {
      await actions[plan.akcja]()
      notes.push(`${plan.akcja} ${arg}: wykonane`)
    } catch (err) {
      notes.push(`${plan.akcja} ${arg}: błąd ${err.message}`)
      throw err
    } finally {
      if (notes.length > 6) notes.shift()
    }
  }

  // ---------- tryb samodzielny ----------
  async function think () {
    const id = task
    guard = true
    let built = false
    say('Myślę samodzielnie. Napisz "stop", żeby przerwać.')
    let lastAI = 0
    while (id === task) {
      try {
        await needs(id)
        if (id !== task) break
        if (API_KEY && Date.now() - lastAI > 5 * 60 * 1000) {
          lastAI = Date.now()
          try {
            await aiStep(id)
            await sleep(3000)
            continue
          } catch (err) {
            console.log('AI:', err.message, '- robię swoje')
            if (id !== task) break
          }
        }
        if (bot.food < 14 && !count(n => FOOD.includes(n))) await hunt(id)
        else if (!count('iron_pickaxe')) await progress(id)
        else if (!built) { await house(id); built = true }
        else if (!bot.inventory.slots[bot.getEquipmentDestSlot('torso')]) await armor(id)
        else if (!count('diamond_pickaxe') && Math.random() < 0.3) await diamonds(id)
        else if (bot.inventory.emptySlotCount() < 5) await deposit()
        else {
          const [label, match] = [
            ['drewno', n => n.endsWith('_log')],
            ['węgiel', n => n.endsWith('coal_ore')],
            ['żelazo', n => n.endsWith('iron_ore')]
          ][Math.floor(Math.random() * 3)]
          if (Math.random() < 0.3) { say('Idę się rozejrzeć.'); await explore(Math.floor(Math.random() * 4)) }
          say('Idę po: ' + label)
          for (let i = 0; i < 6 && id === task; i++) if (!await mineOne(match, id)) break
        }
      } catch (err) {
        if (id === task) {
          console.log('Myślenie:', err.message)
          const { x, y, z } = bot.entity.position
          await bot.pathfinder.goto(new goals.GoalNear(x + Math.random() * 40 - 20, y, z + Math.random() * 40 - 20, 3)).catch(() => {})
        }
      }
      await sleep(3000)
    }
  }

  async function deposit () {
    const chest = bot.findBlock({ matching: b => ['chest', 'barrel', 'trapped_chest'].includes(b.name), maxDistance: 32 })
    if (!chest) return say('Nie widzę skrzyni w pobliżu.')
    const id = task
    await bot.pathfinder.goto(new goals.GoalLookAtBlock(chest.position, bot.world))
    if (id !== task) return
    const box = await bot.openContainer(chest)
    try {
      for (const item of bot.inventory.items()) {
        if (/_(sword|pickaxe|axe|shovel)$/.test(item.name) || FOOD.includes(item.name)) continue
        await box.deposit(item.type, item.metadata, item.count)
      }
      say('Rzeczy odłożone.')
    } finally {
      box.close()
    }
  }

  async function eat () {
    if (busy || eating || bot.food > 15 || bot.targetDigBlock) return
    const food = bot.inventory.items().find(i => FOOD.includes(i.name))
    if (!food) return
    eating = true
    try {
      await bot.equip(food, 'hand')
      await bot.consume()
    } catch {} finally { eating = false }
  }

  async function equipArmor () {
    if (busy || eating) return
    const shield = bot.inventory.items().find(i => i.name === 'shield')
    if (shield && !bot.inventory.slots[45]) await bot.equip(shield, 'off-hand').catch(() => {})
    for (const [piece, slot] of Object.entries(ARMOR)) {
      const item = best(piece)
      if (!item) continue
      const worn = bot.inventory.slots[bot.getEquipmentDestSlot(slot)]
      if (!worn || rank(item) < rank(worn)) await bot.equip(item, slot).catch(() => {})
    }
  }

  function fight () {
    if ((!guard && Date.now() > defendUntil) || eating || busy) return
    const enemy = threat(12)
    if (!enemy) return
    if (bot.targetDigBlock) {
      if (enemy.position.distanceTo(bot.entity.position) < 6) bot.stopDigging()
      return
    }
    const sword = best('sword') ?? best('axe')
    if (sword && bot.heldItem?.name !== sword.name) bot.equip(sword, 'hand').catch(() => {})
    if (enemy.position.distanceTo(bot.entity.position) > 3) {
      bot.pathfinder.setGoal(new goals.GoalFollow(enemy, 2), true)
    } else if (Date.now() - lastHit > 650) {
      lastHit = Date.now()
      bot.lookAt(enemy.position.offset(0, enemy.height * 0.8, 0), true)
      bot.attack(enemy)
    }
  }

  const commands = {
    pomoc: () => say('chodz [nick], sledz [nick], stop, kop <blok> <ile>, przejdz, dom, diamenty, jedzenie, zbroja, spij, wyjdz, atakuj <cel>, duel [nick], wlasnemyslenie, bron, odloz, status, eq'),
    chodz: ([nick]) => {
      const t = findPlayer(nick)
      if (!t) return say(`Nie widzę gracza ${nick || owner}.`)
      const { x, y, z } = t.position
      bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 1))
    },
    sledz: follow,
    stop: () => say('Stoję.'),
    kop: ([name, amount]) => mine(name, Number(amount) || 1),
    bron: () => { guard = true; say('Bronię! (creeperów nie atakuję)') },
    odloz: () => deposit(),
    przejdz: async () => {
      const id = task
      await progress(id)
      if (id === task) say('Skończyłem etapy: mam żelazny kilof.')
    },
    dom: () => house(task),
    diamenty: () => diamonds(task),
    jedzenie: () => hunt(task),
    spij: () => sleepNow(task),
    wyjdz: () => climbOut(task),
    duel: ([name]) => duel(name, task),
    atakuj: ([name]) => attackTarget(name, task),
    zbroja: () => armor(task),
    wlasnemyslenie: () => think(),
    status: () => say(`HP ${Math.round(bot.health)}/20, jedzenie ${bot.food}/20, ${bot.entity.position.floored()}`),
    eq: () => say(bot.inventory.items().map(i => `${i.name} x${i.count}`).join(', ').slice(0, 250) || 'Pusto.')
  }

  bot.once('spawn', () => {
    const movements = new Movements(bot)
    for (const b of bot.registry.blocksArray) {
      if (/planks|glass|bricks|_door|chest|barrel|crafting_table|furnace/.test(b.name)) movements.blocksCantBreak.add(b.id)
    }
    for (const b of bot.registry.blocksArray) {
      if (b.name.endsWith('_ore')) movements.blocksCantBreak.add(b.id)  // rudy kopie tylko właściwym narzędziem
    }
    movements.liquidCost = 25   // omija wodę, gdy się da
    bot.pathfinder.setMovements(movements)
    bot.pathfinder.bestHarvestTool = pickTool   // także przy przekopywaniu drogi
    bot.on('physicsTick', fight)
    setInterval(() => { eat(); equipArmor() }, 3000).unref()
    say('Gotowy! Napisz "pomoc".')
    chatter = setInterval(speakUp, 5 * 60 * 1000)
    stuckTimer = setInterval(() => checkStuck().catch(() => {}), 2000)
  })

  const replies = [
    [/cześć|czesc|hej|siema|elo/, n => `Siema ${n}!`],
    [/co robisz|co tam/, () => guard ? 'Pracuję i pilnuję okolicy.' : 'Czekam na zadanie.'],
    [/dzięki|dzieki|dzk/, () => 'Nie ma sprawy!'],
    [/gdzie jeste/, () => `Jestem na ${bot.entity.position.floored()}`],
    [/pomoc|pomóż|pomoz/, () => 'Napisz "pomoc", a pokażę komendy.']
  ]
  const history = []
  let lastTalk = 0

  // Odpowiedź AI (tylko gdy w folderze jest plik klucz.txt)
  // Klucz OpenRouter (sk-or-...): modele z pliku modele.txt zmieniają się po kolei
  const modelsFile = findFile('modele.txt')
  const models = modelsFile
    ? fs.readFileSync(modelsFile, 'utf8').split(/\r?\n/).map(m => m.trim()).filter(Boolean)
    : []
  if (!models.length) models.push('openrouter/free')  // losuje darmowy model
  let turn = 0

  async function askOpenRouter (prompt, system, forced) {
    const model = forced ?? models[turn++ % models.length]
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + API_KEY },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `Ostatni czat:\n${history.join('\n')}\n\n${prompt}` }
        ]
      }),
      signal: AbortSignal.timeout(30000)
    })
    if (!res.ok) {
      const reason = (await res.json().catch(() => null))?.error?.message ?? ''
      if (model !== 'openrouter/free' && [400, 404, 429, 503].includes(res.status) && !reason.includes('per-day')) {
        console.log(`Model ${model} nie działa (${res.status} ${reason}), próbuję openrouter/free`)
        return askOpenRouter(prompt, system, 'openrouter/free')
      }
      if (res.status === 429 && reason.includes('per-day')) {
        pausedUntil = Date.now() + 60 * 60 * 1000
        throw new Error('limit AI na dziś wyczerpany')
      }
      throw new Error(`OpenRouter ${res.status}: ${reason.slice(0, 80)}`)
    }
    const data = await res.json()
    console.log('AI model:', data.model)
    const text = data.choices?.[0]?.message?.content
    if (!text) throw new Error('pusta odpowiedź (' + model + ')')
    return text
  }

  let pausedUntil = 0
  async function askAI (prompt, system = `Jesteś botem ${botName} w Minecrafcie. Piszesz po polsku, krótko (jedno zdanie) i kulturalnie. Nie wykonujesz komend.`) {
    if (Date.now() < pausedUntil) throw new Error('limit AI wyczerpany')
    if (API_KEY.startsWith('sk-or-')) return askOpenRouter(prompt, system)
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-haiku-5-5',
        max_tokens: 400,
        system,
        messages: [{ role: 'user', content: `Ostatni czat:\n${history.join('\n')}\n\n${prompt}` }]
      }),
      signal: AbortSignal.timeout(15000)
    })
    if (!res.ok) throw new Error('API ' + res.status)
    const data = await res.json()
    return data.content.filter(c => c.type === 'text').map(c => c.text).join(' ')
  }

  function chatOut (text) {
    // bez "/" na początku, żeby nikt nie zmusił bota do komendy serwera
    const safe = text.replace(/\s+/g, ' ').trim().replace(/^[\/\s]+/, '').slice(0, 200)
    if (safe) say(safe)
  }

  async function talk (username, message) {
    if (Date.now() - lastTalk < 4000) return
    lastTalk = Date.now()
    let problem = 'brak klucz.txt'
    try {
      if (API_KEY) return chatOut(await askAI(`Odpisz graczowi ${username}: ${message}`))
    } catch (err) {
      problem = err.message
      console.log('AI:', problem)
    }
    const hit = replies.find(([re]) => re.test(message.toLowerCase()))
    chatOut(hit ? hit[1](username) : `AI nie działa: ${problem}`)
  }

  async function speakUp () {
    if (!bot.entity || Object.keys(bot.players).length < 2) return
    const lines = ['Ktoś coś buduje?', 'Uważajcie na creepery.', `Mam ${bot.food}/20 jedzenia, jakby co.`, 'Jak wam idzie?']
    chatOut(lines[Math.floor(Math.random() * lines.length)])
  }

  async function run (message) {
    const text = message.trim().toLowerCase().replace(/[?!.]+$/, '')
    const [cmd, ...args] = text.split(/\s+/)
    if (!Object.hasOwn(commands, cmd)) return
    if (!['pomoc', 'status', 'eq'].includes(cmd)) stop()
    if (bot.isSleeping) await bot.wake().catch(() => {})
    try {
      await commands[cmd](args)
    } catch (err) {
      say('Błąd: ' + err.message)
    }
  }

  const MOBS = /^(zombie|husk|drowned|zombie_villager|skeleton|stray|bogged|spider|cave_spider|witch|slime|phantom|pillager|vindicator|silverfish)$/
  const isHostile = e => e.name !== 'creeper' && (MOBS.test(e.name) || e.type === 'hostile' || e.kind === 'Hostile mobs')
  const threat = (range = 8) => bot.nearestEntity(e => isHostile(e) && e.position.distanceTo(bot.entity.position) < range)

  bot.on('health', () => {
    const hurt = bot.health < lastHealth
    lastHealth = bot.health
    if (!hurt || !bot.nearestEntity(e => isHostile(e) && e.position.distanceTo(bot.entity.position) < 6)) return
    defendUntil = Date.now() + 8000
    if (bot.targetDigBlock) bot.stopDigging()
    if (bot.isSleeping) bot.wake().catch(() => {})
  })

  let swimming = false
  bot.on('physicsTick', () => {
    if (bot.entity.isInWater) { swimming = true; bot.setControlState('jump', true) }
    else if (swimming) { swimming = false; bot.setControlState('jump', false) }
  })

  bot.on('chat', (username, message) => {
    if (username === bot.username) return
    history.push(`${username}: ${message}`)
    if (history.length > 8) history.shift()
    const first = message.trim().toLowerCase().split(/\s+/)[0].replace(/[?!.]+$/, '')
    // komendy tylko od właściciela; rozmawia z każdym, kto użyje nazwy bota
    if (username === owner && Object.hasOwn(commands, first)) run(message)
    else if (username === owner || message.toLowerCase().includes(botName.toLowerCase())) talk(username, message)
  })

  bot.on('messagestr', msg => console.log('[czat]', msg))

  sendStatus = () => {
    if (!bot.entity) return
    console.log('@@' + JSON.stringify({
      hp: bot.health, food: bot.food, pos: bot.entity.position.floored(),
      slot: bot.quickBarSlot,
      hotbar: bot.inventory.slots.slice(36, 45).map(i => i && { name: i.name, count: i.count }),
      inv: bot.inventory.items().map(i => ({ name: i.name, count: i.count }))
    }))
  }

  // ---------- pilot ----------
  async function remote (action, value) {
    const on = value === '1'
    if (['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'].includes(action)) {
      if (on) stop()
      return bot.setControlState(action, on)
    }
    const { yaw, pitch } = bot.entity
    const turn = { lookleft: [0.4, 0], lookright: [-0.4, 0], lookup: [0, 0.3], lookdown: [0, -0.3] }[action]
    if (turn) return bot.look(yaw + turn[0], Math.max(-1.5, Math.min(1.5, pitch + turn[1])), true)
    if (action === 'slot') return bot.setQuickBarSlot(Number(value))
    stop()
    const entity = bot.entityAtCursor(3.5)
    const block = bot.blockAtCursor(4.5)
    if (action === 'attack') {
      if (entity) return bot.attack(entity)
      bot.swingArm()
      if (block) await bot.dig(block, 'ignore')
    }
    if (action === 'use') {
      if (block) return bot.activateBlock(block)
      bot.activateItem()
    }
  }

  onLine = (line) => {
    if (!line || !bot.entity) return
    if (line.startsWith('@ctl ')) {
      const [, action, value] = line.split(' ')
      return remote(action, value).catch(err => console.log('Pilot:', err.message))
    }
    const first = line.split(/\s+/)[0].toLowerCase()
    if (Object.hasOwn(commands, first)) run(line)   // komenda dla bota
    else say(line)                                  // zwykła wiadomość na czat
  }

  bot.on('death', () => { stop(); say('Zginąłem!') })
  bot.on('kicked', reason => console.log('Wyrzucony:', reason))
  bot.on('error', err => console.log('Błąd:', err.message))
  bot.once('end', () => {
    task++
    onLine = null
    sendStatus = null
    clearInterval(chatter)
    clearInterval(stuckTimer)
    bot.removeAllListeners('physicsTick')
    console.log('Rozłączono, łączę ponownie za 10 s...')
    setTimeout(start, 10000)
  })
}

setup()