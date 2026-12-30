'use strict'
// Helpers for the XML that Sonos speaks and for the names that Apple Home accepts.

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }

const decode = (text) => text.replace(/&(?:#(\d+)|#x([\da-f]+)|(lt|gt|quot|apos|amp));/gi, (_, dec, hex, name) => {
  if (name) return ENTITIES[name.toLowerCase()]
  const code = dec ? Number(dec) : parseInt(hex, 16)
  return code <= 0x10ffff ? String.fromCodePoint(code) : ''
})

const encode = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

// The text inside the first <name> element, or an empty string.
const tag = (xml, name) => decode((new RegExp(`<${name}(?: [^>]*)?>([^]*?)</${name}>`).exec(xml) || [])[1] || '')

// The attributes of one opening tag as an object.
const attributes = (text) =>
  Object.fromEntries([...text.matchAll(/([\w:.-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decode(value)]))

// Apple Home takes letters, digits and common punctuation, with a letter or a digit at both ends.
function clean (text, length = 60) {
  const allowed = text.normalize('NFC').replace(/[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]/gu, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(allowed).slice(0, length).join('')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    // The cut above can leave one half of a pair of brackets.
    .replace(/\(([^()]*)$/, '$1')
    .replace(/^([^()]*)\)/, '$1')
}

// The name of a room and what it is about, such as "Kitchen Volume". When that is too long, only the room is cut.
const nameFor = (room, word) => clean(`${Array.from(room).slice(0, 59 - word.length).join('')} ${word}`)

// Cuts a name to a number of bytes. A letter with an accent takes two of them, a Japanese one three.
function fit (text, bytes) {
  let left = bytes
  return clean(Array.from(text).filter((char) => (left -= Buffer.byteLength(char)) >= 0).join(''))
}

module.exports = { attributes, clean, decode, encode, fit, nameFor, tag }
