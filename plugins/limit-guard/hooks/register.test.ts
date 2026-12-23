import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { blockReason } from './register'

const NOW = Date.UTC(2026, 11, 17, 6, 0, 0)
const inMin = (m: number) => new Date(NOW + m * 60000).toISOString()

const setup = (on: On) => {
  const notes: string[] = []
  const prompts: string[] = []
  const compacts: (string | undefined)[] = []
  mock.clock(on, { now: NOW })
  // 세션들이 같이 쓰는 $.store를 버전까지 흉내 낸다
  const store = new Map<string, { value: unknown; version: number }>()
  on('store.get', (_$, e) => {
    const s = store.get(e.key)
    return { value: s?.value, version: s?.version ?? 0 }
  })
  on('store.set', (_$, e) => {
    const cur = store.get(e.key)?.version ?? 0
    if (e.ifVersion !== undefined && e.ifVersion !== cur) return { value: { isSet: false, version: cur } } as never
    store.set(e.key, { value: e.value, version: cur + 1 })
    return { value: e.ifVersion !== undefined ? { isSet: true, version: cur + 1 } : undefined } as never
  })
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('ui.notify', (_$, e) => {
    notes.push(e.text)
    return { value: { isSent: true, channel: 'test' } } as never
  })
  on('ui.toast', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => {
    prompts.push(e.text)
    return { text: e.text } as never
  })
  on('session.start', (_$, e) => e as never)
  on('session.state', (_$, e) => e as never)
  on('session.compact', (_$, e) => {
    compacts.push((e as { instructions?: string }).instructions)
    return { messages: [{ role: 'user', text: '요약', toolUses: [] }] } as never
  })
  on('tool.register', (_$, e) => ({ value: { name: `mcp__limit-guard__${(e as { name: string }).name}` } }) as never)
  on('agent.spawn', (_$, e) => ({ model: 'm', agentId: `id-${e.subagentType}` }) as never)
  on('tool.call', () => ({ result: 'ok' }) as never)
  return { notes, prompts, compacts }
}

const measure = ($: Parameters<Parameters<typeof test>[1]>[0], pct: number, resetsAt = inMin(120)) =>
  $.session.measure({
    context: { window: 1_000_000 },
    rateLimits: [{ kind: 'five_hour', percentUsed: pct, resetsAt }],
    changed: ['rateLimits'],
  } as never)

test('blockReason: 95%에서 막는 것과 허용하는 것', async () => {
  expect(blockReason('Bash', { command: 'npm test' })).toBe('명령 실행')
  expect(blockReason('Bash', { command: 'git status' })).toBeUndefined()
  expect(blockReason('Bash', { command: 'cd /c/x && git diff --stat' })).toBeUndefined()
  expect(blockReason('Bash', { command: 'git diff > out.txt' })).toBe('명령 실행')
  expect(blockReason('PowerShell', { command: 'gradlew test' })).toBe('명령 실행')
  expect(blockReason('Write', { file_path: 'C:\\repo\\docs\\handoff\\M3a.md' })).toBeUndefined()
  expect(blockReason('Edit', { file_path: '/c/repo/docs/eval/M3-1.md' })).toBeUndefined()
  expect(blockReason('Edit', { file_path: '/c/repo/app/src/Main.kt' })).toBe('인계·판정 파일 밖 쓰기')
  expect(blockReason('WebFetch', { url: 'https://x' })).toBe('쓰기·실행·웹')
  expect(blockReason('mcp__playwright__browser_click', {})).toBe('외부 도구')
  expect(blockReason('Read', { file_path: '/c/repo/a.kt' })).toBeUndefined()
  expect(blockReason('SubagentHandback', {})).toBeUndefined()
})

test('90%에서 알림과 정리 안내를 창마다 한 번만 보낸다', async ($, on) => {
  const { notes, prompts } = setup(on)
  await measure($, 89)
  expect(prompts.length).toBe(0)
  await measure($, 90)
  expect(notes.length).toBe(1)
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('/app-build:limit-wrapup')
  expect(prompts[0]).toContain('get_usage')
  await measure($, 91)
  expect(prompts.length).toBe(1)
  // 다음 창(재설정 시각이 바뀜)에서는 다시 보낸다
  await measure($, 90, inMin(400))
  expect(prompts.length).toBe(2)
})

