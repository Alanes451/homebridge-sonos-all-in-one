'use strict'
// The whole way: a real Homebridge with this plugin and the pretend household.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const { join, resolve } = require('node:path')
const { after, before, test } = require('node:test')
const { FAVOURITES, HOME, Household } = require('./mock')

const PIN = '031-45-154'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// Another version of Homebridge can be tested with HOMEBRIDGE=/path/to/node_modules/homebridge
const folder = process.env.HOMEBRIDGE || resolve(__dirname, '../node_modules/homebridge')
const program = join(folder, Object.values(require(join(folder, 'package.json')).bin)[0])
const storage = fs.mkdtempSync(join(os.tmpdir(), 'sonos-test-'))

// Numbers of the services and characteristics in Apple's HomeKit.
const TYPES = {
  AccessoryInformation: '3E',
  Fan: '40',
  Lightbulb: '43',
  Switch: '49',
  Battery: '96',
  Television: 'D8',
  InputSource: 'D9',
  TelevisionSpeaker: '113',
  Active: 'B0',
  ActiveIdentifier: 'E7',
  BatteryLevel: '68',
  Brightness: '8',
  ConfiguredName: 'E3',
  CurrentVisibilityState: '135',
  Identifier: 'E6',
  Model: '21',
  Mute: '11A',
  Name: '23',
  On: '25',
  RemoteKey: 'E1',
  RotationSpeed: '29',
  Volume: '119'
}
const NAMES = Object.fromEntries(Object.entries(TYPES).map(([name, type]) => [type, name]))
const nameOf = (type) => NAMES[type.replace(/-0000-1000-8000-0026BB765291$/i, '').replace(/^0+/, '')] || type

let bridge, home, homebridge, output

function ask (port, method, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: PIN, 'Content-Type': 'application/hap+json' }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let data = ''
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: data && JSON.parse(data) }))
    })
    req.on('error', reject)
    req.end(body && JSON.stringify(body))
  })
}

// All accessories of a bridge or tile, easy to look at: { name: { service: { characteristic: value } } }
class View {
  constructor (port) { this.port = port }

  async read () {
    const { body } = await ask(this.port, 'GET', '/accessories')
    this.accessories = body.accessories.map(({ aid, services }) => {
      const list = services.map(({ type, characteristics }) => ({
        type: nameOf(type),
        ...Object.fromEntries(characteristics.map(({ type, iid, value }) => [nameOf(type), { id: `${aid}.${iid}`, value }]))
      }))
      // Homebridge adds four letters or digits to the names of bridges and tiles.
      const name = list.find(({ type }) => type === 'AccessoryInformation').Name.value.replace(/ [0-9A-F]{4}$/, '')
      return { name, services: list }
    })
    return this
  }

  service (accessory, name) {
    const { services } = this.accessories.find((one) => one.name === accessory) || assert.fail(`${accessory} is missing`)
    return services.find((one) => (one.ConfiguredName && one.ConfiguredName.value === name) || one.type === name) ||
      assert.fail(`${accessory}: ${name} is missing`)
  }

  async get ({ id }) {
    const { characteristics: [{ value, status }] } = (await ask(this.port, 'GET', `/characteristics?id=${id}`)).body
    return status ? { status } : value
  }

  // One characteristic, or a list of them at the same moment, as a scene does.
  async put (target, value) {
    const characteristics = (Array.isArray(target) ? target : [[target, value]]).map(([{ id }, value]) => {
      const [aid, iid] = id.split('.').map(Number)
      return { aid, iid, value }
    })
    return (await ask(this.port, 'PUT', '/characteristics', { characteristics })).status
  }
}

async function until (condition, what, limit = 20000) {
  const end = Date.now() + limit
  while (!(await condition())) {
    if (Date.now() > end) assert.fail(`${what}\n${output.slice(-3000)}`)
    await sleep(50)
  }
}

const portOf = (name) => {
  const [, port] = [...output.matchAll(new RegExp(`${name.replace(/[&]/g, '.')} [0-9A-F]{4} is running on port (\\d+)`, 'g'))].pop() || []
  return Number(port)
}
const visible = (view, accessory) => view.accessories.find(({ name }) => name === accessory).services
  .filter((one) => one.type === 'InputSource' && one.CurrentVisibilityState.value === 0).map((one) => one.ConfiguredName.value)

