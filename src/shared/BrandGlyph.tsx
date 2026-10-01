import logoPng from '../assets/logo.png'

interface BrandGlyphProps {
  className?: string
  size?: number
  alt?: string
}

export function BrandGlyph({ className, size = 24, alt = 'Memos' }: BrandGlyphProps) {
  return (
    <img
      src={logoPng}
      alt={alt}
      className={className}
      width={size}
      height={size}
      style={{
        width: size,
        height: size,
        display: 'block',
        objectFit: 'contain',
        userSelect: 'none',
        pointerEvents: 'none',
        flexShrink: 0,
      }}
      draggable={false}
    />
  )
}

