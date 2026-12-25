'use strict'

const { PLATFORM, PLUGIN, SonosPlatform } = require('./lib/platform')

module.exports = (api) => api.registerPlatform(PLUGIN, PLATFORM, SonosPlatform)
