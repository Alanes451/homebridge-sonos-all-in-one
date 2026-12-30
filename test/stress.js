'use strict'
// For quiet weeks, not a part of "npm test": node test/stress.js [seconds] [number]
// A real Homebridge, speakers that are slow, talk nonsense, vanish and regroup, and two people who tap on everything.
// The number decides what happens, so the same one repeats a run. In the end all rooms have to be back.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const { join, resolve } = require('node:path')
const { FAVOURITES, HOME, Household } = require('./mock')

const [seconds = 30, number = 1] = process.argv.slice(2).map(Number)
const PIN = '031-45-156'
const PORT = 50000 + number % 1000
const folder = process.env.HOMEBRIDGE || resolve(__dirname, '../node_modules/homebridge')
const program = join(folder, Object.values(require(join(folder, 'package.json')).bin)[0])
const storage = fs.mkdtempSync(join(os.tmpdir(), 'sonos-stress-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let seed = number * 7919 + 17
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}
const pick = (list) => list[Math.floor(random() * list.length)]

const NONSENSE = ['', '<html>busy</html>', '<?xml version="1.0"?><s:Envelope><s:Body>', '\u0000\u0001', 'x'.repeat(300000),
  '<ZoneGroupState>&lt;ZoneGroup Coordinator="x"&gt;&lt;/ZoneGroup&gt;</ZoneGroupState>',
  '<CurrentVolume>NaN</CurrentVolume><CurrentMute></CurrentMute><CurrentValue>-5</CurrentValue>',
  '<Result>&lt;item&gt;&lt;/item&gt;&lt;item id="a"&gt;&lt;dc:title&gt;x&lt;/dc:title&gt;&lt;res&gt;y&lt;/res&gt;&lt;/item&gt;</Result>']
const NAMES = ['Kuchyňa', 'Küche', '🎵', 'Living Room', 'Office', '子供たちの部屋とゲストルームのスピーカー']
const TYPED = ['Zoë 🎵', 'Rádio', 'x'.repeat(64), '東京'.repeat(20), ' ']
const MANY = Array.from({ length: 60 }, (_, index) => [`Station ${index}`, `x-sonosapi-stream:s${index}`, '', 'instantPlay', index])

let output = ''
let trouble = true

function ask (port, method, path, body) {
  return new Promise((resolve) => {
    const headers = { Authorization: PIN, 'Content-Type': 'application/hap+json' }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let data = ''
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { resolve({}) }
      })
    })
    req.on('error', () => resolve({}))
    req.end(body && JSON.stringify(body))
  })
}

// Makes a speaker answer late, wrong or not at all from time to time.
function spoil (speaker) {
  const receive = speaker.receive.bind(speaker)
  speaker.receive = (req, res) => {
    const luck = trouble ? random() : 1
    if (luck < 0.05) {
      req.resume()
      res.statusCode = pick([200, 200, 500, 503, 404])
      return res.end(pick(NONSENSE))
    }
    if (luck < 0.08) return req.socket.destroy()
    if (luck < 0.18) return setTimeout(receive, random() * 5000, req, res)
    receive(req, res)
  }
}

// Something happens in the household.
async function happen (home) {
  const speaker = pick(home.speakers)
  const portable = pick(home.speakers.filter(({ battery }) => battery))
  const { listening } = speaker.server
  await pick([
    ...Array(2).fill(() => listening && speaker.unplug()),
    ...Array(3).fill(() => listening || speaker.plugIn()),
    () => home.move(speaker, pick(home.speakers).id),
    () => home.serve(portable, portable.serves ? null : home.speakers[0]),
    () => home.setFavourites(pick([[], FAVOURITES, [...FAVOURITES].reverse(), MANY])),
    () => { home.huge = !home.huge },
    () => { speaker.refuses = !speaker.refuses },
    () => {
      Object.assign(speaker, pick([{ visible: !speaker.visible }, { name: pick(NAMES) }]))
      home.reportTopology()
    },
    ...Array(6).fill(() => speaker.change({
      volume: Math.floor(random() * 101),
      mute: Math.round(random()),
      track: Math.floor(random() * 4),
      state: pick(['PLAYING', 'STOPPED', 'PAUSED_PLAYBACK', 'TRANSITIONING'])
    }))
  ])()
}