async function start (settings = {}) {
  const config = {
    bridge: { name: 'Test', username: 'CC:22:3D:E3:CE:30', port: 0, pin: PIN, advertiser: 'ciao' },
    platforms: [{
      platform: 'SonosAllInOne',
      name: 'Sonos All-in-One',
      hosts: home.speakers.map(({ port }) => `127.0.0.1:${port}`),
      ...settings
    }]
  }
  config.bridge.port = 51000 + Math.floor(Math.random() * 1000)
  fs.writeFileSync(join(storage, 'config.json'), JSON.stringify(config))
  output = ''
  homebridge = spawn(process.execPath, [program, '-I', '-D', '-U', storage, '-P', resolve(__dirname, '..'), '--strict-plugin-resolution'],
    { env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } })
  for (const stream of [homebridge.stdout, homebridge.stderr]) stream.on('data', (data) => { output += data })
  await until(() => /Homebridge v[\d.]+.*is running on port/.test(output), 'Homebridge is running')
  bridge = new View(config.bridge.port)
}

async function stop () {
  const begin = Date.now()
  const closed = new Promise((resolve) => homebridge.once('exit', resolve))
  homebridge.kill('SIGTERM')
  await closed
  return Date.now() - begin
}

before(async () => { home = await new Household(HOME).start() })
after(async () => {
  if (homebridge && homebridge.exitCode === null && !homebridge.killed) await stop()
  await home.stop()
  fs.rmSync(storage, { recursive: true, force: true })
})

test('first start: every room gets its controls and its tile', async () => {
  await start()
  await until(async () => (await bridge.read()).accessories.length === 5, 'four rooms')
  assert.deepEqual(bridge.accessories.map(({ name }) => name).sort(),
    ['Bedroom Sound', 'Garden & Pool Sound', 'Kitchen Sound', 'Living Room Sound', 'Test'])
  const controls = (name) => bridge.accessories.find((one) => one.name === name).services
    .filter(({ ConfiguredName }) => ConfiguredName).map((one) => `${one.ConfiguredName.value}: ${one.type}`)
  assert.deepEqual(controls('Living Room Sound'), ['Living Room Volume: Fan', 'Living Room Mute: Switch', 'Living Room Night Sound: Switch',
    'Living Room Speech Enhancement: Fan', 'Living Room Play Along: Switch'])
  assert.deepEqual(controls('Bedroom Sound').slice(2, 4), ['Bedroom Night Sound: Switch', 'Bedroom Speech Enhancement: Switch'])
  assert.deepEqual(controls('Kitchen Sound'), ['Kitchen Volume: Fan', 'Kitchen Mute: Switch', 'Kitchen Play Along: Switch'])
  assert.equal(bridge.service('Living Room Sound', 'AccessoryInformation').Model.value, 'Arc Ultra')
  assert.equal(await bridge.get(bridge.service('Garden & Pool Sound', 'Battery').BatteryLevel), 85)
  for (const name of ['Living Room Sonos', 'Kitchen Sonos', 'Bedroom Sonos', 'Garden & Pool Sonos']) {
    await until(() => portOf(name), `the tile of ${name}`)
  }
})

test('controls change the speaker, and the other way round', async () => {
  await bridge.read()
  const living = home.find('Living Room')
  const kitchen = home.find('Kitchen')
  const speech = bridge.service('Living Room Sound', 'Living Room Speech Enhancement')
  assert.equal(await bridge.put(speech.RotationSpeed, 75), 204)
  assert.deepEqual([living.eq.SpeechEnhanceEnabled, living.eq.DialogLevel], [1, 3])
  await bridge.put(speech.On, false)
  assert.deepEqual([living.eq.SpeechEnhanceEnabled, living.eq.DialogLevel], [0, 3])
  await bridge.put(bridge.service('Bedroom Sound', 'Bedroom Night Sound').On, true)
  assert.equal(home.find('Bedroom').eq.NightMode, 1)
  const volume = bridge.service('Kitchen Sound', 'Kitchen Volume')
  await bridge.put(volume.RotationSpeed, 27)
  assert.equal(kitchen.volume, 27)
  await bridge.put(volume.On, true)
  await until(() => kitchen.state === 'PLAYING', 'music plays')
  await until(async () => await bridge.get(volume.On) === 1 || await bridge.get(volume.On) === true, 'shown as on')
  kitchen.log = []
  await bridge.put(volume.On, true) // Apple Home repeats this with each move of the slider.
  await sleep(300)
  assert.deepEqual(kitchen.log, [])
  await bridge.put(volume.RotationSpeed, 0)
  await until(() => kitchen.state === 'PAUSED_PLAYBACK', 'zero means pause')
  assert.equal(kitchen.volume, 27)
  kitchen.change({ volume: 41, mute: 1 })
  await until(async () => await bridge.get(volume.RotationSpeed) === 41, 'a change in the Sonos app')
  kitchen.change({ mute: 0 })
})

