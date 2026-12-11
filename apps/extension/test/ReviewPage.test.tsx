import { RegistryProvider } from '@effect/atom-react'
import {
  AgentError,
  type ArchitectureEvent,
  type ArchitectureMap,
  type AskEvent,
  type AskTarget,
  type Chat,
  CompanionUnavailable,
  type DecisionOpinion,
  type DeeperEvent,
  type Draft,
  type FileView,
  type Finding,
  type FindingStates,
  type OpinionEvent,
  type Phase,
  type PrOpinion,
  ReviewRejected,
  type Decision,
  type PrView,
  type ReviewEvent,
  type RuleDraft,
  type SortEvent,
  type SortResult,
} from '@pr-review/domain'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Deferred, Effect, Exit, Layer, Scope, Stream } from 'effect'
import type { ReactNode } from 'react'
import { AtomsContext, makeAtoms, makeReviewClient } from '../src/atoms.ts'
import { ReviewPage } from '../src/review/ReviewPage.tsx'
import { fakeCompanion } from './companion.ts'

type MockProps = {
  fileDiff: { name: string }
  options: {
    onLineSelectionEnd: (r: { start: number; end: number; side: string; endSide: string }) => void
    onGutterUtilityClick: (r: { start: number; end: number; side: string }) => void
    unsafeCSS?: string
    enableGutterUtility?: boolean
  }
  lineAnnotations: unknown[]
  renderAnnotation: (a: unknown) => ReactNode
  renderHeaderPrefix?: (f: unknown) => ReactNode
}
vi.mock('@pierre/diffs/react', () => ({
  FileDiff: ({ fileDiff, options, lineAnnotations, renderAnnotation, renderHeaderPrefix }: MockProps & { options: { collapsed?: boolean } }) => (
    <div>
      <div data-diffs-header="">
        {renderHeaderPrefix?.(fileDiff)}
        <div data-testid="file" data-collapsed={String(options.collapsed ?? false)} data-css={options.unsafeCSS ?? ''} data-gutter={String(options.enableGutterUtility ?? false)}>
          {fileDiff.name}
        </div>
      </div>
      <button type="button" onClick={() => options.onLineSelectionEnd({ start: 1, end: 1, side: 'deletions', endSide: 'deletions' })}>
        select deleted line in {fileDiff.name}
      </button>
      {/* Like the real diff: the + also selects its line. */}
      <button
        type="button"
        onClick={() => {
          options.onGutterUtilityClick({ start: 2, end: 2, side: 'additions' })
          options.onLineSelectionEnd({ start: 2, end: 2, side: 'additions', endSide: 'additions' })
        }}
      >
        comment on line 2 in {fileDiff.name}
      </button>
      {lineAnnotations.map((a, i) => (
        <div key={i}>{renderAnnotation(a)}</div>
      ))}
    </div>
  ),
}))

const patch = (name: string) => `diff --git a/${name} b/${name}
index 1111111..2222222 100644
--- a/${name}
+++ b/${name}
@@ -1,1 +1,2 @@
 one
+two
`

const paths = ['api.ts', 'cohesion.ts', 'page.tsx']
const pr: PrView = {
  number: 7, title: 'Settings shell', author: 'sam', body: '', baseRef: 'master', headRef: 'h', headSha: 'HEAD1', state: 'open',
  host: 'github.com', owner: 'acme', repo: 'core', baseSha: 'B', mergeBase: 'MB', defaultBranch: 'master',
  files: paths.map((path) => ({ path, additions: 1, deletions: 0 })), threads: [], checks: 'pass', stack: [], viewer: 'jorrin',
}

const decision = (id: string, path: string): Decision => ({
  id, title: `Decision ${id}`, lens: 'architecture', reason: 'shared-layer', theme: 't', note: `note ${id}`, existing: null, authorWhy: null,
  files: [{ path, ranges: [{ start: 2, end: 2 }] }],
})

const sorted: SortResult = {
  headSha: 'HEAD1',
  decisions: [decision('one', 'api.ts'), decision('two', 'cohesion.ts')],
  skim: [{ area: 'Agenda tab', summary: 's', files: ['page.tsx'] }],
  trusted: [], claims: [], unclaimedDecisionIds: [],
  lines: { decision: 2, skim: 1, trusted: 0 },
}
const done: SortEvent = { _tag: 'Done', result: sorted, state: {} }

const ref = { host: 'github.com', owner: 'acme', repo: 'core', number: 7 }
const scopes: Scope.Closeable[] = []
afterEach(() => scopes.splice(0).forEach((s) => Effect.runFork(Scope.close(s, Exit.void))))

const ruleDraft: RuleDraft = {
  path: 'AGENTS.md',
  text: '- Reuse the shared client.',
  old: '# Rules\n\n- one\n',
  patch: 'unused',
  branch: 'rules/reuse-the-shared-client',
  title: 'Review rule: Reuse the shared client.',
}

