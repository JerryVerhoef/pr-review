import { useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { type DecisionOpinion, type Evidence, type FileStat, type Finding, type FindingStates, type MagoMode, type PrRef, rankFindings, repoSettings, visibleMagoRuleCandidate, type Severity, type StackEntry } from '@pr-review/domain'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useAtoms } from '../atoms.ts'
import { failureOf } from '../result.ts'
import { ext, storedSettings } from '../settings/store.ts'
import { Button, Pill, Working } from '../ui/index.tsx'
import { Bubble } from './Bubble.tsx'
import { useDrafts } from './drafts.ts'
import { useFileSheet } from './FileSheet.tsx'
import { worstSeverity } from './items.ts'
import { RuleDialog } from './RuleDialog.tsx'

const severityLabel: Record<Severity, string> = { blocks: 'Blocks merge', should: 'Should fix', ask: 'Worth asking' }
const severityShort: Record<Severity, string> = { blocks: 'Blocks', should: 'Should fix', ask: 'Ask' }
const severityTone: Record<Severity, string> = { blocks: 'border-destructive/40 text-destructive', should: 'border-warn/40 text-warn', ask: 'border-info/40 text-info' }

export const SeverityPill = ({ severity, short }: { severity: Severity; short?: boolean }) => (
  <Pill className={severityTone[severity]}>{(short ? severityShort : severityLabel)[severity]}</Pill>
)

/** The decision's verdict from its findings that still stand: the worst severity, or that it looks right. */
export function VerdictPill({ opinion, states }: { opinion: DecisionOpinion; states: FindingStates }) {
  const worst = worstSeverity(opinion.findings.filter((f) => states[f.id] !== 'dismissed' && f.handledIn === null))
  return worst ? <SeverityPill severity={worst} /> : <Pill className="border-ok/40 text-ok">Looks right</Pill>
}

/** Read the local override, shared by every PR under the same repo key. */
function useMagoMode({ host, owner, repo }: PrRef): MagoMode | undefined {
  const key = `${host}/${owner}/${repo}`
  const [mode, setMode] = useState<{ key: string; value: MagoMode }>()
  useEffect(() => {
    let current = 0
    const refresh = () => {
      const read = ++current
      void Effect.runPromise(storedSettings).then((settings) => {
        if (read === current) setMode({ key, value: (settings && repoSettings(settings, key).mago) ?? 'auto' })
      })
    }
    const changes = ext().storage.onChanged
    const onChanged: Parameters<typeof changes.addListener>[0] = (updates, area) => {
      if (area === 'local' && 'settings' in updates) refresh()
    }
    changes?.addListener(onChanged)
    refresh()
    return () => {
      current++
      changes?.removeListener(onChanged)
    }
  }, [key])
  return mode?.key === key ? mode.value : undefined
}

