// 平台运维入口，使用 Brain 部署环境。禁止把该入口或全局数据库连接交给客户。
import { readFileSync } from 'node:fs'
import pool from '../src/db.js'
import { tenantBoard, boardCounts } from '../src/workflow-foundation/coordination-board.js'
import { registryFromEnvironment } from '../src/workflow-foundation/coordination-runtime.js'

async function run([command, tenant, id, version]) {
  if (command === 'counts') return boardCounts(pool)
  const board = tenantBoard(pool, registryFromEnvironment(), tenant)
  if (command === 'open') return board.open(JSON.parse(readFileSync(0, 'utf8')))
  if (command === 'show') return board.read(id)
  if (command === 'confirm') return board.confirm(id, JSON.parse(readFileSync(0, 'utf8')))
  if (command === 'pause' || command === 'resume')
    return board.pause(id, Number(version), command === 'pause')
  throw Error('命令为 counts、open、show、confirm、pause 或 resume')
}
try {
  console.log(JSON.stringify(await run(process.argv.slice(2)), null, 2))
} catch (error) {
  console.error(error.code ?? 'coordination_operation_failed')
  process.exitCode = 1
} finally {
  await pool.end()
}