test('재설정이 30분 안이면 저장·압축 대신 멈추라고 안내한다', async ($, on) => {
  const { prompts } = setup(on)
  await measure($, 92, inMin(20))
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('재설정 임박')
  expect(prompts[0]).toContain('저장·압축은 하지 말고')
})

test('90% 뒤에는 새 서브에이전트를 거절하고 haiku-worker는 허용한다', async ($, on) => {
  setup(on)
  const before = await $.agent.spawn({ prompt: 'x', subagentType: 'builder' })
  expect('deny' in before && before.deny).toBeFalsy()
  await measure($, 92)
  const denied = await $.agent.spawn({ prompt: 'x', subagentType: 'builder' })
  expect('deny' in denied && String(denied.deny)).toContain('limit-guard')
  const ok = await $.agent.spawn({ prompt: 'x', subagentType: 'haiku-worker' })
  expect('deny' in ok && ok.deny).toBeFalsy()
})

test('플러그인 이름이 붙은 haiku-worker도 허용하고, 다른 플러그인 에이전트는 거절한다', async ($, on) => {
  setup(on)
  await measure($, 92)
  const ok = await $.agent.spawn({ prompt: 'x', subagentType: 'app-build:haiku-worker' })
  expect('deny' in ok && ok.deny).toBeFalsy()
  const denied = await $.agent.spawn({ prompt: 'x', subagentType: 'app-build:builder' })
  expect('deny' in denied && String(denied.deny)).toContain('limit-guard')
})

test('95%에서 서브에이전트는 인계 파일만 쓰고, 메인 대화는 막지 않는다', async ($, on) => {
  setup(on)
  await measure($, 96)
  // 시험이 직접 부른 호출이 거절되면 엔진은 { deny }로 답한다
  const run = (await $.tool.call({ tool: 'Bash', command: 'npm test', agentId: 'b1' } as never)) as { deny?: string }
  expect(String(run.deny)).toContain('limit-guard')
  const handoff = (await $.tool.call({ tool: 'Write', file_path: 'C:/repo/docs/handoff/M3a.md', content: 'x', agentId: 'b1' } as never)) as { deny?: string }
  expect(handoff.deny).toBeUndefined()
  const main = (await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)) as { deny?: string }
  expect(main.deny).toBeUndefined()
})

test('95%에서 평가자는 망가뜨린 파일을 되돌릴 수 있고, 다른 파일이나 빌더는 막힌다', async ($, on) => {
  setup(on)
  await $.agent.spawn({ prompt: 'x', subagentType: 'app-build:evaluator' })
  await $.agent.spawn({ prompt: 'x', subagentType: 'app-build:builder' })
  await measure($, 80)
  const edit = async (agentId: string, file_path: string) =>
    (await $.tool.call({ tool: 'Edit', file_path, old_string: 'a', new_string: 'b', agentId } as never)) as { deny?: string }
  await edit('id-app-build:evaluator', 'C:\\repo\\src\\calc.ts')
  await edit('id-app-build:builder', 'C:/repo/src/calc.ts')
  await measure($, 96)
  expect((await edit('id-app-build:evaluator', 'C:/repo/src/calc.ts')).deny).toBeUndefined()
  const other = await edit('id-app-build:evaluator', 'C:/repo/src/other.ts')
  expect(String(other.deny)).toContain('되돌리고')
  expect(String((await edit('id-app-build:builder', 'C:/repo/src/calc.ts')).deny)).toContain('docs/handoff')
})

test('94%에서는 서브에이전트 도구를 막지 않는다', async ($, on) => {
  setup(on)
  await measure($, 94)
  const run = (await $.tool.call({ tool: 'Bash', command: 'npm test', agentId: 'b1' } as never)) as { isError?: boolean }
  expect(run.isError).toBeFalsy()
})

test('압축 예약 뒤 세션이 쉬면 압축한다', async ($, on) => {
  const { compacts } = setup(on)
  await $.session.start({ source: 'startup', cwd: 'C:/repo' } as never)
  const r = (await $.tool.call({ tool: 'mcp__limit-guard__compact_after_turn', instructions: '다음 할 일: M3b' } as never)) as { isError?: boolean }
  expect(r.isError).toBeFalsy()
  expect(compacts.length).toBe(0)
  await $.session.state({ status: 'busy' } as never)
  expect(compacts.length).toBe(0)
  await $.session.state({ status: 'idle' } as never)
  expect(compacts).toEqual(['다음 할 일: M3b'])
  await $.session.state({ status: 'idle' } as never)
  expect(compacts.length).toBe(1)
})
