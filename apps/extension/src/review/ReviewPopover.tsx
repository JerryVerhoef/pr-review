import { useAtomSet } from '@effect/atom-react'
import { Popover } from '@base-ui/react/popover'
import type { PrRef, PrView } from '@pr-review/domain'
import { Exit } from 'effect'
import { useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useAtoms } from '../atoms.ts'
import { useRemembered } from '../remembered.ts'
import { errorOf } from '../result.ts'
import { Button } from '../ui/index.tsx'
import { useDrafts } from './drafts.ts'

type Event = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
const eventLabel: Record<Event, string> = { APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes', COMMENT: 'Comment' }
const doneLabel: Record<Event, string> = { APPROVE: 'Approved', REQUEST_CHANGES: 'Changes requested', COMMENT: 'Review sent' }

/** Sends the pending comments with a verdict as one GitHub review. Authors can only comment on their own PR. */
export function ReviewPopover({ prRef, pr, onSent, ...control }: { prRef: PrRef; pr: PrView; open?: boolean; onOpenChange?: (open: boolean) => void; onSent?: () => void }) {
  const { submitReviewAtom } = useAtoms()
  const submit = useAtomSet(submitReviewAtom, { mode: 'promiseExit' })
  const { drafts, edit } = useDrafts(prRef)
  const [editing, setEditing] = useState<{ id: string; body: string }>()
  const [ownOpen, setOwnOpen] = useState(false)
  const open = control.open ?? ownOpen
  const changeOpen = control.onOpenChange ?? setOwnOpen
  const setOpen = (next: boolean) => {
    if (!next) setEditing(undefined)
    changeOpen(next)
  }
  const [body, setBody] = useRemembered(`summary:${prRef.host}/${prRef.owner}/${prRef.repo}#${prRef.number}`, '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const trigger = useRef<HTMLButtonElement>(null)
  // In the stack view the trigger scrolls with the pane; opened off-screen, the popup stays hidden and unfocused.
  useLayoutEffect(() => {
    if (open) trigger.current?.scrollIntoView({ block: 'nearest' })
  }, [open])
  const own = pr.author === pr.viewer
  const events: ReadonlyArray<Event> = own ? ['COMMENT'] : ['COMMENT', 'REQUEST_CHANGES', 'APPROVE']
  const empty = !body.trim() && drafts.length === 0

  const send = async (event: Event) => {
    setBusy(true)
    setError(undefined)
    const exit = await submit({ ref: prRef, event, body, commitId: pr.headSha })
    setBusy(false)
    if (Exit.isSuccess(exit)) {
      toast(doneLabel[event])
      setOpen(false)
      setBody('')
      onSent?.()
      return
    }
    const e = errorOf(exit.cause) as { _tag?: string; message?: string } | undefined
    setError(
      e?._tag === 'ReviewRejected'
        ? `${e.message}. Your comments are kept.`
        : 'The review was not sent. Your comments are kept. Try again.',
    )
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={trigger}
        render={
          <Button size="xs">
            Review{drafts.length > 0 && <span className="rounded-sm bg-primary-foreground/20 px-1 tabular-nums">{drafts.length}</span>}
          </Button>
        }
      />
      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align="end" className="z-50">
          <Popover.Popup className="w-80 rounded-lg border border-border bg-popover p-2.5 text-popover-foreground shadow-lg outline-none">
            <p className="mb-1.5 text-sm text-muted-foreground">
              {drafts.length === 0 ? 'No pending comments' : `${drafts.length} pending ${drafts.length === 1 ? 'comment' : 'comments'}`}
            </p>
            {drafts.length > 0 && (
              <ul aria-label="Pending comments" className="mb-2 max-h-52 space-y-2 overflow-y-auto">
                {drafts.map((draft, index) => (
                  <li key={draft.id} className="rounded-md border border-border p-2">
                    <p className="truncate font-mono text-xs text-muted-foreground" title={draft.path}>{draft.path}:{draft.line}</p>
                    {editing?.id === draft.id ? (
                      <>
                        <textarea aria-label="Edit pending comment" rows={3} value={editing.body}
                          onChange={(e) => setEditing({ id: draft.id, body: e.target.value })}
                          className="mt-1 w-full resize-y rounded-md border border-border bg-background px-2 py-1 focus:border-primary"
                        />
                        <div className="flex justify-end gap-1">
                          <Button size="xs" variant="ghost" onClick={() => setEditing(undefined)}>Cancel edit</Button>
                          <Button size="xs" disabled={!editing.body.trim()} onClick={() => {
                            edit(draft.id, editing.body)
                            setEditing(undefined)
                          }}>Save changes</Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="line-clamp-2 whitespace-pre-wrap break-words">{draft.body}</p>
                        <Button size="xs" variant="ghost" aria-label={`Edit pending comment ${index + 1}`}
                          onClick={() => setEditing({ id: draft.id, body: draft.body })}>Edit</Button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <textarea
              aria-label="Review summary"
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Summary for the author (optional)"
              className="mb-2 w-full resize-y rounded-md border border-border bg-background px-2 py-1.5 outline-none focus:border-primary"
            />
            {own && <p className="mb-2 text-sm text-dim">This is your PR, so GitHub only lets you comment.</p>}
            {error && <p className="mb-2 text-sm text-destructive">{error}</p>}
            <div className="flex justify-end gap-1.5">
              {events.map((e) => (
                <Button key={e} size="xs" variant={e === 'APPROVE' ? 'default' : 'outline'} disabled={busy || editing !== undefined || (e !== 'APPROVE' && empty)} onClick={() => void send(e)}>
                  {eventLabel[e]}
                </Button>
              ))}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
