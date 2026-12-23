// limit-guard: 5시간 한도가 차기 전에 작업을 정리하게 한다.
// - 90%: 창마다 한 번(여러 세션 중 먼저 본 한 곳) 알림 + 지금 턴에 한도정리 스킬 안내, 이후 새 서브에이전트 거절(haiku-worker는 허용)
// - 95%: 서브에이전트의 쓰기·실행·웹 도구를 막고 인계·판정 파일 쓰기, 읽기, git status/diff만 허용
//   (평가자는 이미 고친 파일도 허용: 변이를 되돌리지 못하면 망가진 코드가 남는다)
// - compact_after_turn 도구: 턴이 끝나 세션이 쉬면 압축한다(턴 도중에는 엔진이 압축을 거절하므로)
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

export const WARN_AT = 90
export const STOP_AT = 95
export const NEAR_RESET_MIN = 30
// /save가 쓰는 값싼 위임. 플러그인으로 설치하면 이름 앞에 플러그인 이름이 붙는다(app-build:haiku-worker).
export const spawnOk = (type: string | undefined): boolean => type === 'haiku-worker' || (type ?? '').endsWith(':haiku-worker')
export const SKILL = '/app-build:limit-wrapup'
const HANDOFF_PATH = /(^|[\\/])docs[\\/](handoff|eval)[\\/]/i
const READ_ONLY_SHELL = /^\s*(cd\s+[^;&|]+&&\s*)?git\s+(status|diff|log)\b[^;&|>]*$/
const BLOCKED_TOOLS = new Set(['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'WebSearch', 'WebFetch', 'Agent', 'Task'])

type Latest = { pct: number; resetsAt: string; at: number }

const fiveHour = (limits: readonly SessionRateLimit[]): { pct: number; resetsAt: string } | undefined => {
  const w = limits.find(l => l.kind === 'five_hour')
  return w && w.resetsAt ? { pct: w.percentUsed, resetsAt: w.resetsAt } : undefined
}

// 같은 계정의 모든 세션이 공유하는 가장 최근 값. 재설정 시각이 지났으면 무시한다.
const readLatest = async ($: EngineInterface): Promise<Latest | undefined> => {
  const v = (await $.store.get('latest')) as Latest | undefined
  if (!v || typeof v.pct !== 'number') return undefined
  if (Date.parse(v.resetsAt) <= (await $.clock.now())) return undefined
  return v
}

// 한 창에서 한 세션만 차지하도록 조건부 쓰기로 깃발을 꽂는다.
const claim = async ($: EngineInterface, key: string, resetsAt: string): Promise<boolean> => {
  const cur = await $.store.get(key, { isVersioned: true })
  if (cur.value === resetsAt) return false
  const r = await $.store.set(key, resetsAt, { ifVersion: cur.version })
  return r.isSet
}

export const wrapUpText = (pct: number, minsLeft: number): string =>
  minsLeft <= NEAR_RESET_MIN
    ? `[limit-guard] 5시간 한도 ${pct}%, 재설정까지 약 ${minsLeft}분. 재설정이 가까우므로 저장·압축은 하지 말고, ` +
      `새 서브에이전트를 띄우지 말고, 지금 하던 단위만 빌드·테스트가 통과하는 지점까지 맞춘 뒤 멈춘다(캐시는 1시간 동안 살아 있음). ${SKILL} 스킬의 "재설정 임박" 절을 따른다.`
    : `[limit-guard] 5시간 한도 ${pct}%, 재설정까지 약 ${minsLeft}분. 먼저 get_usage로 비율을 직접 확인한 뒤 ${SKILL} 스킬을 따른다. ` +
      `새 서브에이전트는 이 모드가 거절한다(haiku-worker 제외). 95%부터는 서브에이전트가 인계·판정 파일 쓰기만 할 수 있다.`

const isEvaluator = (type: string | undefined): boolean => type === 'evaluator' || (type ?? '').endsWith(':evaluator')
const pathKey = (p: string): string => p.replace(/\\/g, '/').toLowerCase()

// 서브에이전트 도구 호출을 95%에서 막을지 판단한다(막으면 이유, 아니면 undefined).
// `touched`는 그 평가자가 95% 전에 이미 고친 파일. 변이 검증으로 망가뜨린 코드를 되돌릴 수 있어야 한다.
export const blockReason = (tool: string, input: Record<string, unknown>, touched?: ReadonlySet<string>): string | undefined => {
  if (tool.startsWith('mcp__')) return '외부 도구'
  if (!BLOCKED_TOOLS.has(tool)) return undefined
  if (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit') {
    const p = String(input.file_path ?? input.notebook_path ?? '')
    return HANDOFF_PATH.test(p) || touched?.has(pathKey(p)) ? undefined : '인계·판정 파일 밖 쓰기'
  }
  if (tool === 'Bash' || tool === 'PowerShell') {
    return READ_ONLY_SHELL.test(String(input.command ?? '')) ? undefined : '명령 실행'
  }
  return '쓰기·실행·웹'
}

export const register: Register = on => {
  const agentTypes = new Map<string, string>()
  const touched = new Map<string, Set<string>>() // 평가자가 고친 파일(에이전트 번호별)
  let pendingCompact: string | undefined
  let compacting = false

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    await $.tool.register({
      name: 'compact_after_turn',
      title: '턴 끝나면 압축',
      description:
        '한도 정리의 마지막 단계: 이 턴이 끝나 세션이 쉬는 상태가 되면 대화를 압축하도록 예약한다. ' +
        '저장할 것을 먼저 다 저장한 뒤 부른다. instructions에는 요약이 꼭 지킬 것(진행 중인 일, 다음 할 일, 파일 경로)을 적는다.',
      inputSchema: {
        type: 'object',
        properties: { instructions: { type: 'string', description: '요약이 지킬 것' } },
        required: ['instructions'],
      },
      searchHint: 'compact conversation after turn limit wrap-up 압축',
    })
    return r
  })

  on('tool.run', { tool: 'mcp__limit-guard__compact_after_turn' }, ($, e) => {
    const input = e as unknown as { instructions?: unknown }
    pendingCompact = typeof input.instructions === 'string' ? input.instructions : ''
    return {
      result: { scheduled: true },
      content: [{ type: 'text', text: '예약했습니다. 이 턴이 끝나면 압축합니다. 더 할 일이 없으면 답을 짧게 마치세요.' }],
    }
  })

  on('session.state', async ($, e, next) => {
    const r = await next(e)
    if (e.status === 'idle' && pendingCompact !== undefined && !compacting) {
      const instructions = pendingCompact
      pendingCompact = undefined
      compacting = true
      try {
        const done = await $.session.compact(instructions ? { instructions } : {})
        if ('skip' in done && done.skip) await $.ui.notify('압축이 다른 훅에 막혔습니다. 이 세션에서 /compact를 직접 실행하세요.', { title: '한도 정리' })
      } catch {
        await $.ui.notify('자동 압축에 실패했습니다. 이 세션에서 /compact를 직접 실행하세요.', { title: '한도 정리' })
      } finally {
        compacting = false
      }
    }
    return r
  })

  on('session.measure', async ($, e, next) => {
    const r = await next(e)
    const w = fiveHour(e.rateLimits)
    if (!w) return r
    const now = await $.clock.now()
    await $.store.set('latest', { pct: w.pct, resetsAt: w.resetsAt, at: now } satisfies Latest)
    const minsLeft = Math.max(0, Math.round((Date.parse(w.resetsAt) - now) / 60000))
    if (w.pct >= WARN_AT && (await claim($, 'warned', w.resetsAt))) {
      await $.ui.notify(`5시간 한도 ${w.pct}%, 재설정까지 약 ${minsLeft}분. 작업을 정리합니다.`, { title: '한도 90%' }).catch(() => undefined)
      $.ui.toast(`한도 ${w.pct}%: 정리 시작`)
      void $.prompt.submit({ text: wrapUpText(w.pct, minsLeft), wait: false }).catch(() => undefined)
    }
    if (w.pct >= STOP_AT && (await claim($, 'stopped', w.resetsAt))) {
      await $.ui.notify(`5시간 한도 ${w.pct}%: 서브에이전트는 인계 파일 쓰기만 할 수 있습니다.`, { title: '한도 95%' }).catch(() => undefined)
    }
    return r
  })

  on('agent.spawn', async ($, e, next) => {
    const latest = await readLatest($)
    if (latest && latest.pct >= WARN_AT && !spawnOk(e.subagentType)) {
      return { deny: `limit-guard: 5시간 한도 ${latest.pct}%라 새 서브에이전트(이어 맡기기 포함)를 띄우지 않습니다. ${SKILL}를 따르세요.` }
    }
    const r = await next(e)
    if (r.agentId) agentTypes.set(r.agentId, e.subagentType)
    return r
  }).catch(($, e, next) => next(e)) // 이 모드가 고장 나도 작업은 막지 않는다

  on('tool.call', async ($, e, next) => {
    if (!e.agentId) return next(e) // 메인 대화는 막지 않는다(저장·압축을 해야 함)
    if (spawnOk(agentTypes.get(e.agentId))) return next(e)
    const latest = await readLatest($)
    const input = e as unknown as Record<string, unknown>
    const judging = isEvaluator(agentTypes.get(e.agentId))
    if (!latest || latest.pct < STOP_AT) {
      const r = await next(e)
      const p = String(input.file_path ?? '')
      if (judging && p && (e.tool === 'Edit' || e.tool === 'Write') && r.deny === undefined) {
        touched.set(e.agentId, (touched.get(e.agentId) ?? new Set()).add(pathKey(p)))
      }
      return r
    }
    const why = blockReason(e.tool, input, touched.get(e.agentId))
    return why
      ? { deny: `limit-guard: 5시간 한도 ${latest.pct}%(${why} 막음). ${judging ? '변이 검증으로 바꾼 파일이 있으면 그 파일부터 Edit로 되돌리고(이미 고친 파일은 허용), git diff로 확인한 뒤 판정 파일(docs/eval/)을' : '인계 파일(docs/handoff/)만'} 쓰고 지금 보고를 마치세요.` }
      : next(e)
  }).catch(($, e, next) => next(e)) // 이 모드가 고장 나도 작업은 막지 않는다
}
