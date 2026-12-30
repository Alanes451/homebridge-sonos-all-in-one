'use strict'
// The Sonos side alone, against the pretend household.
const assert = require('node:assert/strict')
const { after, before, test } = require('node:test')
const { Sonos } = require('../lib/sonos')
const upnp = require('../lib/upnp')
const { HOME, Household } = require('./mock')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const lines = []
const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((level) => [level, (text) => lines.push(`${level}: ${text}`)]))

// Waits until a condition is true, at most a few seconds.
async function until (condition, what, limit = 6000) {
  const end = Date.now() + limit
  while (!condition()) {
    if (Date.now() > end) assert.fail(`${what}\n${lines.slice(-15).join('\n')}`)
    await sleep(20)
  }
}

let home, sonos
const room = (name) => [...sonos.rooms.values()].find((one) => one.name === name)
const ready = []

before(async () => {
  home = await new Household(HOME).start()
  sonos = new Sonos(log, { hosts: [{ host: '127.0.0.1', port: home.speakers[1].port }], modes: true })
  sonos.on('room', ({ name }) => ready.push(name))
  await sonos.start()
  await until(() => sonos.rooms.size === 4 && [...sonos.rooms.values()].every((one) => one.live && one.sound), 'all rooms are live')
})
after(async () => {
  sonos.stop()
  await sleep(100)
  await home.stop()
})

test('one address is enough to find all rooms and what they can do', () => {
  assert.deepEqual([...new Set(ready)].sort(), ['Bedroom', 'Garden & Pool', 'Kitchen', 'Living Room'])
  const features = (name) => [...room(name).features].filter((one) => one !== 'group').sort()
  assert.deepEqual(features('Living Room'), ['level', 'night', 'speech', 'sub', 'surround', 'tv'])
  assert.deepEqual(features('Kitchen'), ['lineIn'])
  assert.deepEqual(features('Bedroom'), ['night', 'speech', 'tv'])
  assert.deepEqual(features('Garden & Pool'), ['battery', 'lineIn'])
  assert.equal(room('Living Room').model, 'Arc Ultra')
  assert.deepEqual(room('Garden & Pool').battery, { level: 85, charging: false })
})

test('speech enhancement: levels on the Ultra soundbars, on and off on the others', async () => {
  const living = home.find('Living Room')
  assert.deepEqual([room('Living Room').sound.speech, room('Living Room').sound.level], [0, 2])
  await room('Living Room').set({ level: 4, speech: 1 })
  assert.deepEqual([living.eq.SpeechEnhanceEnabled, living.eq.DialogLevel], [1, 4])
  await room('Living Room').set({ speech: 0 })
  assert.deepEqual([living.eq.SpeechEnhanceEnabled, living.eq.DialogLevel], [0, 4])
  await room('Bedroom').set({ speech: 1, night: 1 })
  assert.deepEqual(home.find('Bedroom').eq, { NightMode: 1, DialogLevel: 1 })
})

test('changes in the Sonos app arrive by themselves', async () => {
  home.find('Kitchen').change({ volume: 33, mute: 1 })
  await until(() => room('Kitchen').sound.volume === 33 && room('Kitchen').sound.mute === 1, 'volume and mute')
  home.find('Living Room').change({ NightMode: 1 })
  await until(() => room('Living Room').sound.night === 1, 'night sound')
  home.find('Kitchen').change({ state: 'PLAYING', track: 3, mute: 0 })
  await until(() => room('Kitchen').media.song === 'Čerešne - Hana Hegerová' && room('Kitchen').active, 'the song')
})