test('the tile shows the song and controls the music', async () => {
  const kitchen = home.find('Kitchen')
  const tile = await new View(portOf('Kitchen Sonos')).read()
  const name = tile.accessories[0].name
  const tv = tile.service(name, 'Television')
  const song = async () => (await tile.read()).accessories[0].services.find((one) => one.Identifier && one.Identifier.value === 1).ConfiguredName.value
  await until(async () => await song() === 'Amerika - Lucie', 'the song')
  assert.deepEqual(visible(tile, name), ['Amerika - Lucie', 'Next Track', 'Previous Track', 'Line-In', 'Rádio_FM', 'Môj playlist'])
  await tile.put(tv.Active, 1)
  await until(() => kitchen.state === 'PLAYING', 'music plays')
  await tile.put(tv.ActiveIdentifier, 2)
  await until(async () => await song() === 'Tom & Jerry live x - Peha', 'the next song')
  assert.equal(await tile.get(tv.ActiveIdentifier), 1)
  await tile.put(tv.RemoteKey, 6)
  await until(async () => await song() === 'Amerika - Lucie', 'the remote goes back')
  await tile.put(tv.RemoteKey, 4)
  await until(() => kitchen.volume === 43, 'the remote makes it louder')
  await tile.put(tv.ActiveIdentifier, 7)
  await until(() => kitchen.added && kitchen.state === 'PLAYING', 'a favourite plays')
  await tile.put(tile.service(name, 'Line-In').ConfiguredName, 'Gramofón')
  await tile.put(tile.service(name, 'TelevisionSpeaker').Mute, true)
  await until(() => kitchen.mute === 1, 'mute')
  await tile.put(tile.service(name, 'TelevisionSpeaker').Mute, false)
  const living = await new View(portOf('Living Room Sonos')).read()
  assert.deepEqual(visible(living, 'Living Room Sonos').slice(0, 4), ['Music', 'Next Track', 'Previous Track', 'TV'].map((one, index) =>
    index ? one : visible(living, 'Living Room Sonos')[0]))
  await living.put(living.service('Living Room Sonos', 'Television').ActiveIdentifier, 4)
  await until(() => home.find('Living Room').uri.startsWith('x-sonos-htastream:'), 'TV sound')
})

test('rooms play together', async () => {
  await bridge.read()
  home.find('Living Room').change({ state: 'STOPPED' })
  await sleep(500)
  const along = bridge.service('Bedroom Sound', 'Bedroom Play Along')
  assert.equal(await bridge.put(along.On, true), 204)
  assert.equal(home.find('Bedroom').leaderId, home.find('Kitchen').id)
  const tile = await new View(portOf('Bedroom Sonos')).read()
  await until(async () => visible(await tile.read(), 'Bedroom Sonos')[0] === 'Amerika - Lucie', 'the song of the group')
  await bridge.put(along.On, false)
  assert.equal(home.find('Bedroom').leaderId, home.find('Bedroom').id)
})

test('scenes: nothing starts too loud, and an input alone is enough', async () => {
  const kitchen = home.find('Kitchen')
  kitchen.change({ state: 'PAUSED_PLAYBACK', volume: 80 })
  await bridge.read()
  const volume = bridge.service('Kitchen Sound', 'Kitchen Volume')
  await until(async () => await bridge.get(volume.RotationSpeed) === 80, 'the start')
  kitchen.log = []
  await bridge.put([[volume.On, true], [volume.RotationSpeed, 15]])
  await until(() => kitchen.state === 'PLAYING', 'music plays')
  assert.deepEqual(kitchen.log.slice(0, 2), ['SetVolume', 'Play'])
  const living = home.find('Living Room')
  living.change({ uri: `x-rincon-queue:${living.id}#0`, state: 'PAUSED_PLAYBACK', mute: 0 })
  const tile = await new View(portOf('Living Room Sonos')).read()
  const tv = tile.service('Living Room Sonos', 'Television')
  await until(async () => Number(await tile.get(tv.Active)) === 0 && await tile.get(tv.ActiveIdentifier) === 1, 'music is paused')
  living.log = []
  await tile.put([[tv.Active, 1], [tv.ActiveIdentifier, 4]])
  await sleep(900)
  assert.deepEqual(living.log, ['SetAVTransportURI', 'Play'])
})

