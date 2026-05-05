import { execSync } from 'child_process'

function findResumes(limit = 5) {
  try {
    const result = execSync(
      `find ~/Documents ~/Desktop ~/Downloads \\( -name "*.pdf" -o -name "*.docx" \\) 2>/dev/null | grep -i "resume\\|cv" | while read f; do echo "$(stat -f '%Sm %N' -t '%Y-%m-%d' "$f")"; done | sort -r | head -${limit}`,
      { shell: '/bin/zsh' }
    ).toString().trim()

    return result.split('\n').map(line => {
      const date = line.slice(0, 10)
      const path = line.slice(11)
      const name = path.split('/').pop()
      return { date, path, name }
    }).filter(r => r.path)
  } catch (err) {
    console.error('findResumes failed:', err.message)
    return []
  }
}

export { findResumes }