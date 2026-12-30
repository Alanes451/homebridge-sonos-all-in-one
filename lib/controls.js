'use strict'
// One accessory for each room with its controls: volume, mute, night sound, speech enhancement and more.

const { setTimeout: sleep } = require('node:timers/promises')
const { nameFor } = require('./text')

class Controls {
  constructor (platform, room) {
    const { api, settings } = platform
    const { hap, platformAccessory: PlatformAccessory } = api
    Object.assign(this, { platform, room, settings, hap, C: hap.Characteristic, shown: [] })
    // This word is part of the identity in Apple Home. With another one, people would lose their rooms and automations.
    const uuid = hap.uuid.generate(`SonosSound:${room.id}`)
    this.accessory = platform.cached.get(uuid)
    this.known = Boolean(this.accessory)
    this.accessory ||= new PlatformAccessory(nameFor(room.name, settings.words.sound), uuid)
    this.accessory.context.id = room.id
  }

  // What this room gets, by the settings and by what the speaker can do.
  list () {
    const { room, settings, hap: { Service }, C } = this
    const has = (key) => settings[key] && room.has(key)
    const onOff = (key) => ({
      type: Service.Switch,
      on: [() => room.sound[key] > 0, (on) => room.set({ [key]: Number(on) })]
    })
    const light = settings.volume === 'light'
    const list = {}
    if (settings.volume !== 'off') {
      list.volume = {
        type: light ? Service.Lightbulb : Service.Fan,
        on: [() => this.on, (on) => this.power(on)],
        level: [light ? C.Brightness : C.RotationSpeed, () => room.sound.volume,
          (value) => value > 0 ? room.setVolume(value) : this.power(false)]
      }
    }
    if (settings.mute) list.mute = onOff('mute')
    if (has('night')) list.night = onOff('night')
    if (has('speech')) {
      list.speech = onOff('speech')
      if (room.has('level')) {
        // Low, medium, high and max are 25, 50, 75 and 100 %.
        Object.assign(list.speech, {
          type: Service.Fan,
          step: 25,
          level: [C.RotationSpeed, () => Math.min(4, Math.max(1, room.sound.level)) * 25,
            (value) => room.set(value < 13 ? { speech: 0 } : { level: Math.round(value / 25), speech: 1 })]
        })
      }
    }
    if (has('sub')) list.sub = onOff('sub')
    if (has('surround')) list.surround = onOff('surround')
    if (settings.along && room.has('group')) {
      list.along = { type: Service.Switch, on: [() => room.group.length > 1, (on) => on ? room.join() : room.leave()] }
    }
    for (const key of ['shuffle', 'repeat']) {
      if (!settings[key]) continue
      list[key] = { type: Service.Switch, on: [() => room.leader.media[key] > 0, (on) => room.setMode({ [key]: Number(on) })] }
    }
    if (room.has('battery')) list.battery = { type: Service.Battery }
    return list
  }

  // Can run again when the speaker has got new abilities or the person has changed the settings.
  build () {
    const { accessory, platform, room, C, hap: { Service } } = this
    const list = this.list()
    this.shown = []
    for (const service of [...accessory.services]) {
      if (service.subtype && !(list[service.subtype] && list[service.subtype].type.UUID === service.UUID)) accessory.removeService(service)
    }
    if (!Object.keys(list).length) {
      if (this.known) platform.api.unregisterPlatformAccessories(platform.plugin, platform.name, [accessory])
      this.known = false
      return
    }
    platform.describe(accessory, room)
    for (const [key, { type, on, level, step }] of Object.entries(list)) {
      const service = this.service(type, key)
      if (key === 'battery') {
        this.show(service, C.BatteryLevel, () => room.battery && room.battery.level)
        this.show(service, C.StatusLowBattery, () => room.battery && Number(room.battery.level <= 20))
        this.show(service, C.ChargingState, () => room.battery && Number(room.battery.charging))
        continue
      }
      this.show(service, C.On, on[0], on[1])
      if (level) {
        const [characteristic, read, write] = level
        if (step) service.getCharacteristic(characteristic).setProps({ minStep: step })
        this.show(service, characteristic, read, write)
      }
    }
    const first = accessory.getServiceById(list.volume ? list.volume.type : Service.Switch, list.volume ? 'volume' : 'mute')
    if (first) first.setPrimaryService(true)
    if (this.known) platform.api.updatePlatformAccessories([accessory])
    else platform.api.registerPlatformAccessories(platform.plugin, platform.name, [accessory])
    this.known = true
    this.publish()
  }

  service (type, key) {
    const { accessory, room, settings, C } = this
    let service = accessory.getServiceById(type, key)
    if (!service) {
      const name = nameFor(room.name, settings.words[key])
      service = accessory.addService(type, name, key)
      service.addOptionalCharacteristic(C.ConfiguredName)
      service.setCharacteristic(C.ConfiguredName, name)
    }
    return service
  }

  show (service, type, read, write) {
    const { platform, room } = this
    const characteristic = service.getCharacteristic(type)
    characteristic.onGet(() => {
      room.glance()
      const value = room.online && room.sound ? read() : undefined
      if (value === undefined || value === null || Number.isNaN(value)) throw platform.failure()
      return value
    })
    if (write) {
      characteristic.onSet(async (value) => {
        let accepted = false
        const job = Promise.resolve(write(value)).catch((error) => {
          platform.complain(room, error)
          // This was not possible, so the switch goes back.
          if (accepted || room.online) setTimeout(() => this.publish(true), 300)
        })
        await platform.soon(job)
        if (!room.online) throw platform.failure()
        accepted = true
      })
    }
    this.shown.push({ characteristic, read })
  }

  // Until the music has started or stopped, Apple Home is told what it has asked for. Else the switch would go back and forth.
  get on () { return this.wish ? this.wish.on : this.room.active }

  // Apple Home sends "on" with each move of the slider. Only a real change may start or pause the music.
  power (on) {
    const { platform, room } = this
    // Nobody knows whether the speaker is there again, so Apple Home waits for this one.
    if (!room.online) return room.power(on)
    if (on === this.on) return
    const wish = this.wish = { on }
    // A scene can set the volume at the same moment. That comes first, so nothing starts too loud.
    const job = on ? sleep(100).then(() => this.wish === wish && room.power(on)) : room.power(on)
    // Apple Home does not wait for the music, it gets the new state when it plays.
    job.catch((error) => platform.complain(room, error)).then(() => {
      if (this.wish === wish) this.wish = null
      this.publish(true)
    })
  }

  // For a speaker that is not there Apple Home finds "No Response" by itself. Only when it believes that a command has
  // worked, it has to be told what is still true (`always`).
  publish (always = false) {
    if (!this.room.sound || !(this.room.online || always)) return
    for (const { characteristic, read } of this.shown) {
      const value = read()
      if (value !== undefined && value !== null && !Number.isNaN(value)) characteristic.updateValue(value)
    }
  }

  remove () {
    const { platform, accessory } = this
    if (this.known) platform.api.unregisterPlatformAccessories(platform.plugin, platform.name, [accessory])
    this.known = false
    this.shown = []
    this.wish = null
  }
}

module.exports = { Controls }