test('playing, skipping and the end of the list', async () => {
  const kitchen = room('Kitchen')
  await assert.rejects(kitchen.skip(true), /no other track/)
  await kitchen.skip(false)
  assert.equal(kitchen.media.song, 'Oheň - IMT Smile, Ivan Tásler')
  await kitchen.power(false)
  assert.equal(kitchen.active, false)
  await kitchen.power(false) // Again does no harm.
  await kitchen.power(true)
  assert.equal(kitchen.active, true)
  home.find('Kitchen').change({ track: 0 })
  await until(() => kitchen.media.song === 'Amerika - Lucie', 'the first song')
  home.find('Kitchen').log = []
  await kitchen.skip(false)
  assert.deepEqual(home.find('Kitchen').log, ['Seek'])
})

test('shuffle and repeat', async () => {
  const kitchen = room('Kitchen')
  await kitchen.setMode({ shuffle: 1 })
  assert.equal(home.find('Kitchen').mode, 'SHUFFLE_NOREPEAT')
  await kitchen.setMode({ repeat: 1 })
  assert.equal(home.find('Kitchen').mode, 'SHUFFLE')
  await kitchen.setMode({ shuffle: 0 })
  assert.equal(home.find('Kitchen').mode, 'REPEAT_ALL')
  home.find('Kitchen').change({ mode: 'REPEAT_ONE' })
  await until(() => kitchen.media.repeat === 2, 'repeat one')
  await kitchen.setMode({ repeat: 0 })
  assert.equal(home.find('Kitchen').mode, 'NORMAL')
})

test('only the newest volume is sent while a slider moves', async () => {
  const kitchen = home.find('Kitchen')
  kitchen.log = []
  await Promise.all([10, 12, 15, 21, 28, 35].map((value) => room('Kitchen').setVolume(value)))
  assert.equal(kitchen.volume, 35)
  assert.ok(kitchen.log.length <= 2, String(kitchen.log))
  await room('Kitchen').changeVolume(-2)
  assert.equal(room('Kitchen').sound.volume, 33)
})

test('TV sound: off is mute, and music can come back', async () => {
  const living = room('Living Room')
  await living.playTv()
  assert.equal(living.media.source, 'tv')
  assert.equal(living.active, true)
  await living.power(false)
  assert.deepEqual([living.active, home.find('Living Room').mute, home.find('Living Room').state], [false, 1, 'PLAYING'])
  await living.power(true)
  assert.equal(living.active, true)
  await living.playMusic()
  assert.deepEqual([living.media.source, living.active], ['music', true])
})

test('favourites: radio plays as it is, a playlist goes into the queue', async () => {
  const kitchen = room('Kitchen')
  await until(() => kitchen.household.favourites.length === 2, 'the favourites')
  const [radio, playlist] = kitchen.household.favourites
  assert.deepEqual([radio.name, playlist.name], ['Rádio_FM', 'Môj playlist'])
  await kitchen.playFavourite(radio)
  assert.equal(home.find('Kitchen').uri, 'x-sonosapi-stream:s1?sid=254&flags=32')
  assert.match(home.find('Kitchen').meta, /<dc:title>Rádio_FM<\/dc:title>/)
  assert.equal(kitchen.media.song, 'Rádio_FM')
  await kitchen.playFavourite(playlist)
  assert.match(home.find('Kitchen').added.uri, /^x-rincon-cpcontainer:1006206cspotify%3aplaylist\?sid=9&flags=8300$/)
  assert.equal(home.find('Kitchen').uri, `x-rincon-queue:${kitchen.id}#0`)
  assert.equal(kitchen.media.song, 'Amerika - Lucie')
  home.setFavourites(home.list.slice(0, 2))
  await until(() => kitchen.household.favourites.length === 1, 'a favourite is gone')
})

