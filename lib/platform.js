'use strict'
// Connects the Sonos rooms with Homebridge.

const fs = require('node:fs')
const { join } = require('node:path')
const { Controls } = require('./controls')
const labels = require('./labels')
const { Sonos } = require('./sonos')
const { Tile } = require('./tile')

const PLUGIN = 'homebridge-sonos-all-in-one'
const PLATFORM = 'SonosAllInOne'

// The settings of the person, with safe values for everything that is missing or wrong.
function readSettings (config) {
  const list = (value) => (Array.isArray(value) ? value : [])
    .filter((one) => typeof one === 'string' && one.trim()).map((one) => one.trim())
  const { language, volume, port } = config
  return {
    words: { ...labels.en, ...(Object.hasOwn(labels, language) && labels[language]) },
    tile: config.tile !== false,
    songs: config.songTitles !== false,
    volume: ['fan', 'light', 'off'].includes(volume) ? volume : 'fan',
    mute: config.mute !== false,
    night: config.nightSound !== false,
    speech: config.speechEnhancement !== false,
    along: config.playAlong !== false,
    sub: config.subwoofer === true,
    surround: config.surrounds === true,
    shuffle: config.shuffle === true,
    repeat: config.repeat === true,
    zpTile: config.keepZpTile === true,
    skip: new Set(list(config.skipRooms).map((name) => name.toLowerCase())),
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0,
    hosts: list(config.hosts).map((text) => /^(?:https?:\/\/)?([\w.-]+)(?::(\d+))?/.exec(text)).filter(Boolean)
      .map(([, host, port = 1400]) => ({ host, port: Number(port) }))
  }
}

class SonosPlatform {
  constructor (log, config, api) {
    Object.assign(this, { log, api, plugin: PLUGIN, name: PLATFORM, cached: new Map(), controls: new Map(), tiles: new Map() })
    if (!config) return
    this.settings = readSettings(config)
    this.file = join(api.user.storagePath(), 'sonos-all-in-one.json')
    api.on('didFinishLaunching', () => this.start().catch((error) => log.error(error.stack)))
    api.on('shutdown', () => this.stop())
  }

  // Homebridge gives us the accessories from the last time.
  configureAccessory (accessory) { this.cached.set(accessory.UUID, accessory) }

  async start () {
    const { log, settings: { hosts, port, shuffle, repeat } } = this
    this.data = this.load()
    this.sonos = new Sonos(log, { hosts, port, modes: shuffle || repeat })
    this.sonos.on('room', (room) => this.welcome(room))
    this.sonos.on('gone', (room) => this.goodbye(room))
    this.sonos.on('change', (room) => this.publish(room))
    this.sonos.on('favourites', ({ rooms }) => {
      for (const { id } of rooms) if (this.tiles.has(id)) this.tiles.get(id).publishFavourites()
    })
    await this.sonos.start(Object.values(this.data))
  }

  stop () {
    if (this.sonos) this.sonos.stop()
    if (this.saving) this.write()
  }

  // A room is ready, or it has got another name, address or ability.
  welcome (room) {
    if (this.settings.skip.has(room.name.trim().toLowerCase())) return this.goodbye(room)
    const saved = this.data[room.id] = { ...this.data[room.id], ...room.save() }
    this.save()
    if (this.controls.has(room.id)) return this.controls.get(room.id).build()
    this.log.info(`${room.name}: ${room.model || 'Sonos'} at ${room.host}`)
    const controls = new Controls(this, room)
    controls.build()
    this.controls.set(room.id, controls)
    // Homebridge does not take a tile back. The one of a room that was gone for a while is still there and goes on.
    const tile = this.tiles.get(room.id)
    saved.tile = tile ? tile.saved : saved.tile || {}
    if (this.settings.tile && !tile) this.tiles.set(room.id, new Tile(this, room, saved.tile))
  }

  goodbye (room) {
    const controls = this.controls.get(room.id) || new Controls(this, room)
    controls.remove()
    this.controls.delete(room.id)
    delete this.data[room.id]
    this.save()
  }

  publish (room) {
    for (const shown of [this.controls, this.tiles]) if (shown.has(room.id)) shown.get(room.id).publish()
  }

  describe (accessory, room) {
    const { Service, Characteristic: C } = this.api.hap
    const [firmware] = /^\d+(\.\d+){1,2}/.exec(room.software) || ['1.0']
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Manufacturer, 'Sonos')
      .setCharacteristic(C.Model, room.model || 'Sonos')
      .setCharacteristic(C.SerialNumber, room.id)
      .setCharacteristic(C.FirmwareRevision, firmware)
  }

  // Apple Home shows "No Response" for this.
  failure () {
    const { HapStatusError, HAPStatus } = this.api.hap
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  // Apple Home waits for a command, but not longer than this. After three seconds Homebridge would complain.
  soon (job) { return Promise.race([job, new Promise((resolve) => setTimeout(resolve, 2500).unref())]) }

  complain (room, error) { this.log.warn(`${room.name}: ${error.message}`) }

  // The rooms and the names of their inputs are kept for the next start, when a speaker may be off or asleep.
  load () {
    try {
      const { rooms } = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      return Object.fromEntries(Object.entries(rooms).filter(([, { id, host, port, name, features }]) =>
        id && host && port && name && Array.isArray(features)))
    } catch (error) {
      if (error.code !== 'ENOENT') this.log.warn(`${this.file}: ${error.message}`)
      return {}
    }
  }

  save () {
    clearTimeout(this.saving)
    this.saving = setTimeout(() => this.write(), 500)
  }

  write () {
    clearTimeout(this.saving)
    this.saving = null
    try {
      fs.writeFileSync(`${this.file}.new`, JSON.stringify({ rooms: this.data }, null, 2))
      fs.renameSync(`${this.file}.new`, this.file)
    } catch (error) {
      this.log.warn(`${this.file}: ${error.message}`)
    }
  }
}

module.exports = { PLATFORM, PLUGIN, SonosPlatform, readSettings }