const renderPage = (
  o: {
    sort?: Stream.Stream<SortEvent>
    getPr?: () => Effect.Effect<PrView, CompanionUnavailable>
    ask?: (p: { target: AskTarget }) => Stream.Stream<AskEvent>
    chats?: Chat[]
    refuseReview?: boolean
    description?: string
    /** The opinion cached before the page opens, and the one a run gives. */
    opinion?: { cached?: PrOpinion; run?: PrOpinion }
    /** Set on the review while no opinion is cached. */
    opinionError?: string
    /** Replaces the review stream, which by default follows `sort`. */
    review?: Stream.Stream<ReviewEvent>
    deeper?: () => Stream.Stream<DeeperEvent>
    /** The map a run gives; without one the companion has none. */
    architecture?: ArchitectureMap
    /** How many map runs fail before one works. */
    architectureFails?: number
    /** Holds a map run until it is done; meanwhile a read of the cached map follows the run, as the companion does. */
    architectureGate?: Deferred.Deferred<void>
    /** What the companion answers for a cited file; by default a patch of the path, in the PR. */
    fileView?: (p: { path: string; side: string; line: number }) => FileView
    /** What the reviewer did with findings before the page opens. */
    findingStates?: FindingStates
  } = {},
) => {
  let drafts: ReadonlyArray<Draft> = []
  let stored = o.opinion?.cached
  let findingStates: FindingStates = o.findingStates ?? {}
  const opinionRuns: boolean[] = []
  const stateCalls: unknown[] = []
  const ruleTexts: string[] = []
  const doneEvent = (opinion: PrOpinion): OpinionEvent => ({ _tag: 'Done', opinion, states: findingStates })
  const reviews: unknown[] = []
  const chats: Chat[] = [...(o.chats ?? [])]
  const setStates: unknown[] = []
  const patches: string[] = []
  const bases: string[] = []
  const fileViews: Array<{ path: string; previous?: string | undefined; side: string; line: number; headSha: string; mergeBase: string }> = []
  // Like the companion: the review carries the sort, and the opinion cached when it is done.
  const toReview = (e: SortEvent): ReviewEvent =>
    e._tag === 'Running'
      ? { _tag: 'Preparing', phases: [{ id: 'sort', label: 'Sorting 3 files', state: 'running', startedAt: e.startedAt, workers: [{ account: 'Claude', ...(e.step ? { step: e.step } : {}), recent: [] }] }] }
      : {
          _tag: 'Done', sort: e.result, state: e.state, ...(e.rereview ? { rereview: e.rereview } : {}), opinion: stored ?? null, findingStates,
          ...(o.opinionError && !stored ? { opinionError: o.opinionError } : {}),
        }
  let reviewCalls = 0
  let mapped = false
  let mapFails = o.architectureFails ?? 0
  let mapping = false
  const architectureCalls: Array<{ stack: boolean; run: boolean }> = []
  const companion = fakeCompanion({
    handlers: {
      GetPr: o.getPr ?? (() => Effect.succeed(pr)),
      Review: () => (reviewCalls++, o.review ?? (o.sort ?? Stream.concat(Stream.make(done), Stream.never)).pipe(Stream.map(toReview))),
      GetFilePatch: ({ path, previous, mergeBase }) => Effect.sync(() => (patches.push(previous ? `${previous} => ${path}` : path), bases.push(mergeBase), patch(path))),
      GetFileView: (p) => Effect.sync(() => (fileViews.push(p), o.fileView?.(p) ?? { patch: patch(p.path), inPr: true, window: null })),
      SetState: (p) => Effect.sync(() => void setStates.push(p)),
      // Like the companion: an answered question joins its target's conversation.
      Ask: (p) => {
        let answer = ''
        return (o.ask ?? (() => Stream.make({ _tag: 'Text', delta: 'Because.' } as AskEvent, { _tag: 'Done', sessionId: 's' } as AskEvent)))(p).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e._tag === 'Text') return void (answer += e.delta)
              const at = chats.findIndex((c) => JSON.stringify(c.target) === JSON.stringify(p.target))
              const turn = { question: p.question, answer }
              if (at < 0) chats.push({ target: p.target, turns: [turn] })
              else chats[at] = { ...chats[at]!, turns: [...chats[at]!.turns, turn] }
            }),
          ),
        )
      },
      GetChats: () => Effect.sync(() => [...chats]),
      GetDrafts: () => Effect.sync(() => drafts),
      GetDescription: () => Effect.succeed(o.description ?? ''),
      SetDrafts: (p) => Effect.sync(() => void (drafts = p.drafts)),
      // Like the companion: a run is cached, and a deeper look replaces its decision in the cached opinion.
      Opinion: ({ run }) => {
        opinionRuns.push(run)
        if (run && o.opinion?.run) {
          const result = o.opinion.run
          return Stream.make({ _tag: 'Running', startedAt: new Date().toISOString(), step: 'Reading the rules' } as OpinionEvent).pipe(
            Stream.concat(Stream.fromEffect(Effect.sync(() => ((stored = result), doneEvent(result))).pipe(Effect.delay(50)))),
          )
        }
        return Stream.fromEffect(Effect.sync(() => (stored ? doneEvent(stored) : ({ _tag: 'Idle' } as OpinionEvent))))
      },
      DigDeeper: () =>
        (o.deeper?.() ?? Stream.never).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e._tag === 'Done' && stored) stored = { ...stored, decisions: stored.decisions.map((d) => (d.decisionId === e.opinion.decisionId ? e.opinion : d)) }
            }),
          ),
        ),
      // Like the companion: nothing until asked, then the map stays cached.
      Architecture: ({ stack, run }) => {
        architectureCalls.push({ stack, run })
        const map = o.architecture
        if (!map) return Stream.make({ _tag: 'Idle' as const })
        if (run && mapFails-- > 0) return Stream.fail(new AgentError({ message: 'Claude took longer than 10 minutes' }))
        const wait = o.architectureGate ? Deferred.await(o.architectureGate) : Effect.sleep(30)
        const running: Stream.Stream<ArchitectureEvent> = Stream.make({ _tag: 'Running' as const, startedAt: new Date().toISOString(), step: 'Reading the diff' }).pipe(
          Stream.concat(Stream.fromEffect(Effect.andThen(wait, Effect.sync(() => ((mapped = true), (mapping = false), { _tag: 'Done' as const, map }))))),
        )
        if (run) return Stream.unwrap(Effect.sync(() => ((mapping = true), running)))
        return Stream.unwrap(Effect.sync((): Stream.Stream<ArchitectureEvent> => (mapped ? Stream.make({ _tag: 'Done', map }) : mapping ? running : Stream.make({ _tag: 'Idle' }))))
      },
      DraftRule: ({ text }) => Effect.sync(() => (ruleTexts.push(text), ruleDraft)),
      SetFindingState: (p) =>
        Effect.sync(() => {
          stateCalls.push(p)
          const { [p.findingId]: _, ...rest } = findingStates
          findingStates = p.state ? { ...rest, [p.findingId]: p.state } : rest
        }),
      SubmitReview: (p) =>
        o.refuseReview
          ? Effect.fail(new ReviewRejected({ message: 'GitHub refused the review: Validation Failed. A commented line may be gone from the PR' }))
          : Effect.sync(() => {
              reviews.push({ ...p, comments: drafts })
              drafts = []
            }),
    },
  })
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  Effect.runSync(Layer.buildWithScope(companion.server, scope))
  class TestClient extends makeReviewClient<TestClient>()(companion.protocol) {}
  render(
    <RegistryProvider>
      <AtomsContext.Provider value={makeAtoms(TestClient)}>
        <ReviewPage prRef={ref} />
      </AtomsContext.Provider>
    </RegistryProvider>,
  )
  return { setStates, patches, bases, fileViews, drafts: () => drafts, reviews, opinionRuns, stateCalls, ruleTexts, architectureCalls, reviewCalls: () => reviewCalls }
}

const heading = (name: string) => screen.findByRole('heading', { name }, { timeout: 3000 })

test('renders only selected item files', async () => {
  renderPage()
  expect(await heading('Decision one')).toBeInTheDocument()
  await waitFor(() => expect(screen.getAllByTestId('file').map((e) => e.textContent)).toEqual(['api.ts']))
})