/** The decision's opinion under its note: the author's case, then the findings, with a deeper look on the strongest model. */
export function DecisionFindings(props: {
  prRef: PrRef
  headSha: string
  mergeBase: string
  prNumber: number
  /** The PRs in the stack, for a citation from another PR's head. */
  stack: ReadonlyArray<StackEntry>
  /** The PR's files, for the path a cited file had before the PR moved it. */
  files: ReadonlyArray<FileStat>
  decisionId: string
  opinion: DecisionOpinion | undefined
  states: FindingStates
}) {
  const { opinion, states } = props
  const magoMode = useMagoMode(props.prRef)
  const [digging, setDigging] = useState(false)
  const findings = rankFindings(opinion?.findings ?? [], [props.prNumber])
  const dismissed = findings.filter((f) => states[f.id] === 'dismissed')
  return (
    <section aria-label="Claude's opinion" className="mb-3 flex flex-col gap-2">
      <div className="flex items-center gap-2 text-sm text-dim">
        <span>{opinion?.deep ? 'Deeper look' : "Claude's opinion"}</span>
        {opinion?.carriedFrom !== undefined && <span title={`Judged on ${opinion.carriedFrom.slice(0, 7)}; this decision's change is the same since`}>· from the previous push</span>}
        {digging && !opinion?.deep ? (
          <Deeper {...props} />
        ) : (
          !opinion?.deep && (
            <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setDigging(true)}>
              Dig deeper
            </Button>
          )
        )}
      </div>
      {opinion && (
        <p className="text-muted-foreground">
          <span className="text-foreground">Author's case:</span> {opinion.authorCase}
        </p>
      )}
      {opinion && findings.length === 0 && opinion.checked && <p className="text-muted-foreground">{opinion.checked}</p>}
      {findings
        .filter((f) => states[f.id] !== 'dismissed')
        .map((f) => (
          <FindingCard key={f.id} {...props} finding={f} magoMode={magoMode} />
        ))}
      {dismissed.length > 0 && (
        <details className="text-sm text-dim">
          <summary className="cursor-pointer">{dismissed.length} dismissed</summary>
          <ul className="mt-1 flex flex-col gap-1">
            {dismissed.map((f) => (
              <li key={f.id} className="flex items-center gap-1.5">
                <SeverityPill severity={f.severity} />
                <span className="min-w-0 truncate">{f.title}</span>
                <RestoreButton {...props} findingId={f.id} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}

function Deeper(props: { prRef: PrRef; headSha: string; decisionId: string }) {
  const atom = useAtoms().deeperAtom(props.prRef, props.headSha, props.decisionId)
  const result = useAtomValue(atom)
  const retry = useAtomRefresh(atom)
  if (AsyncResult.isFailure(result))
    return (
      <span className="ml-auto flex items-center gap-1.5 text-destructive">
        {String((failureOf(result) as { message?: string } | undefined)?.message ?? 'The deeper look failed')}
        <Button size="xs" variant="outline" onClick={retry}>
          Try again
        </Button>
      </span>
    )
  const e = AsyncResult.isSuccess(result) ? result.value : undefined
  return e?._tag === 'Done' ? null : <Working className="ml-auto" step={e?.step} startedAt={e?.startedAt} />
}

const useFindingState = (prRef: PrRef, headSha: string) => {
  const set = useAtomSet(useAtoms().findingStateAtom)
  return (findingId: string, state: 'posted' | 'dismissed' | null) => set({ ref: prRef, headSha, findingId, state })
}

/** Puts a finding's comment into the pending review at its anchor and marks it posted. */
const usePostFinding = (prRef: PrRef, headSha: string) => {
  const setState = useFindingState(prRef, headSha)
  const { add } = useDrafts(prRef)
  return (f: Finding) => {
    if (!f.anchor || !f.comment) return
    add({ path: f.anchor.path, line: f.anchor.line, side: 'RIGHT', body: f.comment, headSha })
    setState(f.id, 'posted')
  }
}

/** A finding under the line it cites, as Claude's bubble: what it saw, what to do instead, and the comment it offers. */
export function FindingNote(props: { prRef: PrRef; headSha: string; finding: Finding; states: FindingStates }) {
  const f = props.finding
  const post = usePostFinding(props.prRef, props.headSha)
  const setState = useFindingState(props.prRef, props.headSha)
  const posted = props.states[f.id] === 'posted'
  return (
    <div className="mx-2.5 my-1.5 flex flex-col font-sans text-base whitespace-normal">
      <Bubble
        mine={false}
        aria-label={`Claude: ${f.title}`}
        author="Claude"
        label={<SeverityPill severity={f.severity} short />}
        actions={
          posted ? (
            <span className="text-ok">In your review</span>
          ) : (
            <>
              {f.comment && f.anchor && (
                <button type="button" onClick={() => post(f)} className="hover:text-foreground">
                  Use as comment
                </button>
              )}
              <button type="button" onClick={() => setState(f.id, 'dismissed')} className="hover:text-foreground">
                Dismiss
              </button>
            </>
          )
        }
      >
        <p className="font-medium text-foreground">{f.title}</p>
        <p className="text-sm">{f.take}</p>
        {f.alternative && (
          <p className="mt-1 text-sm">
            <span className="text-foreground">Instead:</span> {f.alternative}
          </p>
        )}
      </Bubble>
    </div>
  )
}

function RestoreButton(props: { prRef: PrRef; headSha: string; findingId: string }) {
  const setState = useFindingState(props.prRef, props.headSha)
  return (
    <button type="button" className="ml-auto hover:text-foreground" onClick={() => setState(props.findingId, null)}>
      Restore
    </button>
  )
}

function FindingCard(props: { prRef: PrRef; headSha: string; mergeBase: string; prNumber: number; stack: ReadonlyArray<StackEntry>; files: ReadonlyArray<FileStat>; finding: Finding; states: FindingStates; magoMode: MagoMode | undefined }) {
  const f = props.finding
  const magoRule = props.magoMode && visibleMagoRuleCandidate(f, props.magoMode)
  const setState = useFindingState(props.prRef, props.headSha)
  const post = usePostFinding(props.prRef, props.headSha)
  const { open } = useFileSheet()
  const [ruling, setRuling] = useState(false)
  /** A citation from another PR in the stack opens at that head, as a file this PR leaves alone. */
  const openCitation = (e: Evidence) => {
    const other = e.pr !== undefined && e.pr !== props.prNumber ? props.stack.find((s) => s.number === e.pr) : undefined
    const headSha = other?.headSha ?? props.headSha
    const previous = other ? undefined : props.files.find((file) => file.path === e.path)?.previous
    open({ path: e.path, previous, line: e.line, side: e.ref === 'base' ? 'LEFT' : 'RIGHT', headSha, mergeBase: other ? headSha : props.mergeBase, citedBy: f.title, other: other !== undefined })
  }
  return (
    <section aria-label={f.title} className="rounded-lg border border-border bg-card px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <SeverityPill severity={f.severity} />
        <span className="text-xs text-dim">
          {f.axis} · {f.kind}
        </span>
        {!f.verified && <Pill className="text-warn">not verified</Pill>}
        {f.handledIn !== null && <Pill>Handled in #{f.handledIn}</Pill>}
      </div>
      <h3 className="mt-1.5 font-medium">{f.title}</h3>
      <p className="mt-0.5 text-muted-foreground">{f.take}</p>
      {magoRule && (
        <p className="mt-1 text-xs text-muted-foreground">
          <a className="underline hover:text-foreground" href="https://mago.carthage.software/latest/en/tools/linter/configuration-reference/" target="_blank" rel="noreferrer">Mago candidate</a>
          {' · '}<code title="Check availability with mago lint --explain">{magoRule}</code>
        </p>
      )}
      {f.evidence.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1 text-sm">
          {f.evidence.map((e, i) =>
            e.ref === 'docs' ? (
              <li key={i} className="text-muted-foreground">{`${e.path}: ${e.quote}`}</li>
            ) : e.ref === 'related' ? (
              <li key={i} className="flex min-w-0 flex-col">
                <code className="font-mono text-xs text-dim">{`${e.repo ? `${e.repo} ` : ''}${e.path}:${e.line}`}</code>
                <code className="truncate font-mono text-xs">{e.quote}</code>
              </li>
            ) : (
              <li key={i} className="flex min-w-0">
                <button type="button" aria-label={`${e.path}:${e.line}`} onClick={() => openCitation(e)} title="Open the file on this line" className="group flex min-w-0 flex-col text-left">
                  <code className="font-mono text-xs text-dim group-hover:text-foreground group-hover:underline">{`${e.path}:${e.line}`}</code>
                  <code className="truncate font-mono text-xs">{e.quote}</code>
                </button>
              </li>
            ),
          )}
        </ul>
      )}
      {f.alternative && (
        <p className="mt-1.5 text-muted-foreground">
          <span className="text-foreground">Instead:</span> <span>{f.alternative}</span>
        </p>
      )}
      <div className="mt-2 flex items-center gap-1.5">
        {props.states[f.id] === 'posted' ? (
          <>
            <span className="text-sm text-ok">In your review</span>
            <Button size="xs" variant="ghost" onClick={() => setRuling(true)}>
              Make it a rule
            </Button>
          </>
        ) : (
          <>
            {f.comment &&
              (f.anchor ? (
                <Button size="xs" variant="outline" onClick={() => post(f)}>
                  Use as comment
                </Button>
              ) : (
                <Button size="xs" variant="outline" onClick={() => void navigator.clipboard.writeText(f.comment!).then(() => toast('Copied'))}>
                  Copy comment
                </Button>
              ))}
            <Button size="xs" variant="ghost" onClick={() => setState(f.id, 'dismissed')}>
              Dismiss
            </Button>
          </>
        )}
      </div>
      {ruling && <RuleDialog prRef={props.prRef} text={`${f.title}. ${f.comment ?? f.take}`} onClose={() => setRuling(false)} />}
    </section>
  )
}
