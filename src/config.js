import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const CONFIG_PATH = path.join(__dirname, '..', 'config.json')

function getConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'))
}

function setConfig(updates) {
  const current = getConfig()
  const updated = { ...current, ...updates }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(updated, null, 2))
}

export { getConfig, setConfig }