test('a large item shows every file expanded', async () => {
  const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`)
  renderPage({
    getPr: () => Effect.succeed({ ...pr, files: many.map((path) => ({ path, additions: 1, deletions: 0 })) }),
    sort: Stream.concat(Stream.make({ ...done, result: { ...sorted, decisions: [], skim: [{ area: 'All', summary: 's', files: many }] } } as SortEvent), Stream.never),
  })
  await waitFor(() => expect(screen.getAllByTestId('file')).toHaveLength(30), { timeout: 3000 })
  expect(screen.getAllByTestId('file').every((f) => f.dataset.collapsed === 'false')).toBe(true)
})

test('a chat answer keeps streaming after the panel closes', async () => {
  const gate = Effect.runSync(Deferred.make<void>())
  let interrupted = false
  renderPage({
    ask: () =>
      Stream.concat(
        Stream.make({ _tag: 'Text', delta: 'part one ' } as AskEvent),
        Stream.fromEffect(Deferred.await(gate)).pipe(Stream.flatMap(() => Stream.make({ _tag: 'Text', delta: 'part two' } as AskEvent, { _tag: 'Done', sessionId: 's' } as AskEvent))),
      ).pipe(Stream.onExit((exit) => Effect.sync(() => (interrupted = Exit.hasInterrupts(exit))))),
  })
  await heading('Decision one')
  await userEvent.click(screen.getByRole('button', { name: /Discuss/ }))
  await userEvent.type(screen.getByLabelText('Ask about this decision'), 'why?{Enter}')
  expect(await screen.findByText(/part one/, {}, { timeout: 3000 })).toBeInTheDocument()
  await userEvent.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByLabelText('Ask about this decision')).not.toBeInTheDocument())
  await new Promise((r) => setTimeout(r, 600))
  act(() => Effect.runSync(Deferred.succeed(gate, undefined)))
  await userEvent.click(screen.getByRole('button', { name: /Discuss/ }))
  expect(await screen.findByText(/part one part two/, {}, { timeout: 3000 })).toBeInTheDocument()
  expect(interrupted).toBe(false)
})

test('a question on deleted lines reads the old side, and its answer can go into the review', async () => {
  const targets: AskTarget[] = []
  const { drafts } = renderPage({
    ask: ({ target }) => (targets.push(target), Stream.make({ _tag: 'Text', delta: 'It was unused.' } as AskEvent, { _tag: 'Done', sessionId: 's' } as AskEvent)),
  })
  await heading('Decision one')
  await userEvent.click(await screen.findByRole('button', { name: 'select deleted line in api.ts' }, { timeout: 3000 }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Ask Claude' }), 'why removed?{Enter}')
  await userEvent.click(await screen.findByRole('button', { name: 'Comment with this answer' }, { timeout: 3000 }))
  expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveValue('It was unused.')
  await userEvent.click(screen.getByRole('button', { name: 'Add to review' }))
  await waitFor(() => expect(drafts()).toEqual([expect.objectContaining({ side: 'LEFT', line: 1, body: 'It was unused.' })]))
  expect(targets[0]).toMatchObject({ side: 'LEFT', commit: 'MB' })
})

test('a comment on a line waits in the review until the review is sent', async () => {
  const { drafts, reviews } = renderPage()
  await heading('Decision one')
  await userEvent.click(await screen.findByRole('button', { name: 'comment on line 2 in api.ts' }, { timeout: 3000 }))
  expect(screen.getByRole('tab', { name: 'Comment' })).toHaveAttribute('aria-selected', 'true')
  await userEvent.type(screen.getByRole('textbox', { name: 'Comment' }), 'Use the helper')
  await userEvent.click(screen.getByRole('button', { name: 'Add to review' }))
  expect(await screen.findByText('Use the helper', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByText('Pending')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  expect(screen.getByText('1 pending comment')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Request changes' }))
  await waitFor(() => expect(reviews).toEqual([expect.objectContaining({ event: 'REQUEST_CHANGES', commitId: 'HEAD1', comments: [expect.objectContaining({ path: 'api.ts', line: 2, side: 'RIGHT', body: 'Use the helper' })] })]))
  expect(drafts()).toEqual([])
})

test('pending comments are editable from Review and are not posted until submission', async () => {
  const { drafts, reviews } = renderPage()
  await heading('Decision one')
  await userEvent.click(await screen.findByRole('button', { name: 'comment on line 2 in api.ts' }, { timeout: 3000 }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Comment' }), 'First version')
  await userEvent.click(screen.getByRole('button', { name: 'Add to review' }))
  await userEvent.click(screen.getByRole('button', { name: /^Review/ }))
  await userEvent.click(await screen.findByRole('button', { name: 'Edit pending comment 1' }))
  expect(screen.getByRole('button', { name: 'Request changes' })).toBeDisabled()
  const box = screen.getByRole('textbox', { name: 'Edit pending comment' })
  await userEvent.clear(box)
  await userEvent.type(box, 'Revised version')
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(drafts()).toEqual([expect.objectContaining({ path: 'api.ts', line: 2, body: 'Revised version' })]))
  expect(reviews).toEqual([])
})

test('on your own PR the review can only comment', async () => {
  renderPage({ getPr: () => Effect.succeed({ ...pr, author: 'jorrin' }) })
  await heading('Decision one')
  await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  expect(screen.getByRole('button', { name: 'Comment' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Request changes' })).not.toBeInTheDocument()
})

test('comments already on GitHub show under their line', async () => {
  renderPage({
    getPr: () => Effect.succeed({ ...pr, threads: [{ id: 1, path: 'api.ts', line: 2, side: 'RIGHT', author: 'kees', body: 'Moved from the old page.', inReplyTo: null, createdAt: '2026-10-30T10:00:00Z' }] }),
  })
  await heading('Decision one')
  expect(await screen.findByText('Moved from the old page.', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByText('kees')).toBeInTheDocument()
})

test('a saved conversation shows on its line with the question and the answer', async () => {
  renderPage({ chats: [{ target: { _tag: 'Lines', path: 'api.ts', start: 2, end: 2, side: 'RIGHT', commit: 'HEAD1' }, turns: [{ question: 'why two?', answer: 'Because one was lonely.' }] }] })
  await heading('Decision one')
  expect(await screen.findByText('why two?', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByText('Because one was lonely.')).toBeInTheDocument()
})

test('a question on lines stays above its answer, and follow-ups go below', async () => {
  renderPage()
  await heading('Decision one')
  await userEvent.click(await screen.findByRole('button', { name: 'select deleted line in api.ts' }, { timeout: 3000 }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Ask Claude' }), 'why removed?{Enter}')
  await screen.findByText('Because.', {}, { timeout: 3000 })
  expect(screen.getByText('why removed?')).toBeInTheDocument()
  await userEvent.type(screen.getAllByRole('textbox', { name: 'Ask Claude' })[0]!, 'and then?{Enter}')
  await waitFor(() => expect(screen.getAllByText('Because.')).toHaveLength(2), { timeout: 3000 })
  expect(screen.getByText('why removed?')).toBeInTheDocument()
  expect(screen.getByText('and then?')).toBeInTheDocument()
})

test('accept auto-advances to next open decision', async () => {
  const { setStates } = renderPage()
  await heading('Decision one')
  await userEvent.keyboard('a')
  expect(await heading('Decision two')).toBeInTheDocument()
  await waitFor(() => expect(setStates).toEqual([expect.objectContaining({ headSha: 'HEAD1', decisionId: 'one', state: 'accepted' })]))
})

test('a verdict can be reopened after auto-advance', async () => {
  const { setStates } = renderPage()
  await heading('Decision one')
  await userEvent.keyboard('a')
  await heading('Decision two')
  await userEvent.click(within(screen.getByRole('navigation', { name: 'Review items' })).getByRole('button', { name: 'Decision one' }))
  await heading('Decision one')
  await userEvent.click(screen.getByRole('button', { name: 'Reopen' }))
  await waitFor(() => expect(setStates).toEqual([
    expect.objectContaining({ decisionId: 'one', state: 'accepted' }),
    expect.objectContaining({ decisionId: 'one', state: null }),
  ]))
  expect(screen.queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument()
})

test('skim areas and trusted groups can be accepted as reviewed too', async () => {
  const { setStates } = renderPage()
  await heading('Decision one')
  await userEvent.click(screen.getByRole('button', { name: /Agenda tab/ }))
  await heading('Agenda tab')
  await userEvent.keyboard('a')
  await waitFor(() => expect(setStates).toEqual([expect.objectContaining({ decisionId: 'skim:Agenda tab', state: 'accepted' })]))
})

test('accepting the last open item opens the review to send', async () => {
  renderPage()
  await heading('Decision one')
  await userEvent.keyboard('a')
  await heading('Decision two')
  await userEvent.keyboard('a')
  await heading('Agenda tab')
  expect(screen.queryByRole('textbox', { name: 'Review summary' })).not.toBeInTheDocument()
  await userEvent.keyboard('a')
  expect(await screen.findByRole('textbox', { name: 'Review summary' }, { timeout: 3000 })).toBeInTheDocument()
})

test('a departure says what it departs from, or that no existing code was named', async () => {
  const departs = (id: string, existing: Decision['existing']): Decision => ({ ...decision(id, 'api.ts'), reason: 'departs', existing })
  renderPage({
    sort: Stream.concat(
      Stream.make({ ...done, result: { ...sorted, decisions: [departs('one', { path: 'src/Lock.php', why: 'Locks the row it updates.' }), departs('two', null)] } } as SortEvent),
      Stream.never,
    ),
  })
  await heading('Decision one')
  expect(screen.getByText('Departs from:')).toBeInTheDocument()
  expect(screen.getByText('src/Lock.php')).toBeInTheDocument()
  await userEvent.keyboard('j')
  await heading('Decision two')
  expect(screen.getByText(/did not name the existing code/)).toBeInTheDocument()
})

test('a file collapses from its header, and every file at once', async () => {
  renderPage({ sort: Stream.concat(Stream.make({ ...done, result: { ...sorted, decisions: [], skim: [{ area: 'All', summary: 's', files: paths }] } } as SortEvent), Stream.never) })
  await waitFor(() => expect(screen.getAllByTestId('file')).toHaveLength(3), { timeout: 3000 })
  const collapsed = () => screen.getAllByTestId('file').map((f) => f.dataset.collapsed)
  await userEvent.click(screen.getByRole('button', { name: 'Collapse api.ts' }))
  expect(collapsed()).toEqual(['true', 'false', 'false'])
  // Anywhere on the header, not only its chevron.
  await userEvent.click(screen.getAllByTestId('file')[1]!)
  expect(collapsed()).toEqual(['true', 'true', 'false'])
  await userEvent.click(screen.getAllByTestId('file')[1]!)
  await userEvent.click(screen.getByRole('button', { name: 'Collapse all files' }))
  expect(collapsed()).toEqual(['true', 'true', 'true'])
  await userEvent.click(screen.getByRole('button', { name: 'Expand all files' }))
  expect(collapsed()).toEqual(['false', 'false', 'false'])
})

test('a PR with a description opens on it, video included', async () => {
  const { container } = { container: document.body }
  renderPage({
    getPr: () => Effect.succeed({ ...pr, body: 'Shows the list.' }),
    description: '<p>Shows the list.</p><video src="https://objects.example/v.mp4" controls></video>',
  })
  expect(await heading('Description')).toBeInTheDocument()
  expect(await screen.findByText('Shows the list.', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(container.querySelector('video')?.getAttribute('src')).toBe('https://objects.example/v.mp4')
  await userEvent.keyboard('j')
  expect(await heading('Architecture')).toBeInTheDocument()
  await userEvent.keyboard('j')
  expect(await heading('Decision one')).toBeInTheDocument()
})

test('a moved file shows once, as a rename, even when an older sort listed both its paths', async () => {
  const both: Decision = { ...decision('one', 'api.ts'), files: [{ path: 'old/api.ts', ranges: [] }, { path: 'api.ts', ranges: [] }] }
  const { patches } = renderPage({
    getPr: () => Effect.succeed({ ...pr, files: pr.files.map((f) => (f.path === 'api.ts' ? { ...f, previous: 'old/api.ts' } : f)) }),
    sort: Stream.concat(Stream.make({ ...done, result: { ...sorted, decisions: [both] } } as SortEvent), Stream.never),
  })
  await heading('Decision one')
  await waitFor(() => expect(patches).toContain('old/api.ts => api.ts'), { timeout: 3000 })
  expect(screen.getAllByTestId('file').map((f) => f.textContent)).toEqual(['api.ts'])
})

test('the action bar moves on to the next item', async () => {
  renderPage()
  await heading('Decision one')
  await userEvent.click(screen.getByRole('button', { name: /^Next/ }))
  expect(await heading('Decision two')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /^Next/ }))
  expect(await heading('Agenda tab')).toBeInTheDocument()
})

test('coming back to a PR opens where the review left off, with the unsent summary', async () => {
  renderPage()
  await heading('Decision one')
  await userEvent.keyboard('j')
  await heading('Decision two')
  await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  await userEvent.type(screen.getByRole('textbox', { name: 'Review summary' }), 'Nearly there')
  cleanup()
  renderPage()
  expect(await heading('Decision two')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  expect(screen.getByRole('textbox', { name: 'Review summary' })).toHaveValue('Nearly there')
})

test('review chapters expose matching card titles and mark the selection', async () => {
  const themed = (id: string, theme: string): Decision => ({ ...decision(id, 'api.ts'), theme })
  renderPage({
    sort: Stream.concat(
      Stream.make({ ...done, result: { ...sorted, decisions: [themed('model', 'Data'), themed('client', 'API'), themed('migration', 'Data')] } } as SortEvent),
      Stream.never,
    ),
  })
  await heading('Decision model')
  const nav = screen.getByRole('navigation', { name: 'Review items' })
  const data = within(nav).getByRole('button', { name: /^Data/ })
  const api = within(nav).getByRole('button', { name: /^API/ })
  expect(data).toHaveAttribute('aria-expanded', 'true')
  expect(api).toHaveAttribute('aria-expanded', 'false')
  expect(within(within(nav).getByRole('group', { name: 'Data' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['Decision model', 'Decision migration'])
  await userEvent.click(api)
  expect(await heading('Decision model')).toBeInTheDocument()
  await userEvent.click(within(nav).getByRole('button', { name: 'Decision client' }))
  expect(await heading('Decision client')).toBeInTheDocument()
  expect(within(nav).getByRole('button', { name: 'Decision client' })).toHaveAttribute('aria-current', 'true')
  expect(within(screen.getByRole('region', { name: 'Decision client' })).getByText('note client')).toBeInTheDocument()
  expect(within(nav).queryByRole('group', { name: 'Data' })).toBeNull()
})

test('j and k move between items', async () => {
  renderPage()
  await heading('Decision one')
  await userEvent.keyboard('j')
  expect(await heading('Decision two')).toBeInTheDocument()
  await userEvent.keyboard('k')
  expect(await heading('Decision one')).toBeInTheDocument()
})

test('push back adds a comment to the review; a refused review keeps it', async () => {
  const { drafts } = renderPage({ refuseReview: true })
  await heading('Decision one')
  await userEvent.keyboard('p')
  const box = await screen.findByRole('textbox', { name: 'Comment' })
  await userEvent.type(box, 'Use the core client setup')
  await userEvent.click(screen.getByRole('button', { name: 'Add to review' }))
  await waitFor(() => expect(drafts()).toEqual([expect.objectContaining({ path: 'api.ts', line: 2, body: 'Use the core client setup' })]))
  await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  await userEvent.click(screen.getByRole('button', { name: 'Request changes' }))
  expect(await screen.findByText(/GitHub refused the review/, {}, { timeout: 3000 })).toBeInTheDocument()
  expect(drafts()).toHaveLength(1)
})

test('j and k are ignored while typing', async () => {
  renderPage()
  await heading('Decision one')
  await userEvent.keyboard('p')
  const box = await screen.findByRole('textbox', { name: 'Comment' })
  await userEvent.type(box, 'jk')
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Decision one' })).toBeInTheDocument())
})

test('without a companion, setup says why one is needed and gives the line that installs this release of it', async () => {
  renderPage({ getPr: () => Effect.fail(new CompanionUnavailable({ reason: 'not-installed' })) })
  expect(await screen.findByRole('heading', { name: 'Install the companion' }, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByText(/don't let an extension register one itself/)).toBeInTheDocument()
  expect(screen.getByText(/^curl /).textContent).toBe('curl -fsSL https://github.com/JorrinKievit/pr-review/releases/download/v0.3.0/install.sh | sh -s -- --extension-id test-extension-id')
  expect(screen.getByRole('link', { name: /Open on GitHub/ })).toHaveAttribute('href', 'https://github.com/acme/core/pull/7/files')
})

test('a companion from another release gets the same line to update it', async () => {
  renderPage({ getPr: () => Effect.fail(new CompanionUnavailable({ reason: 'mismatch' })) })
  expect(await screen.findByRole('heading', { name: 'Update the companion' }, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByText(/^curl /).textContent).toMatch(/v0\.3\.0\/install\.sh \| sh/)
})

test('an item changed since it was pushed back opens as a follow-up: what you said, then what changed since', async () => {
  const thread = (id: number, author: string, body: string) => ({ id, path: 'api.ts', line: 2, side: 'RIGHT' as const, author, body, inReplyTo: null, createdAt: '2026-10-28T10:00:00Z' })
  const { bases } = renderPage({
    getPr: () => Effect.succeed({ ...pr, threads: [thread(1, 'jorrin', 'Use the shared client'), thread(2, 'sam', 'Done')] }),
    sort: Stream.concat(Stream.make({ ...done, rereview: { one: { since: 'OLD', was: 'pushed-back' } } } as SortEvent), Stream.never),
  })
  await heading('Decision one')
  const followUp = screen.getByRole('region', { name: 'Follow-up' })
  within(followUp).getByText(/You pushed this back/)
  within(followUp).getByText('Use the shared client')
  expect(within(followUp).queryByText('Done')).toBeNull()
  // Earlier fetches are the unsorted list, before the sort arrived.
  await waitFor(() => expect(bases.at(-1)).toBe('OLD'))
  await userEvent.click(screen.getByRole('button', { name: 'Show the whole change' }))
  screen.getByRole('button', { name: 'Show only what changed since' })
  // Deciding again ends the follow-up.
  await userEvent.click(screen.getByRole('button', { name: /Resolved/ }))
  await heading('Decision two')
  await userEvent.click(screen.getByRole('button', { name: /Decision one/ }))
  await heading('Decision one')
  expect(screen.queryByRole('region', { name: 'Follow-up' })).toBeNull()
})

test('sidebar says how many decisions changed since you looked', async () => {
  renderPage({ sort: Stream.concat(Stream.make({ ...done, rereview: { one: { since: 'OLD', was: 'accepted' }, two: { since: 'OLD', was: 'accepted' } } } as SortEvent), Stream.never) })
  await heading('Decision one')
  screen.getByText('2 decisions changed since you looked')
})

const finding = (o: Pick<Finding, 'id' | 'decisionId' | 'severity' | 'title'> & Partial<Finding>): Finding => ({
  pr: 7, axis: 'standards', kind: 'design', take: `take ${o.id}`, evidence: [], alternative: null, comment: null, anchor: null, handledIn: null, verified: true, ...o,
})
const decisionOpinion = (decisionId: string, findings: Finding[], authorCase = `case ${decisionId}`): DecisionOpinion => ({ decisionId, authorCase, checked: null, findings, deep: false })
const opinion: PrOpinion = {
  headSha: 'HEAD1', ticket: null, ticketNote: '', stackHeads: {},
  decisions: [
    decisionOpinion(
      'one',
      [
        finding({ id: 'f1', decisionId: 'one', severity: 'ask', title: 'Name the timeout', verified: false }),
        finding({
          id: 'f2', decisionId: 'one', severity: 'should', kind: 'reuse', title: 'Use the shared client',
          evidence: [
            { ref: 'base', path: 'src/client.ts', line: 4, quote: 'export const client = make()' },
            { ref: 'docs', path: 'TanStack Query', line: 0, quote: 'one QueryClient per app' },
          ],
          alternative: 'Import client from src/client.ts.', comment: 'Could this use the shared client?', anchor: { path: 'api.ts', line: 2 },
        }),
      ],
      'Keeps the client next to its only caller.',
    ),
    decisionOpinion('two', [finding({ id: 'f3', decisionId: 'two', severity: 'blocks', title: 'Drops the permission check', handledIn: null })]),
  ],
}
const nav = () => screen.getByRole('navigation', { name: 'Review items' })
/** The pills under the open item's title. */
const pills = () => screen.getByRole('group', { name: 'Review details' })
const sidebarDecisions = () => within(within(nav()).getByRole('group', { name: 't' })).getAllByRole('button').map((b) => b.textContent?.replace(/(Blocks|Should fix|Ask)$/, ''))
/** Decision two blocks merge, so the page opens on it; Decision one is next. */
const openDecisionOne = async () => {
  await heading('Decision two')
  await userEvent.keyboard('j')
  return heading('Decision one')
}

const phase = (o: Omit<Phase, 'workers'> & Partial<Phase>): Phase => ({ workers: [], ...o })

test("shows phases with counts and the worker's current decision while preparing", async () => {
  const t0 = Date.now() - 65_000
  const at = (ms: number) => new Date(t0 + ms).toISOString()
  renderPage({
    review: Stream.concat(
      Stream.make({
        _tag: 'Preparing',
        phases: [
          phase({ id: 'fetch', label: 'Fetching #7: Settings shell', state: 'done', startedAt: at(0), endedAt: at(2000) }),
          phase({ id: 'sort', label: 'Sorting 42 files', state: 'done', startedAt: at(2000), endedAt: at(50_000) }),
          phase({
            id: 'opinion', label: 'Judging 6 decisions', state: 'running', startedAt: at(50_000),
            workers: [{ account: 'Claude', current: 'Judging 3 of 6: Second bracket/token system', step: 'Read src/tokens.ts', recent: ['Grep "bracket"', 'Read AGENTS.md'] }],
          }),
        ],
      } as ReviewEvent),
      Stream.never,
    ),
  })
  const list = await screen.findByRole('list', { name: 'Preparing the review' }, { timeout: 3000 })
  expect(screen.getByRole('heading', { name: 'Settings shell' })).toBeInTheDocument()
  const rows = within(list).getAllByRole('listitem')
  expect(rows[0]).toHaveTextContent('Fetching #7: Settings shell0:02')
  expect(rows[1]).toHaveTextContent('Sorting 42 files0:48')
  expect(rows[2]).toHaveTextContent(/Judging 6 decisions0:1\d/)
  within(rows[2]!).getByText('Judging 3 of 6: Second bracket/token system')
  within(rows[2]!).getByText('Read src/tokens.ts')
  // Latest first under the step.
  expect(within(rows[2]!).getByText('Read AGENTS.md').compareDocumentPosition(within(rows[2]!).getByText('Grep "bracket"'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(screen.queryByText(/Sorting…|Working…/)).toBeNull()
  expect(screen.queryByRole('navigation', { name: 'Review items' })).toBeNull()
})

test('renders the review once on Done, ordered by severity', async () => {
  const gate = Effect.runSync(Deferred.make<void>())
  renderPage({
    opinion: { cached: opinion },
    sort: Stream.concat(Stream.make({ _tag: 'Running', startedAt: new Date().toISOString(), step: 'Read api.ts' } as SortEvent), Stream.fromEffect(Effect.as(Deferred.await(gate), done))).pipe(Stream.concat(Stream.never)),
  })
  expect(await screen.findByText('Read api.ts', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.queryByRole('navigation', { name: 'Review items' })).toBeNull()
  act(() => Effect.runSync(Deferred.succeed(gate, undefined)))
  // Two blocks merge, one should be fixed: two comes first though the sort named one first.
  expect(await heading('Decision two')).toBeInTheDocument()
  expect(sidebarDecisions()).toEqual(['Decision two', 'Decision one'])
  expect(within(pills()).getByText('Blocks merge')).toBeInTheDocument()
  expect(within(pills()).getByText('Shared layer')).not.toHaveClass('text-destructive')
  expect(screen.queryByText("Claude's findings")).toBeNull()
  await userEvent.keyboard('j')
  await heading('Decision one')
  expect(within(pills()).getByText('Should fix')).toBeInTheDocument()
})

test("a decision without findings looks right", async () => {
  renderPage({ opinion: { cached: { ...opinion, decisions: [decisionOpinion('one', []), opinion.decisions[1]!] } } })
  await openDecisionOne()
  expect(within(pills()).getByText('Looks right')).toBeInTheDocument()
})

test("a verdict doesn't reorder the sidebar", async () => {
  renderPage({ opinion: { cached: opinion } })
  await heading('Decision two')
  await userEvent.click(within(screen.getByRole('region', { name: 'Drops the permission check' })).getByRole('button', { name: 'Dismiss' }))
  expect(await screen.findByText('1 dismissed', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(within(pills()).getByText('Looks right')).toBeInTheDocument()
  await userEvent.keyboard('a')
  await heading('Decision one')
  expect(sidebarDecisions()).toEqual(['Decision two', 'Decision one'])
})

test('quick review shows one Changes item', async () => {
  const quick: SortResult = {
    ...sorted, quick: true, decisions: [],
    skim: [{ area: 'Changes', summary: 'Adds the settings shell.', files: ['api.ts', 'page.tsx'] }],
    trusted: [{ group: 'tests', why: 'Tests only.', files: ['cohesion.ts'] }],
  }
  const take: PrOpinion = { ...opinion, decisions: [decisionOpinion('changes', [finding({ id: 'q1', decisionId: 'changes', severity: 'should', title: 'Name the route' })], 'Small and contained.')] }
  renderPage({ opinion: { cached: take }, sort: Stream.concat(Stream.make({ ...done, result: quick } as SortEvent), Stream.never) })
  expect(await heading('Changes')).toBeInTheDocument()
  expect(within(nav()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Architecture', 'Changes2', 'Tests1'])
  screen.getByText('Adds the settings shell.')
  screen.getByText('Small and contained.')
  within(screen.getByRole('region', { name: 'Name the route' })).getByText('Should fix')
  await waitFor(() => expect(screen.getAllByTestId('file').map((e) => e.textContent)).toEqual(['api.ts', 'page.tsx']))
})

test('opinion error shows the sort and a retry', async () => {
  const { opinionRuns, reviewCalls } = renderPage({ opinionError: 'The agent timed out', opinion: { run: opinion } })
  expect(await heading('Decision one')).toBeInTheDocument()
  screen.getByText(/Claude's opinion failed: The agent timed out/)
  expect(screen.queryByRole('button', { name: "Claude's opinion" })).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(opinionRuns).toContain(true))
  await waitFor(() => expect(reviewCalls()).toBe(2), { timeout: 3000 })
  await waitFor(() => expect(screen.queryByText(/Claude's opinion failed/)).toBeNull(), { timeout: 3000 })
  // The review that comes back ranks by the opinion.
  await waitFor(() => expect(sidebarDecisions()).toEqual(['Decision two', 'Decision one']), { timeout: 3000 })
})

test('decision shows its findings with evidence and Use as comment saves a draft at the anchor', async () => {
  const { drafts, stateCalls } = renderPage({ opinion: { cached: opinion } })
  await openDecisionOne()
  expect(screen.getByText('Keeps the client next to its only caller.')).toBeInTheDocument()
  const shared = screen.getByRole('region', { name: 'Use the shared client' })
  within(shared).getByText('Should fix')
  within(shared).getByText('src/client.ts:4')
  within(shared).getByText('export const client = make()')
  within(shared).getByText(/TanStack Query/)
  within(shared).getByText('Import client from src/client.ts.')
  within(screen.getByRole('region', { name: 'Name the timeout' })).getByText('not verified')
  expect(within(shared).queryByText('not verified')).toBeNull()
  await userEvent.click(within(shared).getByRole('button', { name: 'Use as comment' }))
  await waitFor(() => expect(drafts()).toEqual([expect.objectContaining({ path: 'api.ts', line: 2, side: 'RIGHT', body: 'Could this use the shared client?' })]))
  await waitFor(() => expect(stateCalls).toEqual([expect.objectContaining({ headSha: 'HEAD1', findingId: 'f2', state: 'posted' })]))
})

test('a finding without an anchor offers its comment to copy', async () => {
  const writeText = vi.fn(async (_: string) => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  const loose = { ...opinion, decisions: [decisionOpinion('one', [finding({ id: 'f1', decisionId: 'one', severity: 'ask', title: 'Name the timeout', comment: 'Name it?' })])] }
  const { drafts } = renderPage({ opinion: { cached: loose } })
  await heading('Decision one')
  const card = screen.getByRole('region', { name: 'Name the timeout' })
  expect(within(card).queryByRole('button', { name: 'Use as comment' })).toBeNull()
  await userEvent.click(within(card).getByRole('button', { name: 'Copy comment' }))
  expect(writeText).toHaveBeenCalledWith('Name it?')
  expect(drafts()).toEqual([])
})

test('dismiss folds the finding away', async () => {
  const { stateCalls } = renderPage({ opinion: { cached: opinion } })
  await openDecisionOne()
  await userEvent.click(within(screen.getByRole('region', { name: 'Name the timeout' })).getByRole('button', { name: 'Dismiss' }))
  expect(await screen.findByText('1 dismissed', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Name the timeout' })).toBeNull()
  expect(stateCalls).toEqual([expect.objectContaining({ findingId: 'f1', state: 'dismissed' })])
})

test('dig deeper replaces the findings', async () => {
  const gate = Effect.runSync(Deferred.make<void>())
  const deep: DecisionOpinion = { ...decisionOpinion('one', [finding({ id: 'd1', decisionId: 'one', severity: 'blocks', title: 'Races the save' })]), deep: true }
  renderPage({
    opinion: { cached: opinion },
    deeper: () =>
      Stream.make({ _tag: 'Running', startedAt: new Date().toISOString(), step: 'Reading the callers' } as DeeperEvent).pipe(
        Stream.concat(Stream.fromEffect(Effect.as(Deferred.await(gate), { _tag: 'Done', opinion: deep } as DeeperEvent))),
      ),
  })
  await openDecisionOne()
  await userEvent.click(screen.getByRole('button', { name: 'Dig deeper' }))
  expect(await screen.findByText('Reading the callers', {}, { timeout: 3000 })).toBeInTheDocument()
  act(() => Effect.runSync(Deferred.succeed(gate, undefined)))
  expect(await screen.findByRole('region', { name: 'Races the save' }, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByText('Deeper look')).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Use the shared client' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Dig deeper' })).toBeNull()
})

test('on-demand mode shows the button', async () => {
  const { opinionRuns } = renderPage({ opinion: { run: opinion } })
  await heading('Decision one')
  const button = await screen.findByRole('button', { name: "Claude's opinion" }, { timeout: 3000 })
  await new Promise((r) => setTimeout(r, 100))
  expect(opinionRuns).not.toContain(true)
  await userEvent.click(button)
  expect(opinionRuns.filter((r) => r)).toEqual([true])
  expect(await screen.findByText('Reading the rules', {}, { timeout: 3000 })).toBeInTheDocument()
  // The findings fill in where the reviewer is; nothing moves.
  expect(await screen.findByRole('region', { name: 'Use the shared client' }, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Decision one' })).toBeInTheDocument()
  expect(sidebarDecisions()).toEqual(['Decision one', 'Decision two'])
  expect(screen.queryByRole('button', { name: "Claude's opinion" })).toBeNull()
})

test('stack moved line offers a re-run', async () => {
  const entry = (number: number, baseRef: string, headRef: string, headSha: string) => ({ number, title: `#${number}`, baseRef, headRef, headSha })
  const { opinionRuns } = renderPage({
    getPr: () => Effect.succeed({ ...pr, stack: [entry(7, 'master', 'h', 'HEAD1'), entry(8, 'h', 'h2', 'NEW')] }),
    opinion: { cached: { ...opinion, stackHeads: { '8': 'OLD' } }, run: { ...opinion, stackHeads: { '8': 'NEW' } } },
  })
  expect(await screen.findByText('The stack moved since this opinion.', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(opinionRuns).not.toContain(true)
  await userEvent.click(screen.getByRole('button', { name: 'Run again' }))
  await waitFor(() => expect(opinionRuns).toContain(true))
  await waitFor(() => expect(screen.queryByText('The stack moved since this opinion.')).toBeNull())
  expect(opinionRuns.filter((r) => r)).toEqual([true])
})

test('the stack moved line comes back when the stack moved again during a run', async () => {
  const entry = (number: number, baseRef: string, headRef: string, headSha: string) => ({ number, title: `#${number}`, baseRef, headRef, headSha })
  const { opinionRuns } = renderPage({
    getPr: () => Effect.succeed({ ...pr, stack: [entry(7, 'master', 'h', 'HEAD1'), entry(8, 'h', 'h2', 'NEW')] }),
    opinion: { cached: { ...opinion, stackHeads: { '8': 'OLD' } }, run: { ...opinion, stackHeads: { '8': 'OLDER' } } },
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Run again' }, { timeout: 3000 }))
  await waitFor(() => expect(opinionRuns).toContain(true))
  expect(await screen.findByRole('button', { name: 'Run again' }, { timeout: 3000 })).toBeInTheDocument()
})

test('an opinion carried from an earlier push says so and still offers a run that replaces it', async () => {
  const { opinionRuns } = renderPage({ opinion: { cached: { ...opinion, carriedFrom: 'OLD' }, run: opinion } })
  expect(await screen.findByText('Opinion carried over from an earlier push for 2 decisions', {}, { timeout: 3000 })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: "Claude's opinion" }))
  await waitFor(() => expect(opinionRuns).toContain(true))
  await waitFor(() => expect(screen.queryByText(/Opinion carried over/)).toBeNull())
  expect(screen.queryByRole('button', { name: "Claude's opinion" })).toBeNull()
})

test('Make it a rule on a posted finding shows the drafted patch', async () => {
  const { ruleTexts } = renderPage({ opinion: { cached: opinion } })
  await openDecisionOne()
  const shared = screen.getByRole('region', { name: 'Use the shared client' })
  expect(within(shared).queryByRole('button', { name: 'Make it a rule' })).toBeNull()
  await userEvent.click(within(shared).getByRole('button', { name: 'Use as comment' }))
  await userEvent.click(await within(shared).findByRole('button', { name: 'Make it a rule' }))
  const dialog = await within(shared).findByRole('dialog', { name: 'Make it a rule' }, { timeout: 3000 })
  expect(ruleTexts).toEqual([expect.stringContaining('Use the shared client')])
  const patchText = () => within(dialog).getByLabelText('Patch').textContent
  await waitFor(() => expect(patchText()).toContain('+- Reuse the shared client.'))
  expect(patchText()).toContain('--- a/AGENTS.md')
  expect(within(dialog).getByText('rules/reuse-the-shared-client')).toBeInTheDocument()
  expect(within(dialog).queryByText('Patch assumes a new file')).toBeNull()
  await userEvent.type(within(dialog).getByLabelText('Rule'), ' Always.')
  expect(patchText()).toContain('+- Reuse the shared client. Always.')
  await userEvent.clear(within(dialog).getByLabelText('File'))
  await userEvent.type(within(dialog).getByLabelText('File'), '.agents/api.md')
  expect(within(dialog).getByText('Patch assumes a new file')).toBeInTheDocument()
  expect(patchText()).toContain('--- /dev/null')
})

test('Make it a rule is offered on the reviewer\'s own line comments only', async () => {
  const t = (id: number, author: string) => ({ id, path: 'api.ts', line: 2, side: 'RIGHT' as const, author, body: `by ${author}`, inReplyTo: null, createdAt: '2026-10-30T10:00:00Z' })
  const { ruleTexts } = renderPage({ getPr: () => Effect.succeed({ ...pr, threads: [t(1, 'jorrin'), t(2, 'kees')] }) })
  await heading('Decision one')
  const buttons = await screen.findAllByRole('button', { name: 'Make it a rule' })
  expect(buttons).toHaveLength(1)
  await userEvent.click(buttons[0]!)
  expect(await screen.findByRole('dialog', { name: 'Make it a rule' }, { timeout: 3000 })).toBeInTheDocument()
  expect(ruleTexts).toEqual(['by jorrin'])
})

test('the review opens at the sort while decisions are judged, and fills in without reordering', async () => {
  const gate = Deferred.makeUnsafe<void>()
  const review = (decisions: DecisionOpinion[], judging: boolean): ReviewEvent => ({
    _tag: 'Done', sort: sorted, state: {}, findingStates: {}, opinion: { ...opinion, decisions }, ...(judging ? { judging } : {}),
  })
  const one = decisionOpinion('one', [finding({ id: 'f1', decisionId: 'one', severity: 'ask', title: 'Name the timeout' })])
  const two = decisionOpinion('two', [finding({ id: 'f2', decisionId: 'two', severity: 'blocks', title: 'Races the save' })])
  renderPage({
    review: Stream.make(review([one], true)).pipe(
      Stream.concat(Stream.fromEffect(Effect.as(Deferred.await(gate), review([one, two], false)))),
      Stream.concat(Stream.never),
    ),
  })
  expect(await heading('Decision one')).toBeInTheDocument()
  expect(await screen.findByText('Name the timeout', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByText('Judging decisions: 1 of 2 done')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: "Claude's opinion" })).toBeNull()
  await userEvent.keyboard('j')
  expect(await heading('Decision two')).toBeInTheDocument()
  expect(screen.getByText('Claude is judging this decision')).toBeInTheDocument()

  await act(async () => void Effect.runSync(Deferred.succeed(gate, undefined)))
  expect(await screen.findByText('Races the save', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.queryByText(/Judging decisions/)).toBeNull()
  // Two now ranks first by severity, but the page keeps the order it opened with.
  await userEvent.keyboard('k')
  expect(await heading('Decision one')).toBeInTheDocument()
})

const archMap: ArchitectureMap = {
  heads: { 7: 'HEAD1' },
  summary: 'The API now writes usage.',
  nodes: [
    { id: 'api', kind: 'endpoint', name: 'Usage API', status: 'changed', what: 'Records each chargeable turn.', paths: ['api.ts'], prs: [7] },
    { id: 'usage', kind: 'table', name: 'usage_events', status: 'new', what: 'One row per turn.', paths: ['db/usage.sql'], prs: [7] },
    { id: 'old', kind: 'module', name: 'Legacy meter', status: 'removed', what: 'Counted turns in memory.', paths: ['meter.ts'], prs: [7] },
  ],
  edges: [{ from: 'api', to: 'usage', kind: 'write', method: null, status: 'new', prs: [7], evidence: { ref: 'head', path: 'api.ts', line: 12, quote: 'usage.insert(row)' } }],
  dropped: { nodes: 0, edges: 2 },
}

test('the architecture view lists the architecture decisions before anything is mapped, and never opens first', async () => {
  const { architectureCalls } = renderPage()
  // Without a description the PR still opens on its first decision.
  expect(await heading('Decision one')).toBeInTheDocument()
  await userEvent.click(within(nav()).getByRole('button', { name: 'Architecture' }))
  expect(await heading('Architecture')).toBeInTheDocument()
  const list = screen.getByRole('region', { name: 'Architecture decisions' })
  expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['Decision onenote one', 'Decision twonote two'])
  expect(await screen.findByRole('button', { name: 'Map the architecture' })).toBeInTheDocument()
  // Looking costs nothing: only the cache was read.
  expect(architectureCalls).toEqual([{ stack: false, run: false }])
  await userEvent.click(within(list).getByRole('button', { name: /Decision two/ }))
  expect(await heading('Decision two')).toBeInTheDocument()
})

test('mapping draws the components and relations, and a component links to its decisions', async () => {
  const { architectureCalls } = renderPage({ architecture: archMap })
  await heading('Decision one')
  await userEvent.click(within(nav()).getByRole('button', { name: 'Architecture' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Map the architecture' }))
  expect(await screen.findByText('The API now writes usage.', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(architectureCalls).toContainEqual({ stack: false, run: true })
  const graph = screen.getByRole('group', { name: 'Architecture map' })
  expect(within(graph).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
    'Usage API db write usage_events, new',
    'Usage API, endpoint, changed',
    'usage_events, table in db, new',
    'Legacy meter, module, removed',
  ])
  expect(screen.getByText(/Left out: 2 relations/)).toBeInTheDocument()
  // One PR: nothing to colour by.
  expect(screen.queryByRole('group', { name: 'Colour by' })).toBeNull()
  expect(within(screen.getByRole('region', { name: 'Tables' })).getByText('One row per turn.')).toBeInTheDocument()

  await userEvent.click(within(graph).getByRole('button', { name: /db write/ }))
  const details = screen.getByRole('complementary', { name: 'Details' })
  expect(within(details).getByText('api.ts:12')).toBeInTheDocument()
  expect(within(details).getByLabelText('Cited line').textContent).toBe('usage.insert(row)')

  await userEvent.click(within(graph).getByRole('button', { name: /^Usage API, endpoint/ }))
  expect(within(details).getByText('Records each chargeable turn.')).toBeInTheDocument()
  const related = within(details).getByRole('list', { name: 'Related decisions' })
  expect(within(related).getAllByRole('button').map((b) => b.textContent)).toEqual(['Decision one'])
  await userEvent.click(within(related).getByRole('button'))
  expect(await heading('Decision one')).toBeInTheDocument()
})

test('a map still running shows as running after leaving the view and coming back', async () => {
  const gate = Deferred.makeUnsafe<void>()
  const { architectureCalls } = renderPage({ architecture: archMap, architectureGate: gate })
  await heading('Decision one')
  await userEvent.click(within(nav()).getByRole('button', { name: 'Architecture' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Map the architecture' }))
  expect(await screen.findByText(/Mapping: Reading the diff/)).toBeInTheDocument()
  await userEvent.keyboard('j')
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Architecture' })).toBeNull())
  await userEvent.click(within(nav()).getByRole('button', { name: 'Architecture' }))
  expect(await screen.findByText(/Mapping: Reading the diff/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Map the architecture' })).toBeNull()
  expect(architectureCalls.filter((c) => c.run)).toHaveLength(1)
  await act(async () => void Effect.runSync(Deferred.succeed(gate, undefined)))
  expect(await screen.findByRole('group', { name: 'Architecture map' }, { timeout: 3000 })).toBeInTheDocument()
})

test('a map that failed says why and can be tried again', async () => {
  renderPage({ architecture: archMap, architectureFails: 1 })
  await heading('Decision one')
  await userEvent.click(within(nav()).getByRole('button', { name: 'Architecture' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Map the architecture' }))
  expect(await screen.findByText(/The map failed: Claude took longer than 10 minutes/, {}, { timeout: 3000 })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByRole('group', { name: 'Architecture map' }, { timeout: 3000 })).toBeInTheDocument()
})

test('a review opened while the sort is still writing shows each decision it adds', async () => {
  const gate = Deferred.makeUnsafe<void>()
  const soFar: ReviewEvent = { _tag: 'Done', sort: { ...sorted, decisions: sorted.decisions.slice(0, 1) }, state: {}, findingStates: {}, opinion: null, judging: true }
  renderPage({
    review: Stream.make(soFar).pipe(
      Stream.concat(Stream.fromEffect(Effect.as(Deferred.await(gate), { ...soFar, sort: sorted }))),
      Stream.concat(Stream.never),
    ),
  })
  expect(await heading('Decision one')).toBeInTheDocument()
  await act(async () => void Effect.runSync(Deferred.succeed(gate, undefined)))
  await userEvent.keyboard('j')
  expect(await heading('Decision two')).toBeInTheDocument()
})

describe('file sheet', () => {
  /** Decision one blocks, so the page opens on it; its finding cites a line in the PR and one in a file it leaves alone. */
  const cited: PrOpinion = {
    ...opinion,
    decisions: [
      decisionOpinion('one', [
        finding({
          id: 'f1', decisionId: 'one', severity: 'blocks', title: 'Repeats the checker',
          evidence: [
            { ref: 'head', path: 'api.ts', line: 2, quote: 'two' },
            { ref: 'head', path: 'api.ts', line: 1, quote: 'one' },
            { ref: 'base', path: 'src/client.ts', line: 4, quote: 'export const client = make()' },
            { ref: 'docs', path: 'TanStack Query', line: 0, quote: 'one QueryClient per app' },
          ],
          alternative: 'Let the check own it.', comment: 'Could the check produce this?', anchor: { path: 'api.ts', line: 2 },
        }),
      ]),
      decisionOpinion('two', [
        finding({ id: 'f2', decisionId: 'two', severity: 'ask', title: 'Also on this file', evidence: [{ ref: 'head', path: 'api.ts', line: 1, quote: 'one' }] }),
        finding({ id: 'f3', decisionId: 'two', severity: 'ask', title: 'Dismissed one', evidence: [{ ref: 'head', path: 'api.ts', line: 1, quote: 'one' }] }),
      ]),
    ],
  }
  const sheet = (path: string) => screen.findByRole('dialog', { name: path }, { timeout: 3000 })

  test('opens a cited file on its line and closes on escape', async () => {
    const { fileViews } = renderPage({ opinion: { cached: cited } })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    const dialog = await sheet('api.ts')
    expect(within(within(dialog).getByRole('banner')).getByText('Repeats the checker')).toBeInTheDocument()
    expect(within(dialog).getByText('at head')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: 'Open on GitHub' })).toHaveAttribute('href', 'https://github.com/acme/core/blob/HEAD1/api.ts#L2')
    expect(fileViews.at(-1)).toMatchObject({ path: 'api.ts', side: 'RIGHT', line: 2, headSha: 'HEAD1', mergeBase: 'MB' })
    const file = await within(dialog).findByTestId('file', {}, { timeout: 3000 })
    expect(file.dataset.css).toContain('[data-line="2"]:not([data-line-type="change-deletion"])')
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'api.ts' })).not.toBeInTheDocument()
  })

  test('a base citation reads the old side and says so', async () => {
    const { fileViews } = renderPage({ opinion: { cached: cited } })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'src/client.ts:4' }, { timeout: 3000 }))
    const dialog = await sheet('src/client.ts')
    expect(within(dialog).getByText('before the change')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: 'Open on GitHub' })).toHaveAttribute('href', 'https://github.com/acme/core/blob/MB/src/client.ts#L4')
    expect(fileViews.at(-1)).toMatchObject({ path: 'src/client.ts', side: 'LEFT', line: 4 })
    const file = await within(dialog).findByTestId('file', {}, { timeout: 3000 })
    expect(file.dataset.css).toContain('[data-line-type="change-deletion"][data-line="4"]')
    // An unchanged line keeps its old number beside the new one; a window or a file outside the PR has only such rows.
    expect(file.dataset.css).toContain('[data-line-type="context"][data-alt-line="4"]')
  })

  test('a second citation on the open file moves the highlight without reloading the file', async () => {
    const { fileViews } = renderPage({ opinion: { cached: cited } })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    const dialog = await sheet('api.ts')
    const file = await within(dialog).findByTestId('file', {}, { timeout: 3000 })
    await userEvent.click(screen.getByRole('button', { name: 'api.ts:1' }))
    await waitFor(() => expect(within(dialog).getByTestId('file').dataset.css).toContain('[data-line="1"]:not('))
    expect(within(dialog).getByTestId('file')).toBe(file)
    expect(fileViews).toHaveLength(2)
  })

  test('a renamed file is asked for with its old path', async () => {
    const { fileViews } = renderPage({ opinion: { cached: cited }, getPr: () => Effect.succeed({ ...pr, files: [{ path: 'api.ts', previous: 'old.ts', additions: 1, deletions: 0 }, ...pr.files.slice(1)] }) })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    await sheet('api.ts')
    await waitFor(() => expect(fileViews.at(-1)).toMatchObject({ path: 'api.ts', previous: 'old.ts' }))
  })

  test('a file outside the PR takes questions but no comments', async () => {
    renderPage({ opinion: { cached: cited }, fileView: (p) => ({ patch: patch(p.path), inPr: false, window: null }) })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    const dialog = await sheet('api.ts')
    const file = await within(dialog).findByTestId('file', {}, { timeout: 3000 })
    expect(file.dataset.gutter).toBe('false')
    await userEvent.click(within(dialog).getByRole('button', { name: 'select deleted line in api.ts' }))
    expect(within(dialog).getByRole('textbox', { name: 'Ask Claude' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('tab', { name: 'Comment' })).toBeNull()
  })

  test('p closes the sheet so the comment box is in view', async () => {
    renderPage({ opinion: { cached: cited } })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    await sheet('api.ts')
    await userEvent.keyboard('p')
    expect(screen.queryByRole('dialog', { name: 'api.ts' })).not.toBeInTheDocument()
    expect(await screen.findByRole('textbox', { name: 'Comment' })).toBeInTheDocument()
  })

  test('a file outside the PR says so', async () => {
    renderPage({ opinion: { cached: cited }, fileView: (p) => ({ patch: patch(p.path), inPr: false, window: null }) })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    expect(await within(await sheet('api.ts')).findByText('not changed by this PR', {}, { timeout: 3000 })).toBeInTheDocument()
  })

  test('a window says which lines it shows', async () => {
    renderPage({ opinion: { cached: cited }, fileView: (p) => ({ patch: patch(p.path), inPr: true, window: { from: 2850, to: 3150, total: 6000 } }) })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    expect(await within(await sheet('api.ts')).findByText('Lines 2850–3150 of 6000', {}, { timeout: 3000 })).toBeInTheDocument()
  })

  test('j closes the sheet and the comment box and moves on', async () => {
    renderPage({ opinion: { cached: cited } })
    await heading('Decision one')
    await userEvent.keyboard('p')
    expect(await screen.findByRole('textbox', { name: 'Comment' })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    await sheet('api.ts')
    await userEvent.keyboard('j')
    expect(screen.queryByRole('dialog', { name: 'api.ts' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Comment' })).not.toBeInTheDocument()
    await heading('Decision two')
  })

  test("the findings that cite the file sit under their lines as Claude's bubbles", async () => {
    const { drafts, stateCalls } = renderPage({ opinion: { cached: cited }, findingStates: { f3: 'dismissed' } })
    await heading('Decision one')
    await userEvent.click(await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 }))
    const dialog = await sheet('api.ts')
    // Two citations of f1 on this file, one of f2 from the other decision; the dismissed f3 stays out.
    const bubbles = await within(dialog).findAllByRole('article', { name: /Claude:/ }, { timeout: 3000 })
    expect(bubbles.map((b) => b.getAttribute('aria-label'))).toEqual(['Claude: Repeats the checker', 'Claude: Repeats the checker', 'Claude: Also on this file'])
    expect(within(bubbles[0]!).getByText('take f1')).toBeInTheDocument()
    expect(within(bubbles[0]!).getByText('Let the check own it.')).toBeInTheDocument()
    expect(within(dialog).queryByText('Dismissed one')).toBeNull()
    await userEvent.click(within(bubbles[0]!).getByRole('button', { name: 'Use as comment' }))
    await waitFor(() => expect(drafts()).toEqual([expect.objectContaining({ path: 'api.ts', line: 2, body: 'Could the check produce this?' })]))
    expect(stateCalls).toContainEqual(expect.objectContaining({ findingId: 'f1', state: 'posted' }))
  })

  test('docs evidence is not a link', async () => {
    renderPage({ opinion: { cached: cited } })
    await heading('Decision one')
    await screen.findByRole('button', { name: 'api.ts:2' }, { timeout: 3000 })
    expect(screen.getByText('TanStack Query: one QueryClient per app')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /TanStack/ })).toBeNull()
  })
})