// Taps on something that can be changed, on the bridge or on one of the tiles.
async function tap () {
  const tiles = [...output.matchAll(/^(?!.*Homebridge v).* is running on port (\d+)/gm)].map(([, port]) => Number(port))
  const port = pick([PORT, ...tiles])
  const { accessories = [] } = await ask(port, 'GET', '/accessories')
  const all = accessories.flatMap(({ aid, services }) => services.flatMap(({ characteristics }) => characteristics
    // Apple Home never writes "false" to Identify (14), and Homebridge would wait for ever.
    .filter(({ perms, type }) => perms.includes('pw') && type !== '14').map((one) => ({ aid, ...one }))))
  for (let count = 0; count < 6 && all.length; count++) {
    const { aid, iid, format, minValue = 0, maxValue = 100, minStep = 1 } = pick(all)
    const steps = (Math.min(maxValue, 100) - minValue) / minStep
    const value = { bool: random() < 0.5, string: pick(TYPED) }[format] ?? minValue + Math.floor(random() * (steps + 1)) * minStep
    ask(port, 'PUT', '/characteristics', { characteristics: [{ aid, iid, value }] })
    await sleep(random() * 60)
  }
}

// Whether all rooms are there and answer.
async function calm (count) {
  const { accessories = [] } = await ask(PORT, 'GET', '/accessories')
  const ids = accessories.flatMap(({ aid, services }) => services.flatMap(({ characteristics }) => characteristics
    .filter(({ type }) => type === '25').map(({ iid }) => `${aid}.${iid}`)))
  const { characteristics = [{ status: 1 }] } = await ask(PORT, 'GET', `/characteristics?id=${ids}`)
  return accessories.length === count + 1 && characteristics.every(({ status }) => !status)
}

async function main () {
  const speakers = [...HOME, { ...HOME[1], name: 'Office' }, { ...HOME[3], name: 'Terrace' }]
  const home = await new Household(speakers.map((one, index) => ({ ...one, id: `RINCON_C43875${index}0000${index}01400` }))).start()
  home.speakers.forEach(spoil)
  fs.writeFileSync(join(storage, 'config.json'), JSON.stringify({
    bridge: { name: 'Stress', username: 'CC:22:3D:E3:CE:33', port: PORT, pin: PIN },
    platforms: [{
      platform: 'SonosAllInOne',
      hosts: home.speakers.map(({ port }) => `127.0.0.1:${port}`),
      subwoofer: true,
      surrounds: true,
      shuffle: true,
      repeat: true
    }]
  }))
  const homebridge = spawn(process.execPath, [program, '-I', '-D', '-U', storage, '-P', resolve(__dirname, '..'), '--strict-plugin-resolution'],
    { env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } })
  for (const stream of [homebridge.stdout, homebridge.stderr]) stream.on('data', (data) => { output += data })
  const running = () => homebridge.exitCode === null && homebridge.signalCode === null
  await sleep(2500)
  const end = Date.now() + seconds * 1000
  const again = async (job, pause) => { while (Date.now() < end && running()) await job().then(() => sleep(random() * pause)) }
  await Promise.all([again(tap, 100), again(tap, 100), again(() => happen(home), 250)])

  const survived = running()
  trouble = false
  home.huge = false
  for (const speaker of home.speakers) {
    Object.assign(speaker, { refuses: false, visible: true })
    if (!speaker.server.listening) await speaker.plugIn()
    if (speaker.serves) home.serve(speaker)
  }
  home.reportTopology()
  let waited = 0
  while (running() && waited < 120 && !await calm(home.speakers.length)) {
    await sleep(1000)
    waited++
  }
  if (running()) {
    homebridge.kill('SIGTERM')
    await new Promise((resolve) => homebridge.once('exit', resolve))
  }
  const complaints = output.split('\n')
    .filter((line) => /TypeError|ReferenceError|RangeError|AssertionError|Unhandled|illegal value|invalid '|slows down|MaxListeners|Failed to|collision|published already/.test(line))
  const fine = survived && waited < 120 && !complaints.length
  console.log(`Run ${number}: ${survived ? 'Homebridge went on' : 'HOMEBRIDGE HAS STOPPED'}, ` +
    `${waited < 120 ? `all rooms were back after ${waited} s` : 'NOT ALL ROOMS CAME BACK'}, ${complaints.length} complaints in the log`)
  for (const line of [...new Set(complaints)].slice(0, 20)) console.log(line)
  if (!survived) console.log(output.slice(-3000))
  await home.stop()
  fs.rmSync(storage, { recursive: true, force: true })
  process.exit(fine ? 0 : 1)
}

main()
