import { execSync } from 'child_process'

export function pingCheck(host = '8.8.8.8') {
  try {
    execSync(`ping -c 1 -W 1 ${host}`, { encoding: 'utf8', timeout: 3000, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}