test('what is not possible goes back by itself', async () => {
  for (const speaker of home.speakers) speaker.change({ state: 'STOPPED' })
  await sleep(700)
  const along = bridge.service('Bedroom Sound', 'Bedroom Play Along').On
  assert.equal(await bridge.put(along, true), 204)
  await until(async () => !await bridge.get(along), 'the switch is off again')
  assert.match(output, /Bedroom: no other room is playing/)
})

test('a favourite keeps its number', async () => {
  const [shortcut, radio, playlist] = FAVOURITES
  const tile = new View(portOf('Bedroom Sonos'))
  const numbers = async () => Object.fromEntries((await tile.read()).accessories[0].services
    .filter((one) => one.Identifier && one.Identifier.value > 5 && one.CurrentVisibilityState.value === 0)
    .map((one) => [one.ConfiguredName.value, one.Identifier.value]))
  assert.deepEqual(await numbers(), { Rádio_FM: 6, 'Môj playlist': 7 })
  const added = ['Ráno', 'x-rincon-cpcontainer:1006206cother', playlist[2], 'instantPlay', 15]
  home.setFavourites([added, playlist, shortcut])
  await until(async () => (await numbers()).Ráno, 'a new favourite')
  assert.deepEqual(await numbers(), { 'Môj playlist': 7, Ráno: 8 })
  await tile.put(tile.service('Bedroom Sonos', 'Television').ActiveIdentifier, 8)
  await until(() => home.find('Bedroom').added && home.find('Bedroom').added.uri === added[1], 'the right one plays')
  home.setFavourites([shortcut, radio, playlist])
  await until(async () => (await numbers())['Rádio_FM'] === 6, 'back at its old number')
})

test('it stops quickly and leaves nothing behind', async () => {
  assert.ok(await stop() < 8000)
  await sleep(200)
  assert.deepEqual(home.speakers.map(({ subscriptions }) => subscriptions.length), [0, 0, 0, 0])
  assert.doesNotMatch(output, /TypeError|ReferenceError|Unhandled|invalid '|MaxListeners|slow to respond|illegal value/)
})

test('a start while the speakers are off keeps everything in Apple Home', async () => {
  for (const speaker of home.speakers) await speaker.unplug()
  await start({ language: 'sk' })
  await until(() => portOf('Kitchen Sonos') && portOf('Living Room Sonos'), 'the tiles')
  await until(() => /Kitchen: the speaker does not answer/.test(output), 'a note in the log')
  await bridge.read()
  assert.equal(bridge.accessories.length, 5)
  assert.ok((await bridge.get(bridge.service('Kitchen Sound', 'Kitchen Mute').On)).status, 'No Response')
  for (const speaker of home.speakers) await speaker.plugIn()
  const mute = bridge.service('Kitchen Sound', 'Kitchen Mute').On
  await until(async () => typeof await bridge.get(mute) !== 'object', 'the speaker is back', 40000)
  const tile = await new View(portOf('Kitchen Sonos')).read()
  assert.ok(visible(tile, 'Kitchen Sonos').includes('Gramofón'), 'the name that the person has given')
  assert.ok(visible(tile, 'Kitchen Sonos').includes('Ďalšia skladba'))
  await stop()
})

test('other settings: a light, no tile, rooms left out', async () => {
  await start({ volume: 'light', tile: false, skipRooms: ['kitchen', 'Bedroom'], shuffle: true, subwoofer: true, playAlong: false })
  await until(() => /Living Room: Arc Ultra/.test(output), 'the living room')
  await sleep(1500)
  await bridge.read()
  assert.deepEqual(bridge.accessories.map(({ name }) => name).sort(), ['Garden & Pool Sound', 'Living Room Sound', 'Test'])
  const controls = bridge.accessories.find(({ name }) => name === 'Living Room Sound').services
    .filter(({ ConfiguredName }) => ConfiguredName).map((one) => `${one.ConfiguredName.value}: ${one.type}`).sort()
  assert.deepEqual(controls, ['Living Room Volume: Lightbulb', 'Living Room Mute: Switch', 'Living Room Night Sound: Switch',
    'Living Room Speech Enhancement: Fan', 'Living Room Subwoofer: Switch', 'Living Room Shuffle: Switch'].sort())
  assert.equal(portOf('Living Room Sonos') || 0, 0)
  await bridge.put(bridge.service('Living Room Sound', 'Living Room Volume').Brightness, 12)
  assert.equal(home.find('Living Room').volume, 12)
  await stop()
  assert.doesNotMatch(output, /TypeError|ReferenceError|Unhandled|invalid '|MaxListeners|illegal value/)
})
