#!/usr/bin/env node
// Migrate an existing ~/.sessionbus directory to ~/.rakko-memo.
//
// The rename is not cosmetic: this directory holds the archive, the wiki, the
// compression cache, the brief cache and the transfer ledger. Moving it wrongly
// means losing the only complete copies of past sessions, so the rules here are
// about safety rather than speed.
//
//   one-way        ~/.sessionbus is moved, never copied, so there is no second
//                  copy to drift out of sync afterwards.
//   refuses to merge  if ~/.rakko-memo already exists and is non-empty, it stops.
//                  Silently merging two archives would interleave two histories
//                  with no way afterwards to tell which was which.
//   verify first   the copy is checked against the source before the original is
//                  removed, so a partial move cannot destroy the archive.
//   never deletes on doubt  any mismatch leaves both directories in place and
//                  reports what differed.
//
// Usage:
//   node scripts/migrate-to-rakko-memo.js --dry-run
//   node scripts/migrate-to-rakko-memo.js

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

const OLD = path.join(os.homedir(), '.sessionbus')
const NEW = path.join(os.homedir(), '.rakko-memo')

const dryRun = process.argv.includes('--dry-run')

function exists(p) {
  try {
    fs.statSync(p)
    return true
  } catch {
    return false
  }
}

/** Every file under a directory, with size and a content hash. */
function inventory(root) {
  const out = []
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(full, rel)
      else if (entry.isFile()) {
        const buf = fs.readFileSync(full)
        out.push({ rel, size: buf.length, sha: createHash('sha256').update(buf).digest('hex') })
      }
    }
  }
  walk(root, '')
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

function main() {
  console.log(`from  ${OLD}`)
  console.log(`to    ${NEW}`)
  console.log('')

  if (!exists(OLD)) {
    console.log('源目录不存在，无需迁移。')
    return 0
  }
  if (exists(NEW)) {
    const existing = fs.readdirSync(NEW)
    if (existing.length > 0) {
      console.error('目标目录已存在且非空：')
      console.error(`  ${NEW}`)
      console.error('')
      console.error('拒绝合并。两个归档混在一起后，无法再分辨哪段历史来自哪个目录。')
      console.error('请先手动确认并移走其中一个，再重新运行。')
      return 1
    }
    console.log('目标目录已存在但为空，可继续。')
  }

  const files = inventory(OLD)
  const bytes = files.reduce((sum, f) => sum + f.size, 0)
  console.log(`待迁移 ${files.length} 个文件，${(bytes / 1024 / 1024).toFixed(2)} MB`)
  for (const f of files.slice(0, 5)) console.log(`  ${f.rel}`)
  if (files.length > 5) console.log(`  … 其余 ${files.length - 5} 个`)

  if (dryRun) {
    console.log('')
    console.log('--dry-run：未做任何改动。')
    return 0
  }

  console.log('')
  console.log('1/3 复制…')
  fs.mkdirSync(NEW, { recursive: true })
  for (const f of files) {
    const dst = path.join(NEW, f.rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(path.join(OLD, f.rel), dst)
  }

  // Verify before removing anything. A copy that silently lost a file would take
  // the only complete record of a session with it.
  console.log('2/3 校验…')
  const copied = inventory(NEW)
  const byRel = new Map(copied.map((f) => [f.rel, f]))
  const problems = []
  for (const f of files) {
    const got = byRel.get(f.rel)
    if (!got) problems.push(`缺失 ${f.rel}`)
    else if (got.size !== f.size || got.sha !== f.sha) problems.push(`内容不符 ${f.rel}`)
  }
  if (problems.length > 0) {
    console.error('')
    console.error('校验失败，保留两个目录以便人工处理：')
    for (const p of problems.slice(0, 10)) console.error(`  ${p}`)
    return 1
  }
  console.log(`     ${files.length} 个文件全部一致`)

  console.log('3/4 按需更新 MCP 配置…')
  const mcpResult = updateMcpConfigs()

  console.log('4/4 移除旧目录…')
  fs.rmSync(OLD, { recursive: true, force: true })

  console.log('')
  console.log('完成。')
  console.log('')
  if (mcpResult.updated.length > 0) {
    console.log('已更新的 MCP 配置：')
    for (const f of mcpResult.updated) console.log(`  ${f}`)
    console.log('  重启对应 Agent 后工具名会从 mcp__sessionbus__* 变为 mcp__rakko-memo__*')
  } else {
    console.log('未发现需要更新的 MCP 配置。')
  }
  for (const f of mcpResult.skipped) console.log(`  跳过（无法解析）：${f}`)
  console.log('')
  console.log('环境变量 SESSIONBUS_* 仍被识别，无需改动。')
  return 0
}

/**
 * Rename the MCP server entry in the configs that already refer to it.
 *
 * The server name prefixes every tool, so leaving it stale means an agent that
 * was working suddenly has no relay tools - with no error to say why. Only the
 * key is renamed: the command and args still point at the same script.
 *
 * A config that cannot be parsed is left alone and reported, rather than
 * rewritten from a guess.
 */
function updateMcpConfigs() {
  const home = os.homedir()
  const candidates = [
    path.join(home, '.config', 'opencode', 'opencode.json'),
    path.join(home, '.codebuddy', 'mcp.json'),
    path.join(home, '.claude', 'mcp.json'),
    path.join(home, '.claude.json'),
  ]

  const updated = []
  const skipped = []
  for (const file of candidates) {
    if (!exists(file)) continue
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      skipped.push(file)
      continue
    }
    // Three shapes in the wild: Claude's `mcpServers`, OpenCode's `mcp` (the
    // server table itself), and `mcp.servers`. Missing one leaves that agent on
    // the old server name with no error to explain why its tools vanished.
    const servers = parsed?.mcpServers ?? (parsed?.mcp && !parsed.mcp.servers ? parsed.mcp : parsed?.mcp?.servers)
    if (!servers || !servers.sessionbus) continue
    if (dryRun) {
      console.log(`    would rename in ${file}`)
      updated.push(file)
      continue
    }
    servers['rakko-memo'] = servers.sessionbus
    delete servers.sessionbus
    fs.writeFileSync(file, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
    updated.push(file)
  }
  return { updated, skipped }
}

process.exit(main())
