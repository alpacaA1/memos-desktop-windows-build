type ChevronDirection = 'down' | 'up' | 'left' | 'right'

const paths: Record<ChevronDirection, string> = {
  down: 'm4 6 4 4 4-4',
  up: 'm4 10 4-4 4 4',
  left: 'm10 4-4 4 4 4',
  right: 'm6 4 4 4-4 4',
}

export function ChevronIcon({ direction = 'down' }: { direction?: ChevronDirection }) {
  return <svg className="chevron-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d={paths[direction]} />
  </svg>
}
