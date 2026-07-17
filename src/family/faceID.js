// Junior's face memory — JS wrapper over the local Vision-framework helper (bin/face_id).
// 100% on-device: feature prints live in ~/.junior/faces/index.json, nothing leaves the Mac.
//
// Enroll from chat/app: user drops a photo and says who it is → enrollFace('dad', path).
// Identify: any camera frame / screenshot → who's in it. Unknown stays "unknown" — the
// matcher never guesses a family member (conservative threshold in face_id.swift).

import { execFileSync } from 'child_process'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import { homedir } from 'os'

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../bin/face_id')
const FACTS = path.join(homedir(), '.junior', 'memory', 'facts', 'relationships.json')

function run(args) {
  return JSON.parse(execFileSync(BIN, args, { encoding: 'utf8', timeout: 30000 }))
}

export function enrollFace(personKey, imagePath) {
  const r = run(['enroll', personKey, imagePath])
  // reflect on the family entry so "does Junior know X by face" is answerable
  try {
    const rels = JSON.parse(fs.readFileSync(FACTS, 'utf8'))
    if (rels[personKey]) {
      rels[personKey].face_enrolled = true
      rels[personKey].face_samples = r.samples
      fs.writeFileSync(FACTS, JSON.stringify(rels, null, 2))
    }
  } catch {}
  return r
}

// → [{ person, distance, box }] — person is 'unknown' below match confidence
export function identifyFaces(imagePath) {
  return run(['identify', imagePath]).faces
}

export function listEnrolledFaces() {
  return run(['list'])
}

// Drop-folder enrollment: AirDrop/save photos into ~/.junior/faces/enroll/<person>/ and this
// enrolls every image, then moves it to enrolled/ so re-runs are idempotent. <person> should be
// a family key ("harmander_bhaji", "bebe_ji") — the family entry gets face_enrolled=true.
// (The Mac's Photos library has named People but no local face assets — thin iCloud sync —
// so the user's own photo drops are the enrollment source until originals sync.)
export function enrollFromDropFolder() {
  const base = path.join(homedir(), '.junior', 'faces', 'enroll')
  const done = path.join(homedir(), '.junior', 'faces', 'enrolled')
  const results = []
  if (!fs.existsSync(base)) { fs.mkdirSync(base, { recursive: true }); return results }
  for (const person of fs.readdirSync(base)) {
    const dir = path.join(base, person)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(jpe?g|png|heic|tiff?)$/i.test(f)) continue
      const src = path.join(dir, f)
      try {
        const r = enrollFace(person, src)
        fs.mkdirSync(path.join(done, person), { recursive: true })
        fs.renameSync(src, path.join(done, person, f))
        results.push({ person, file: f, ok: true, samples: r.samples })
      } catch (e) {
        results.push({ person, file: f, ok: false, error: e.message.split('\n')[0] })
      }
    }
  }
  return results
}