test('favourites: songs go into the queue, what is live plays as it is', async () => {
  const kitchen = room('Kitchen')
  const speaker = home.find('Kitchen')
  const queued = async (uri, kind = 'musicTrack') => {
    speaker.log = []
    await kitchen.playFavourite({ uri, meta: `<upnp:class>object.item.audioItem.${kind}</upnp:class>` })
    return speaker.log.includes('AddURIToQueue')
  }
  assert.equal(await queued('x-sonos-spotify:spotify%3atrack%3a1?sid=9'), true)
  assert.equal(await queued('x-sonosapi-hls-static:catalog%2ftracks%2f1?sid=201'), true)
  assert.equal(await queued('x-sonosapi-hls:live?sid=333'), false)
  assert.equal(await queued('x-sonosapi-radio:station?sid=236'), false)
  assert.equal(await queued('hls-radio://http://example.com/live.m3u8'), false)
  assert.equal(await queued('x-sonos-http:show.mp4?sid=1', 'audioBroadcast.#programme'), false)
  assert.equal(await queued('x-sonos-http:book.mp4?sid=239', 'audioBook'), false)
  assert.equal(await queued('x-rincon-cpcontainer:1006206cspotify%3aplaylist?sid=9'), true)
})

test('groups: play along, control together, leave', async () => {
  const [living, kitchen, bedroom] = ['Living Room', 'Kitchen', 'Bedroom'].map(room)
  await living.power(false)
  await kitchen.power(false)
  await assert.rejects(bedroom.join(), /no other room is playing/)
  await kitchen.power(true)
  await bedroom.join()
  assert.equal(bedroom.leader, kitchen)
  assert.deepEqual([bedroom.group.length, bedroom.active, bedroom.leader.media.song], [2, true, 'Amerika - Lucie'])
  await bedroom.skip(true)
  assert.equal(home.find('Kitchen').track, 1)
  assert.equal(kitchen.media.song, 'Tom & Jerry live x - Peha')
  await bedroom.setVolume(5)
  assert.notEqual(home.find('Kitchen').volume, 5)
  await bedroom.power(false)
  assert.equal(home.find('Kitchen').state, 'PAUSED_PLAYBACK')
  await kitchen.power(true)
  // The leader leaves: the music goes on in the other room.
  await kitchen.leave()
  assert.deepEqual([bedroom.isLeader, kitchen.isLeader, bedroom.group.length], [true, true, 1])
  await until(() => bedroom.active && !kitchen.active, 'the music plays on in the bedroom')
  // Grouped in the Sonos app, only the report tells us.
  home.move(home.find('Garden & Pool'), bedroom.id)
  await until(() => room('Garden & Pool').leader === bedroom && room('Garden & Pool').active, 'a group made in the Sonos app')
  await room('Garden & Pool').playTv().catch(() => {})
  await room('Garden & Pool').leave()
})

test('a speaker goes away and comes back at another address', async () => {
  const kitchen = room('Kitchen')
  const speaker = home.find('Kitchen')
  const { port } = speaker
  await speaker.unplug()
  await assert.rejects(kitchen.setVolume(20))
  assert.equal(kitchen.online, false)
  assert.ok(lines.some((line) => /info: Kitchen: the speaker does not answer/.test(line)))
  speaker.port = 0
  await speaker.plugIn()
  assert.notEqual(speaker.port, port)
  home.reportTopology()
  await until(() => kitchen.port === speaker.port, 'the new address')
  kitchen.look()
  await until(() => kitchen.online && kitchen.live, 'the speaker is back')
  await kitchen.setVolume(20)
  assert.equal(speaker.volume, 20)
})

test('lost reports are noticed and ordered again', async () => {
  const kitchen = room('Kitchen')
  const speaker = home.find('Kitchen')
  await kitchen.look()
  await until(() => kitchen.live, 'reports')
  await sleep(500)
  speaker.subscriptions = [] // Like a restart of the speaker.
  speaker.change({ volume: 44 })
  await sleep(400)
  assert.equal(kitchen.sound.volume, 20)
  await kitchen.look()
  assert.equal(kitchen.sound.volume, 44)
  await until(() => kitchen.live && speaker.subscriptions.length >= 2, 'new reports')
  speaker.change({ volume: 45 })
  await until(() => kitchen.sound.volume === 45, 'a change arrives again')
})

