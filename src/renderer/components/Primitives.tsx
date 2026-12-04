import { useEffect, useRef } from 'react'
import type { ButtonHTMLAttributes, KeyboardEventHandler, ReactNode } from 'react'

export function Icon({ name, className = '' }: { name: string; className?: string }) {
  if (name === 'codex') {
    return (
      <span aria-hidden="true" className={`codicon codicon-codex ${className}`.trim()}>
        <svg viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 1.75 13.4 4.88v6.24L8 14.25 2.6 11.12V4.88Z" />
          <path d="M5.55 6.45 7.65 8l-2.1 1.55" />
          <path d="M8.55 9.55h2.05" />
        </svg>
      </span>
    )
  }
  return <span aria-hidden="true" className={`codicon codicon-${name} ${className}`} />
}

export function IconButton({ icon, label, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string }) {
  return <button type="button" className="icon-button" aria-label={label} title={label} {...props}><Icon name={icon} /></button>
}

export function Dialog({
  title,
  onClose,
  children,
  className = '',
  closeDisabled = false,
  headerActions,
  onEscape,
  onKeyDown,
}: {
  title: string
  onClose(): void
  children: ReactNode
  className?: string
  closeDisabled?: boolean
  headerActions?: ReactNode
  onEscape?: () => boolean
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    const previousFocus = document.activeElement
    dialog?.showModal()
    return () => {
      if (dialog?.open) dialog.close()
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus()
    }
  }, [])
  return (
    <dialog ref={ref} className={`dialog ${className}`} aria-label={title}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault()
        if (closeDisabled || onEscape?.()) return
        onClose()
      }}
      onClick={(event) => { if (event.target === event.currentTarget && !closeDisabled) onClose() }}>
      <div className="dialog-inner">
        <header className="dialog-header">
          <h2 title={title}>{title}</h2>
          <div className="dialog-header-actions">
            {headerActions}
            <IconButton icon="close" label={`Close ${title}`} disabled={closeDisabled} onClick={onClose} />
          </div>
        </header>
        {children}
      </div>
    </dialog>
  )
}