test('a room that becomes part of another one is given back', async () => {
  const gone = []
  sonos.once('gone', ({ name }) => gone.push(name))
  home.find('Garden & Pool').visible = false
  home.reportTopology()
  await until(() => gone.length === 1, 'gone')
  assert.deepEqual([gone, sonos.rooms.size], [['Garden & Pool'], 3])
  home.find('Garden & Pool').visible = true
  home.reportTopology()
  await until(() => room('Garden & Pool') && room('Garden & Pool').ready, 'and back')
})

test('a portable speaker that is a surround speaker for a while stays, but is left alone', async () => {
  const garden = room('Garden & Pool')
  const speaker = home.find('Garden & Pool')
  await until(() => garden.live && garden.sound, 'reports')
  const gone = []
  const note = ({ name }) => gone.push(name)
  sonos.on('gone', note)
  home.serve(speaker, home.find('Living Room'))
  await until(() => !garden.online, 'it is a surround speaker')
  await until(() => !speaker.subscriptions.length, 'no reports any more')
  speaker.log = []
  await assert.rejects(garden.setVolume(77), /part of another room/)
  await assert.rejects(garden.power(true), /part of another room/)
  speaker.change({ volume: 12 })
  garden.glance()
  await sleep(500)
  assert.deepEqual([garden.online, garden.sound.volume === 12, speaker.log], [false, false, []])
  home.serve(speaker)
  await until(() => garden.online && garden.live && garden.sound.volume === 12, 'a room of its own again')
  assert.equal(room('Garden & Pool'), garden)
  await garden.setVolume(13)
  assert.equal(speaker.volume, 13)
  assert.deepEqual(gone, [])
  sonos.off('gone', note)
})

test('UPnP turned off in the Sonos app is explained', async () => {
  const speaker = home.find('Bedroom')
  speaker.refuses = true
  await assert.rejects(room('Bedroom').set({ night: 0 }), /turn on UPnP in the Sonos app/)
  assert.equal(room('Bedroom').online, true)
  speaker.refuses = false
})

test('nothing threw an error that was not expected', () => {
  assert.deepEqual(lines.filter((line) => /TypeError|ReferenceError|undefined|\[object/.test(line)), [])
})

test('speakers are found in the network', async (t) => {
  const port = 19000 + Math.floor(Math.random() * 1000)
  await home.announce(port)
  const own = Object.values(require('node:os').networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)
  if (!own) return t.skip('this computer has no network')
  assert.deepEqual(await upnp.search(700, { host: own.address, port }), [{ host: '127.0.0.1', port: home.speakers[0].port }])
  assert.equal(await upnp.ownAddress({ host: own.address, port }), own.address)
  await assert.rejects(upnp.ownAddress({ host: 'no-such-speaker.invalid', port }))
})

test('a room that cannot be shown does not stop the others, or even Homebridge', async (t) => {
  const other = new Sonos(log, { hosts: [{ host: '127.0.0.1', port: home.speakers[0].port }] })
  t.after(() => other.stop())
  const shown = []
  other.on('room', ({ name }) => {
    if (name !== 'Kitchen') return shown.push(name)
    throw new Error('Cannot Bridge more than 149 Accessories')
  })
  await other.start()
  await until(() => shown.length === 3, 'three rooms')
  home.reportTopology()
  await sleep(300)
  assert.ok(lines.some((line) => /^error: .*Cannot Bridge more than 149 Accessories/.test(line)))
})

test('a very large system, which cannot list its rooms, still shows up', async () => {
  const large = await new Household([...HOME, ...HOME].map((one, index) => ({ ...one, name: `Room ${index + 1}` }))).start()
  large.huge = true
  const other = new Sonos(log, { hosts: [{ host: '127.0.0.1', port: large.speakers[3].port }] })
  const found = new Set()
  other.on('room', ({ name }) => found.add(name))
  await other.start()
  await until(() => found.size === 8, 'eight rooms')
  other.stop()
  await sleep(100)
  await large.stop()
})
